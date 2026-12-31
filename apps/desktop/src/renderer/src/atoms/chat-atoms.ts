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
  RunErrorInfo,
} from '@nioma/protocol'
import { applyEvent, createSessionChat, type SessionChatState } from '../lib/chat-reducer'
import { messageHeightCache } from '../lib/message-height-cache'
import { interactionSessionId } from '../lib/session-status'
import { pendingInteractionsAtom } from './interaction-atoms'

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
  /** 外部控制端自报的名字或缩写；缺省回退「外部」。 */
  sourceLabel?: string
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
  /**
   * 本轮中断的结构化错误（第二十一轮）：Provider 重复生成/输出截断/网络中断等。
   * 与正文分离展示；旧历史缺省时由 RUN_FAILED 文本兼容推导。
   */
  error?: RunErrorInfo
  /** 本轮为“继续任务”的恢复轮次：来源轮次与是否自动恢复。 */
  recovery?: { fromTurnId: string; auto?: boolean }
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
  // Map 顺序仅用于无访问记录时的排序；真正的 LRU 以 lastAccess 为准。
  next.delete(sessionId)
  next.set(sessionId, updater(current))
  store().set(sessionChatsAtom, next)
}

/* --- 会话缓存生命周期（第十四轮） --------------------------------------- */

/** 默认常驻会话数上限与近似内存预算（按消息/输出字符估算，避开精确序列化开销）。 */
export const SESSION_CHAT_CACHE_LIMIT = 8
export const SESSION_CHAT_CACHE_BUDGET = 12_000_000
/** 单个非活动会话的估算体量上限：超过时即使数量未超限也会被回收。 */
export const SESSION_CHAT_SESSION_BUDGET = 4_000_000

const lastAccess = new Map<string, number>()
const sessionEpoch = new Map<string, number>()

function bumpEpoch(sessionId: string): void {
  sessionEpoch.set(sessionId, (sessionEpoch.get(sessionId) ?? 0) + 1)
  // 上限保护：代数表只为拒绝迟到的异步写入，不需要永久保留所有历史会话。
  if (sessionEpoch.size > 512) {
    const oldest = sessionEpoch.keys().next().value
    if (oldest !== undefined) sessionEpoch.delete(oldest)
  }
}
export const sessionCacheStats = {
  evictions: 0,
  budgetEvictions: 0,
  skippedProtected: 0,
  trims: 0,
}

function nextTimestamp(): number {
  let ts = Date.now()
  const current = Math.max(0, ...lastAccess.values())
  if (ts <= current) ts = current + 1
  return ts
}

/** 标记会话被用户真正访问（打开/切到前台）；不是后台事件写入时间。 */
export function touchSessionChat(sessionId: string | null | undefined): void {
  if (!sessionId) return
  lastAccess.set(sessionId, nextTimestamp())
}

/** 当前会话缓存的代数：异步历史请求返回时用来拒绝过期写入。 */
export function sessionChatEpoch(sessionId: string): number {
  return sessionEpoch.get(sessionId) ?? 0
}

/**
 * 仅在会话缓存代数未变时更新：用于异步历史加载，避免已被淘汰/删除的会话
 * 因迟到的请求重新污染缓存。
 */
export function updateSessionChatIfCurrent(
  sessionId: string,
  epoch: number,
  updater: (state: SessionChatState) => SessionChatState,
): boolean {
  if (sessionChatEpoch(sessionId) !== epoch) return false
  updateSessionChat(sessionId, updater)
  return true
}

/** 估算一个会话缓存占用的字符体量（消息正文、思考、工具输出与改动 diff）。 */
export function estimateSessionChatWeight(state: SessionChatState): number {
  let weight = 0
  for (const message of state.messages) {
    weight += message.text.length + (message.thinking?.length ?? 0)
    if (message.steps) {
      for (const step of message.steps) weight += step.output?.length ?? 0
    }
    if (message.changes) {
      for (const change of message.changes) weight += change.diff?.length ?? 0
    }
  }
  for (const step of state.toolSteps) weight += step.output?.length ?? 0
  for (const change of state.changes) weight += change.diff?.length ?? 0
  for (const change of state.liveChanges) weight += change.diff?.length ?? 0
  return weight
}

function sessionIsProtected(
  sessionId: string,
  state: SessionChatState | undefined,
  activeSessionId: string | null,
  pendingSessionIds: Set<string>,
): boolean {
  if (sessionId === activeSessionId) return true
  if (pendingSessionIds.has(sessionId)) return true
  if (!state) return true
  if (!state.loaded) return true
  if (state.status === 'streaming' || state.status === 'running') return true
  if (state.compacting) return true
  // 进行中/等待中的工具或审批：状态可能短暂回落到 idle，但仍有未完成步骤。
  if (state.toolSteps.some((step) => step.status === 'running')) return true
  const last = state.messages[state.messages.length - 1]
  if (last?.status === 'streaming' || last?.status === 'running') return true
  return false
}

/**
 * 限制常驻会话聊天缓存（按真实访问时间的 LRU + 近似体量预算 + 单会话预算）。
 *
 * 保护规则：
 * - 活动会话永不被淘汰；
 * - 加载中、运行中/流式输出、等待审批/交互、正在压缩、仍有运行中工具的会话保留
 *   （因此允许暂时超出数量/预算上限，等任务结束后由下一次 trim 收敛）；
 * - 草稿在独立 atom/落盘里，淘汰聊天缓存不会丢草稿；重新打开时按需重新读日志。
 * - 超过单会话预算的非活动会话会被优先淘汰（数量未超限也可以回收）。
 * - 每次 trim 只在真正删除条目时写一次 atom，不因单条事件触发全量遍历/React 更新。
 */
export function trimSessionChatCache(
  activeSessionId: string | null,
  limit: number = SESSION_CHAT_CACHE_LIMIT,
  budget: number = SESSION_CHAT_CACHE_BUDGET,
): number {
  sessionCacheStats.trims += 1
  const prev = store().get(sessionChatsAtom)
  const pendingSessions = new Set<string>()
  for (const request of store().get(pendingInteractionsAtom)) {
    const sessionId = interactionSessionId(request)
    if (sessionId) pendingSessions.add(sessionId)
  }
  let totalWeight = 0
  const weights = new Map<string, number>()
  for (const [sessionId, state] of prev) {
    const weight = estimateSessionChatWeight(state)
    weights.set(sessionId, weight)
    totalWeight += weight
  }
  // 访问时间缺失时用 Map 插入顺序兜底（越靠前越旧）。
  const insertionIndex = new Map<string, number>()
  ;[...prev.keys()].forEach((id, index) => insertionIndex.set(id, index))
  const order = [...prev.keys()].sort((a, b) => {
    const ta = lastAccess.get(a) ?? 0
    const tb = lastAccess.get(b) ?? 0
    if (ta !== tb) return ta - tb
    return (insertionIndex.get(a) ?? 0) - (insertionIndex.get(b) ?? 0)
  })
  const toRemove = new Set<string>()
  let remaining = prev.size
  let remainingWeight = totalWeight
  const removable = (sessionId: string): boolean => {
    const state = prev.get(sessionId)
    if (sessionIsProtected(sessionId, state, activeSessionId, pendingSessions)) {
      sessionCacheStats.skippedProtected += 1
      return false
    }
    return true
  }
  // 1) 单个超大非活动会话：即使总量/数量未超限也回收。
  for (const sessionId of order) {
    if (!removable(sessionId)) continue
    const weight = weights.get(sessionId) ?? 0
    if (weight > SESSION_CHAT_SESSION_BUDGET) {
      toRemove.add(sessionId)
      remaining -= 1
      remainingWeight -= weight
      sessionCacheStats.budgetEvictions += 1
    }
  }
  // 2) 数量与总体量双重上限：按最久未访问优先淘汰。
  for (const sessionId of order) {
    if (toRemove.has(sessionId)) continue
    if (remaining <= limit && remainingWeight <= budget) break
    if (!removable(sessionId)) continue
    toRemove.add(sessionId)
    remaining -= 1
    remainingWeight -= weights.get(sessionId) ?? 0
    sessionCacheStats.budgetEvictions += 1
  }
  if (toRemove.size === 0) return 0
  const next = new Map(prev)
  for (const sessionId of toRemove) {
    next.delete(sessionId)
    lastAccess.delete(sessionId)
    bumpEpoch(sessionId)
    messageHeightCache.deleteSession(sessionId)
    sessionCacheStats.evictions += 1
  }
  store().set(sessionChatsAtom, next)
  return toRemove.size
}

/** 诊断快照（基准/长测用）：只含计数与体量，不含任何消息文本。 */
export function sessionChatCacheSnapshot(): {
  size: number
  totalWeight: number
  running: number
  streaming: number
  sessions: Array<{ id: string; weight: number; status: string; loaded: boolean }>
  stats: typeof sessionCacheStats
  heightCache: { sessions: number; heights: number }
} {
  const map = store().get(sessionChatsAtom)
  let totalWeight = 0
  let running = 0
  let streaming = 0
  const sessions: Array<{ id: string; weight: number; status: string; loaded: boolean }> = []
  for (const [id, state] of map) {
    const weight = estimateSessionChatWeight(state)
    totalWeight += weight
    if (state.status === 'running') running += 1
    if (state.status === 'streaming') streaming += 1
    sessions.push({ id, weight, status: state.status, loaded: state.loaded })
  }
  return {
    size: map.size,
    totalWeight,
    running,
    streaming,
    sessions,
    stats: { ...sessionCacheStats },
    heightCache: messageHeightCache.size(),
  }
}

/**
 * 项目关闭/切换时释放不再需要的会话缓存：
 * 属于其他项目的已加载空闲会话被清掉；活动会话、运行中/等待交互会话、
 * 通用会话（projectId 为空）与当前项目会话保留（后者仍受 LRU 管理）。
 */
export function pruneSessionChatsOutsideProject(
  activeProjectId: string | null,
  projectOf: (sessionId: string) => string | null | undefined,
  activeSessionId: string | null = null,
): number {
  const prev = store().get(sessionChatsAtom)
  if (!activeProjectId) return 0
  const pendingSessions = new Set<string>()
  for (const request of store().get(pendingInteractionsAtom)) {
    const sessionId = interactionSessionId(request)
    if (sessionId) pendingSessions.add(sessionId)
  }
  const remove: string[] = []
  for (const [sessionId, state] of prev) {
    const projectId = projectOf(sessionId)
    if (!projectId || projectId === activeProjectId) continue
    if (sessionIsProtected(sessionId, state, activeSessionId, pendingSessions)) continue
    remove.push(sessionId)
  }
  if (remove.length === 0) return 0
  const next = new Map(prev)
  for (const sessionId of remove) {
    next.delete(sessionId)
    lastAccess.delete(sessionId)
    bumpEpoch(sessionId)
    messageHeightCache.deleteSession(sessionId)
  }
  store().set(sessionChatsAtom, next)
  return remove.length
}

/** Drop the cache when a session is deleted (index + log are already gone). */
export function evictSessionChat(sessionId: string): void {
  bumpEpoch(sessionId)
  lastAccess.delete(sessionId)
  messageHeightCache.deleteSession(sessionId)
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
