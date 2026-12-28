import { describe, expect, it } from 'vitest'
import { resolveTaskResult } from './task-result'
import type { RunErrorInfo } from './run-error'

const outcome = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run' as const,
}

const repetition: RunErrorInfo = {
  category: 'provider-repetition',
  code: 'PROVIDER_REPETITION',
  title: '模型生成中断',
  message: '模型检测到重复生成，本次运行已中断。',
  resumable: true,
}

describe('TaskResult 与 Provider 中断错误（第二十一轮）', () => {
  it('repetition + 已有文件改动 → 部分完成，绝不判成功', () => {
    const result = resolveTaskResult({
      status: 'failed',
      text: '部分回答',
      changes: [{ path: 'a.ts' }],
      outcome,
      error: repetition,
      failureReason: repetition.message,
    })
    expect(result.kind).toBe('partial')
    expect(result.succeeded).toBe(false)
    expect(result.errorCategory).toBe('provider-repetition')
    expect(result.resumable).toBe(true)
    expect(result.reason).toContain('模型检测到重复生成')
    expect(result.lifecycle).toBe('failed')
  })

  it('repetition 无实际改动 → 异常中断，不声称已保留修改', () => {
    const result = resolveTaskResult({
      status: 'failed',
      text: '部分回答',
      changes: [],
      outcome,
      error: { ...repetition, message: '模型检测到重复生成，本次运行已中断。' },
    })
    expect(result.kind).toBe('interrupted')
    expect(result.succeeded).toBe(false)
    expect(result.reason).not.toContain('修改已保留')
  })

  it('存在未解决工具失败时即使有改动也保持中断而非部分完成', () => {
    const result = resolveTaskResult({
      status: 'failed',
      changes: [{ path: 'a.ts' }],
      outcome: { ...outcome, unresolvedFailures: 1, unresolvedTools: ['edit'] },
      error: repetition,
    })
    expect(result.kind).toBe('interrupted')
    expect(result.succeeded).toBe(false)
  })

  it('不可恢复错误（认证/内容策略）保持 interrupted + resumable=false', () => {
    const result = resolveTaskResult({
      status: 'failed',
      changes: [{ path: 'a.ts' }],
      outcome,
      error: {
        category: 'provider-interrupted',
        code: 'PROVIDER_INTERRUPTED',
        title: '模型身份验证失败',
        message: '模型服务拒绝了身份验证',
        resumable: false,
        rawCode: 'auth',
      },
    })
    expect(result.kind).toBe('interrupted')
    expect(result.resumable).toBe(false)
    expect(result.succeeded).toBe(false)
  })

  it('正常完成路径不受影响', () => {
    const result = resolveTaskResult({
      status: 'done',
      text: '完成了',
      outcome,
      changes: [{ path: 'a.ts' }],
    })
    expect(result.kind).toBe('completed')
    expect(result.succeeded).toBe(true)
    expect(result.errorCategory).toBeUndefined()
  })

  it('用户停止仍为 cancelled', () => {
    const result = resolveTaskResult({ status: 'stopped', text: '', outcome, error: repetition })
    expect(result.kind).toBe('cancelled')
    expect(result.succeeded).toBe(false)
  })
})
