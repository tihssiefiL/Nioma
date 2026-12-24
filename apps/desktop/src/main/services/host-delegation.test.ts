import { describe, expect, it, vi } from 'vitest'
import type { DelegationOutcome } from '@nioma/protocol'
import { delegateAgentsHostResult } from './host-delegation'
import { DelegationResultError, validateDelegationOutcomes } from './granted-delegation'

function outcome(index: number): DelegationOutcome {
  return {
    childSessionId: `child-${index}`,
    title: `任务 ${index}`,
    status: 'done',
    output: `结果 ${index}`,
    durationMs: 1000 + index,
  }
}

describe('delegateAgentsHostResult', () => {
  it('wraps the service array in the protocol { results } envelope', async () => {
    const outcomes = [outcome(1), outcome(2), outcome(3)]
    const delegation = { delegate: vi.fn(async () => outcomes) }
    const payload = {
      sessionId: 'parent-1',
      runId: 'run-1',
      items: [{ task: 'a' }, { task: 'b' }, { task: 'c' }],
    }

    const response = await delegateAgentsHostResult(delegation, payload)
    // 模拟运行时解包：旧实现直接返回数组，这里会因缺少 results 而失败。
    const unpacked = validateDelegationOutcomes(
      (response as { results?: unknown }).results,
      payload.items.length,
    )

    expect(delegation.delegate).toHaveBeenCalledWith(payload)
    expect(response).toEqual({ results: outcomes })
    expect(unpacked).toEqual(outcomes)
  })

  it('keeps the old direct-array shape failing at the runtime boundary', () => {
    // 回归守卫：如果主进程分支又退回「直接返回数组」，运行时按 result.results
    // 解包得到 undefined，必须报错而不是静默当作空结果。
    const oldResponse: unknown = [outcome(1)]
    const results = (oldResponse as { results?: unknown }).results
    expect(() => validateDelegationOutcomes(results, 1)).toThrow(DelegationResultError)
  })
})
