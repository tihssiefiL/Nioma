import { atom, getDefaultStore } from 'jotai'
import type {
  AttachmentInfo,
  PickedElementRef,
  SelectionQuote,
  ChangedFile,
  RuntimeEvent,
  ToolStep,
  TurnDeliverable,
  TurnOutcomeSummary,
  DelegationBatchSummary,
  TurnInteraction,
  Usage,
} from '@nioma/protocol'
import { applyEvent, createSessionChat, type SessionChatState } from '../lib/chat-reducer'

export type ChatStatus = 'idle' | 'running' | 'streaming' | 'done' | 'stopped' | 'failed' | 'interrupted'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  status?: ChatStatus
  /** Run id this message's turn belongs to; groups a user echo and its reply. */
  turnId?: string
  /**
   * 这一轮回答实际使用的模型 id。
   *
   * 会话中途可以换模型，所以模型挂在每条回答上而不是会话上：标题区只写一个
   * “当前模型”会与历史里其它轮次的回答对不上。缺省表示这轮没有记录（旧日志）。
   */
  modelId?: string
  /** 本轮由 `#专家` 触发的顾问建议；随轮次恢复，刷新后仍可见。 */
  advisor?: { expertName: string; advice: string }
  /** 用户消息的来源标记：缺省为用户本人；worker 表示由外部接管任务下发。 */
  source?: 'worker'
  /** Explicit attachments sent with this user turn; restored with history. */
  attachments?: AttachmentInfo[]
  /**
   * 这一轮用户点选的页面元素。
   *
   * 必须跟着消息走：只放在输入框的临时状态里，历史记录就只剩一句「这是啥」，
   * 用户自己回头看也不知道当时指的是哪个元素。
   */
  pickedElements?: PickedElementRef[]
  /** 用户从对话中划选并引用的原文；随消息保存，历史与重试都能看出引用了哪段。 */
  quotes?: SelectionQuote[]
  /** File changes produced by this assistant turn; restored with history. */
  changes?: ChangedFile[]
  /** 模型用 present 声明的交付物；与 changes 对账后展示，不在这里合并。 */
  deliverables?: TurnDeliverable[]
  /** Token/cache totals and context snapshot produced by this assistant turn. */
  usage?: Usage
  /**
   * Epoch ms this turn began; drives the live clock while streaming.
   *
   * 用户消息上表示发送时刻：乐观回显用发送当下的时间，历史与快照用轮次落盘的
   * startedAt，气泡据此标注「这条是我什么时候发的」。
   */
  startedAt?: number
  /** Runtime-measured duration; absent while streaming or for pre-timing turns. */
  durationMs?: number
  /** Live reasoning text; restored turns carry only `thinkingChars` until expanded. */
  thinking?: string
  /** Persisted reasoning length, shown in the collapsed header. */
  thinkingChars?: number
  /** True when the sidecar hit its size bound. */
  thinkingTruncated?: boolean
  /** True when the provider returned redacted reasoning and no text existed. */
  thinkingRedacted?: boolean
  /**
   * 思考分段点：把整轮的 thinking 串切成多段，与工具步骤交错显示。
   *
   * 运行时把多段思考拼成一条 canonical 全文，边界信息只在流式事件序里存在：
   * 每当工具步骤事件在思考之后到达，就记下当前 thinking 长度与已见步骤数。
   * 渲染层据此把「思考→工具→思考→工具」还原成交错布局；快照恢复、
   * canonical 不一致或历史轮次没有分段点，退回单个思考块。
   */
  thinkingBreaks?: ThinkingBreak[]
  /** Tool calls this turn made; restored with history so old turns stay inspectable. */
  steps?: ToolStep[]
  /** 本轮结构化完成证据（M6.5）；旧历史缺省，界面不据此宣称已验证。 */
  outcome?: TurnOutcomeSummary
  /** 本轮为父任务时的委派批次成本/交付汇总（第十一轮）。 */
  delegation?: DelegationBatchSummary
  /**
   * Approvals and questions settled during this turn, restored with history.
   * Kept on the message so "why was this rejected" is answerable without
   * opening an audit file.
   */
  interactions?: TurnInteraction[]
}

/** 思考分段点：thinking 串内偏移 + 该段思考出现在第几个工具步骤之前。 */
export interface ThinkingBreak {
  offset: number
  afterSteps: number
}

/**
 * Chat state is kept per session (not one global blob): switching sessions
 * renders the cached conversation instantly — no wipe-and-reload flash — and
 * subscriptions keep updating background sessions' caches so returning to a
 * mid-flight stream shows it exactly as it left off.
 */
export const sessionChatsAtom = atom<Map<string, SessionChatState>>(new Map())

function store() {
  return getDefaultStore()
}

export function getSessionChat(sessionId: string): SessionChatState | undefined {
  return store().get(sessionChatsAtom).get(sessionId)
}

export function updateSessionChat(
  sessionId: string,
  updater: (state: SessionChatState) => SessionChatState,
): void {
  const prev = store().get(sessionChatsAtom)
  const current = prev.get(sessionId) ?? createSessionChat()
  const next = new Map(prev)
  // 重建键位置：Map 尾部代表最近访问，供有界缓存按 LRU 淘汰。
  next.delete(sessionId)
  next.set(sessionId, updater(current))
  store().set(sessionChatsAtom, next)
}

/**
 * 限制常驻会话聊天缓存大小（LRU，有界）。
 *
 * 只淘汰已完成加载且当前非活动/非运行中的旧会话；活动会话、加载中会话、
 * 仍在流式输出的后台会话一律保留。被淘汰的会话再次打开时会按需重新读日志。
 */
export function trimSessionChatCache(activeSessionId: string | null, limit = 8): number {
  const prev = store().get(sessionChatsAtom)
  if (prev.size <= limit) return 0
  const next = new Map(prev)
  let removed = 0
  for (const [sessionId, state] of prev) {
    if (next.size <= limit) break
    if (sessionId === activeSessionId) continue
    if (!state.loaded) continue
    if (state.status === 'streaming' || state.status === 'running') continue
    next.delete(sessionId)
    removed += 1
  }
  if (removed > 0) store().set(sessionChatsAtom, next)
  return removed
}

/** Drop the cache when a session is deleted (index + log are already gone). */
export function evictSessionChat(sessionId: string): void {
  const prev = store().get(sessionChatsAtom)
  if (!prev.has(sessionId)) return
  const next = new Map(prev)
  next.delete(sessionId)
  store().set(sessionChatsAtom, next)
}

/**
 * Route one runtime event into the cache of the session that owns it. Events
 * without a session attribution (defensive: malformed runtime payloads) are
 * dropped instead of leaking into whichever pane happens to be visible.
 */
export function pushRuntimeEvent(event: RuntimeEvent): void {
  if (!event.sessionId) return
  updateSessionChat(event.sessionId, (state) => applyEvent(state, event))
}

/**
 * 批量应用同一轮询批次的事件：按会话分组后每个会话只复制一次 Map 并只触发
 * 一次订阅通知；事件顺序按原顺序依次 apply，语义与逐条调用完全一致。
 */
export function pushRuntimeEvents(events: readonly RuntimeEvent[]): void {
  const batches = new Map<string, RuntimeEvent[]>()
  for (const event of events) {
    if (!event.sessionId) continue
    const list = batches.get(event.sessionId)
    if (list) list.push(event)
    else batches.set(event.sessionId, [event])
  }
  for (const [sessionId, list] of batches) {
    updateSessionChat(sessionId, (state) => {
      let next = state
      for (const event of list) next = applyEvent(next, event)
      return next
    })
  }
}
