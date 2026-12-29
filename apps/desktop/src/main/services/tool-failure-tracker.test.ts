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

describe('第二十二轮 P0：失败记录身份与展示摘要分离 F1–F8', () => {
  const edit = (path: string, oldText: string, newText: string) => ({
    path,
    edits: [{ oldText, newText }],
  })

  it('F1 同路径不同编辑意图：后续无关编辑成功不能清除此前失败', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'edit',
      input: edit('src/a.ts', 'x', 'y'),
      isError: true,
      message: 'oldText not found',
    })
    tracker.apply({
      toolName: 'edit',
      input: edit('src/a.ts', 'foo', 'bar'),
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(1)
    expect(tracker.entries()[0]?.target).toBe('path=src/a.ts')
    expect(tracker.entries()[0]?.message).toContain('oldText not found')
  })

  it('F2 相同路径前缀超过 120 字符：不同文件互不清除失败证据', () => {
    const prefix = `src/${'shared-segment-'.repeat(10)}`
    const pathA = `${prefix}alpha.ts`
    const pathB = `${prefix}beta.ts`
    expect(pathA.slice(0, 120)).toBe(pathB.slice(0, 120))
    expect(pathA.length).toBeGreaterThan(120)
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'edit',
      input: edit(pathA, 'a', 'b'),
      isError: true,
      message: 'ENOENT',
    })
    tracker.apply({
      toolName: 'edit',
      input: edit(pathB, 'a', 'b'),
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(1)
    expect(tracker.entries()[0]?.target).toContain('alpha.ts')
    expect(tracker.entries()[0]?.target).not.toContain('beta.ts')
    expect(tracker.entries()[0]?.target?.length).toBeLessThanOrEqual(130)
  })

  it('F3 同路径不同写入内容：后续写入其他内容不能清除失败', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'write',
      input: { path: 'src/config.ts', content: 'export const mode = "a"\n' },
      isError: true,
      message: 'write failed: transient io error',
    })
    tracker.apply({
      toolName: 'write',
      input: { path: 'src/config.ts', content: 'export const mode = "b"\n' },
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(1)
    tracker.apply({
      toolName: 'write',
      input: { path: 'src/config.ts', content: 'export const mode = "a"\n' },
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(0)
  })

  it('F4 同一编辑意图后续成功：只清除对应失败', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'edit',
      input: edit('src/a.ts', 'const x = 1', 'const x = 2'),
      isError: true,
      message: 'oldText not found',
    })
    tracker.apply({
      toolName: 'edit',
      input: edit('src/a.ts', 'const x = 1', 'const x = 2'),
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(0)
  })

  it('F5 不同工作目录执行同名命令：互不清除', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'bash',
      input: { command: 'bun test', cwd: '/tmp/project-a' },
      isError: true,
      message: '1 failed',
    })
    tracker.apply({
      toolName: 'bash',
      input: { command: 'bun test', cwd: '/tmp/project-b' },
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(1)
    expect(tracker.entries()[0]?.target).toContain('/tmp/project-a')
    tracker.apply({
      toolName: 'bash',
      input: { command: 'bun test', cwd: '/tmp/project-a' },
      isError: false,
      message: 'ok',
    })
    expect(tracker.size).toBe(0)
  })

  it('F6 连续多个独立失败：同文件不同编辑意图各自保留且有界', () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({
      toolName: 'edit',
      input: edit('src/a.ts', 'one', 'two'),
      isError: true,
      message: '错误 1',
    })
    tracker.apply({
      toolName: 'edit',
      input: edit('src/a.ts', 'three', 'four'),
      isError: true,
      message: '错误 2',
    })
    expect(tracker.size).toBe(2)
    expect(tracker.entries().map((item) => item.message)).toEqual(['错误 1', '错误 2'])
  })

  it('F7 恢复后再次失败：重新记录失败证据', () => {
    const tracker = new ToolFailureTracker()
    const input = edit('src/a.ts', 'old', 'new')
    tracker.apply({ toolName: 'edit', input, isError: true, message: '第一次失败' })
    tracker.apply({ toolName: 'edit', input, isError: false, message: 'ok' })
    expect(tracker.size).toBe(0)
    tracker.apply({ toolName: 'edit', input, isError: true, message: '第二次失败' })
    expect(tracker.size).toBe(1)
    expect(tracker.entries()[0]?.message).toContain('第二次失败')
  })

  it('F8 压缩后提醒仍然准确：只展示未解决失败，有界且不泄露正文/长目标', () => {
    const tracker = new ToolFailureTracker()
    const longPath = `src/${'deep/'.repeat(40)}secret.ts`
    const trackerFailureInput = {
      path: longPath,
      edits: [{ oldText: '机密原文'.repeat(80), newText: '机密新文'.repeat(80) }],
    }
    tracker.apply({
      toolName: 'edit',
      input: trackerFailureInput,
      isError: true,
      message: `未找到目标 ${'x'.repeat(600)}`,
    })
    tracker.apply({
      toolName: 'edit',
      input: edit('src/other.ts', 'a', 'b'),
      isError: false,
      message: 'ok',
    })
    const reminder = formatFailureContinuityReminder(tracker.entries())!
    expect(reminder).toContain('path=src/')
    expect(reminder).toContain('未找到目标')
    expect(reminder).not.toContain('机密原文')
    expect(reminder).not.toContain('机密新文')
    expect(reminder).not.toContain('x'.repeat(200))
    expect(tracker.entries()[0]?.target?.length).toBeLessThanOrEqual(130)
    expect(reminder.length).toBeLessThan(1400)
  })
})
