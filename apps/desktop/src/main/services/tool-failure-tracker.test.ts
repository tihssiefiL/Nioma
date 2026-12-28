/**
 * 第二十轮 P0：同名工具不同目标的未解决失败证据保护（T1–T8）。
 */
import { describe, expect, it } from 'vitest'
import { ToolFailureTracker, toolFailureTarget } from './tool-failure-tracker'
import { formatFailureContinuityReminder } from './prompt-context'

describe('同名工具不同目标的失败证据保护 T1–T8', () => {
  it('T1 edit 文件 A 失败、edit 文件 B 成功：A 的失败证据保留', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'edit',
      input: { path: 'src/a.ts' },
      isError: true,
      message: 'ENOENT src/a.ts',
    })
    tracker.apply({
      toolName: 'edit',
      input: { path: 'src/b.ts' },
      isError: false,
      message: 'ok',
    })
    expect(tracker.entries()).toHaveLength(1)
    expect(tracker.entries()[0]?.target).toBe('path=src/a.ts')
    expect(tracker.entries()[0]?.message).toContain('ENOENT')
  })

  it('T2 同一目标后续成功才清除对应失败', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({ toolName: 'edit', input: { path: 'src/a.ts' }, isError: true, message: '失败' })
    tracker.apply({ toolName: 'edit', input: { path: 'src/b.ts' }, isError: true, message: '失败 B' })
    tracker.apply({ toolName: 'edit', input: { path: 'src/a.ts' }, isError: false, message: 'ok' })
    expect(tracker.entries().map((f) => f.target)).toEqual(['path=src/b.ts'])
  })

  it('T3 同名 bash 不同命令：一条失败不会被另一条成功清掉', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'bash',
      input: { command: 'bun test' },
      isError: true,
      message: '1 failed',
    })
    tracker.apply({
      toolName: 'bash',
      input: { command: 'ls' },
      isError: false,
      message: 'ok',
    })
    expect(tracker.entries()).toHaveLength(1)
    expect(tracker.entries()[0]?.target).toBe('command=bun test')
  })

  it('T4 同一命令重试成功后清除失败', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({ toolName: 'bash', input: { command: 'bun test' }, isError: true, message: '1 failed' })
    tracker.apply({ toolName: 'bash', input: { command: 'bun   test' }, isError: false, message: 'ok' })
    expect(tracker.entries()).toHaveLength(0)
  })

  it('T5 无目标工具：失败后成功清除；不会清掉有目标条目', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({ toolName: 'taskList', input: {}, isError: true, message: '失败' })
    expect(tracker.entries()).toHaveLength(1)
    tracker.apply({ toolName: 'taskList', input: {}, isError: false, message: 'ok' })
    expect(tracker.entries()).toHaveLength(0)

    tracker.apply({ toolName: 'taskSetStatus', input: { id: 't1' }, isError: true, message: '失败' })
    tracker.apply({ toolName: 'taskSetStatus', input: {}, isError: false, message: 'ok' })
    expect(tracker.entries()).toHaveLength(1)
  })

  it('T6 目标提取覆盖 path/command/url/sessionId，并对超长输入有界', () => {
    expect(toolFailureTarget({ path: 'src\\a.ts' })).toBe('path=src/a.ts')
    expect(toolFailureTarget({ command: 'echo   hi' })).toBe('command=echo hi')
    expect(toolFailureTarget({ url: 'https://example.com/a' })).toBe('url=https://example.com/a')
    expect(toolFailureTarget({ sessionId: 's1' })).toBe('sessionId=s1')
    expect(toolFailureTarget({ command: 'x'.repeat(500) })?.length).toBeLessThanOrEqual(130)
    expect(toolFailureTarget(null)).toBeUndefined()
  })

  it('T7 有界：最多保留 8 个不同目标，淘汰最旧', () => {
    const tracker = new ToolFailureTracker(8)
    for (let i = 0; i < 12; i += 1) {
      tracker.apply({ toolName: 'edit', input: { path: `f${i}.ts` }, isError: true, message: `e${i}` })
    }
    expect(tracker.size).toBe(8)
    expect(tracker.entries().map((f) => f.target)).toContain('path=f11.ts')
    expect(tracker.entries().map((f) => f.target)).not.toContain('path=f0.ts')
  })

  it('T8 提醒带上目标且保持有界（最多 4 条、每条 120 字）', () => {
    const failures = Array.from({ length: 10 }, (_, i) => ({
      toolName: 'edit',
      target: `path=src/f${i}.ts`,
      message: `失败 ${i} ` + 'x'.repeat(300),
    }))
    const reminder = formatFailureContinuityReminder(failures)!
    expect(reminder).toContain('edit（path=src/f0.ts）')
    expect(reminder.match(/edit（/g)).toHaveLength(4)
    expect(reminder.length).toBeLessThan(1400)
  })
})
