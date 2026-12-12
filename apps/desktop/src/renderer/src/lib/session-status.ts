import type { InteractionRequest } from '@nioma/protocol'
import type { ChatStatus } from '../atoms/chat-atoms'

/**
 * Sidebar indicator for one conversation, highest priority first.
 * Priority: blocked > running > failed > completed.
 *
 * `blocked` wins over `running` because a run that waits on the user is doing
 * nothing until answered; `failed` is terminal and only shows while the user
 * has not started a new turn on that session.
 */
export type SessionIndicatorStatus = 'blocked' | 'running' | 'failed' | 'completed'

/** How the sidebar expresses state: left accent bar, trailing tag, or nothing. */
export type SessionStatusStyle = 'bar' | 'tag' | 'off'

export const SESSION_STATUS_LABELS: Record<SessionIndicatorStatus, string> = {
  blocked: '待回复',
  running: '执行中',
  failed: '失败',
  completed: '未读',
}

/** Short hint used in the settings panel and as the row's tooltip. */
export const SESSION_STATUS_HINTS: Record<SessionIndicatorStatus, string> = {
  blocked: '等待你确认或回答',
  running: '正在执行',
  failed: '上一轮失败或中断，可以重试',
  completed: '已完成但你还没看',
}

export interface SessionIndicatorInput {
  /** Per-session chat caches; background sessions are included. */
  chats: ReadonlyMap<string, { status: ChatStatus }>
  /** Outstanding approvals / ask_user dialogs. */
  pending: readonly InteractionRequest[]
  /** Sessions whose last finished turn the user has not looked at. */
  unviewed: ReadonlySet<string>
  /**
   * 需求分析会话里需要用户注意的阶段。
   *
   * 报四种：等你确认计划或验收（映射为 blocked、「待回复」）、失败、已完成。
   * 评估与执行中不报：那些有自己在跑的过程，少一个噪声信号。
   */
  analysis?: ReadonlyMap<
    string,
    'awaiting_approval' | 'verifying' | 'failed' | 'completed'
  >
}

/** The session a pending interaction belongs to. */
export function interactionSessionId(request: InteractionRequest): string {
  if (request.kind === 'approval') return request.approval.sessionId
  if (request.kind === 'plan') return request.plan.sessionId
  return request.askUser.sessionId
}

/**
 * Pure derivation of the sidebar status map. Sessions absent from the map are
 * idle and render exactly as before, so a quiet sidebar stays quiet.
 *
 * `pending` is applied first: an interaction can outlive the chat cache it
 * belongs to (renderer reload restores requests before history loads), and a
 * dialog waiting on the user must never be hidden by a missing cache entry.
 */
export function deriveSessionIndicators(input: SessionIndicatorInput): Map<string, SessionIndicatorStatus> {
  const map = new Map<string, SessionIndicatorStatus>()

  for (const request of input.pending) {
    const sessionId = interactionSessionId(request)
    if (sessionId) map.set(sessionId, 'blocked')
  }

  // 需求分析：计划等你确认、执行完等你验收，是最该被看见的两刻，
  // 复用 blocked「待回复」的语义与样式。
  for (const [sessionId, stage] of input.analysis ?? []) {
    if (stage === 'awaiting_approval' || stage === 'verifying') {
      if (!map.has(sessionId)) map.set(sessionId, 'blocked')
    } else if (stage === 'failed') {
      if (!map.has(sessionId)) map.set(sessionId, 'failed')
    } else if (stage === 'completed') {
      if (!map.has(sessionId)) map.set(sessionId, 'completed')
    }
  }

  for (const [sessionId, chat] of input.chats) {
    if (map.has(sessionId)) continue
    if (chat.status === 'streaming' || chat.status === 'running') {
      map.set(sessionId, 'running')
    } else if (chat.status === 'failed' || chat.status === 'interrupted') {
      map.set(sessionId, 'failed')
    } else if (input.unviewed.has(sessionId)) {
      map.set(sessionId, 'completed')
    }
  }

  // Unread marks survive cache eviction (deleted-then-restored panes), and a
  // restored request list may arrive before any cache exists.
  for (const sessionId of input.unviewed) {
    if (!map.has(sessionId)) map.set(sessionId, 'completed')
  }

  return map
}
