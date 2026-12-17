/* Mermaid 渲染封装（DESIGN 准则 F7：单一渲染入口，只渲染后端的文本）。
    mermaid v11 + securityLevel:strict。零图像/网络依赖，纯前端渲染拓扑文本。
    主题感知：读取 <html data-theme>（themeStore 挂载，lib 不依赖 store），
    亮色注入 neo 主题抬头、暗色注入 dark 主题（避免暗图配亮气泡的风格不一致）；
    主题变更时重新 initialize，消费方（Markdown/MermaidPreview）以 theme 为
    effect 依赖触发重渲染。 */
import mermaid from 'mermaid'

type MermaidMode = 'light' | 'dark'

let initializedFor: MermaidMode | null = null

function currentMode(): MermaidMode {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function ensureInit(mode: MermaidMode) {
  if (initializedFor === mode) return
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict', // 禁止 mermaid 里的交互脚本/html
    theme: mode === 'dark' ? 'dark' : 'default', // 亮暗基底；流程图细节由抬头覆盖
    // useMaxWidth:false —— 图表按自然宽度渲染而非缩到容器宽：气泡收窄后宽图
    // 不再被压成看不清的缩微图，溢出由 .md-mermaid__body 横向滚动 + 拖拽平移兜底
    flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis' },
  })
  initializedFor = mode
}

/** neo（亮）/ dark（暗）主题抬头。仅当代码本身未带 frontmatter 时注入，避免冲突。
 *  注：layout:elk 在未注册 ELK 扩展包时 mermaid v11 会告警并回落 dagre（无害
 *  no-op）；要真正启用 elk 需引入 @mermaid-js/layout-elk 并注册 loader。 */
function styleFrontmatter(mode: MermaidMode): string {
  return `---\nconfig:\n  theme: ${mode === 'dark' ? 'dark' : 'neo'}\n  layout: elk\n---\n`
}

/** classDef / class 语句的类名撞流程图关键字时的改名自愈。
 *  背景（生产实证，会话 54194c62）：模型把电话沟通节点的样式类命名为 `call`，
 *  mermaid v11 将 call/style/click/class/end/subgraph/graph/flowchart/
 *  linkStyle/classDef 解析为语句关键字——作类名即 Parse error，整图渲染失败
 *  （前端终态显示「图表解析失败」）。类名只在 classDef 定义与 class 应用两处
 *  出现、无跨语句引用语义，统一加 _cls 后缀即可恢复可解析；节点 id 有引用
 *  语义（边、linkStyle 等都引用它），不在自愈范围内。 */
const RESERVED_CLASS_NAME = '(?:call|style|click|class|end|subgraph|graph|flowchart|linkStyle|classDef)'
const RESERVED_CLASSDEF_RE = new RegExp(`(\\bclassDef\\s+)(${RESERVED_CLASS_NAME})\\b`, 'gi')
const RESERVED_CLASS_APPLY_RE = new RegExp(
  `(\\bclass\\s+[\\w\\u00c0-\\uffff.-]+(?:\\s*,\\s*[\\w\\u00c0-\\uffff.-]+)*\\s+)(${RESERVED_CLASS_NAME})\\b`,
  'gi',
)

function healReservedClassNames(source: string): string {
  return source
    .replace(RESERVED_CLASSDEF_RE, '$1$2_cls')
    .replace(RESERVED_CLASS_APPLY_RE, '$1$2_cls')
}

/** 无引号方括号标签内含括号 → 补引号自愈。
 *  背景（生产实证，会话 f4cbd0e0 新回合）：模型把 `interrupt()` 直接写进未加引号
 *  的方括号标签 `RV[review<br/>interrupt() 暂停]`——括号是 mermaid 形状定界符，
 *  tokenizer 在标签内遇 `(` 即 Parse error（正确写法 `RV["..."]`）。
 *  保守边界：仅 `id[label]` 形态（id 可出现在边目标、subgraph 等任意位置，
 *  前置字符须为行首/非词字符），label 不含引号（已加引号的不重复包）与换行；
 *  stadium `([...])` 内层 `[START]` 无 id 前缀、不匹配。已加引号的合法标签在
 *  parse 阶段就通过，永不到达此处（自愈仅在解析失败后介入）。 */
const PAREN_IN_LABEL_RE = /(^|[^\w\u00c0-\uffff])([ \t]*[\w\u00c0-\uffff.-]*\[)([^\]"'\n]*[()][^\]\n]*)(\])/g

function healParenLabels(source: string): string {
  return source.replace(PAREN_IN_LABEL_RE, (_m, pre: string, prefix: string, label: string, close: string) => {
    return `${pre}${prefix}"${label}"${close}`
  })
}

/** 组装最终渲染 source（frontmatter 注入）+ 语法自愈。
 *  返回 null = 不可解析（原文与自愈版都不通过，维持既有失败语义）；
 *  合法原文零改动穿过，自愈仅在解析失败时介入（两类修复叠加后一次重试）。 */
async function resolveSource(code: string, mode: MermaidMode): Promise<string | null> {
  const trimmed = code?.trim()
  if (!trimmed) return null
  ensureInit(mode)
  const source = /^---\s*\n/.test(trimmed) ? trimmed : styleFrontmatter(mode) + trimmed
  try {
    await mermaid.parse(source)
    return source
  } catch {
    const healed = healParenLabels(healReservedClassNames(source))
    if (healed === source) return null
    try {
      await mermaid.parse(healed)
      return healed
    } catch {
      return null
    }
  }
}

let seq = 0

/** 把 mermaid 文本渲染成 svg 字符串。空/非法文本返回空串。 */
export async function renderMermaid(code: string): Promise<string> {
  const mode = currentMode()
  ensureInit(mode)
  const source = await resolveSource(code, mode)
  // 唯一 id 避免多次渲染冲突
  const id = `gd-mermaid-${Date.now()}-${seq++}`
  if (!source) return ''
  try {
    const { svg } = await mermaid.render(id, source)
    return svg
  } catch {
    // 非法文本（理论不应发生，文本来自后端）→ 返回原文兜底
    return ''
  }
}

/** 语法预检（流式渐进渲染的门禁，与 renderMermaid 同源构造 source）。
    parse 失败 = 半截/非法语法，调用方静默等待后续 token，不渲染报错。 */
export async function validateMermaid(code: string): Promise<boolean> {
  return (await resolveSource(code, currentMode())) !== null
}

/** 直接渲染到容器元素的 innerHTML */
export async function renderMermaidInto(el: HTMLElement | null, code: string): Promise<void> {
  if (!el) return
  const svg = await renderMermaid(code)
  el.innerHTML = svg || '<span style="color:var(--color-text-tertiary)">拓扑图为空</span>'
}
