/* 聊天消息流 —— chatStore 全量超集之上的两种渲染投影（角色色 / 进行中语言见准则 F2、F7）。
   - 详细：messages + toolCalls + fileChanges 按 createdAt 归并成统一时间线，user/agent 气泡、
     思考块、工具调用折叠卡平铺。
   - 简洁：按回合投影（turnGroups）——过程条 + 当前环节取景 + 最终回复。回合进行中只取景当前
     环节（引出它的末段思考 / 回复 + 流式思考 + 执行中的工具卡），历史环节不占版面；终态过程条
     折叠为可展开的摘要行。
     image_understand 卡（图像即交付物）与文件变更卡不折叠。
   [Demo] 入场动画 / 头像 / 角色色带 / 流式打字指示 / 工具执行脉动。

   阅读模式（chatDisplayStore）只切换投影：数据恒在 store，切换即时生效、可回溯，回撤时间窗 /
   usage 去重等存储层语义不受影响——详见 store 文件头。

   性能（渲染隔离）：流式期间 store 每个合并批（≈30fps）都会更新 messages 引用，本列表随之
   重渲染——但所有子项（气泡/思考块/工具卡/过程条）均为 memo 组件，props 除正在增长的那条消息
   外全部引用稳定（ChatPage 侧已保证回调稳定；历史回合的过程条 props 为字符串 / 布尔），历史
   回合在 token 流期间完全跳过重渲染（否则每批成本 = O(会话总内容)，长会话吐字/滚动卡顿的
   主因）。两种投影都输出为同一层级的扁平子项——.msg-in:nth-last-child(-n + 8) 的入场 / 辉光
   收敛规则按列表尾部计数，回合不可再包一层容器。timeline / 回合分组同样入 useMemo。 */
import { Button, Collapse, Flex, Tag } from 'antd'
import { type CSSProperties, type ReactNode, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, Brain, OctagonX, Undo2 } from 'lucide-react'
import { useChatStore } from '@/store/chatStore'
import { useChatDisplayStore } from '@/store/chatDisplayStore'
import type { ChatMessage, FileChangeEntry, ToolCallEntry } from '@/store/chatStore'
import { Markdown } from '@/components/markdown/Markdown'
import { MessageAttachments } from './MessageAttachments'
import { FileChangesCard } from './FileChangesCard'
import { ToolCallCard } from './ToolCallCard'
import { KbSearchToolCard } from './KbSearchToolCard'
import { ImageUnderstandToolCard } from './ImageUnderstandToolCard'
import { isKbSearchTool } from './kbSearchTool'
import { isImageUnderstandTool } from './imageUnderstandTool'
import { agentMeta } from './agentMeta'
import { buildTurnGroups, liveRows, resolveActivity, type ProcessStep, type TurnGroup } from './turnGroups'
import { TurnProcess } from './TurnProcess'
import type { KbRef, UUID } from '@/types'

type TimelineItem =
  | { kind: 'msg'; ts: number; data: ChatMessage }
  | { kind: 'tool'; ts: number; data: ToolCallEntry }
  | { kind: 'files'; ts: number; data: FileChangeEntry[] }

const EMPTY_TIMELINE: TimelineItem[] = []
const EMPTY_TURNS: TurnGroup[] = []
const NO_KEYS: ReadonlySet<string> = new Set()

/** 空会话标语池（"Duck go, you xxx" 句式，诙谐动词收尾）：
    按会话 id 稳定取模轮换——同会话刷新不变，不同新会话各有惊喜 */
const WELCOME_SLOGANS = [
  'you command, duck go.',
  'you order, duck go.',
  'you demand, duck go.',
  'you insist, duck go.',
  'you instruct, duck go.',
]

/** 会话 id → 稳定标语下标（djb2 风格散列，同 id 恒同值） */
function pickSlogan(sessionId: string): string {
  let h = 5381
  for (let i = 0; i < sessionId.length; i++) h = ((h * 33) ^ sessionId.charCodeAt(i)) | 0
  return WELCOME_SLOGANS[Math.abs(h) % WELCOME_SLOGANS.length]
}

function Avatar({ role }: { role: 'user' | 'agent' }): ReactNode {
  return (
    <div className="chat-avatar chat-avatar--logo">
      <img src={role === 'user' ? '/user_logo.png' : '/assistant_logo.png'} alt={role === 'user' ? '用户' : '智能体'} />
    </div>
  )
}

/** 工具卡分派：kb_search（结构化摘要 + 证据锚定）/ image_understand（原图 + 描述）替代
    平铺 JSON 观测；通用工具卡透传 onOpenFile（diff 结果的文件总览行可跳工作区） */
function toolCard(key: string, entry: ToolCallEntry, onOpenFile?: (path: string) => void): ReactNode {
  if (isKbSearchTool(entry.name)) return <KbSearchToolCard key={key} entry={entry} />
  if (isImageUnderstandTool(entry.name)) return <ImageUnderstandToolCard key={key} entry={entry} />
  return <ToolCallCard key={key} entry={entry} onOpenFile={onOpenFile} />
}

/** 消息流列表（memo：props 全部由 ChatPage 稳定供给，父组件因输入框拖拽等
    重渲染时整棵消息树跳过；store 订阅在组件内部，流式增量不受影响） */
export const MessageList = memo(function MessageList({
  sessionId,
  onWithdraw,
  withdrawingId,
  readOnly,
  onOpenFile,
}: {
  sessionId: UUID
  /** 回撤回调；任务会话（kind=cron）不提供（后端 409，readOnly 守卫下入口不渲染） */
  onWithdraw?: (messageId: string) => void
  withdrawingId: string | null
  readOnly: boolean
  /** 文件变更卡片行点击 → 打开工作区并选中该文件（未开启 workspace 能力时不传，行不可点） */
  onOpenFile?: (path: string) => void
}): ReactNode {
  const messages = useChatStore((s) => s.messages)
  const toolCalls = useChatStore((s) => s.toolCalls)
  const fileChanges = useChatStore((s) => s.fileChanges)
  const status = useChatStore((s) => s.status)
  const parseStatus = useChatStore((s) => s.parseStatus)
  const streaming = status === 'streaming'
  // 阅读模式只切换投影：详细 = 平铺时间线；简洁 = 回合分组（数据恒在 store，可回溯）
  const concise = useChatDisplayStore((s) => s.mode) === 'concise'
  // 空会话标语（按会话稳定）：品牌徽章 + 一句 quip，不提示使用方式
  const slogan = useMemo(() => pickSlogan(sessionId), [sessionId])

  // 最近一条用户消息 id：流式生成中仅它可"停止并回撤"，其余历史回合禁用
  const lastUserMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].id
    }
    return null
  }, [messages])

  // 统一时间线（详细模式）：三源按 createdAt 归并排序
  const timeline = useMemo<TimelineItem[]>(
    () =>
      concise
        ? EMPTY_TIMELINE
        : [
            ...messages.map((m) => ({ kind: 'msg' as const, ts: m.createdAt, data: m })),
            ...toolCalls.map((t) => ({ kind: 'tool' as const, ts: t.createdAt, data: t })),
            // 单张本回合聚合卡：ts 取末条记录到达时间，随流式新增记录自然贴近时间线底部
            ...(fileChanges.length
              ? [{ kind: 'files' as const, ts: fileChanges[fileChanges.length - 1].createdAt, data: fileChanges }]
              : []),
          ].sort((a, b) => a.ts - b.ts),
    [messages, toolCalls, fileChanges, concise],
  )

  // 回合分组（简洁模式）：末回合在进行中 / 待审批期间取景当前环节，其余整体折叠
  const turns = useMemo(
    () => (concise ? buildTurnGroups(messages, toolCalls) : EMPTY_TURNS),
    [concise, messages, toolCalls],
  )
  // 末回合的活动态：进行中 / 待审批（HITL 悬空 = 同回合未结束）期间取景当前环节
  const liveStatus = status === 'streaming' || status === 'interrupted' ? status : null
  const liveIndex = liveStatus ? turns.length - 1 : -1
  // 文件变更卡归属：末条记录所在回合（无匹配回合时独立挂在列表尾）
  const filesTurn = useMemo(() => {
    if (!fileChanges.length || !turns.length) return -1
    const ts = fileChanges[fileChanges.length - 1].createdAt
    for (let i = turns.length - 1; i >= 0; i--) {
      const start = turns[i].user?.createdAt
      if (start === undefined || start <= ts) return i
    }
    return -1
  }, [fileChanges, turns])

  // 终态过程条的展开态（sessionId 作用域：跨会话派生回空集，无需 effect 复位）
  const [expandState, setExpandState] = useState<{ sessionId: string; keys: ReadonlySet<string> }>({
    sessionId,
    keys: NO_KEYS,
  })
  const expandedKeys = expandState.sessionId === sessionId ? expandState.keys : NO_KEYS
  const toggleTurn = useCallback(
    (key: string) =>
      setExpandState((cur) => {
        const keys = new Set(cur.sessionId === sessionId ? cur.keys : NO_KEYS)
        if (keys.has(key)) keys.delete(key)
        else keys.add(key)
        return { sessionId, keys }
      }),
    [sessionId],
  )

  const bubbleProps = { sessionId, onWithdraw, withdrawingId, readOnly, streaming }
  /** 过程明细行：工具卡 / 思考块（live = 取景窗内的当前思考，正文直出）/ 中间回复气泡 */
  const stepRow = (step: ProcessStep, live: boolean): ReactNode =>
    step.kind === 'tool'
      ? toolCard(`t-${step.data.id}`, step.data, onOpenFile)
      : step.data.reasoning
        ? <ThinkingBlock key={step.data.id} msg={step.data} live={live} />
        : <MessageBubble key={step.data.id} {...bubbleProps} msg={step.data} isLastUser={false} />

  const turnRows = (turn: TurnGroup, index: number): ReactNode[] => {
    const live = index === liveIndex
    const rows: ReactNode[] = []
    if (turn.user) {
      rows.push(
        <MessageBubble key={turn.user.id} {...bubbleProps} msg={turn.user} isLastUser={turn.user.id === lastUserMsgId} />,
      )
    }
    // 过程条：进行中恒显（兼作生成指示）；终态仅在有过程明细时留作折叠摘要。
    // 例外：无过程的回复流出中（纯问答）退场，与普通聊天无异
    const activity = live && liveStatus ? resolveActivity(turn, liveStatus, parseStatus) : undefined
    const plainReply = activity?.state === 'replying' && !turn.steps.length
    if (!plainReply && (live || turn.steps.length)) {
      rows.push(
        <TurnProcess
          key={`process:${turn.key}`}
          turnKey={turn.key}
          activity={activity}
          summary={turn.summary}
          expanded={expandedKeys.has(turn.key)}
          onToggle={toggleTurn}
        />,
      )
    }
    // 取景窗（进行中：引文 + 当前环节）/ 展开明细（终态：完整过程）
    const shown = live ? liveRows(turn, liveStatus === 'interrupted') : expandedKeys.has(turn.key) ? turn.steps : []
    for (const step of shown) rows.push(stepRow(step, live))
    for (const card of turn.deliverables) rows.push(toolCard(`t-${card.id}`, card, onOpenFile))
    if (turn.answer) {
      rows.push(<MessageBubble key={turn.answer.id} {...bubbleProps} msg={turn.answer} isLastUser={false} />)
    }
    if (filesTurn === index) {
      rows.push(<FileChangesCard key="file-changes-card" records={fileChanges} onOpenFile={onOpenFile} />)
    }
    if (turn.interrupted) rows.push(<InterruptedNotice key={`interrupted:${turn.key}`} />)
    return rows
  }

  const hasContent = concise ? turns.length > 0 : timeline.length > 0

  return (
    <Flex vertical gap={14} style={{ padding: '0 0 10px', height: '100%' }}>
      {!hasContent ? (
        <div className="chat-welcome">
          <div className="chat-welcome__emblem">
            <img src="/logo-transparent.png" alt="goduck" />
          </div>
          <p className="chat-welcome__title">{slogan}</p>
        </div>
      ) : null}
      {concise
        ? turns.map((turn, i) => turnRows(turn, i))
        : timeline.map((item) => {
            if (item.kind === 'tool') return toolCard(`t-${item.data.id}`, item.data, onOpenFile)
            if (item.kind === 'files') {
              return <FileChangesCard key="file-changes-card" records={item.data} onOpenFile={onOpenFile} />
            }
            // 手动中断提示条目：渲染为回合末尾的提示行（气泡/工具卡下方），不走 Markdown
            if (item.data.interrupted) return <InterruptedNotice key={item.data.id} />
            if (item.data.reasoning) return <ThinkingBlock key={item.data.id} msg={item.data} />
            return (
              <MessageBubble
                key={item.data.id}
                {...bubbleProps}
                msg={item.data}
                isLastUser={item.data.id === lastUserMsgId}
              />
            )
          })}
      {/* 生成指示：简洁模式由末回合过程条承担（思考中 / 附件解析进度） */}
      {streaming && (!concise || !turns.length) ? (
        <TypingIndicator label={parseStatus ?? undefined} />
      ) : null}
      {concise && filesTurn < 0 && fileChanges.length ? (
        <FileChangesCard key="file-changes-card" records={fileChanges} onOpenFile={onOpenFile} />
      ) : null}
    </Flex>
  )
})

/** 消息气泡（memo：msg 引用仅在该条消息更新时变化；sessionId/onWithdraw 等
    由 ChatPage 稳定供给——流式批渲染时历史气泡整体跳过） */
const MessageBubble = memo(function MessageBubble({
  msg,
  sessionId,
  onWithdraw,
  withdrawingId,
  readOnly,
  streaming,
  isLastUser,
}: {
  msg: ChatMessage
  sessionId: UUID
  onWithdraw?: (messageId: string) => void
  withdrawingId: string | null
  readOnly: boolean
  streaming: boolean
  isLastUser: boolean
}): ReactNode {
  const isUser = msg.role === 'user'
  const { label, color } = agentMeta(msg.agentPath)
  const hasAttachments = isUser && !!msg.attachments?.length
  const hasKbs = isUser && !!msg.kbs?.length
  const withdrawing = withdrawingId === msg.id
  // 归档只读会话不可回撤；流式中仅最近一条用户消息可"停止并回撤"，其余禁用
  const canWithdraw = !readOnly && isUser && (streaming ? isLastUser : true)
  return (
    <Flex justify={isUser ? 'flex-end' : 'flex-start'} align="flex-start" gap={10} className="msg-in">
      {!isUser ? <Avatar role="agent" /> : null}
      {/* msg-turn：气泡 + 悬浮才出现的下方操作条（回撤不放进气泡内）。
          用户回合挂 data-turn-anchor：TurnRail 点击跳转锚点（undefined 时 React 省略属性） */}
      <div
        className={`msg-turn ${isUser ? 'msg-turn--user' : 'msg-turn--agent'}`}
        data-turn-anchor={isUser ? msg.id : undefined}
      >
        <div
          className={`chat-bubble ${isUser ? 'chat-bubble--user' : 'chat-bubble--agent'}`}
          style={{ '--bubble-color': isUser ? 'var(--color-primary)' : color } as CSSProperties}
        >
          {!isUser ? (
            <div style={{ marginBottom: 4 }}>
              <Tag style={{ color, borderColor: color, background: 'transparent' }}>{label}</Tag>
            </div>
          ) : null}
          {hasKbs ? <KbBadges kbs={msg.kbs!} /> : null}
          {msg.streaming ? (
            // 流式接收中：remend 补全半截语法 + 节流重解析（见 Markdown 组件），
            // 全程 Markdown 排版（代码/公式/表格边流边成型）。用户消息无 streaming
            // 标志，恒走下方 breaks 分支
            <Markdown streaming>{msg.content}</Markdown>
          ) : (
            // breaks：用户输入的换行原样呈现（GFM 默认合并单换行，非技术用户难懂
            // "行尾两空格"约定）；markdown 轻语法仍生效，配合气泡内驯化样式保美观。
            <Markdown breaks={isUser}>{msg.content}</Markdown>
          )}
          {hasAttachments ? (
            <MessageAttachments sessionId={sessionId} attachments={msg.attachments!} />
          ) : null}
        </div>
        {/* 回撤入口：气泡下方，hover 整个 turn 才浮现；字号小于正文，弱化视觉 */}
        {canWithdraw ? (
          <div className={`msg-turn__action ${withdrawing ? 'msg-turn__action--visible' : ''}`}>
            <Button
              size="small"
              type="text"
              disabled={!!withdrawingId}
              loading={withdrawing}
              icon={!withdrawing ? <Undo2 size={12} /> : undefined}
              onClick={() => onWithdraw?.(msg.id)}
            >
              {streaming && isLastUser ? '停止并回撤' : '回撤'}
            </Button>
          </div>
        ) : null}
      </div>
      {isUser ? <Avatar role="user" /> : null}
    </Flex>
  )
})

/** 用户气泡上的知识库徽标（只读 chip，复用 composer 的 kb-chip 样式；无关闭按钮——
    徽标是历史事实，不提供就地反选）。实时发送（本地快照）与历史回放（/history 回填
    的 {id,name}）同形状，渲染路径唯一 */
function KbBadges({ kbs }: { kbs: KbRef[] }): ReactNode {
  return (
    <Flex gap={6} wrap style={{ marginBottom: 6 }}>
      {kbs.map((kb) => (
        <div key={kb.id} className="kb-chip" title={`已启用知识库：${kb.name}`} style={{ padding: '3px 8px' }}>
          <BookOpen size={14} />
          <span className="kb-chip__name">{kb.name}</span>
        </div>
      ))}
    </Flex>
  )
}

/** 思考过程（可折叠，默认收起）—— thinking 事件落为独立消息条，紧邻其后是正式回复。
    流式中：shimmer 标签，展开态贴底跟随最新思考；结束：固化「思考 N 秒」
    （endedAt 落戳，仅 live 流式有值）并转 Markdown 渲染（思考模型常带列表/
    行内代码/公式）。展开态放宽幅宽（msg-card--thinking-open，长文阅读场景）。
    live（简洁模式取景窗内的当前思考）：无折叠头，正文直出 + 贴底跟随。
    （memo：仅正在流式增长的那条思考块会随合并批重渲染，历史思考块跳过） */
const ThinkingBlock = memo(function ThinkingBlock({
  msg,
  live = false,
}: {
  msg: ChatMessage
  live?: boolean
}): ReactNode {
  const { label, color } = agentMeta(msg.agentPath)
  const [open, setOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  // 贴底跟随：用户上滑翻看即停跟，拉回底部（距底 < 24px）恢复
  const onScroll = () => {
    const el = bodyRef.current
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
  }
  useEffect(() => {
    const el = bodyRef.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [msg.reasoning])
  const secs =
    !msg.streaming && msg.endedAt
      ? Math.max(1, Math.round((msg.endedAt - msg.createdAt) / 1000))
      : null
  if (live) {
    return (
      <Flex justify="flex-start" align="flex-start" gap={10} className="msg-in">
        <Avatar role="agent" />
        <div
          className="msg-card msg-card--thinking msg-card--thinking-live"
          style={{ '--card-family': color } as CSSProperties}
        >
          <div className="chat-thinking__scroll" ref={bodyRef} onScroll={onScroll}>
            <div className="chat-thinking__body">{msg.reasoning}</div>
          </div>
        </div>
      </Flex>
    )
  }
  return (
    <Flex justify="flex-start" align="flex-start" gap={10} className="msg-in">
      <Avatar role="agent" />
      {/* 家族色 = 所属代理角色色（归属语义）：思考过程与该代理气泡同色系，
          但以透明底 + 左条 + 次级正文与气泡区分 */}
      <div
        className={`msg-card msg-card--thinking ${open ? 'msg-card--thinking-open' : ''}`}
        style={{ '--card-family': color } as CSSProperties}
      >
        <Collapse
          size="small"
          ghost
          activeKey={open ? msg.id : []}
          onChange={(keys) => setOpen(Array.isArray(keys) ? keys.includes(msg.id) : keys === msg.id)}
          items={[
            {
              key: msg.id,
              label: (
                /* 思考流式进行中（msg.streaming）：仅文字做亮银色流光（.shimmer），
                   图标以透明度脉动配合——背景保持静止 */
                <Flex align="center" gap={6}>
                  <Brain size={13} style={{ color }} className={msg.streaming ? 'executing' : undefined} />
                  <span
                    className={msg.streaming ? 'shimmer' : undefined}
                    style={{ color: 'var(--color-text-secondary)', fontSize: 13 }}
                  >
                    {label} · {msg.streaming || !secs ? '思考过程' : `思考 ${secs} 秒`}
                  </span>
                </Flex>
              ),
              children: (
                <div className="chat-thinking__scroll" ref={bodyRef} onScroll={onScroll}>
                  {msg.streaming ? (
                    <div className="chat-thinking__body">{msg.reasoning}</div>
                  ) : (
                    <div className="chat-thinking__md">
                      <Markdown>{msg.reasoning ?? ''}</Markdown>
                    </div>
                  )}
                </div>
              ),
            },
          ]}
        />
      </div>
    </Flex>
  )
})

/** 流式生成中：三个波动点 + 可选进度文案（附件解析徽标，裸点呈现，不包气泡框/头像） */
const TypingIndicator = memo(function TypingIndicator({ label }: { label?: string }): ReactNode {
  return (
    <Flex justify="flex-start" align="flex-start" className="msg-in">
      <div className="typing-dots">
        <span className="typing-dot" />
        <span className="typing-dot" />
        <span className="typing-dot" />
        {label ? (
          <span style={{ marginLeft: 6, fontSize: 12, color: 'var(--color-text-tertiary)' }}>{label}</span>
        ) : null}
      </div>
    </Flex>
  )
})

/** 手动中断提示行：用户中止流式后落在本回合末尾（agent 输出气泡下方），
    弱化的虚线左条 + 三级色文字，表达"回合就此截断"而非系统错误 */
const InterruptedNotice = memo(function InterruptedNotice(): ReactNode {
  return (
    <div className="msg-in interrupted-notice">
      <OctagonX size={13} />
      <span>用户已手动中断</span>
    </div>
  )
})
