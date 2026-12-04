/** Sidebar session stamps. Days read naturally up to the archive threshold
 *  ("7 天前"), then month/year granularity keeps 11px widths bounded. */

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

/** Conversations untouched for 30+ days collapse into the archive group. */
export function isArchivedSession(updatedAt: number, now: number = Date.now()): boolean {
  return now - updatedAt >= ARCHIVE_AFTER_MS
}
