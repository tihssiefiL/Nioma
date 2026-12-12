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

/**
 * 需要用户注意的需求分析会话阶段。
 *
 * 与 unviewed 一样只在内存：它表达的是「主进程推送的最新阶段」，重启后
 * 逢会话被打开时重新登记（`AnalysisFlow` 加载时会写入）。
 */
export const analysisAttentionAtom = atom<
  Map<string, 'awaiting_approval' | 'verifying' | 'failed' | 'completed'>
>(new Map())

/** Every session that needs a sidebar indicator; idle sessions are absent. */
export const sessionIndicatorAtom = atom<Map<string, SessionIndicatorStatus>>((get) =>
  deriveSessionIndicators({
    chats: get(sessionChatsAtom),
    pending: get(pendingInteractionsAtom),
    unviewed: get(unviewedSessionsAtom),
    analysis: get(analysisAttentionAtom),
  }),
)

/** 更新一个分析会话的注意力阶段；传 null 表示它不再需要提醒。 */
export function setAnalysisAttention(
  sessionId: string,
  stage: 'awaiting_approval' | 'verifying' | 'failed' | 'completed' | null,
): void {
  const current = store().get(analysisAttentionAtom)
  if (stage === null) {
    if (!current.has(sessionId)) return
    const next = new Map(current)
    next.delete(sessionId)
    store().set(analysisAttentionAtom, next)
    return
  }
  if (current.get(sessionId) === stage) return
  const next = new Map(current)
  next.set(sessionId, stage)
  store().set(analysisAttentionAtom, next)
}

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
