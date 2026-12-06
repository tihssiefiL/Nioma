import { atom, getDefaultStore } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import {
  deriveSessionIndicators,
  type SessionIndicatorStatus,
  type SessionStatusStyle,
} from '../lib/session-status'
import { sessionChatsAtom } from './chat-atoms'
import { pendingInteractionsAtom } from './interaction-atoms'

/**
 * Display preference for the sidebar indicator. Kept in localStorage (like the
 * side-panel tab) because only the renderer reads it: nothing in the main
 * process needs to know, and a synchronous read avoids a bar→tag flash on
 * launch. Defaults to the accent bar, which needs no extra room.
 */
export const sessionStatusStyleAtom = atomWithStorage<SessionStatusStyle>(
  'nioma.sessionStatusStyle',
  'bar',
)

/**
 * Sessions whose last finished turn has not been looked at yet.
 *
 * Deliberately renderer-only: unread is "since this launch",
 * not durable state. Persisting it would need a per-session read watermark in
 * the session index plus an IPC round trip, for a badge that only means
 * "look at this".
 */
export const unviewedSessionsAtom = atom<Set<string>>(new Set<string>())

/** Every session that needs a sidebar indicator; idle sessions are absent. */
export const sessionIndicatorAtom = atom<Map<string, SessionIndicatorStatus>>((get) =>
  deriveSessionIndicators({
    chats: get(sessionChatsAtom),
    pending: get(pendingInteractionsAtom),
    unviewed: get(unviewedSessionsAtom),
  }),
)

function store() {
  return getDefaultStore()
}

export function markSessionUnviewed(sessionId: string): void {
  const current = store().get(unviewedSessionsAtom)
  if (current.has(sessionId)) return
  const next = new Set(current)
  next.add(sessionId)
  store().set(unviewedSessionsAtom, next)
}

export function markSessionViewed(sessionId: string): void {
  const current = store().get(unviewedSessionsAtom)
  if (!current.has(sessionId)) return
  const next = new Set(current)
  next.delete(sessionId)
  store().set(unviewedSessionsAtom, next)
}
