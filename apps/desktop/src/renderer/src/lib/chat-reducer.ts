import type {
  AttachmentInfo,
  ChangedFile,
  ContextUsage,
  PickedElementRef,
  RuntimeEvent,
  SelectionQuote,
  ToolStep,
  TurnRecord,
  Usage,
} from '@nioma/protocol'
import { deriveTurnError, parseLegacyRunFailedText } from '@nioma/protocol'
import type { ChatMessage, ChatStatus, ThinkingBreak } from '../atoms/chat-atoms'

/**
 * 一次成功压缩的前后规模。
 *
 * 压缩只改写提示里用的历史（Pi 的 append-only transcript 里原消息都还在），
 * 对话界面因此看上去毫无变化；这两个数字是用户唯一能确认「确实省了」的证据。
 */
export interface CompactionSummary {
  tokensBefore: number
  /** Pi 对压缩后规模的估算；它没给出时为空。 */
  tokensAfter: number | null
  contextWindow?: number
  /** 自动压缩（Pi 阈值/溢出窗口）而不是面板里的手动按钮。 */
  auto: boolean
  /** 压缩完成时刻（毫秒时间戳）。 */
  at: number
}

const numberFormatter = new Intl.NumberFormat('zh-CN')

/** 压缩结果文案：带上前后数字，否则「已压缩」这句话没有任何可验证的信息。 */
function compactionNotice(summary: CompactionSummary | undefined, auto: boolean): string {
  if (!summary) {
    return auto ? '已自动压缩上下文' : '上下文已压缩，原始历史仍保留在会话日志中'
  }
  const before = numberFormatter.format(summary.tokensBefore)
  if (summary.tokensAfter === null) {
    return auto ? `已自动压缩上下文（压缩前 ${before} tokens）` : `上下文已压缩：${before} tokens 起`
  }
  const after = numberFormatter.format(summary.tokensAfter)
  const saved =
    summary.tokensBefore > 0
      ? Math.round((1 - summary.tokensAfter / summary.tokensBefore) * 100)
      : null
  const range = `${before} → ${after} tokens${saved === null ? '' : `（省 ${saved}%）`}`
  return auto ? `已自动压缩上下文：${range}` : `上下文已压缩：${range}，原始历史仍保留在会话日志中`
}

/**
 * 在消息上记一个思考分段点；相同偏移不重复记，段与段之间必须有实际思考文本，
 * 否则连续的工具事件会把思考切成空段。
 */
function upsertThinkingBreak(message: ChatMessage, offset: number, afterSteps: number): ThinkingBreak[] {
  const breaks = message.thinkingBreaks ?? []
  if (breaks.some((entry) => entry.offset === offset)) return breaks
  return [...breaks, { offset, afterSteps }]
}

/**
 * Per-session chat state machine. The renderer keeps one state per session so
 * switching sessions/projects shows the cached conversation instantly and
 * mid-flight streams in other sessions keep accumulating updates. All pure
 * functions: no side effects, safe to unit-test and to call from event
 * subscribers outside React.
 */
export interface SessionChatState {
  messages: ChatMessage[]
  status: ChatStatus
  error: string
  toolSteps: ToolStep[]
  changes: ChangedFile[]
  /**
   * 进行中轮次的实时改动，来自 `run.change`。与 `changes` 分开：
   * 后者是上一轮结束后的权威总账（也是撤销的锚点），前者只在本轮运行时存在，
   * 轮次一结束就清空，避免两套数据在界面上并存。
   */
  liveChanges: ChangedFile[]
  /** Latest finished turn id — the revert anchor for this session. */
  turnId: string | null
  /** When the current (or last) run began; seeds the streaming message's clock. */
  startedAt: number | null
  /**
   * 当前（或上一次）run 使用的模型 id，来自 run.started / run.snapshot。
   *
   * 流式消息在事件到达前可能还不存在，留一份当轮模型以便 delta 落出路创建
   * 消息时也能带上；每轮 run.started 覆盖。
   */
  runModelId?: string
  /**
   * Context occupancy of this conversation, as measured by the runtime from
   * the persisted transcript. Drives the ring under the composer.
   */
  context?: ContextUsage
  liveUsage?: Usage
  liveRunId?: string
  /** A compaction is running: the manual button or Pi's automatic threshold. */
  compacting: boolean
  /**
   * Before/after sizes of the most recent successful compaction.
   *
   * 压缩不改动会话里的消息，界面看上去「什么都没变」；这两个数字是唯一能说明
   * 到底省了多少的证据，所以单独存着，直到下一次压缩覆盖它。
   */
  lastCompaction?: CompactionSummary
  /** Last successful compaction note, cleared when the next turn starts. */
  contextNotice: string
  /** Why the last compaction or context read failed. */
  contextError: string
  /**
   * 本轮正在等顾问给建议（`#专家` 或会话绑定的顾问）。
   *
   * 咨询发生在主 run 开始之前：那一刻没有 runId、没有流式输出。不单独记一份，
   * 这一段（可能十几秒）在会话里就只是一片空白。
   */
  consulting?: { expertName: string } | null
  /**
   * 建议比乐观回显先到时的暂存。
   *
   * 事件走 150ms 轮询、发送结果走 IPC 回复，两者没有顺序保证；建议先到又没有
   * 可挂的消息时丢掉，就等于用户永远看不到这一轮参考了谁的意见。
   */
  pendingAdvisor?: { expertName: string; advice: string }
  /**
   * true = this cache is the full picture (history merged or session is new).
   * false = history backfill still in flight; the pane shows a loading hint
   * instead of a misleading "send a message" empty state.
   */
  loaded: boolean
  /** 是否还有更早的历史页尚未加载（O12 分页首载）。 */
  historyHasMore?: boolean
}

export function createSessionChat(): SessionChatState {
  return {
    messages: [],
    status: 'idle',
    error: '',
    toolSteps: [],
    changes: [],
    liveChanges: [],
    turnId: null,
    startedAt: null,
    compacting: false,
    contextNotice: '',
    contextError: '',
    consulting: null,
    loaded: false,
  }
}

/**
 * 标记本会话正在等顾问：界面把「执行中」换成「顾问咨询中」，气泡里的「思考中」
 * 也跟着换成正在征求谁的意见。只影响展示，不参与事件路由。
 */
export function markConsulting(
  state: SessionChatState,
  expertName: string | null,
): SessionChatState {
  const consulting = expertName ? { expertName } : null
  if (state.consulting?.expertName === (consulting?.expertName ?? null)) return state
  return { ...state, consulting }
}

/** Optimistic user echo + streaming placeholder for the turn just started. */
export function appendUserTurn(
  state: SessionChatState,
  text: string,
  turnId: string,
  attachments: AttachmentInfo[] = [],
  pickedElements?: PickedElementRef[],
  /** 发送时选中的模型；`run.started` 到达后会用 runtime 回报的权威值覆盖。 */
  modelId?: string,
  /** 用户划词引用的原文；随乐观回显一起出现，历史恢复时也从 turn 记录还原。 */
  quotes?: SelectionQuote[],
  startedAt = Date.now(),
  recovery?: { fromTurnId: string; auto?: boolean },
  source?: 'worker',
  sourceLabel?: string,
): SessionChatState {
  const next = [...state.messages]
  next.push(
    {
      id: `u-${turnId}`,
      role: 'user',
      text,
      turnId,
      // 发送时刻：历史里这一轮记的是 turn.startedAt，这里先用本地当下时间，
      // 刷新前后看到的都是「这条消息什么时候发的」。
      startedAt,
      ...(attachments.length > 0 ? { attachments } : {}),
      // 元素跟消息一起存：历史记录要能回答「当时指的是哪个元素」。
      ...(pickedElements && pickedElements.length > 0 ? { pickedElements } : {}),
      ...(quotes && quotes.length > 0 ? { quotes } : {}),
      ...(source ? { source } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(recovery ? { recovery } : {}),
    },
    {
      id: `a-${turnId}`,
      role: 'assistant',
      text: '',
      status: 'streaming',
      turnId,
      ...(modelId ? { modelId } : {}),
      // Provisional: `run.started` replaces it with the runtime's own stamp a
      // few milliseconds later, and the final message keeps the authoritative one.
      startedAt,
    },
  )
  return {
    ...state,
    messages: next,
    liveUsage: undefined,
    liveRunId: undefined,
    status: 'streaming',
    error: '',
    ...(modelId ? { runModelId: modelId } : {}),
  }
}

/** Drop a turn (user + assistant messages) — used when a send fails outright. */
export function removeTurn(state: SessionChatState, turnId: string): SessionChatState {
  return {
    ...state,
    messages: state.messages.filter((message) => message.turnId !== turnId),
  }
}

/**
 * 咨询阶段被用户停下：这一轮根本没起跑，撤掉乐观回显并把界面还给空闲态。
 *
 * 不用 `setSendError`：用户主动停止不是失败，弹红色错误只会误导。
 */
export function cancelPendingTurn(state: SessionChatState, turnId: string): SessionChatState {
  return { ...removeTurn(state, turnId), status: 'idle', error: '', consulting: null }
}

export function setSendError(state: SessionChatState, turnId: string, message: string): SessionChatState {
  const withoutTurn = removeTurn(state, turnId)
  // 这一轮没起来，咨询标志也必须一起撤，否则「咨询中」会永远挂在那里。
  return { ...withoutTurn, status: 'failed', error: message, consulting: null }
}

/**
 * 发送结果回来：把乐观回显的临时轮次换成真实 runId。
 *
 * 发送要等顾问咨询完（可能十几秒），用户气泡不能等到那时候才出现，所以先用一个
 * 临时 id 落地。事件按真实 runId 路由，这里把两者接上；同时补齐建议——它可能
 * 在回显之前就到了（见 `pendingAdvisor`）。
 */
export function adoptPendingTurn(
  state: SessionChatState,
  pendingId: string,
  runId: string,
  modelId?: string,
): SessionChatState {
  if (!pendingId || pendingId === runId) return state
  const rekeyed = state.messages.map((message) => {
    if (message.turnId !== pendingId) return message
    const advisor =
      message.role === 'user' && !message.advisor && state.pendingAdvisor
        ? { advisor: state.pendingAdvisor }
        : {}
    return {
      ...message,
      turnId: runId,
      id: `${message.role === 'user' ? 'u' : 'a'}-${runId}`,
      ...advisor,
    }
  })
  // 极少见：`delta` 比发送结果先到，它已按真实 runId 建了一条流式回答。
  // 同一轮只能留一条消息，保留有内容的那条（空占位让位）。
  const index = new Map<string, number>()
  const messages: typeof rekeyed = []
  for (const message of rekeyed) {
    const key = `${message.role}:${message.turnId ?? ''}`
    const existing = index.get(key)
    if (existing === undefined) {
      index.set(key, messages.length)
      messages.push(message)
      continue
    }
    const previous = messages[existing]!
    if (message.text.length > previous.text.length) {
      messages[existing] = {
        ...previous,
        ...message,
        id: previous.id,
        startedAt: previous.startedAt ?? message.startedAt,
      }
    }
  }
  return {
    ...state,
    messages,
    consulting: null,
    pendingAdvisor: undefined,
    ...(modelId ? { runModelId: modelId } : {}),
  }
}

/** Turn timing from the runtime, falling back to the stamps it also sends. */
function turnTiming(event: {
  startedAt?: number
  finishedAt?: number
  durationMs?: number
}): { startedAt?: number; durationMs?: number } {
  const durationMs =
    event.durationMs ??
    (event.startedAt !== undefined && event.finishedAt !== undefined
      ? Math.max(0, event.finishedAt - event.startedAt)
      : undefined)
  return {
    ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

/**
 * Timing for a turn restored from the session log. The log already derives a
 * duration from its stamps when the runtime did not report one; a turn with no
 * usable span reports nothing rather than a fake 0 ms.
 */
function historyTiming(turn: TurnRecord): { startedAt?: number; durationMs?: number } {
  const elapsed = turn.finishedAt - turn.startedAt
  const durationMs = turn.durationMs ?? (elapsed > 0 ? elapsed : undefined)
  return {
    ...(typeof turn.startedAt === 'number' ? { startedAt: turn.startedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

/**
 * 给本轮的回答消息补上模型 id。
 *
 * 只改模型不一致的消息，未命中就返回原数组：`run.started` 每轮都到，没必要为
 * 一次赋值重建整个消息列表。
 */
function stampRunModel(
  messages: ChatMessage[],
  runId: string,
  modelId: string,
): ChatMessage[] {
  let changed = false
  const next = messages.map((message) => {
    if (
      message.role !== 'assistant' ||
      message.turnId !== runId ||
      message.modelId === modelId
    ) {
      return message
    }
    changed = true
    return { ...message, modelId }
  })
  return changed ? next : messages
}

/** Apply one runtime event to this session's state. Pure. */
export function applyEvent(state: SessionChatState, event: RuntimeEvent): SessionChatState {
  // Interaction requests are handled by their own UI subscription; the chat
  // cache itself is unaffected. (Narrows the union before the finished-run
  // tail below, which assumes only run.finished reaches it.)
  if (event.type === 'interaction.requested' || event.type === 'interaction.resolved') {
    return state
  }

  if (event.type === 'expert.consulting') {
    return { ...state, consulting: { expertName: event.expertName } }
  }

  if (event.type === 'expert.advice') {
    // 建议在发送后才产出：补到本轮的 user 消息上，历史恢复时由 turn.advisor 提供。
    // 按 runId 匹配；用户气泡还用临时 id 时（发送结果未回）退到"最后一条用户消息"，
    // 同一会话里同时只有一个发送在飞，这个回落不会认错人。都找不到就先存着。
    const advisor = { expertName: event.expertName, advice: event.advice }
    const matched = state.messages.findIndex(
      (message) => message.role === 'user' && message.turnId === event.runId,
    )
    let index = matched
    if (index === -1) {
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        if (state.messages[i]?.role === 'user') {
          index = i
          break
        }
      }
    }
    if (index === -1) {
      return { ...state, consulting: null, pendingAdvisor: advisor }
    }
    const messages = [...state.messages]
    messages[index] = { ...messages[index]!, advisor }
    return { ...state, messages, consulting: null }
  }

  if (event.type === 'run.started') {
    // 定时触发、“立即运行”和“继续任务”没有输入框的乐观回显。
    // 按轮次建消息，保留相同内容的不同轮次。
    const hostInput = event.visibleInput ?? event.scheduledInput
    if (hostInput !== undefined) {
      if (state.messages.some(message => message.turnId === event.runId)) return state
      state = appendUserTurn(
        state,
        hostInput,
        event.runId,
        [],
        undefined,
        event.modelId,
        undefined,
        event.startedAt,
        event.recovery,
        event.source,
        event.sourceLabel,
      )
    }
    // A new turn begins: fresh step list, open the steps panel, mark streaming.
    // 模型取自 runtime 实际传入的 channel：既覆盖乐观回显里的发送时选择，
    // 也让本窗口没有发出、只收到事件的轮次同样能带上模型。
    return {
      ...state,
      ...(event.modelId ? { runModelId: event.modelId } : {}),
      // run 起来了，顾问咨询阶段结束：不管建议有没有到，等待的标识都不再成立。
      consulting: null,
      toolSteps: [],
      liveRunId: event.runId,
      liveUsage: undefined,
      liveChanges: [],
      status: 'streaming',
      startedAt: event.startedAt,
      contextNotice: '',
      ...(event.modelId
        ? { messages: stampRunModel(state.messages, event.runId, event.modelId) }
        : {}),
    }
  }

  if (event.type === 'run.usage') {
    if (state.liveRunId !== event.runId) return state
    return { ...state, liveUsage: event.usage }
  }

  // Compaction is starting: manual (composer button, also set optimistically
  // by the caller) or automatic (Pi pauses the run at its threshold window).
  // Both must lock the composer, so they share one state flag.
  if (event.type === 'context.compacting') {
    return { ...state, compacting: true, contextError: '', contextNotice: '' }
  }

  // Compaction result: the summary call happens either between runs (manual)
  // or inside one (Pi's threshold/overflow windows), so it reports here
  // instead of inside run.finished.
  if (event.type === 'context.compacted') {
    // Stopping the run aborts the summary call: nothing was summarized, so
    // this is not a failure and the user needs no notice.
    if (event.aborted) return { ...state, compacting: false }
    if (!event.ok) {
      return { ...state, compacting: false, contextError: event.error ?? '上下文压缩失败' }
    }
    const contextWindow = event.contextWindow ?? state.context?.contextWindow
    const tokens = event.tokensAfter ?? null
    const raw: ContextUsage | undefined =
      contextWindow && contextWindow > 0
        ? {
            tokens,
            contextWindow,
            percent: tokens === null ? null : (tokens / contextWindow) * 100,
          }
        : (event.usage?.context ?? state.context)
    // 压缩后 Pi 的 usage.context 可能带 tokens:null；保留压缩估算而不是清空。
    const context = raw ? keepKnownTokens(state.context, raw) : undefined
    const lastCompaction: CompactionSummary | undefined =
      event.tokensBefore !== undefined
        ? {
            tokensBefore: event.tokensBefore,
            tokensAfter: event.tokensAfter ?? null,
            ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
            auto: event.auto === true,
            at: Date.now(),
          }
        : undefined
    return {
      ...state,
      compacting: false,
      contextError: '',
      contextNotice: compactionNotice(lastCompaction, event.auto === true),
      ...(lastCompaction ? { lastCompaction } : {}),
      ...(context ? { context } : {}),
    }
  }

  if (event.type === 'run.tool') {
    const index = state.toolSteps.findIndex((step) => step.id === event.step.id)
    if (index === -1) {
      const toolSteps = [...state.toolSteps, event.step]
      // 新步骤出现在已有思考之后：在 thinking 串上记一个分段点，渲染层把
      // 「思考→工具→思考」交错排列。重复的步骤更新（status/output 变化）
      // 不产生新分段点，否则思考会被同一工具切成好几段。
      const last = state.messages[state.messages.length - 1]
      const breaks =
        last?.role === 'assistant' && last.thinking
          ? upsertThinkingBreak(last, last.thinking.length, state.toolSteps.length)
          : undefined
      const messages =
        last && breaks && breaks !== last.thinkingBreaks
          ? [...state.messages.slice(0, -1), { ...last, thinkingBreaks: breaks }]
          : state.messages
      return { ...state, toolSteps, messages }
    }
    const toolSteps = [...state.toolSteps]
    toolSteps[index] = event.step
    return { ...state, toolSteps }
  }

  // 流式改动增量：按路径合并，同一文件多次写入只留最新一版（与轮次结束时
  // 的总账一致，界面上不会出现同一文件两行）。
  if (event.type === 'run.change') {
    const liveChanges = [...state.liveChanges]
    for (const change of event.changes) {
      const index = liveChanges.findIndex((item) => item.path === change.path)
      if (index === -1) liveChanges.push(change)
      else liveChanges[index] = change
    }
    return { ...state, liveChanges }
  }

  // 刷新后的恢复快照：重建而不是追加。快照是累计视图，它之前的增量已被
  // 覆盖（刷新前已消费的部分 + 刷新后先到的一部分），之后的增量照常追加。
  // 按 turnId 整轮替换保证幂等：重复应用（如 StrictMode 双次恢复）不产生重复消息。
  if (event.type === 'run.snapshot') {
    const messages = state.messages.filter((message) => message.turnId !== event.runId)
    messages.push(
      {
        id: `u-${event.runId}`,
        role: 'user',
        text: event.input,
        ...(event.source ? { source: event.source } : {}),
        ...(event.sourceLabel ? { sourceLabel: event.sourceLabel } : {}),
        turnId: event.runId,
        // 快照的 startedAt 取自会话日志的 turn/start：刷新后用户气泡仍能标注发送时间。
        startedAt: event.startedAt,
        ...(event.attachments.length > 0 ? { attachments: event.attachments } : {}),
        ...(event.pickedElements && event.pickedElements.length > 0
          ? { pickedElements: event.pickedElements }
          : {}),
        ...(event.quotes && event.quotes.length > 0 ? { quotes: event.quotes } : {}),
      },
      {
        id: `a-${event.runId}`,
        role: 'assistant',
        text: event.text,
        status: 'streaming',
        turnId: event.runId,
        ...(event.modelId ? { modelId: event.modelId } : {}),
        startedAt: event.startedAt,
        ...(event.thinking ? { thinking: event.thinking } : {}),
      },
    )
    return {
      ...state,
      messages,
      ...(event.modelId ? { runModelId: event.modelId } : {}),
      status: 'streaming',
      error: '',
      consulting: null,
      liveRunId: event.runId,
      liveUsage: event.usage,
      toolSteps: event.steps,
      liveChanges: event.changes ?? [],
      startedAt: event.startedAt,
      ...(event.compacting ? { compacting: true } : {}),
    }
  }

  if (event.type === 'run.delta') {
    const messages = [...state.messages]
    const last = messages[messages.length - 1]
    const streaming =
      last?.role === 'assistant' && last.status === 'streaming' && last.turnId === event.runId

    // Reasoning arrives before (and between) answer segments. It fills a
    // separate field on the same assistant message, so the bubble keeps one
    // identity for the whole turn regardless of arrival order.
    if (event.delta.type === 'thinking') {
      if (streaming) {
        messages[messages.length - 1] = {
          ...last,
          thinking: (last.thinking ?? '') + event.delta.text,
        }
      } else {
        messages.push({
          id: `a-${event.runId}`,
          role: 'assistant',
          text: '',
          status: 'streaming',
          turnId: event.runId,
          thinking: event.delta.text,
          ...(state.runModelId ? { modelId: state.runModelId } : {}),
          ...(state.startedAt !== null ? { startedAt: state.startedAt } : {}),
        })
      }
      return { ...state, messages }
    }

    // Only append to a still-streaming message of this run; anything else
    // (restored history, finished replies) means a fresh assistant message.
    if (streaming) {
      messages[messages.length - 1] = {
        ...last,
        text: last.text + event.delta.text,
        status: 'streaming',
      }
    } else {
      messages.push({
        id: `a-${event.runId}`,
        role: 'assistant',
        text: event.delta.text,
        status: 'streaming',
        turnId: event.runId,
        ...(state.runModelId ? { modelId: state.runModelId } : {}),
        ...(state.startedAt !== null ? { startedAt: state.startedAt } : {}),
      })
    }
    return { ...state, messages }
  }

  // 执行记录只走独立的推送通道，不进会话状态机；主进程已经把它从轮询队列里
  // 摘掉，这里显式返回，避免它被当成 run.finished 去结算一轮对话。
  if (
    event.type === 'shell.output' ||
    event.type === 'shell.command.start' ||
    event.type === 'shell.command.end' ||
    event.type === 'run.retry'
  ) {
    return state
  }

  // run.finished
  const status: ChatStatus = event.status === 'running' ? 'failed' : event.status
  // Reasoning: the runtime's canonical text wins; otherwise keep what streamed.
  // A turn that failed before its transcript was readable may report none, and
  // dropping the visible reasoning then would be a lie about what was shown.
  const streamedMessage = state.messages.find(
    (message) => message.role === 'assistant' && message.turnId === event.runId,
  )
  const streamedThinking = streamedMessage?.thinking
  // 模型同样以流式消息上已记下为准（来自 run.started / run.snapshot），
  // 没赶上事件时用当轮记住的模型兑底。
  const runModelId = streamedMessage?.modelId ?? state.runModelId
  const thinking = (event.thinking ?? streamedThinking ?? '').trim()
  // 分段点只在流式思考与 canonical 全文一致时有效：恢复快照等路径拼出的
  // canonical 与流式不同，偏移就对不上位置，宁可退回单块也不能乱插分段。
  const breaks =
    streamedMessage?.thinkingBreaks && streamedThinking !== undefined && thinking === streamedThinking.trim()
      ? streamedMessage.thinkingBreaks
      : undefined
  const reasoning: Pick<
    ChatMessage,
    'thinking' | 'thinkingChars' | 'thinkingRedacted'
  > & { thinkingBreaks?: ThinkingBreak[] } = {
    ...(thinking ? { thinking, thinkingChars: thinking.length } : {}),
    ...(event.thinkingRedacted ? { thinkingRedacted: true } : {}),
    ...(breaks ? { thinkingBreaks: breaks } : {}),
  }
  const state1: SessionChatState = {
    ...state,
    status,
    liveUsage: undefined,
    liveRunId: undefined,
    changes: event.changes ?? [],
    turnId: event.runId,
    toolSteps: event.steps ?? state.toolSteps,
    // 轮次一结束，实时列表就让位给 `changes` 的总账；两套并存只会让人
    // 分不清哪一份是最终结果（也影响撤销锚点的判断）。
    liveChanges: [],
    // Safety net: an automatic compaction can never outlive its run (a manual
    // one never emits run.finished), so a finished run always releases the
    // composer even if Pi dropped a compaction_end on the way out.
    compacting: false,
    // 轮次已结束：咨询标识没有任何成立的理由了。
    consulting: null,
    // 轮次结束带上 Pi 的 usage 快照；压缩过后该快照可能是 tokens:null，
    // 不能把已知数字抹掉（否则圆环凭空变成「—」）。
    ...(event.usage?.context && state.context
      ? { context: keepKnownTokens(state.context, event.usage.context) }
      : event.usage?.context
        ? { context: event.usage.context }
        : {}),
  }

  if (event.text) {
    // Canonical full reply from the runtime replaces the streamed fragments.
    const messages = state1.messages.filter(
      (message) => !(message.role === 'assistant' && message.turnId === event.runId),
    )
    messages.push({
      id: `a-${event.runId}`,
      role: 'assistant',
      text: event.text,
      status,
      turnId: event.runId,
      ...(runModelId ? { modelId: runModelId } : {}),
      changes: event.changes ?? [],
      ...(event.deliverables?.length ? { deliverables: event.deliverables } : {}),
      usage: event.usage,
      steps: event.steps ?? [],
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.error ? { error: event.error } : {}),
      ...(event.delegation ? { delegation: event.delegation } : {}),
      ...reasoning,
      ...turnTiming(event),
    })
    return { ...state1, messages }
  }

  // No final text (stopped/failed): settle and keep whichever streamed
  // fragment exists for this run — partial output must not be dropped.
  // 首轮直接失败（从未流式输出）时也要有承载错误提示的助手消息。
  const messages = [...state1.messages]
  const last = messages[messages.length - 1]
  if (last?.role === 'assistant' && last.turnId === event.runId) {
    messages[messages.length - 1] = {
      ...last,
      ...(runModelId ? { modelId: runModelId } : {}),
      status,
      changes: event.changes ?? [],
      ...(event.deliverables?.length ? { deliverables: event.deliverables } : {}),
      usage: event.usage,
      ...(event.steps ? { steps: event.steps } : {}),
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.error ? { error: event.error } : {}),
      ...(event.delegation ? { delegation: event.delegation } : {}),
      ...reasoning,
      ...turnTiming(event),
    }
  } else {
    messages.push({
      id: `a-${event.runId}`,
      role: 'assistant',
      text: '',
      status,
      turnId: event.runId,
      ...(runModelId ? { modelId: runModelId } : {}),
      changes: event.changes ?? [],
      ...(event.deliverables?.length ? { deliverables: event.deliverables } : {}),
      usage: event.usage,
      steps: event.steps ?? [],
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.error ? { error: event.error } : {}),
      ...(event.delegation ? { delegation: event.delegation } : {}),
      ...reasoning,
      ...turnTiming(event),
    })
  }
  return { ...state1, messages }
}

/**
 * Merge persisted history into the session cache. The cache wins once loaded
 * (it tracks live events, so it can never be behind the log); persisted
 * turns fill in everything that happened before this process saw the
 * session, dropping duplicate turns that both sources contain.
 */
/** 把持久化轮次摊成「你 / Nioma」两条消息。 */
function turnsToMessages(turns: readonly TurnRecord[]): ChatMessage[] {
  return turns.flatMap((turn) => {
    const legacy = !turn.error ? parseLegacyRunFailedText(turn.text) : null
    const error =
      turn.error ?? (legacy ? deriveTurnError({ status: turn.status, text: turn.text }) : undefined)
    const bodyText = legacy ? legacy.body : turn.text
    return [
      {
        id: `u-${turn.id}`,
        role: 'user' as const,
        text: turn.input,
        turnId: turn.id,
        ...(typeof turn.startedAt === 'number' ? { startedAt: turn.startedAt } : {}),
        ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
        ...(turn.pickedElements?.length ? { pickedElements: turn.pickedElements } : {}),
        ...(turn.quotes?.length ? { quotes: turn.quotes } : {}),
        ...(turn.advisor ? { advisor: turn.advisor } : {}),
        ...(turn.source === 'worker' ? { source: 'worker' as const } : {}),
        ...(turn.sourceLabel ? { sourceLabel: turn.sourceLabel } : {}),
        ...(turn.recovery ? { recovery: turn.recovery } : {}),
      },
      {
        id: `a-${turn.id}`,
        role: 'assistant' as const,
        text: bodyText,
        status: turn.status,
        turnId: turn.id,
        ...(turn.modelId ? { modelId: turn.modelId } : {}),
        changes: turn.changes,
        ...(turn.deliverables?.length ? { deliverables: turn.deliverables } : {}),
        usage: turn.usage,
        steps: turn.steps,
        ...(turn.outcome ? { outcome: turn.outcome } : {}),
        ...(error ? { error } : {}),
        ...(turn.delegation ? { delegation: turn.delegation } : {}),
        ...(turn.interactions?.length ? { interactions: turn.interactions } : {}),
        ...historyTiming(turn),
        // Only the size travels with history: the body is fetched when expanded.
        ...(typeof turn.thinkingChars === 'number'
          ? { thinkingChars: turn.thinkingChars }
          : {}),
        ...(turn.thinkingTruncated ? { thinkingTruncated: true } : {}),
        ...(turn.thinkingRedacted ? { thinkingRedacted: true } : {}),
      },
    ]
  })
}

export function applyHistory(state: SessionChatState, turns: TurnRecord[]): SessionChatState {
  if (state.loaded) return state
  return mergeFullHistory(state, turns)
}

/**
 * 用完整历史重建消息列表并清除分页标记：保留尚未落盘的实时轮次，
 * 其余元数据与 applyHistory 一致。分页首载后回退完整加载或跳转到旧轮次时使用。
 */
export function mergeFullHistory(state: SessionChatState, turns: TurnRecord[]): SessionChatState {
  const restored = turnsToMessages(turns)
  const persisted = new Set(turns.map((turn) => turn.id))
  // Live-only turns: streamed but not yet appended to the log (mid-flight
  // run picked up after a renderer reload, for example).
  const liveOnly = state.messages.filter(
    (message) => !(message.turnId && persisted.has(message.turnId)),
  )

  const lastTurn = turns[turns.length - 1]
  // Seed the ring from the last persisted turn; the live context read that
  // runs on pane open overrides it with Pi's own measurement.
  const restoredContext = lastTurn?.usage?.context
    ? keepKnownTokens(state.context, lastTurn.usage.context)
    : undefined
  return {
    ...state,
    loaded: true,
    historyHasMore: false,
    messages: [...restored, ...liveOnly],
    changes: liveOnly.length > 0 ? state.changes : (lastTurn?.changes ?? []),
    toolSteps: liveOnly.length > 0 ? state.toolSteps : (lastTurn?.steps ?? []),
    liveChanges: liveOnly.length > 0 ? state.liveChanges : [],
    turnId: liveOnly.length > 0 ? state.turnId : (lastTurn?.id ?? null),
    ...(restoredContext && !state.context ? { context: restoredContext } : {}),
  }
}

/** 首屏分页历史应用：与 applyHistory 合并语义一致，并记录是否还有更早页。 */
export function applyHistoryPage(
  state: SessionChatState,
  turns: TurnRecord[],
  hasMore: boolean,
): SessionChatState {
  const next = state.loaded ? state : applyHistory(state, turns)
  return next.historyHasMore === hasMore ? next : { ...next, historyHasMore: hasMore }
}

/**
 * 向前翻页：把更早一页的轮次按时间顺序插到现有消息前面。
 * 按 turnId / 消息 id 去重，保留现有消息、实时状态与最新一轮元数据；不修改入参。
 */
export function prependHistoryPage(
  state: SessionChatState,
  turns: TurnRecord[],
  hasMore: boolean,
): SessionChatState {
  const existingTurnIds = new Set(
    state.messages.map((message) => message.turnId).filter((id): id is string => Boolean(id)),
  )
  const freshTurns = turns.filter((turn) => !existingTurnIds.has(turn.id))
  const existingMessageIds = new Set(state.messages.map((message) => message.id))
  const older = turnsToMessages(freshTurns).filter((message) => !existingMessageIds.has(message.id))
  return {
    ...state,
    messages: older.length > 0 ? [...older, ...state.messages] : state.messages,
    historyHasMore: hasMore,
  }
}

/**
 * 回退后用服务端返回的当前分支整体替换本地视图。
 *
 * 与 applyHistory 的区别是「替换」而不是「合并」：被移出分支的轮次必须真的
 * 从界面上消失，否则用户会以为回退没生效。running/streaming 状态也一并复位，
 * 因为回退只允许在空闲时发生。
 */
export function replaceWithHistory(
  state: SessionChatState,
  turns: TurnRecord[],
): SessionChatState {
  const lastTurn = turns[turns.length - 1]
  const restoredContext = lastTurn?.usage?.context
    ? keepKnownTokens(state.context, lastTurn.usage.context)
    : undefined
  return {
    ...state,
    loaded: true,
    historyHasMore: false,
    messages: turnsToMessages(turns),
    changes: lastTurn?.changes ?? [],
    toolSteps: lastTurn?.steps ?? [],
    liveChanges: [],
    turnId: lastTurn?.id ?? null,
    error: '',
    ...(restoredContext ? { context: restoredContext } : {}),
  }
}

/** Store the context snapshot fetched when a session pane opens. */
export function setContext(
  state: SessionChatState,
  context: ContextUsage | undefined,
): SessionChatState {
  return context ? { ...state, context: keepKnownTokens(state.context, context) } : state
}

/**
 * 上下文快照合并：不让「未知」覆盖已知数字。
 *
 * 压缩刚结束时 Pi 的 getContextUsage() 故意返回 tokens:null（最新一条记录是摘要，
 * 其后还没有助手轮次可读 usage）。直接采纳会让圆环和百分比凭空消失，
 * 直到用户再聊一轮或切换会话；而压缩本身已经给出压缩后的估算值，那份估算
 * 比空值更有用。所以：新快照 tokens 为 null 且已有数字时，保留已有数字，
 * 只跟随窗口大小变化；数字到来时则原样采纳。
 */
function keepKnownTokens(
  previous: ContextUsage | undefined,
  next: ContextUsage,
): ContextUsage {
  if (next.tokens !== null || previous?.tokens == null) return next
  const contextWindow = next.contextWindow > 0 ? next.contextWindow : previous.contextWindow
  if (!(contextWindow > 0)) return previous
  return {
    tokens: previous.tokens,
    contextWindow,
    percent: (previous.tokens / contextWindow) * 100,
  }
}

/** Mark a manual compaction as started, or record why it could not start. */
export function setCompacting(state: SessionChatState, compacting: boolean, error = ''): SessionChatState {
  return { ...state, compacting, contextError: error, ...(compacting ? { contextNotice: '' } : {}) }
}

/** Apply a revert result only to the turn that produced the file. */
export function updateTurnChanges(
  state: SessionChatState,
  turnId: string,
  changes: ChangedFile[],
): SessionChatState {
  return {
    ...state,
    // Keep the legacy latest-turn snapshot coherent for non-message consumers.
    changes: state.turnId === turnId ? changes : state.changes,
    messages: state.messages.map((message) =>
      message.role === 'assistant' && message.turnId === turnId
        ? { ...message, changes }
        : message,
    ),
  }
}

/** Unlock the pane after a failed history fetch (server data unreachable). */
export function markLoaded(state: SessionChatState): SessionChatState {
  return state.loaded ? state : { ...state, loaded: true }
}
