import type {
  AttachmentInfo,
  ChangedFile,
  ContextUsage,
  RuntimeEvent,
  ToolStep,
  TurnRecord,
} from '@nioma/protocol'
import type { ChatMessage, ChatStatus } from '../atoms/chat-atoms'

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
  /** Latest finished turn id — the revert anchor for this session. */
  turnId: string | null
  /** When the current (or last) run began; seeds the streaming message's clock. */
  startedAt: number | null
  /**
   * Context occupancy of this conversation, as measured by the runtime from
   * the persisted transcript. Drives the ring under the composer.
   */
  context?: ContextUsage
  /** A compaction is running: the manual button or Pi's automatic threshold. */
  compacting: boolean
  /** Last successful compaction note, cleared when the next turn starts. */
  contextNotice: string
  /** Why the last compaction or context read failed. */
  contextError: string
  /**
   * true = this cache is the full picture (history merged or session is new).
   * false = history backfill still in flight; the pane shows a loading hint
   * instead of a misleading "send a message" empty state.
   */
  loaded: boolean
}

export function createSessionChat(): SessionChatState {
  return {
    messages: [],
    status: 'idle',
    error: '',
    toolSteps: [],
    changes: [],
    turnId: null,
    startedAt: null,
    compacting: false,
    contextNotice: '',
    contextError: '',
    loaded: false,
  }
}

/** Optimistic user echo + streaming placeholder for the turn just started. */
export function appendUserTurn(
  state: SessionChatState,
  text: string,
  turnId: string,
  attachments: AttachmentInfo[] = [],
): SessionChatState {
  const next = [...state.messages]
  next.push(
    {
      id: `u-${turnId}`,
      role: 'user',
      text,
      turnId,
      ...(attachments.length > 0 ? { attachments } : {}),
    },
    {
      id: `a-${turnId}`,
      role: 'assistant',
      text: '',
      status: 'streaming',
      turnId,
      // Provisional: `run.started` replaces it with the runtime's own stamp a
      // few milliseconds later, and the final message keeps the authoritative one.
      startedAt: Date.now(),
    },
  )
  return { ...state, messages: next, status: 'streaming', error: '' }
}

/** Drop a turn (user + assistant messages) — used when a send fails outright. */
export function removeTurn(state: SessionChatState, turnId: string): SessionChatState {
  return {
    ...state,
    messages: state.messages.filter((message) => message.turnId !== turnId),
  }
}

export function setSendError(state: SessionChatState, turnId: string, message: string): SessionChatState {
  const withoutTurn = removeTurn(state, turnId)
  return { ...withoutTurn, status: 'failed', error: message }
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

/** Apply one runtime event to this session's state. Pure. */
export function applyEvent(state: SessionChatState, event: RuntimeEvent): SessionChatState {
  // Interaction requests are handled by their own UI subscription; the chat
  // cache itself is unaffected. (Narrows the union before the finished-run
  // tail below, which assumes only run.finished reaches it.)
  if (event.type === 'interaction.requested' || event.type === 'interaction.resolved') {
    return state
  }

  if (event.type === 'run.started') {
    // A new turn begins: fresh step list, open the steps panel, mark streaming.
    return {
      ...state,
      toolSteps: [],
      status: 'streaming',
      startedAt: event.startedAt,
      contextNotice: '',
    }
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
    const context: ContextUsage | undefined =
      contextWindow && contextWindow > 0
        ? {
            tokens,
            contextWindow,
            percent: tokens === null ? null : (tokens / contextWindow) * 100,
          }
        : (event.usage?.context ?? state.context)
    return {
      ...state,
      compacting: false,
      contextError: '',
      contextNotice: event.auto
        ? '已自动压缩上下文'
        : '上下文已压缩，原始历史仍保留在会话日志中',
      ...(context ? { context } : {}),
    }
  }

  if (event.type === 'run.tool') {
    const index = state.toolSteps.findIndex((step) => step.id === event.step.id)
    if (index === -1) {
      return { ...state, toolSteps: [...state.toolSteps, event.step] }
    }
    const toolSteps = [...state.toolSteps]
    toolSteps[index] = event.step
    return { ...state, toolSteps }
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
        turnId: event.runId,
        ...(event.attachments.length > 0 ? { attachments: event.attachments } : {}),
      },
      {
        id: `a-${event.runId}`,
        role: 'assistant',
        text: event.text,
        status: 'streaming',
        turnId: event.runId,
        startedAt: event.startedAt,
        ...(event.thinking ? { thinking: event.thinking } : {}),
      },
    )
    return {
      ...state,
      messages,
      status: 'streaming',
      error: '',
      toolSteps: event.steps,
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
        ...(state.startedAt !== null ? { startedAt: state.startedAt } : {}),
      })
    }
    return { ...state, messages }
  }

  // shell 输出只走独立的推送通道，不进会话状态机；主进程已经把它从轮询队列里
  // 摘掉，这里显式返回，避免它被当成 run.finished 去结算一轮对话。
  if (event.type === 'shell.output') return state

  // run.finished
  const status: ChatStatus = event.status === 'running' ? 'failed' : event.status
  // Reasoning: the runtime's canonical text wins; otherwise keep what streamed.
  // A turn that failed before its transcript was readable may report none, and
  // dropping the visible reasoning then would be a lie about what was shown.
  const streamedThinking = state.messages.find(
    (message) => message.role === 'assistant' && message.turnId === event.runId,
  )?.thinking
  const thinking = (event.thinking ?? streamedThinking ?? '').trim()
  const reasoning: Pick<
    ChatMessage,
    'thinking' | 'thinkingChars' | 'thinkingRedacted'
  > = {
    ...(thinking ? { thinking, thinkingChars: thinking.length } : {}),
    ...(event.thinkingRedacted ? { thinkingRedacted: true } : {}),
  }
  const state1: SessionChatState = {
    ...state,
    status,
    changes: event.changes ?? [],
    turnId: event.runId,
    toolSteps: event.steps ?? state.toolSteps,
    // Safety net: an automatic compaction can never outlive its run (a manual
    // one never emits run.finished), so a finished run always releases the
    // composer even if Pi dropped a compaction_end on the way out.
    compacting: false,
    ...(event.usage?.context ? { context: event.usage.context } : {}),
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
      changes: event.changes ?? [],
      ...(event.deliverables?.length ? { deliverables: event.deliverables } : {}),
      usage: event.usage,
      steps: event.steps ?? [],
      ...reasoning,
      ...turnTiming(event),
    })
    return { ...state1, messages }
  }

  // No final text (stopped/failed): settle and keep whichever streamed
  // fragment exists for this run — partial output must not be dropped.
  const messages = [...state1.messages]
  const last = messages[messages.length - 1]
  if (last?.role === 'assistant' && last.turnId === event.runId) {
    messages[messages.length - 1] = {
      ...last,
      status,
      changes: event.changes ?? [],
      ...(event.deliverables?.length ? { deliverables: event.deliverables } : {}),
      usage: event.usage,
      ...(event.steps ? { steps: event.steps } : {}),
      ...reasoning,
      ...turnTiming(event),
    }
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
  return turns.flatMap((turn) => [
    {
      id: `u-${turn.id}`,
      role: 'user' as const,
      text: turn.input,
      turnId: turn.id,
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
    },
    {
      id: `a-${turn.id}`,
      role: 'assistant' as const,
      text: turn.text,
      status: turn.status,
      turnId: turn.id,
      changes: turn.changes,
      ...(turn.deliverables?.length ? { deliverables: turn.deliverables } : {}),
      usage: turn.usage,
      steps: turn.steps,
      ...(turn.interactions?.length ? { interactions: turn.interactions } : {}),
      ...historyTiming(turn),
      // Only the size travels with history: the body is fetched when expanded.
      ...(typeof turn.thinkingChars === 'number'
        ? { thinkingChars: turn.thinkingChars }
        : {}),
      ...(turn.thinkingTruncated ? { thinkingTruncated: true } : {}),
      ...(turn.thinkingRedacted ? { thinkingRedacted: true } : {}),
    },
  ])
}

export function applyHistory(state: SessionChatState, turns: TurnRecord[]): SessionChatState {
  if (state.loaded) return state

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
  return {
    ...state,
    loaded: true,
    messages: [...restored, ...liveOnly],
    changes: liveOnly.length > 0 ? state.changes : (lastTurn?.changes ?? []),
    toolSteps: liveOnly.length > 0 ? state.toolSteps : (lastTurn?.steps ?? []),
    turnId: liveOnly.length > 0 ? state.turnId : (lastTurn?.id ?? null),
    ...(restoredContext && !state.context ? { context: restoredContext } : {}),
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
  return {
    ...state,
    loaded: true,
    messages: turnsToMessages(turns),
    changes: lastTurn?.changes ?? [],
    toolSteps: lastTurn?.steps ?? [],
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
  return context ? { ...state, context } : state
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
