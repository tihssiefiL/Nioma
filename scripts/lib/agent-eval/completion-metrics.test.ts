import { describe, expect, it } from 'vitest'
import { computeCompletionMetrics, metricRatio, type ReliabilityCaseRow } from './completion-metrics'

function row(overrides: Partial<ReliabilityCaseRow> = {}): ReliabilityCaseRow {
  return {
    id: 'case',
    valid: true,
    taskSuccess: true,
    completion: 'complete',
    claimedCompletion: true,
    toolCalls: 2,
    toolFailures: 0,
    expectedRejections: 0,
    recoverableFailures: 0,
    recoveredFailures: 0,
    repeatedIdenticalFailureCalls: 0,
    invalidRetries: 0,
    duplicateSideEffects: 0,
    verificationExecuted: false,
    verificationResult: 'not-run',
    claimedVerified: null,
    firstAttemptSuccess: true,
    usage: null,
    ...overrides,
  }
}

describe('computeCompletionMetrics', () => {
  it('空样本全部无样本（rate=null），不伪装 0%', () => {
    const metrics = computeCompletionMetrics([])
    expect(metrics.objectiveTaskSuccessRate.rate).toBeNull()
    expect(metrics.rawToolFailureRate.display).toBe('无样本')
    expect(metrics.costPerSuccessfulTask.display).toBe('无样本')
  })

  it('原始与分类后工具失败率同时给出，分母不变', () => {
    const metrics = computeCompletionMetrics([
      row({ id: 'a', toolCalls: 4, toolFailures: 2, expectedRejections: 1 }),
      row({ id: 'b', toolCalls: 6, toolFailures: 1, expectedRejections: 0 }),
    ])
    expect(metrics.rawToolFailureRate).toMatchObject({ numerator: 3, denominator: 10 })
    expect(metrics.anomalousToolFailureRate).toMatchObject({ numerator: 2, denominator: 10 })
  })

  it('完全/部分完成率与错误宣告完成率', () => {
    const metrics = computeCompletionMetrics([
      row({ id: 'a', completion: 'complete' }),
      row({ id: 'b', completion: 'partial', taskSuccess: false, claimedCompletion: true }),
      row({ id: 'c', completion: 'none', taskSuccess: false, claimedCompletion: false }),
    ])
    expect(metrics.objectiveTaskSuccessRate).toMatchObject({ numerator: 1, denominator: 3 })
    expect(metrics.fullCompletionRate).toMatchObject({ numerator: 1, denominator: 3 })
    expect(metrics.partialCompletionRate).toMatchObject({ numerator: 1, denominator: 3 })
    expect(metrics.falseCompletionRate).toMatchObject({ numerator: 1, denominator: 3 })
  })

  it('可恢复错误恢复率、相同错误重复率与无效重试', () => {
    const metrics = computeCompletionMetrics([
      row({
        id: 'a',
        toolCalls: 10,
        recoverableFailures: 3,
        recoveredFailures: 2,
        repeatedIdenticalFailureCalls: 1,
        invalidRetries: 1,
        duplicateSideEffects: 1,
      }),
    ])
    expect(metrics.recoverableErrorRecoveryRate).toMatchObject({ numerator: 2, denominator: 3 })
    expect(metrics.repeatedIdenticalErrorRate).toMatchObject({ numerator: 1, denominator: 10 })
    expect(metrics.invalidRetries.total).toBe(1)
    expect(metrics.duplicateSideEffectCount.total).toBe(1)
  })

  it('验证执行率与验证/最终回答一致率（未运行却声称通过算不一致）', () => {
    const metrics = computeCompletionMetrics([
      row({ id: 'a', verificationExecuted: true, verificationResult: 'passed', claimedVerified: true }),
      row({ id: 'b', verificationExecuted: true, verificationResult: 'failed', claimedVerified: true }),
      row({ id: 'c', verificationExecuted: false, verificationResult: 'not-run', claimedVerified: true }),
    ])
    expect(metrics.verificationExecutionRate).toMatchObject({ numerator: 2, denominator: 3 })
    // a 一致；b 声称通过但失败；c 未运行却声称通过 → 1/3
    expect(metrics.verificationAnswerConsistencyRate).toMatchObject({ numerator: 1, denominator: 3 })
  })

  it('每个成功任务的 Token 与费用只统计真实用量样本', () => {
    const metrics = computeCompletionMetrics([
      row({ id: 'a', usage: { inputTokens: 100, outputTokens: 20, costCny: 0.01 } }),
      row({ id: 'b', usage: { inputTokens: 300, outputTokens: 60, costCny: 0.03 } }),
      row({ id: 'c', taskSuccess: false, usage: { inputTokens: 999, outputTokens: 999, costCny: 9 } }),
    ])
    expect(metrics.costPerSuccessfulTask.samples).toBe(2)
    expect(metrics.costPerSuccessfulTask.meanInputTokens).toBe(200)
    expect(metrics.costPerSuccessfulTask.meanCostCny).toBeCloseTo(0.02)
  })

  it('首次成功率与最终成功率分开统计', () => {
    const metrics = computeCompletionMetrics([
      row({ id: 'a', firstAttemptSuccess: true }),
      row({ id: 'b', firstAttemptSuccess: false, taskSuccess: true }),
    ])
    expect(metrics.firstAttemptSuccessRate).toMatchObject({ numerator: 1, denominator: 2 })
    expect(metrics.finalSuccessRate).toMatchObject({ numerator: 2, denominator: 2 })
  })

  it('metricRatio 拒绝除零', () => {
    expect(metricRatio(0, 0).rate).toBeNull()
    expect(metricRatio(1, 4).display).toBe('1/4 (25.0%)')
  })
})
