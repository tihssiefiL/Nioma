import type { AttachmentInfo, ChangedFile, RuntimeEvent, ToolStep, TurnRecord } from '@nioma/protocol'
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
  stepsOpen: boolean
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
    stepsOpen: true,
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
    { id: `a-${turnId}`, role: 'assistant', text: '', status: 'streaming', turnId },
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
    return { ...state, toolSteps: [], stepsOpen: true, status: 'streaming' }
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

  if (event.type === 'run.delta') {
    const messages = [...state.messages]
    const last = messages[messages.length - 1]
    // Only append to a still-streaming message of this run; anything else
    // (restored history, finished replies) means a fresh assistant message.
    if (last?.role === 'assistant' && last.status === 'streaming' && last.turnId === event.runId) {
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
      })
    }
    return { ...state, messages }
  }

  // run.finished
  const status: ChatStatus = event.status === 'running' ? 'failed' : event.status
  const state1: SessionChatState = {
    ...state,
    status,
    changes: event.changes ?? [],
    turnId: event.runId,
    toolSteps: event.steps ?? state.toolSteps,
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
      usage: event.usage,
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
      usage: event.usage,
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
export function applyHistory(state: SessionChatState, turns: TurnRecord[]): SessionChatState {
  if (state.loaded) return state

  const restored: ChatMessage[] = turns.flatMap((turn) => [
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
      usage: turn.usage,
    },
  ])

  const persisted = new Set(turns.map((turn) => turn.id))
  // Live-only turns: streamed but not yet appended to the log (mid-flight
  // run picked up after a renderer reload, for example).
  const liveOnly = state.messages.filter(
    (message) => !(message.turnId && persisted.has(message.turnId)),
  )

  const lastTurn = turns[turns.length - 1]
  return {
    ...state,
    loaded: true,
    messages: [...restored, ...liveOnly],
    changes: liveOnly.length > 0 ? state.changes : (lastTurn?.changes ?? []),
    toolSteps: liveOnly.length > 0 ? state.toolSteps : (lastTurn?.steps ?? []),
    turnId: liveOnly.length > 0 ? state.turnId : (lastTurn?.id ?? null),
  }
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
