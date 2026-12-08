/* App 壳（ArkWeb 鸿蒙端）运行环境标记。
 * 鸿蒙壳在每个 document-start 注入 window.__GODUCK_APP__ = true（先于业务
 * bundle 执行）；浏览器恒 undefined。main.tsx 首位导入触发本模块副作用：
 * <html data-app="1"> 供 CSS App 模式覆写；业务侧经 IS_APP 读取。
 * App 模式语义（与 web 同一份 bundle，仅展示面收窄）：
 * - 会话阅读缺省 concise（过程折叠为取景窗 + 摘要，见 chatDisplayStore）
 * - Qwen 式会话排版（无头像 / 气泡近乎顶满 / 去彩色辉光描边，见 index.css；
 *   web 竖屏 compact≤768px 有同款镜像段，两侧排布需同步修改）
 * - 智能体管理面只读（编辑入口隐藏 + 路由守卫兜底） */
declare global {
  interface Window {
    __GODUCK_APP__?: boolean
  }
}

export const IS_APP: boolean = window.__GODUCK_APP__ === true

if (IS_APP) {
  document.documentElement.dataset.app = '1'
}

/* App 端表格列裁剪：剔除手机屏无需的运维维度（端点地址 / 时间戳 / 能力旗标 /
   计数统计）。web 端原样返回——同一处声明，行为仅 App 生效。 */
const APP_HIDDEN_COLUMN_KEYS = new Set([
  'base_url',
  'updated_at',
  'created_at',
  'model_type',
  'supports_vision',
  'enable_thinking',
  'interval',
  'next_run_at',
  'last_run_at',
  'chunk_count',
  'embedding_name',
  'file_count',
])

export function appColumns<T>(columns: T[]): T[] {
  if (!IS_APP) return columns
  return columns.filter((c) => {
    const key = (c as { key?: string | number | bigint | null }).key
    return !APP_HIDDEN_COLUMN_KEYS.has(String(key ?? ''))
  })
}
