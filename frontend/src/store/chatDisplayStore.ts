/* 会话阅读模式（简洁 | 详细）—— 全局唯一响应式展示偏好源，持久化到 localStorage。
    与 themeStore 同模式的纯客户端偏好：服务端零感知、零落盘。

    语义（仅作用于 MessageList 的渲染投影，事件分发与 chatStore 恒为全量超集）：
    - detailed（缺省）：完整过程观测——思考块 / 工具调用卡 / kb_search 卡随气泡平铺；
    - concise：按回合投影——过程条只取景当前环节（思考 / 工具调用原地刷新），历史环节
      不占版面，回合结束后折叠为可展开的摘要；最终回复之外，仅交付物（image_understand
      卡 / 文件变更卡）、任务清单、用量徽标、HITL 卡照常展示。

    因为投影只发生在渲染层，切换即时生效且可回溯（含流式进行中——全部过程数据仍在
    store，切回详细即平铺显影），回撤时间窗（removeTurn 的 createdAt 过滤）等存储层
    语义不受影响。 */
import { create } from 'zustand'
import { IS_APP } from '@/lib/appEnv'

export type ChatDisplayMode = 'concise' | 'detailed'

const DISPLAY_KEY = 'goduck.chatDisplay'

function initialMode(): ChatDisplayMode {
  // App 壳恒定简洁（过程折叠为取景窗 + 摘要）：不读存储、setMode 拒绝切换——
  // 移动屏阅读形态是产品决策而非偏好，历史 localStorage 值一并忽略
  if (IS_APP) return 'concise'
  try {
    const stored = localStorage.getItem(DISPLAY_KEY)
    if (stored === 'concise' || stored === 'detailed') return stored
  } catch {
    /* 存储不可用：按环境缺省 */
  }
  return 'detailed'
}

const init = initialMode()

interface ChatDisplayState {
  mode: ChatDisplayMode
  setMode: (mode: ChatDisplayMode) => void
}

export const useChatDisplayStore = create<ChatDisplayState>((set) => ({
  mode: init,
  setMode: (mode) => {
    // App 壳锁定简洁：入口已在 composer 隐藏，此处再拒一层（双保险）
    if (IS_APP) return
    try {
      localStorage.setItem(DISPLAY_KEY, mode)
    } catch {
      /* 隐私模式等存储不可用：仅本次会话生效 */
    }
    set({ mode })
  },
}))
