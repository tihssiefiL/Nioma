/** Sidebar session stamps. Days read naturally up to the archive threshold
 *  ("7 天前"), then month/year granularity keeps 11px widths bounded. */

import type { SessionInfo } from '@nioma/protocol'

export const ARCHIVE_AFTER_DAYS = 30
export const ARCHIVE_AFTER_MS = ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function formatRelativeTime(updatedAt: number, now: number = Date.now()): string {
  // Negative diffs (clock skew, future timestamps) fall back to 刚刚.
  const age = Math.max(0, now - updatedAt)

  if (age < MINUTE) return '刚刚'

  const minutes = Math.floor(age / MINUTE)
  if (minutes < 60) return `${minutes} 分钟前`

  const hours = Math.floor(age / HOUR)
  if (hours < 24) return `${hours} 小时前`

  const days = Math.floor(age / DAY)
  if (days < ARCHIVE_AFTER_DAYS) return `${days} 天前`

  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月前`

  return `${Math.floor(days / 365)} 年前`
}

/** Conversations untouched for 30+ days collapse into the archive group,
 *  unless the user archived or unarchived one by hand — see
 *  `SessionInfo.archived` for the three states. 星标不参与这个判断：它是标记，
 *  不是「别收起来」的开关。 */
export function isArchivedSession(
  session: Pick<SessionInfo, 'updatedAt' | 'archived'>,
  now: number = Date.now(),
): boolean {
  if (session.archived === true) return true
  // 取消归档是一次明确的决定：60 天前的对话也不该在下一帧又被自动收回去。
  if (session.archived === false) return false
  return now - session.updatedAt >= ARCHIVE_AFTER_MS
}

/** Running-turn clock: mm:ss once past a minute, otherwise 0:ss. */
export function formatRunDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Finished-turn duration for the message footer. Sub-second turns stay in
 * milliseconds (rounding to "0.0 秒" would look like a failure to measure),
 * and anything past an hour drops the seconds to stay short.
 */
export function formatDurationMs(durationMs: number): string {
  const total = Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0
  if (total < 1000) return `${total} 毫秒`
  if (total < 60_000) return `${(total / 1000).toFixed(1)} 秒`

  const seconds = Math.round(total / 1000)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${String(seconds % 60).padStart(2, '0')} 秒`

  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

/** Local wall-clock stamp (HH:MM) for when a turn started. */
export function formatClockTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 完整本地日期时间（YYYY-MM-DD HH:MM），消息底部的发送 / 轮次时间。 */
export function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day} ${formatClockTime(timestamp)}`
}
