/* 聊天会话状态（Zustand）—— 流式消息流不进 TanStack Query（增量不适合缓存）。
   状态机以 SSE 终止事件为唯一终态来源（DESIGN 准则 F3）。
   消息模型比后端 MessageOut 更丰富：支持流式 agent 消息、工具卡配对、HITL 待决。 */
import { create } from 'zustand'
import { SESSION_EXPIRED_EVENT } from '@/api/client'
import type {
  ChatStreamStatus,
  FileChangeRecord,
  InterruptPayload,
  KbRef,
  QueuedItem,
  QueueState,
  QueueView,
  TodoItem,
  UploadOut,
  UsagePayload,
  UsageTotals,
  VoiceState,
} from '@/types'

// —— 前端聊天视图模型（非后端契约，仅 UI 层）——
export interface ChatMessage {
  id: string
  role: 'user' | 'agent'
  agentPath: string // "root" | "root/researcher"
  content: string
  reasoning?: string // 思考过程（仅 agent 思考消息，可折叠展示）
  /** true=仍在 token 流式接收中（remend 补全半截语法 + 节流 Markdown 渲染，见 Markdown 组件） */
  streaming?: boolean
  /** true=该条为「用户已手动中断」提示条目（content 恒空，渲染为气泡下方提示行，
      不走 Markdown；仅存在于 live 会话，历史回放不重建——刷新后自然消失） */
  interrupted?: boolean
  /** 用户消息附带的附件（发送时快照；历史回放由 /history 的 attachments 回填，
      与实时渲染同构——见 useStreamChat/handleWithdraw 的双向数据流） */
  attachments?: UploadOut[]
  /** 用户消息启用的知识库（发送时快照 {id,name}；历史回放由 /history 的 kbs 回填） */
  kbs?: KbRef[]
  /** 排水回合锚点（仅历史回放的 human 消息，queued-send）：对应队列条目 id，
   *  loadHistory 据此登记幂等物化键（与 turn_start 事件同源对齐） */
  queueItemId?: string
  createdAt: number
  /** 流式终批落态时间戳（仅 live 流式消息有值；思考块用于「思考 N 秒」时长） */
  endedAt?: number
}

export interface ToolCallEntry {
  id: string // tool_call id（来自 tool_call 事件）
  name: string
  args: Record<string, unknown>
  caller?: string | null
  agentPath: string
  result?: string // tool_result 回填
  hasResult: boolean
  /** jev kb 门控观测标记（'unavailable'=判决不可用，结果未过滤照常透传）；
      来自 tool_result 事件 / 历史回放，仅 kb_search 卡片渲染徽标用 */
  jevKb?: 'unavailable'
  /** true=本回合被手动中止时仍在执行（结果永不再到达）；重发后后端重放
      超步补齐结果时由 setToolResult 复位。展示为「已中断」而非永挂「执行中」 */
  abandoned?: boolean
  createdAt: number
}

export interface PendingInterrupt {
  payload: InterruptPayload
  arrivedAt: number
}

/** file_change 事件落地的一条记录（追加到达时间，供 removeTurn 时间窗过滤与时间线排序）。
    存储层保持逐条追加（同一文件多回合多次操作各自独立、可精确回撤）；
    同路径合并累计（create 保留 / delete 终态）在渲染层 useMemo 完成。 */
export interface FileChangeEntry extends FileChangeRecord {
  createdAt: number
}

/** 上传中的附件占位（pending chip）。选择器/粘贴共用编排入口入队：
    file 保留原引用供失败重试；previewUrl 为图片本地即时缩略（objectURL，
    成功转正式 chip / 手动移除时 revoke）。kindHint 仅为展示位推断，真相仍后端判定。 */
export interface PendingAttachment {
  localId: string
  file: File
  filename: string
  size: number
  kindHint: 'image' | 'file'
  previewUrl?: string
  status: 'uploading' | 'error'
}

export interface ChatState {
  // —— 数据 ——
  /** store 当前绑定的会话（loadHistory 绑定；同会话往返切页时据此保留 live 状态） */
  sessionId: string | null
  messages: ChatMessage[]
  toolCalls: ToolCallEntry[]
  status: ChatStreamStatus
  /** 当前 streaming 的来源：'sse'=手打（POST /messages|/resume），'voice'=语音 WS 隧道。
      中止/先停后撤需按来源路由——SSE abort fetch，语音发 WS cancel 帧（否则后端
      astream 照跑、withdraw 闸不放行，即语音回合无法中止/回撤的冲突根因）。
      仅 status==='streaming' 时有意义。 */
  streamSource: 'sse' | 'voice' | null
  pendingInterrupt: PendingInterrupt | null
  attachments: UploadOut[] // 待发附件，发消息后清空
  pendingAttachments: PendingAttachment[] // 上传中/失败占位：成功转 attachments，失败留驻供重试
  selectedKbs: KbRef[] // 本次启用的知识库（{id,name} 最小形状），发消息后清空
  streamError: string | null
  /** 各代理的任务规划清单（todos 事件整表写入，agent_path 键控）。
      回合作用域：pushUser 新回合清空、cancel 中止拆除——清单是对"当前请求"的
      执行进度，跨回合悬挂会导致旧任务清单累计不清；HITL resume 属同回合继续，
      保留（后端 graph state 中的 todos 仍跨回合持久，与前端展示生命周期解耦） */
  todosByAgent: Record<string, TodoItem[]>
  /** 附件预消费进度提示（status 事件；null=无）。首个 token / 终态事件清除 */
  parseStatus: string | null
  /** 本回合的工作区文件变更（file_change 事件追加；pushUser 新回合清空，回撤随时间窗移除） */
  fileChanges: FileChangeEntry[]
  /** 会话级 token 用量累计（usage 事件逐条累加；基线由 ChatPage 从 session 查询灌入，
      流结束后终态失效重拉以服务端真值校正）。会话作用域：reset 清零，不随回合清空 */
  usageTotals: UsageTotals
  /** usage 去重：已计入累计的 AI 消息 id（一次 LLM 调用一个 id）。观察流回放 /
      断连重挂会把同一 run 的 usage 事件再推一遍，凭此去重不重复累计；跨会话
      进入时随 loadHistory 重建，同会话历史重灌保留 */
  usageCountedIds: Set<string>
  // 发送框草稿：上提到 store，使回撤可回填原文（受控于 store，非组件局部 state）
  draft: string
  /** 当前选中的智能体（会话-智能体解耦 §4.4）：纯 UI 态，永不落库——send 时
   *  作为请求参数下发，后端在发送成功后才写 last_agent_id。会话作用域：跨会话
   *  reset 清空、由 ChatPage 从 session.last_agent_id 初始化；同会话刷新后同样
   *  回落 last_agent_id（HITL 悬空期由 ChatPage 门禁锁定）。 */
  selectedAgentId: string | null
  /** 观察流重挂水位：最近收到的 SSE id（"{run_token}.{seq}"）。跨会话进入时清空
   *  （重挂即全量回放）；同会话历史重灌保留——水位指向的已完结 run 重挂时后端
   *  增量判定直接收流，不整回合重推（后端 observe_stream 的终态回放门禁配合）。
   *  resync 重建后由 resetWatermark 显式清空。 */
  lastEventId: string | null
  // —— 语音输入（麦克风小状态机，与 status 正交联动）——
  /** 'idle'=可按压；'recording'=长按采麦中；'transcribing'=松开等终稿 */
  voiceState: VoiceState
  /** stt_chunk 实时中间稿（录音期间流式渲染；stt_output 固化后清空） */
  interimTranscript: string

  // —— 会话排队发送（queued-send §6）——
  /** 待发队列条目（pending/sending/failed/canceled；sent 审计行不进前端） */
  queueItems: QueuedItem[]
  /** 队列整体态：idle=无待发 | active=自动排水中 | paused=挂起（带原因） */
  queueState: QueueState
  queuePausedReason: string | null
  /** 已物化为时间线用户气泡的队列条目 id（幂等键：turn_start 事件与 /history
   *  回显的 queue_item_id 双源合一；sending 行存活整轮 run，回查重同步不重复物化） */
  materializedQueueIds: Set<string>

  // —— 动作 ——
  pushUser: (content: string, attachments?: UploadOut[], kbs?: KbRef[]) => void
  /** 追加原子 agent 消息（agent_message 事件）。携带 id 时按消息 id 去重：
   *  HITL resume 后 after_model 节点会重返回已提交的同一条 AI 消息（后端
   *  streamed_ids 按 run 生命周期隔离，跨 run 无法识别"已流式"），观察流
   *  全量重放亦会重发——token 流式（`${id}#c`）与历史回放（`id`）形态任一
   *  已存在即跳过，杜绝重复气泡（契约见 types/stream.ts AgentMessagePayload.id） */
  pushAgent: (agentPath: string, content: string, id?: string | null) => void
  /** 追加原子思考消息（thinking 事件）。同 pushAgent 的 id 去重（`${id}#r` 形态，
   *  与 appendToken / historyReplay 的 id 约定一致，跨刷新稳定） */
  pushReasoning: (agentPath: string, reasoning: string, id?: string | null) => void
  /** 追加一个 token 增量：按 (tokenId, reasoning) 聚合到既有流式消息或新建一条 */
  appendToken: (agentPath: string, tokenId: string, delta: string, reasoning: boolean) => void
  /** 结束流式：把所有 streaming 消息固化为可 Markdown 渲染 */
  finalizeStreaming: () => void
  /** 手动中止收尾：在本回合时间线末尾落一条「用户已手动中断」提示条目。
      空回合（尚无任何 agent 输出/工具卡）不加，避免提示行孤悬在用户消息之后 */
  markTurnInterrupted: () => void
  upsertToolCall: (tc: Omit<ToolCallEntry, 'hasResult' | 'createdAt'>) => void
  setToolResult: (toolCallId: string, result: string, jevKb?: 'unavailable') => void
  setStatus: (s: ChatStreamStatus) => void
  setStreamSource: (src: 'sse' | 'voice' | null) => void
  setInterrupt: (payload: InterruptPayload) => void
  clearInterrupt: () => void
  setStreamError: (msg: string | null) => void
  /** todos 事件落地：整表替换该 agent 的清单（后端已按变更去重） */
  setTodos: (agentPath: string, todos: TodoItem[]) => void
  /** status 事件落地：附件解析进度提示（null=清除；首个 token 自然顶替） */
  setParseStatus: (msg: string | null) => void
  /** 清空任务清单浮窗（新回合开始 / 手动中止时调用，防止旧清单跨回合悬挂累计） */
  clearTodos: () => void
  /** file_change 事件落地：同批记录统一时间戳追加（合并展示在渲染层完成） */
  applyFileChange: (records: FileChangeRecord[]) => void
  /** 文件变更镜像整表灌入（loadHistory 后按锚回放，覆盖清空态；会话绑定守卫） */
  hydrateFileChanges: (sessionId: string, entries: FileChangeEntry[]) => void
  /** usage 事件落地：一次 LLM 调用的用量累加进会话累计（五键全加，负值不可能出现）。
      带 id 的事件按消息去重（回放/重挂不重复计入）；无 id 消息与后端同语义——不去重 */
  applyUsageIncrement: (p: UsagePayload) => void
  /** 灌入服务端累计基线（进入会话 / 终态失效重拉后；整表替换非合并） */
  setUsageTotals: (t: UsageTotals) => void
  /** 重置观察流水位（resync 服务端真值重建后调用：旧水位必然落后，重挂走全量回放） */
  resetWatermark: () => void
  addAttachment: (u: UploadOut) => void
  removeAttachment: (uploadId: string) => void
  clearAttachments: () => void
  setAttachments: (list: UploadOut[]) => void
  /** pending 入队（编排层调用；入队即渲染占位 chip） */
  addPending: (p: PendingAttachment) => void
  /** 单文件上传成功：pending → 正式 chip（addAttachment + 移除占位 + revoke） */
  resolvePending: (localId: string, upload: UploadOut) => void
  /** 单文件上传失败：占位留驻转错误态（previewUrl 继续展示，供点击重试） */
  failPending: (localId: string) => void
  /** 重试入口：错误态占位回到 uploading */
  setPendingUploading: (localId: string) => void
  /** 手动移除占位（在途请求返回后按 localId 匹配，无匹配即静默丢弃） */
  removePending: (localId: string) => void
  clearPending: () => void
  addKb: (kb: KbRef) => void
  removeKb: (kbId: string) => void
  clearKbs: () => void
  setKbs: (list: KbRef[]) => void
  setDraft: (v: string) => void
  /** 切换选中智能体（ChatPage composer 选择器调用；门禁期由 UI 禁用） */
  setSelectedAgentId: (id: string | null) => void
  /** 观察流水位记录（dispatchStreamEvent 逐事件调用；loadHistory/reset 清空） */
  setLastEventId: (id: string) => void
  /** 语音状态机流转（idle→recording→transcribing→idle） */
  setVoiceState: (s: VoiceState) => void
  /** stt_chunk 中间稿整段替换（后端每 Turn 全量下发，非增量） */
  setInterimTranscript: (v: string) => void
  // —— 会话排队发送（queued-send §6）——
  /** 服务端队列真值整表替换（终态回查 / 进会话初始化 / 队列操作后）；
   *  已物化条目不回条带 */
  syncQueue: (view: QueueView) => void
  /** 本地入队回显（202 响应；乐观消息已回滚，条目改挂队列条带） */
  enqueueLocal: (item: QueuedItem) => void
  /** 排水回合 turn_start 落地：条目物化为正式用户消息并移出条带（按 id 幂等，
   *  排水开跑的回合 SSE 流不携带用户消息事件，物化以首帧事件为唯一时点）。
   *  queueState 不动：服务端视图派生，sending 行在 run 终态前保持 active */
  materializeQueueItem: (item: QueuedItem) => void
  /** 移除单条队列条目（删除操作本地回显） */
  removeQueueItem: (id: string) => void
  /** 批量置 canceled（中止操作本地回显；服务端真值随后回查对齐） */
  markQueueCanceledLocal: () => void
  /** 乐观移除一个完整回合（用户消息 + 其后到下一用户消息前的全部 AI/工具消息）
      及同时间窗内的工具调用卡；真值以后端历史重拉兜底（准则 R9） */
  removeTurn: (messageId: string) => void
  /** 从后端 history 灌入（同时绑定会话标记；仅跨会话进入 / 显式失效时调用）。
      toolCalls 由 buildHistoryReplay 自同一份 history 重建（刷新后工具卡回显），
      缺省为空数组以兼容仅灌消息的调用方 */
  loadHistory: (sessionId: string, msgs: ChatMessage[], toolCalls?: ToolCallEntry[]) => void
  reset: () => void
}

const initialState = {
  sessionId: null as string | null,
  messages: [] as ChatMessage[],
  toolCalls: [] as ToolCallEntry[],
  status: 'idle' as ChatStreamStatus,
  streamSource: null as 'sse' | 'voice' | null,
  pendingInterrupt: null as PendingInterrupt | null,
  attachments: [] as UploadOut[],
  pendingAttachments: [] as PendingAttachment[],
  selectedKbs: [] as KbRef[],
  streamError: null as string | null,
  todosByAgent: {} as Record<string, TodoItem[]>,
  parseStatus: null as string | null,
  fileChanges: [] as FileChangeEntry[],
  usageTotals: {
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
  } as UsageTotals,
  usageCountedIds: new Set<string>() as Set<string>,
  draft: '',
  selectedAgentId: null as string | null,
  lastEventId: null as string | null,
  voiceState: 'idle' as VoiceState,
  interimTranscript: '',
  queueItems: [] as QueuedItem[],
  queueState: 'idle' as QueueState,
  queuePausedReason: null as string | null,
  materializedQueueIds: new Set<string>() as Set<string>,
}

let idSeq = 0
const genId = () => `m${Date.now()}-${idSeq++}`

/** 释放占位的 objectURL（本地即时缩略）。每个 pending 只会被移除一次，无重复 revoke 风险。 */
function revokePreview(p: PendingAttachment) {
  if (p.previewUrl) URL.revokeObjectURL(p.previewUrl)
}

export const useChatStore = create<ChatState>((set) => ({
  ...initialState,

  pushUser: (content, attachments, kbs) =>
    set((s) => ({
      messages: [
        ...s.messages,
        {
          id: genId(),
          role: 'user',
          agentPath: 'user',
          content,
          attachments,
          kbs,
          createdAt: Date.now(),
        },
      ],
      // 新回合开始：上一回合的文件变更徽标随之消失（树/卡片同源清空）；
      // 任务清单浮窗同款清空——上一回合（尤其被中断的）计划不再悬挂，
      // 待本回合任一代理再次 write_todos 时重新出现
      fileChanges: [],
      todosByAgent: {},
      parseStatus: null,
    })),

  pushAgent: (agentPath, content, id) =>
    set((s) => {
      // 同一 AI 消息已以 token 流式（`${id}#c`）或历史回放（`id`）形态存在：
      // 原子重发（HITL resume 重返回 / 观察流重放）直接丢弃，不产生重复气泡。
      // 落地 id 用消息真值（缺省回落本地生成），后续同 id 重发同样被此守卫拦截
      if (id && s.messages.some((m) => m.id === id || m.id === `${id}#c`)) return {}
      return {
        messages: [
          ...s.messages,
          {
            id: id ?? genId(),
            role: 'agent' as const,
            agentPath,
            content,
            createdAt: Date.now(),
          },
        ],
      }
    }),

  pushReasoning: (agentPath, reasoning, id) =>
    set((s) => {
      if (id && s.messages.some((m) => m.id === `${id}#r`)) return {}
      return {
        messages: [
          ...s.messages,
          {
            id: id ? `${id}#r` : genId(),
            role: 'agent' as const,
            agentPath,
            content: '',
            reasoning,
            createdAt: Date.now(),
          },
        ],
      }
    }),

  appendToken: (agentPath, tokenId, delta, reasoning) =>
    set((s) => {
      // content 与 reasoning 即便共享同一条 LLM 消息 id，也作为独立条目聚合
      const msgId = reasoning ? `${tokenId}#r` : `${tokenId}#c`
      const idx = s.messages.findIndex((m) => m.id === msgId)
      if (idx >= 0) {
        const next = [...s.messages]
        const m = next[idx]
        next[idx] = reasoning
          ? { ...m, reasoning: (m.reasoning ?? '') + delta }
          : { ...m, content: (m.content ?? '') + delta }
        return { messages: next }
      }
      // 新流式条目：先把上一条仍在流式的固化（落 endedAt，供思考块显示时长）
      const finalized = s.messages.map((m) => (m.streaming ? { ...m, streaming: false, endedAt: Date.now() } : m))
      const created: ChatMessage = reasoning
        ? { id: msgId, role: 'agent', agentPath, content: '', reasoning: delta, streaming: true, createdAt: Date.now() }
        : { id: msgId, role: 'agent', agentPath, content: delta, streaming: true, createdAt: Date.now() }
      return { messages: [...finalized, created] }
    }),

  /** 结束流式：把所有流式消息固化为终态（落 endedAt，思考块显示时长） */
  finalizeStreaming: () =>
    set((s) => ({
      messages: s.messages.some((m) => m.streaming)
        ? s.messages.map((m) => (m.streaming ? { ...m, streaming: false, endedAt: Date.now() } : m))
        : s.messages,
    })),

  markTurnInterrupted: () =>
    set((s) => {
      // 定位最近一条用户消息：中断提示属于"该回合的收尾"，须落在本回合全部输出之后
      let lastUser = -1
      for (let i = s.messages.length - 1; i >= 0; i--) {
        if (s.messages[i].role === 'user') {
          lastUser = i
          break
        }
      }
      if (lastUser < 0) return {}
      const turnStart = s.messages[lastUser].createdAt
      const turnTools = s.toolCalls.filter((t) => t.createdAt >= turnStart)
      const hasOutput =
        s.messages.slice(lastUser + 1).some((m) => m.role === 'agent' && (m.content !== '' || !!m.reasoning)) ||
        turnTools.length > 0
      if (!hasOutput) return {}
      // 幂等守卫：本回合已有中断提示条则不再叠加（本地中止落态与 canceled
      // 终态事件可能先后到达——取消端点广播与本页本地兜底并行）
      if (s.messages.slice(lastUser + 1).some((m) => m.role === 'agent' && m.interrupted)) {
        return {}
      }
      return {
        messages: [
          ...s.messages,
          { id: genId(), role: 'agent', agentPath: 'root', content: '', interrupted: true, createdAt: Date.now() },
        ],
        // 在途工具卡标记已中断：流已关闭，结果永不再到达，「执行中」不应永挂；
        // 若重发后后端重放超步补齐结果，setToolResult 会清掉该标记
        toolCalls: s.toolCalls.map((t) =>
          !t.hasResult && t.createdAt >= turnStart ? { ...t, abandoned: true } : t,
        ),
      }
    }),

  upsertToolCall: (tc) =>
    set((s) => {
      const idx = s.toolCalls.findIndex((t) => t.id === tc.id)
      if (idx >= 0) {
        // 同 id 重发（中止打断在超步提交前，重发后后端重放该超步）：保持卡片
        // 原有时序位置与结果状态，仅刷新调用元数据——若用 Date.now() 覆盖
        // createdAt，旧回合的工具卡会"传送"到新 query 之下（时序错乱的根因）
        const next = [...s.toolCalls]
        next[idx] = {
          ...next[idx],
          name: tc.name,
          args: tc.args,
          caller: tc.caller,
          agentPath: tc.agentPath,
        }
        return { toolCalls: next }
      }
      const entry: ToolCallEntry = { ...tc, hasResult: false, createdAt: Date.now() }
      return { toolCalls: [...s.toolCalls, entry] }
    }),

  setToolResult: (toolCallId, result, jevKb) =>
    set((s) => ({
      // jevKb 缺省显式清除（重发重放场景旧标记不得残留）
      toolCalls: s.toolCalls.map((t) =>
        t.id === toolCallId
          ? { ...t, result, hasResult: true, abandoned: false, jevKb: jevKb ?? undefined }
          : t,
      ),
    })),

  setStatus: (status) => set({ status }),

  setStreamSource: (streamSource) => set({ streamSource }),

  setInterrupt: (payload) =>
    set({ pendingInterrupt: { payload, arrivedAt: Date.now() }, status: 'interrupted' }),

  clearInterrupt: () => set({ pendingInterrupt: null }),

  setStreamError: (msg) => set({ streamError: msg, status: msg ? 'error' : 'idle' }),

  setTodos: (agentPath, todos) => set((s) => ({ todosByAgent: { ...s.todosByAgent, [agentPath]: todos } })),

  setParseStatus: (parseStatus) => set({ parseStatus }),

  clearTodos: () => set({ todosByAgent: {} }),

  applyFileChange: (records) =>
    set((s) =>
      records.length
        ? { fileChanges: [...s.fileChanges, ...records.map((r) => ({ ...r, createdAt: Date.now() }))] }
        : {},
    ),

  hydrateFileChanges: (sessionId, entries) =>
    set((s) => (s.sessionId === sessionId ? { fileChanges: entries } : {})),

  applyUsageIncrement: (p) =>
    set((s) => {
      // 回放/重挂的同一 usage 事件不重复累计（payload.id = AI 消息 id，
      // 一次 LLM 调用一个；与后端 usage_counted 的 id 键同源）
      let countedIds = s.usageCountedIds
      if (p.id) {
        if (countedIds.has(p.id)) return {}
        countedIds = new Set(countedIds)
        countedIds.add(p.id)
      }
      return {
        usageCountedIds: countedIds,
        usageTotals: {
          input_tokens: s.usageTotals.input_tokens + (p.input_tokens || 0),
          cached_tokens: s.usageTotals.cached_tokens + (p.cached_tokens || 0),
          output_tokens: s.usageTotals.output_tokens + (p.output_tokens || 0),
          reasoning_tokens: s.usageTotals.reasoning_tokens + (p.reasoning_tokens || 0),
          total_tokens: s.usageTotals.total_tokens + (p.total_tokens || 0),
        },
      }
    }),

  setUsageTotals: (t) =>
    set({
      usageTotals: {
        input_tokens: t.input_tokens || 0,
        cached_tokens: t.cached_tokens || 0,
        output_tokens: t.output_tokens || 0,
        reasoning_tokens: t.reasoning_tokens || 0,
        total_tokens: t.total_tokens || 0,
      },
    }),

  resetWatermark: () => set({ lastEventId: null }),

  addAttachment: (u) => set((s) => ({ attachments: [...s.attachments, u] })),

  removeAttachment: (uploadId) =>
    set((s) => ({ attachments: s.attachments.filter((a) => a.upload_id !== uploadId) })),

  clearAttachments: () => set({ attachments: [] }),

  setAttachments: (list) => set({ attachments: list }),

  addPending: (p) => set((s) => ({ pendingAttachments: [...s.pendingAttachments, p] })),

  resolvePending: (localId, upload) =>
    set((s) => {
      const p = s.pendingAttachments.find((x) => x.localId === localId)
      if (!p) return {}
      revokePreview(p)
      return {
        attachments: [...s.attachments, upload],
        pendingAttachments: s.pendingAttachments.filter((x) => x.localId !== localId),
      }
    }),

  failPending: (localId) =>
    set((s) => ({
      pendingAttachments: s.pendingAttachments.map((x) =>
        x.localId === localId ? { ...x, status: 'error' as const } : x,
      ),
    })),

  setPendingUploading: (localId) =>
    set((s) => ({
      pendingAttachments: s.pendingAttachments.map((x) =>
        x.localId === localId ? { ...x, status: 'uploading' as const } : x,
      ),
    })),

  removePending: (localId) =>
    set((s) => {
      const p = s.pendingAttachments.find((x) => x.localId === localId)
      if (!p) return {}
      revokePreview(p)
      return { pendingAttachments: s.pendingAttachments.filter((x) => x.localId !== localId) }
    }),

  clearPending: () =>
    set((s) => {
      s.pendingAttachments.forEach(revokePreview)
      return { pendingAttachments: [] }
    }),

  addKb: (kb) => set((s) => (s.selectedKbs.some((k) => k.id === kb.id) ? {} : { selectedKbs: [...s.selectedKbs, kb] })),

  removeKb: (kbId) => set((s) => ({ selectedKbs: s.selectedKbs.filter((k) => k.id !== kbId) })),

  clearKbs: () => set({ selectedKbs: [] }),

  setKbs: (list) => set({ selectedKbs: list }),

  setDraft: (v) => set({ draft: v }),

  setSelectedAgentId: (id) => set({ selectedAgentId: id }),

  setLastEventId: (id) => set({ lastEventId: id }),

  setVoiceState: (voiceState) => set({ voiceState }),

  setInterimTranscript: (interimTranscript) => set({ interimTranscript }),

  // —— 会话排队发送（queued-send §6）——
  syncQueue: (view) =>
    set((s) => ({
      // 已物化条目不回条带（sending 行在 run 终态前持续存在于服务端视图）
      queueItems: view.items.filter((q) => !s.materializedQueueIds.has(q.id)),
      queueState: view.state,
      queuePausedReason: view.paused_reason ?? null,
    })),

  enqueueLocal: (item) =>
    set((s) => ({
      queueItems: [...s.queueItems, item],
      queueState: s.queueState === 'paused' ? 'paused' : 'active',
    })),

  materializeQueueItem: (item) =>
    set((s) => {
      if (s.materializedQueueIds.has(item.id)) return {}
      return {
        messages: [
          ...s.messages,
          {
            id: genId(),
            role: 'user' as const,
            agentPath: 'user',
            content: item.content,
            attachments: item.attachments.length ? item.attachments : undefined,
            kbs: item.kbs.length ? item.kbs : undefined,
            queueItemId: item.id,
            createdAt: Date.now(),
          },
        ],
        materializedQueueIds: new Set(s.materializedQueueIds).add(item.id),
        queueItems: s.queueItems.filter((q) => q.id !== item.id),
      }
    }),

  removeQueueItem: (id) =>
    set((s) => {
      const rest = s.queueItems.filter((q) => q.id !== id)
      return {
        queueItems: rest,
        queueState: rest.some((q) => q.status === 'pending' || q.status === 'sending')
          ? s.queueState
          : 'idle',
      }
    }),

  markQueueCanceledLocal: () =>
    set((s) => ({
      queueItems: s.queueItems.map((q) =>
        q.status === 'pending' ? { ...q, status: 'canceled' as const } : q,
      ),
      queueState: 'idle',
    })),

  removeTurn: (messageId) =>
    set((s) => {
      const idx = s.messages.findIndex((m) => m.id === messageId)
      if (idx < 0) return {}
      // 连续块 [idx, 下一用户消息)：整段删除，保证 tool_call 配对完整
      let end = idx + 1
      while (end < s.messages.length && s.messages[end].role !== 'user') end++
      const turnStart = s.messages[idx].createdAt
      const turnEnd =
        end < s.messages.length ? s.messages[end].createdAt : Number.MAX_SAFE_INTEGER
      return {
        messages: [...s.messages.slice(0, idx), ...s.messages.slice(end)],
        // 同时间窗内的工具调用卡一并移除（timeline 合并视图两处需同步）
        toolCalls: s.toolCalls.filter((t) => t.createdAt < turnStart || t.createdAt >= turnEnd),
        // 文件变更记录同窗移除：回撤回合时徽标卡片与树徽标随之消失
        fileChanges: s.fileChanges.filter((c) => c.createdAt < turnStart || c.createdAt >= turnEnd),
      }
    }),

  loadHistory: (sessionId, msgs, toolCalls = []) => {
    // 历史快照携带的排水锚点即"已物化"（与 turn_start 同键）：冷进入后观察流
    // 重放排水回合首帧不再重复物化；withdraw 重灌可能缺锚点，幂等键由同会话
    // 保留并集兜底（多记至多让条带少显示一行 sending，不会重复气泡）
    const historyQueueIds = new Set(
      msgs.filter((m) => m.role === 'user' && m.queueItemId).map((m) => m.queueItemId as string),
    )
    return set((s) => {
      // 跨会话进入：占位不可能属于新会话，直接释放并清空
      s.pendingAttachments.forEach(revokePreview)
      if (s.sessionId === sessionId) {
        for (const id of s.materializedQueueIds) historyQueueIds.add(id)
      }
      return {
        sessionId,
        messages: msgs,
        toolCalls,
        // 历史快照是数据刷新，不是状态机复位：live/恢复写入的待审批绝不能被冲掉
        // （进入会话时 /interrupt 恢复查询先返回、/history 后到的竞态曾把审批卡
        // 瞬间清空——"卡片闪现即消失"的根因）。回撤/审批前会显式 clearInterrupt。
        pendingInterrupt: s.pendingInterrupt,
        status: s.status === 'interrupted' ? 'interrupted' : 'idle',
        streamSource: null,
        streamError: null,
        todosByAgent: {},
        parseStatus: null,
        fileChanges: [],
        pendingAttachments: [],
        // 同会话重灌保留水位与 usage 去重集：水位让已完结 run 的重挂走后端
        // 增量判定（直接收流，不整回合重推）；去重集防回放的 usage 二次计入。
        // 跨会话进入则整体作废重建（旧水位/旧 id 属于上一会话）。
        lastEventId: s.sessionId === sessionId ? s.lastEventId : null,
        usageCountedIds: s.sessionId === sessionId ? s.usageCountedIds : new Set<string>(),
        // 队列同理：跨会话作废（真值由 ChatPage 进会话拉取重建），同会话保留
        queueItems: s.sessionId === sessionId ? s.queueItems : [],
        queueState: s.sessionId === sessionId ? s.queueState : 'idle',
        queuePausedReason: s.sessionId === sessionId ? s.queuePausedReason : null,
        materializedQueueIds: historyQueueIds,
      }
    })
  },

  reset: () =>
    set((s) => {
      s.pendingAttachments.forEach(revokePreview)
      return { ...initialState }
    }),
}))

// —— 会话失效草稿暂存 ——
/* 401 整页跳登录会清空内存态：跳转前把未发草稿连同会话 id 暂存 sessionStorage，
   重新登录回到同一会话时回填。仅同一会话消费（读取即清除）；进入其他会话
   不动用，草稿留待回到原会话时恢复。 */
const DRAFT_STASH_KEY = 'goduck.draft-stash'

interface DraftStash {
  sessionId: string
  draft: string
}

function readDraftStash(): DraftStash | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_STASH_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { sessionId, draft } = parsed as Partial<DraftStash>
    return typeof sessionId === 'string' && typeof draft === 'string' ? { sessionId, draft } : null
  } catch {
    return null
  }
}

window.addEventListener(SESSION_EXPIRED_EVENT, () => {
  const { sessionId, draft } = useChatStore.getState()
  if (!sessionId || !draft.trim()) return
  try {
    sessionStorage.setItem(DRAFT_STASH_KEY, JSON.stringify({ sessionId, draft }))
  } catch {
    /* 存储不可用或超限：仅不恢复 */
  }
})

/** 回填会话失效前暂存的草稿（ChatPage 进入会话时调用）：仅同一会话生效 */
export function restoreStashedDraft(sessionId: string): void {
  const stashed = readDraftStash()
  if (!stashed || stashed.sessionId !== sessionId) return
  try {
    sessionStorage.removeItem(DRAFT_STASH_KEY)
  } catch {
    /* 清除失败：下次进入同会话重复回填同一草稿，无害 */
  }
  useChatStore.setState({ draft: stashed.draft })
}
