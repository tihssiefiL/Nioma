import { describe, expect, it } from 'vitest'
import { nextRunAt, parseTimeOfDay, validateScheduleInput } from './schedule'

const base = {
  title: '每天跑测试',
  projectId: 'p1',
  prompt: '跑一遍测试',
  kind: 'interval' as const,
  intervalMinutes: 30,
}

describe('schedule timing', () => {
  it('adds the interval to the reference time', () => {
    expect(nextRunAt(base, 1_000) - 1_000).toBe(30 * 60_000)
  })

  it('never schedules an interval below the floor', () => {
    expect(nextRunAt({ ...base, intervalMinutes: 1 }, 0)).toBe(5 * 60_000)
  })

  it('rolls a daily time to tomorrow when it already passed today', () => {
    const today = new Date(2026, 11, 7, 12, 0, 0, 0).getTime()
    const next = new Date(nextRunAt({ ...base, kind: 'daily', timeOfDay: '09:00' }, today))

    expect(next.getDate()).toBe(8)
    expect(next.getHours()).toBe(9)
    expect(next.getMinutes()).toBe(0)
  })

  it('keeps a daily time later today', () => {
    const today = new Date(2026, 11, 7, 8, 0, 0, 0).getTime()
    const next = new Date(nextRunAt({ ...base, kind: 'daily', timeOfDay: '09:30' }, today))

    expect(next.getDate()).toBe(7)
    expect(next.getHours()).toBe(9)
    expect(next.getMinutes()).toBe(30)
  })

  it('parses HH:MM and rejects malformed values', () => {
    expect(parseTimeOfDay('09:05')).toBe(545)
    expect(parseTimeOfDay('23:59')).toBe(1439)
    expect(parseTimeOfDay('24:00')).toBeNull()
    expect(parseTimeOfDay('9')).toBeNull()
    expect(parseTimeOfDay(undefined)).toBeNull()
  })
})

describe('validateScheduleInput', () => {
  it('accepts a well-formed interval task', () => {
    expect(validateScheduleInput(base)).toBeNull()
  })

  it('requires title, project and prompt', () => {
    expect(validateScheduleInput({ ...base, title: ' ' })).toContain('标题')
    expect(validateScheduleInput({ ...base, projectId: '' })).toContain('项目')
    expect(validateScheduleInput({ ...base, prompt: '' })).toContain('任务内容')
  })

  it('bounds the interval and checks the daily time format', () => {
    expect(validateScheduleInput({ ...base, intervalMinutes: 1 })).toContain('不能小于')
    expect(validateScheduleInput({ ...base, intervalMinutes: 8 * 24 * 60 })).toContain('不能超过')
    expect(validateScheduleInput({ ...base, kind: 'daily', timeOfDay: '9:00' })).toBeNull()
    expect(validateScheduleInput({ ...base, kind: 'daily', timeOfDay: '25:00' })).toContain('HH:MM')
  })
})

it('allows project-free Chat and accepts only plain Markdown export names', () => {
  const chat = { ...base, mode: 'chat' as const, projectId: '', output: 'workspace' as const }
  expect(validateScheduleInput({ ...chat, filename: '新闻-{date}.md' })).toBeNull()
  for (const filename of ['../x.md', 'C:\\news.md', '.env.md', 'x.exe', '{unknown}.md', 'a/b.md']) {
    expect(validateScheduleInput({ ...chat, filename })).toContain('文件名')
  }
  expect(validateScheduleInput({ ...chat, output: 'directory' })).toContain('目录')
  expect(validateScheduleInput({ ...chat, projectId: 'p' })).toContain('项目')
})
