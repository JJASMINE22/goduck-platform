/* 简洁模式过程条（聊天时间线）—— 回合过程（思考 / 工具调用 / 中间回复）的取景窗与归档口。
    回合头部的轻量状态行，对齐内容列、弱于任何消息气泡：
    - live（回合进行中 / 待审批）：随当前环节原地刷新——正在思考 / 正在执行 {tool} / 等待审批 /
      思考中（间隙，吸收附件解析进度文案），尾随「已完成 N 步」；当前环节明细由 MessageList 紧随
      其后渲染，历史环节不占版面；
    - 终态：折叠为一行过程摘要（如「思考 12 秒 · 6 次工具」），点击展开完整明细。
    活动态与摘要由调用方经 turnGroups 纯函数算好传入：历史回合的 props 恒为字符串 / 布尔，
    memo 在流式批渲染时整体跳过。 */
import { Activity, Brain, ChevronDown, CircleDot, ShieldCheck, Wrench, type LucideIcon } from 'lucide-react'
import { type ReactNode, memo } from 'react'
import type { TurnActivity } from './turnGroups'

type LiveActivity = Exclude<TurnActivity, { state: 'replying' }>

const ICONS: Record<LiveActivity['state'], LucideIcon> = {
  thinking: Brain,
  tool: Wrench,
  waiting: ShieldCheck,
  pending: CircleDot,
}

function activityText(a: LiveActivity): ReactNode {
  switch (a.state) {
    case 'thinking':
      return '正在思考'
    case 'tool':
      return (
        <>
          正在执行 <code>{a.name}</code>
          {a.parallel > 1 ? ` 等 ${a.parallel} 个` : ''}
        </>
      )
    case 'waiting':
      return '等待审批'
    default:
      return a.label ?? '思考中…'
  }
}

export const TurnProcess = memo(function TurnProcess({
  turnKey,
  activity,
  summary,
  expanded,
  onToggle,
}: {
  turnKey: string
  /** live 活动态；缺省 = 回合已终态（折叠摘要，可展开） */
  activity?: TurnActivity
  summary: string
  expanded: boolean
  onToggle: (turnKey: string) => void
}): ReactNode {
  // 回复草稿流出中：与终态同形（静态摘要），但不可展开
  const live: LiveActivity | null = activity && activity.state !== 'replying' ? activity : null
  const Icon = live ? ICONS[live.state] : Activity
  const busy = !!live && live.state !== 'waiting'
  const owner = live && 'owner' in live ? live.owner : null
  const done = live && 'done' in live ? live.done : 0
  const body = (
    <>
      <Icon size={13} className={busy ? 'executing' : undefined} />
      <span className="turn-process__text">
        {owner ? <span className="turn-process__owner">{owner}</span> : null}
        <span className={live ? `turn-process__activity${busy ? ' shimmer' : ''}` : undefined}>
          {live ? activityText(live) : summary}
        </span>
        {done ? <span className="turn-process__meta"> · 已完成 {done} 步</span> : null}
      </span>
      {activity ? null : <ChevronDown size={13} className="turn-process__chevron" />}
    </>
  )
  if (activity) return <div className="turn-process">{body}</div>
  return (
    <button
      type="button"
      className={`turn-process turn-process--expandable${expanded ? ' turn-process--expanded' : ''}`}
      aria-expanded={expanded}
      onClick={() => onToggle(turnKey)}
    >
      {body}
    </button>
  )
})
