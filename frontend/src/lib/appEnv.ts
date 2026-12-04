/* App 壳（ArkWeb 鸿蒙端）运行环境标记。
 * 鸿蒙壳在每个 document-start 注入 window.__GODUCK_APP__ = true（先于业务
 * bundle 执行）；浏览器恒 undefined。main.tsx 首位导入触发本模块副作用：
 * <html data-app="1"> 供 CSS App 模式覆写；业务侧经 IS_APP 读取。
 * App 模式语义（与 web 同一份 bundle，仅展示面收窄）：
 * - 会话阅读缺省 concise（工具链观测不进时间线）
 * - Qwen 式会话排版（无头像 / 气泡近乎顶满 / 去彩色辉光描边，见 index.css）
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
