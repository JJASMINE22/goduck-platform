"""Registered-model store + ChatOpenAI factory (mirrors MCPLifecycle).

Loads enabled model definitions from the `model` table at startup, builds and
caches one chat client per model_id, and resolves capability (supports_vision).

Design:
- provider_kind is a "client family" enum, not a vendor name. Today everything
  routes through the single OpenAI-compatible family (ChatOpenAI + base_url).
- The build factory is the single dispatch seam; adding a native-SDK family
  later means one new branch + pip install, no schema change.
- Cache keyed by model_id so key rotation (update) re-uses the build pipeline;
  refresh() rebuilds on demand.
"""
from __future__ import annotations

import logging
import re
import uuid
from typing import Optional

from langchain_core.language_models.chat_models import BaseChatModel
from psycopg_pool import AsyncConnectionPool

from app.models import db as dbmod

logger = logging.getLogger(__name__)

# reasoning_effort（思考强度 low/high/max，GLM-5.4/5.3 系仅此三档、无 medium）
# 按官方文档仅 GLM-5.2+ 支持；老模型与非 GLM 端点不认该参数，盲发可能 400，
# 故按 model_type 版本门控。
_GLM_VERSION_RE = re.compile(r"glm[\s_-]*(\d+)(?:[.\-](\d+))?", re.IGNORECASE)
# 交互式会话平衡档：max=深度思考（GLM-5.4 Loop 架构极易"雷霆大思考"，耗时
# 失控）；low=轻量。编码在常量便于后续调档或升级为模型行配置。
_REASONING_EFFORT_LEVEL = "high"


def _glm_supports_reasoning_effort(model_type: str) -> bool:
    """model_type 含 glm 版本号且 ≥ 5.2（如 GLM-5.4 / glm-5.3-flash / glm-5.2）。"""
    m = _GLM_VERSION_RE.search(model_type or "")
    if not m:
        return False
    return (int(m.group(1)), int(m.group(2) or 0)) >= (5, 2)


def build_chat_model(
    provider_kind: str,
    model_type: str,
    api_key: str,
    base_url: Optional[str],
    *,
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    enable_thinking: Optional[bool] = None,
) -> BaseChatModel:
    """Construct a chat client by provider family. Single dispatch seam.

    Adding a non-OpenAI-compatible family later = one new branch here + the
    matching langchain-<vendor> package. Schema stays unchanged.

    temperature/top_p 可空（None=用 provider 默认）；
    enable_thinking 三态注入思考请求体（GLM/openai_compatible 双代契约并存）：
    - None  = 不注入（用 provider 服务端默认）
    - True  = thinking.type=enabled；GLM-5.2+ 追加 reasoning_effort=high——新契约
              下 5.4/5.3 系 coding 端点对 thinking 字段静默忽略、缺省不思考，仅
              显式 effort 能唤起思考；老模型（4.x/5.0/5.1）不认 effort，不注入
    - False = 显式关闭 thinking.type=disabled（GLM V 系列/部分思考模型服务端
              默认开启，关闭须显式 disabled；5.3/5.4 标准端点已不支持关闭）
    """
    if provider_kind == "openai_compatible":
        from langchain_openai import ChatOpenAI

        kwargs: dict = {}
        if temperature is not None:
            kwargs["temperature"] = temperature
        if top_p is not None:
            kwargs["top_p"] = top_p
        if enable_thinking is not None:
            # thinking 必须走 extra_body（OpenAI SDK 的"未校验请求体"通道），
            # 不能放进 model_kwargs——后者会被当作 create() 的顶层关键字参数，
            # SDK 校验签名不认 'thinking' → "unexpected keyword argument 'thinking'"。
            extra: dict = {
                "thinking": {"type": "enabled" if enable_thinking else "disabled"}
            }
            # GLM-5.2+：思考开关实际由 reasoning_effort 生效（thinking 被忽略）。
            # 仅开启侧注入 effort；关闭侧保持旧契约 thinking.disabled——对老模型
            # 仍有效，5.3/5.4 不支持关闭属 provider 契约，交由端点显式报错。
            if enable_thinking and _glm_supports_reasoning_effort(model_type):
                extra["reasoning_effort"] = _REASONING_EFFORT_LEVEL
            kwargs["extra_body"] = extra
        # stream_usage：流式请求带 stream_options={"include_usage": true}，使
        # 最后一个 chunk 携带 usage → 聚合后的 AIMessage.usage_metadata 非空
        # （StreamAdapter 据此发 usage 事件、session 表累计 token 消耗）。
        # langchain-openai 仅对官方 OpenAI 端点默认开启；本项目全部走 OpenAI
        # 兼容网关（base_url 恒非空），必须显式开启。GLM/DeepSeek/DashScope
        # compatible-mode 均已支持该参数。
        return ChatOpenAI(
            model=model_type,
            api_key=api_key,
            base_url=base_url or None,
            stream_usage=True,
            stream_chunk_timeout=600.0,
            **kwargs,
        )
    raise ValueError(f"不支持的 provider_kind: {provider_kind}")


class ModelStore:
    """Manage registered model definitions + cached chat clients (DB-driven)."""

    def __init__(self, pool: AsyncConnectionPool):
        self.pool = pool
        # model_id (uuid) -> {client, supports_vision, is_default_vision, model_type}
        self._models: dict[uuid.UUID, dict] = {}
        self._started = False

    async def startup(self) -> None:
        # langchain-openai 1.x 不透传 reasoning_content，需注入提取（幂等）
        from app.services.thinking_patch import apply_once

        apply_once()
        await self.refresh()
        self._started = True
        logger.info("ModelStore started: %d enabled models", len(self._models))

    async def refresh(self) -> None:
        """Reload enabled models from DB + (re)build clients (fault-isolated)."""
        rows = await dbmod.list_enabled_models(self.pool)
        new_models: dict[uuid.UUID, dict] = {}
        for row in rows:
            mid = row["id"]
            try:
                client = build_chat_model(
                    row["provider_kind"],
                    row["model_type"],
                    row["api_key"],
                    row.get("base_url"),
                    temperature=row.get("temperature"),
                    top_p=row.get("top_p"),
                    enable_thinking=row.get("enable_thinking"),
                )
                entry = {
                    "client": client,
                    "supports_vision": row["supports_vision"],
                    "is_default_vision": row.get("is_default_vision", False),
                    "model_type": row["model_type"],
                    "name": row["name"],
                }
                new_models[mid] = entry
            except Exception as e:  # noqa: BLE001
                logger.warning("model '%s' (%s) build failed (skipped): %s", row.get("name"), mid, e)
        self._models = new_models

    def get(self, model_id: uuid.UUID) -> BaseChatModel:
        """Return the cached chat client for a model_id. Raise if unavailable."""
        entry = self._models.get(model_id)
        if entry is None:
            raise KeyError(
                f"model {model_id} 不可用（未注册 / 已禁用 / 构建失败），请先在 /models 注册并启用"
            )
        return entry["client"]

    def supports_vision(self, model_id: uuid.UUID) -> bool:
        entry = self._models.get(model_id)
        return bool(entry and entry["supports_vision"])

    def default_vision_model(self) -> Optional[uuid.UUID]:
        """平台默认视觉模型（is_default_vision ∧ supports_vision ∧ enabled 入缓存）。

        供 image_understand 解析链第二级；写路径单默认约束由 ModelService
        维护，此处多命中时取注册顺序首个（防御性，非故障）。
        """
        for mid, entry in self._models.items():
            if entry.get("is_default_vision") and entry["supports_vision"]:
                return mid
        return None

    def has(self, model_id: uuid.UUID) -> bool:
        return model_id in self._models

    def model_type_of(self, model_id: uuid.UUID) -> Optional[str]:
        entry = self._models.get(model_id)
        return entry["model_type"] if entry else None

    async def shutdown(self) -> None:
        self._models.clear()
        self._started = False
        logger.info("ModelStore shut down")
