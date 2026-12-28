import { describe, expect, it } from 'vitest'
import { resolveTaskResult } from './task-result'
import { remoteRunSucceeded, toRemoteTaskResult } from './remote'
import type { TurnOutcomeSummary } from './runtime'

const outcome = (overrides: Partial<TurnOutcomeSummary> = {}): TurnOutcomeSummary => ({
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
  ...overrides,
})

describe('Remote 结构化任务结果（与桌面 TaskResult 一致）', () => {
  it('正常完成', () => {
    const remote = toRemoteTaskResult({ status: 'done', text: '完成了', outcome: outcome() })
    expect(remote).toMatchObject({ kind: 'completed', lifecycle: 'done', succeeded: true })
    expect(remoteRunSucceeded({ lastRunStatus: 'done', lastTaskResult: remote })).toBe(true)
  })

  it('部分完成 / 未解决失败 / 验收失败 / 未验收 / 待确认 / 取消 / 异常中断均可区分', () => {
    const partial = toRemoteTaskResult({
      status: 'done',
      text: '完成一部分',
      outcome: outcome({ unresolvedFailures: 1, unresolvedTools: ['edit'] }),
      changes: [{ path: 'a.ts' }],
    })
    expect(partial.kind).toBe('partial')
    expect(partial.succeeded).toBe(false)

    const unresolved = toRemoteTaskResult({
      status: 'done',
      text: '完成',
      outcome: outcome({ unresolvedFailures: 1, unresolvedTools: ['edit'] }),
    })
    expect(unresolved.kind).toBe('unresolved-failures')

    const verifyFailed = toRemoteTaskResult({
      status: 'failed',
      text: '测试未通过',
      outcome: outcome({ verification: 'failed', verificationConfigured: true }),
    })
    expect(verifyFailed.kind).toBe('verification-failed')

    const verifyNotRun = toRemoteTaskResult({
      status: 'done',
      text: '完成',
      outcome: outcome({ verification: 'not-run', verificationConfigured: true }),
    })
    expect(verifyNotRun.kind).toBe('verification-not-run')

    const unconfirmed = toRemoteTaskResult({ status: 'done', text: '', outcome: outcome() })
    expect(unconfirmed.kind).toBe('unconfirmed')

    const cancelled = toRemoteTaskResult({ status: 'stopped', text: '', outcome: outcome() })
    expect(cancelled.kind).toBe('cancelled')

    const interrupted = toRemoteTaskResult({ status: 'failed', text: '运行时异常退出' })
    expect(interrupted.kind).toBe('interrupted')
    expect(interrupted.succeeded).toBe(false)
  })

  it('reason 不携带括号内的错误详情/路径，旧客户端兼容回退 lastRunStatus', () => {
    const remote = toRemoteTaskResult({
      status: 'done',
      text: '完成',
      outcome: outcome({
        unresolvedFailures: 1,
        unresolvedTools: ['edit'],
        unresolvedDetails: ['edit(/secret/path/file.ts): 失败'],
      }),
    })
    expect(remote.reason).not.toContain('/secret/path')
    expect(remote.reason.length).toBeLessThanOrEqual(120)
    expect(remoteRunSucceeded({ lastRunStatus: 'done' })).toBe(true)
    expect(remoteRunSucceeded({ lastRunStatus: 'failed' })).toBe(false)
  })

  it('与桌面 resolveTaskResult 判定一致（抽样对照）', () => {
    const cases = [
      { status: 'done' as const, text: 'ok', outcome: outcome() },
      { status: 'done' as const, text: '', outcome: outcome() },
      { status: 'stopped' as const, text: 'x', outcome: outcome() },
      { status: 'failed' as const, text: 'x', outcome: outcome({ verification: 'failed' }) },
      { status: 'failed' as const, text: 'x', outcome: outcome() },
    ]
    for (const item of cases) {
      const desktop = resolveTaskResult(item)
      const remote = toRemoteTaskResult(item)
      expect(remote.kind).toBe(desktop.kind)
      expect(remote.lifecycle).toBe(desktop.lifecycle)
      expect(remote.succeeded).toBe(desktop.succeeded)
      expect(remote.verified).toBe(desktop.verified)
      expect(remote.unresolvedFailures).toBe(desktop.unresolvedFailures)
    }
  })
})
