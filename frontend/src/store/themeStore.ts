/* 页面风格主题（Light | Dark）—— 全局唯一响应式主题源。
 *     切换三联动：
 *     1) <html data-theme="light|dark">：驱动 tokens.css 变量集切换（画布/玻璃/文本全套）；
 *     2) <html style.colorScheme>：浏览器原生控件（滚动条/表单）跟随；
 *     3) AntD ConfigProvider（App.tsx 读本 store 动态切 darkAlgorithm）。
 *     mermaid 渲染在 lib/mermaid.ts 内直接读取 data-theme（lib 不依赖 store）。
 * 主题来源：
 *     - web：手动选择持久化 localStorage；从未选择过则跟随系统。
 *     - App 壳（IS_APP）：锁定跟随系统深浅色（忽略本地历史选择，切换入口不渲染），
 *       ArkWeb darkMode=Auto 透传系统 scheme，系统切换实时联动（文件尾监听）。 */
import { create } from 'zustand'
import { IS_APP } from '@/lib/appEnv'

export type ThemeMode = 'light' | 'dark'

const THEME_KEY = 'goduck.theme'

function systemTheme(): ThemeMode {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function initialTheme(): ThemeMode {
  if (IS_APP) return systemTheme()
  try {
    const stored = localStorage.getItem(THEME_KEY)
    if (stored === 'light' || stored === 'dark') return stored
  } catch {
    /* 存储不可用：跟随系统 */
  }
  return systemTheme()
}

function applyTheme(mode: ThemeMode): void {
  document.documentElement.dataset.theme = mode
  document.documentElement.style.colorScheme = mode
}

const init = initialTheme()
applyTheme(init)

interface ThemeState {
  theme: ThemeMode
  setTheme: (mode: ThemeMode) => void
  toggleTheme: () => void
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: init,
  setTheme: (mode) => {
    if (!IS_APP) {
      try {
        localStorage.setItem(THEME_KEY, mode)
      } catch {
        /* 隐私模式等存储不可用：仅本次会话生效 */
      }
    }
    applyTheme(mode)
    set({ theme: mode })
  },
  toggleTheme: () => get().setTheme(get().theme === 'dark' ? 'light' : 'dark'),
}))

/* App 壳：系统深浅色切换实时联动（darkMode=Auto 已把系统 scheme 透传进
 * prefers-color-scheme，此处跟随变更重刷三联动） */
if (IS_APP) {
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  mq.addEventListener('change', (e) => useThemeStore.getState().setTheme(e.matches ? 'dark' : 'light'))
}
