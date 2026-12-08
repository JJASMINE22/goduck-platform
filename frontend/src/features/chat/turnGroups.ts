/* 简洁模式回合投影（纯函数，拆出组件文件以守 react-refresh 只导出组件的纪律）。

   回合 = 用户消息至下一用户消息之前的全部输出（与 removeTurn / TurnRail 同切分），拆成四类：
   - steps：过程明细（思考块 / 工具卡 / 中间回复），时间序；
   - deliverables：交付物工具卡（image_understand——图像即内容载体，不折叠）；
   - answer：最终回复 = 回合内未被后续工具调用超越的末条回复。模型在 content 之后仍可能
     继续调用工具（证据不足 / 超时重试），这类 content 属过程叙述，一律折入 steps；
     「最终」只能事后判定，规则对 live 流式与历史回放统一；
   - interrupted：手动中断提示。
   live 期间过程条只取景当前环节（liveRows：引文 + 在途工具 + 流式思考），终态整体折叠为
   摘要（summarizeTurn）。 */
import type { ChatMessage, ToolCallEntry } from '@/store/chatStore'
import { isImageUnderstandTool } from './imageUnderstandTool'
import { agentMeta } from './agentMeta'

export type ProcessStep =
  | { kind: 'msg'; data: ChatMessage }
  | { kind: 'tool'; data: ToolCallEntry }

export interface TurnGroup {
  /** 回合键：用户消息 id（首条用户消息之前的孤儿输出段用固定哨兵） */
  key: string
  user: ChatMessage | null
  steps: ProcessStep[]
  deliverables: ToolCallEntry[]
  answer: ChatMessage | null
  interrupted: boolean
  /** 过程摘要（如「思考 12 秒 · 6 次工具」），无过程明细时为空串 */
  summary: string
}

/** live 过程条的活动态（回合进行中 / 待审批） */
export type TurnActivity =
  | { state: 'thinking'; owner: string | null; done: number }
  | { state: 'tool'; name: string; owner: string | null; parallel: number; done: number }
  | { state: 'waiting' }
  | { state: 'pending'; label: string | null; done: number }
  /** 回复草稿流出中：过程条退为静态摘要 */
  | { state: 'replying' }

const ORPHAN_KEY = 'head'

const isInFlight = (t: ToolCallEntry): boolean => !t.hasResult && !t.abandoned

/** 时间序；并列时消息先于工具卡（同一条 AI 消息的 content 先于其 tool_call 事件到达） */
const byTime = (a: ProcessStep, b: ProcessStep): number =>
  a.data.createdAt - b.data.createdAt || Number(a.kind === 'tool') - Number(b.kind === 'tool')

/** 时间窗归属：ts 落在哪个回合（回合起点 ≤ ts < 下一回合起点）；hint 为上次的下标 */
function locate(starts: number[], ts: number, hint: number): number {
  let i = ts < starts[hint] ? 0 : hint
  while (i + 1 < starts.length && starts[i + 1] <= ts) i++
  return i
}

export function buildTurnGroups(messages: ChatMessage[], toolCalls: ToolCallEntry[]): TurnGroup[] {
  // ① 消息按用户消息切回合；回复暂存待定（最终回复要看其后有无工具调用）
  const turns: TurnGroup[] = []
  const contents: ChatMessage[][] = []
  const lastToolAt: number[] = []
  let cur = -1
  for (const m of messages) {
    if (m.role === 'user' || cur < 0) {
      cur = turns.length
      turns.push({
        key: m.role === 'user' ? m.id : ORPHAN_KEY,
        user: m.role === 'user' ? m : null,
        steps: [],
        deliverables: [],
        answer: null,
        interrupted: false,
        summary: '',
      })
      contents.push([])
      lastToolAt.push(Number.NEGATIVE_INFINITY)
    }
    if (m.role === 'user') continue
    if (m.interrupted) turns[cur].interrupted = true
    else if (m.reasoning) turns[cur].steps.push({ kind: 'msg', data: m })
    else if (m.content) contents[cur].push(m)
  }

  // ② 工具卡按时间窗归回合：图像理解卡是交付物，其余进过程明细
  const starts = turns.map((t) => t.user?.createdAt ?? Number.NEGATIVE_INFINITY)
  let hint = 0
  for (const t of toolCalls) {
    if (!turns.length) break
    const i = locate(starts, t.createdAt, hint)
    hint = i
    if (isImageUnderstandTool(t.name)) turns[i].deliverables.push(t)
    else turns[i].steps.push({ kind: 'tool', data: t })
    lastToolAt[i] = Math.max(lastToolAt[i], t.createdAt)
  }

  // ③ 定最终回复：其后仍有工具调用的回复降为中间回复；其余取末条
  turns.forEach((turn, i) => {
    let answer: ChatMessage | null = null
    for (const m of contents[i]) {
      if (m.createdAt > lastToolAt[i]) {
        if (answer) turn.steps.push({ kind: 'msg', data: answer })
        answer = m
      } else {
        turn.steps.push({ kind: 'msg', data: m })
      }
    }
    turn.answer = answer
    turn.steps.sort(byTime)
    turn.deliverables.sort((a, b) => a.createdAt - b.createdAt)
    turn.summary = summarizeTurn(turn.steps)
  })
  return turns
}

/** 过程摘要：思考时长（仅 live 流式有 endedAt，历史回放退化为段数）/ 工具次数 / 子代理数 / 中间回复数 */
export function summarizeTurn(steps: ProcessStep[]): string {
  let thinkMs = 0
  let thinks = 0
  let tools = 0
  let replies = 0
  const agents = new Set<string>()
  for (const s of steps) {
    if (s.kind === 'tool') {
      tools++
      if (s.data.agentPath !== 'root') agents.add(s.data.agentPath)
    } else if (s.data.reasoning) {
      thinks++
      if (s.data.endedAt) thinkMs += s.data.endedAt - s.data.createdAt
      if (s.data.agentPath !== 'root') agents.add(s.data.agentPath)
    } else {
      replies++
    }
  }
  const parts: string[] = []
  if (thinks) parts.push(thinkMs > 0 ? `思考 ${Math.max(1, Math.round(thinkMs / 1000))} 秒` : `${thinks} 段思考`)
  if (tools) parts.push(`${tools} 次工具`)
  if (agents.size) parts.push(`${agents.size} 个子代理`)
  if (replies) parts.push(`${replies} 条中间回复`)
  return parts.join(' · ')
}

/** live 取景的判定底座：在途工具（未返回且未中断，含交付物）、已返回工具的时间边界、
 *  当前流式思考块（steps 已按时间序，未被工具超越的流式思考只可能是末位） */
function liveState(turn: TurnGroup): {
  inFlight: ToolCallEntry[]
  /** 在途工具中落在过程明细里的个数（「已完成 N 步」需扣除） */
  inFlightSteps: number
  firstInFlightAt: number
  lastSettledAt: number
  thinking: ChatMessage | null
} {
  const inFlight: ToolCallEntry[] = []
  let inFlightSteps = 0
  let firstInFlightAt = Number.POSITIVE_INFINITY
  let lastSettledAt = Number.NEGATIVE_INFINITY
  let lastToolAt = Number.NEGATIVE_INFINITY
  const take = (t: ToolCallEntry, inSteps: boolean): void => {
    lastToolAt = Math.max(lastToolAt, t.createdAt)
    if (!isInFlight(t)) {
      lastSettledAt = Math.max(lastSettledAt, t.createdAt)
      return
    }
    inFlight.push(t)
    if (inSteps) inFlightSteps++
    firstInFlightAt = Math.min(firstInFlightAt, t.createdAt)
  }
  for (const s of turn.steps) if (s.kind === 'tool') take(s.data, true)
  for (const t of turn.deliverables) take(t, false)
  const last = turn.steps[turn.steps.length - 1]
  const thinking =
    last?.kind === 'msg' && last.data.reasoning && last.data.streaming && last.data.createdAt > lastToolAt
      ? last.data
      : null
  return { inFlight, inFlightSteps, firstInFlightAt, lastSettledAt, thinking }
}

/** live 取景窗渲染的行（时间序）：
 *  - 引文：被在途工具超越、其后尚无已返回工具的思考 / 中间回复——以完成态与在途工具卡并存，
 *    工具返回才退场。切换与末批 token 同帧落地（非 token 事件先冲刷），不保留则这段文本的
 *    结尾从未被看到；
 *  - 在途工具卡（待审批期间不渲染，明细由 HITL 卡承载）；
 *  - 当前流式思考。 */
export function liveRows(turn: TurnGroup, awaiting: boolean): ProcessStep[] {
  const st = liveState(turn)
  if (!st.inFlight.length) return st.thinking && !awaiting ? [{ kind: 'msg', data: st.thinking }] : []
  const rows: ProcessStep[] = []
  for (const s of turn.steps) {
    if (s.kind === 'tool') {
      if (!awaiting && isInFlight(s.data)) rows.push(s)
      continue
    }
    const at = s.data.createdAt
    if ((at > st.lastSettledAt && at <= st.firstInFlightAt) || s.data === st.thinking) rows.push(s)
  }
  return rows
}

const agentOwner = (path: string): string | null => (path === 'root' ? null : agentMeta(path).label)

/** live 过程条的活动态：按最近发生的环节取景（思考 / 执行中工具 / 间隙 / 回复流出中） */
export function resolveActivity(
  turn: TurnGroup,
  status: 'streaming' | 'interrupted',
  parseStatus: string | null,
): TurnActivity {
  if (status === 'interrupted') return { state: 'waiting' }
  const { inFlight, inFlightSteps, thinking } = liveState(turn)
  const lastTool = [...inFlight].sort((a, b) => a.createdAt - b.createdAt).pop()
  const done = turn.steps.length - inFlightSteps - (thinking ? 1 : 0)
  if (lastTool && (!thinking || lastTool.createdAt >= thinking.createdAt)) {
    return { state: 'tool', name: lastTool.name, owner: agentOwner(lastTool.agentPath), parallel: inFlight.length, done }
  }
  if (thinking) return { state: 'thinking', owner: agentOwner(thinking.agentPath), done }
  if (turn.answer?.streaming) return { state: 'replying' }
  return { state: 'pending', label: parseStatus, done }
}
