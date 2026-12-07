import { atom, getDefaultStore } from 'jotai'
import type {
  AttachmentInfo,
  ChangedFile,
  RuntimeEvent,
  ToolStep,
  TurnDeliverable,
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
  /** Explicit attachments sent with this user turn; restored with history. */
  attachments?: AttachmentInfo[]
  /** File changes produced by this assistant turn; restored with history. */
  changes?: ChangedFile[]
  /** 模型用 present 声明的交付物；与 changes 对账后展示，不在这里合并。 */
  deliverables?: TurnDeliverable[]
  /** Token/cache totals and context snapshot produced by this assistant turn. */
  usage?: Usage
  /** Epoch ms this turn began; drives the live clock while streaming. */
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
  /** Tool calls this turn made; restored with history so old turns stay inspectable. */
  steps?: ToolStep[]
  /**
   * Approvals and questions settled during this turn, restored with history.
   * Kept on the message so "why was this rejected" is answerable without
   * opening an audit file.
   */
  interactions?: TurnInteraction[]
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
  next.set(sessionId, updater(current))
  store().set(sessionChatsAtom, next)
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
