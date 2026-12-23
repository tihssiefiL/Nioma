import { describe, expect, it } from 'vitest'
import {
  ARCHIVE_AFTER_DAYS,
  formatClockTime,
  formatDateTime,
  formatDurationMs,
  formatRelativeTime,
  formatRunDuration,
  isArchivedSession,
} from './relative-time'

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
  const at = (updatedAt: number, archived?: boolean) => ({ updatedAt, archived })

  it('archives exactly at the 30-day threshold', () => {
    expect(isArchivedSession(at(NOW - (ARCHIVE_AFTER_DAYS * DAY - 1)), NOW)).toBe(false)
    expect(isArchivedSession(at(NOW - ARCHIVE_AFTER_DAYS * DAY), NOW)).toBe(true)
    expect(isArchivedSession(at(NOW + DAY), NOW)).toBe(false)
  })

  it('lets a manual archive win over a fresh updatedAt', () => {
    expect(isArchivedSession(at(NOW, true), NOW)).toBe(true)
  })

  it('keeps an explicitly unarchived old session in the recent list', () => {
    // 取消归档是明确决定：60 天前的对话也不该在下一帧又被 30 天规则收回去。
    expect(isArchivedSession(at(NOW - 60 * DAY, false), NOW)).toBe(false)
  })
})

describe('formatRunDuration', () => {
  it('renders mm:ss from whole seconds and clamps negatives', () => {
    expect(formatRunDuration(0)).toBe('0:00')
    expect(formatRunDuration(7)).toBe('0:07')
    expect(formatRunDuration(59)).toBe('0:59')
    expect(formatRunDuration(60)).toBe('1:00')
    expect(formatRunDuration(125)).toBe('2:05')
    expect(formatRunDuration(3600)).toBe('60:00')
    expect(formatRunDuration(-4)).toBe('0:00')
    expect(formatRunDuration(12.8)).toBe('0:12')
  })
})

describe('formatDurationMs', () => {
  it('keeps sub-second turns in milliseconds instead of rounding to zero', () => {
    expect(formatDurationMs(0)).toBe('0 毫秒')
    expect(formatDurationMs(240)).toBe('240 毫秒')
    expect(formatDurationMs(999)).toBe('999 毫秒')
  })

  it('uses one decimal below a minute', () => {
    expect(formatDurationMs(1000)).toBe('1.0 秒')
    expect(formatDurationMs(12_400)).toBe('12.4 秒')
    expect(formatDurationMs(59_940)).toBe('59.9 秒')
  })

  it('switches to minutes and hours, padding the seconds', () => {
    expect(formatDurationMs(60_000)).toBe('1 分 00 秒')
    expect(formatDurationMs(187_000)).toBe('3 分 07 秒')
    expect(formatDurationMs(3_600_000)).toBe('1 小时 0 分')
    expect(formatDurationMs(4_320_000)).toBe('1 小时 12 分')
  })

  it('clamps negative and non-finite input', () => {
    expect(formatDurationMs(-10)).toBe('0 毫秒')
    expect(formatDurationMs(Number.NaN)).toBe('0 毫秒')
  })
})

describe('formatClockTime', () => {
  it('renders a zero-padded local HH:MM stamp', () => {
    const stamp = new Date(2026, 11, 5, 9, 7, 30).getTime()
    expect(formatClockTime(stamp)).toBe('09:07')
  })

  it('returns an empty string for an invalid timestamp', () => {
    expect(formatClockTime(Number.NaN)).toBe('')
  })
})

describe('formatDateTime', () => {
  it('renders a local YYYY-MM-DD HH:MM stamp', () => {
    const stamp = new Date(2026, 11, 5, 9, 7, 30).getTime()
    expect(formatDateTime(stamp)).toBe('2026-12-05 09:07')
  })

  it('returns an empty string for an invalid timestamp', () => {
    expect(formatDateTime(Number.NaN)).toBe('')
  })
})
