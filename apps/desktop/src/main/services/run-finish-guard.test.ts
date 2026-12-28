import { describe, expect, it } from 'vitest'
import { RunFinishGuard } from './run-finish-guard'
import { buildRuntimeCrashEvents, RUNTIME_CRASH_TEXT } from './runtime-crash'

describe('RunFinishGuard（run.finished 幂等）', () => {
  it('同一 runId 首次允许、后续重复拒绝', () => {
    const guard = new RunFinishGuard()
    expect(guard.markFinished('run-1')).toBe(true)
    expect(guard.markFinished('run-1')).toBe(false)
    expect(guard.markFinished('run-2')).toBe(true)
    expect(guard.size).toBe(2)
  })

  it('有界淘汰最旧记录，不无限增长', () => {
    const guard = new RunFinishGuard(16)
    for (let i = 0; i < 20; i += 1) expect(guard.markFinished(`r${i}`)).toBe(true)
    expect(guard.size).toBe(16)
    expect(guard.has('r0')).toBe(false)
    expect(guard.has('r19')).toBe(true)
  })

  it('空 runId 不拦截（兼容异常事件）', () => {
    const guard = new RunFinishGuard()
    expect(guard.markFinished('')).toBe(true)
    expect(guard.size).toBe(0)
  })
})

describe('buildRuntimeCrashEvents（运行时异常退出终态合成）', () => {
  it('为每个活跃 run 生成唯一 failed 终态事件并去重', () => {
    const events = buildRuntimeCrashEvents(
      [
        { runId: 'r1', sessionId: 's1' },
        { runId: 'r1', sessionId: 's1' },
        { runId: 'r2', sessionId: 's2' },
        { runId: '', sessionId: 's3' },
      ],
      { now: () => 1234 },
    )
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      type: 'run.finished',
      runId: 'r1',
      sessionId: 's1',
      status: 'failed',
      text: RUNTIME_CRASH_TEXT,
      finishedAt: 1234,
    })
    expect(events[1]?.runId).toBe('r2')
  })

  it('没有活跃 run 时返回空数组', () => {
    expect(buildRuntimeCrashEvents([])).toEqual([])
  })
})
