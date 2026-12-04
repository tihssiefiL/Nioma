import { atom } from 'jotai'
import { sessionChatsAtom } from './chat-atoms'
import { activeSessionIdAtom } from './session-atoms'

/**
 * The chat state of the currently active session, or null when no session is
 * active / its cache has not been created yet. Lives in its own module so
 * chat-atoms never imports from session-atoms (which imports chat-atoms for
 * cache priming on session creation) — that cycle would trip atom init order.
 */
export const activeChatAtom = atom((get) => {
  const sessionId = get(activeSessionIdAtom)
  if (!sessionId) return null
  return get(sessionChatsAtom).get(sessionId) ?? null
})
