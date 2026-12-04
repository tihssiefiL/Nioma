import { describe, expect, it } from 'vitest'
import { ARCHIVE_AFTER_DAYS, formatRelativeTime, isArchivedSession } from './relative-time'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = 1_700_000_000_000

describe('formatRelativeTime', () => {
  it('renders anything under a minute as 刚刚, including future clock skew', () => {
    expect(formatRelativeTime(NOW, NOW)).toBe('刚刚')
    expect(formatRelativeTime(NOW - 59_999, NOW)).toBe('刚刚')
    expect(formatRelativeTime(NOW + 5_000, NOW)).toBe('刚刚')
  })

  it('uses minutes and hours below a day', () => {
    expect(formatRelativeTime(NOW - MINUTE, NOW)).toBe('1 分钟前')
    expect(formatRelativeTime(NOW - 59 * MINUTE, NOW)).toBe('59 分钟前')
    expect(formatRelativeTime(NOW - HOUR, NOW)).toBe('1 小时前')
    expect(formatRelativeTime(NOW - 23 * HOUR - 59 * MINUTE, NOW)).toBe('23 小时前')
  })

  it('uses days up to the archive threshold', () => {
    expect(formatRelativeTime(NOW - DAY, NOW)).toBe('1 天前')
    expect(formatRelativeTime(NOW - 7 * DAY, NOW)).toBe('7 天前')
    expect(formatRelativeTime(NOW - 29 * DAY, NOW)).toBe('29 天前')
  })

  it('switches to month and year stamps once archive-stale', () => {
    expect(formatRelativeTime(NOW - 30 * DAY, NOW)).toBe('1 个月前')
    expect(formatRelativeTime(NOW - 40 * DAY, NOW)).toBe('1 个月前')
    expect(formatRelativeTime(NOW - 359 * DAY, NOW)).toBe('11 个月前')
    expect(formatRelativeTime(NOW - 365 * DAY, NOW)).toBe('1 年前')
  })
})

describe('isArchivedSession', () => {
  it('archives exactly at the 30-day threshold', () => {
    expect(isArchivedSession(NOW - (ARCHIVE_AFTER_DAYS * DAY - 1), NOW)).toBe(false)
    expect(isArchivedSession(NOW - ARCHIVE_AFTER_DAYS * DAY, NOW)).toBe(true)
    expect(isArchivedSession(NOW + DAY, NOW)).toBe(false)
  })
})
