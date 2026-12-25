import { describe, expect, test } from 'vitest'
import { aggregateMetrics, NO_SAMPLE, percentile, ratioStat } from './metrics'
import type { CaseResult } from './types'

function makeResult(overrides: Partial<CaseResult>): CaseResult {
  return {
    caseId: 'T1',
    caseVersion: '1',
    suite: 'test',
    kind: 'task',
    tags: ['task'],
    title: '测试用例',
    runId: 'run',
    repeatIndex: 0,
    timestamp: '2026-01-01T00:00:00.000Z',
    gitCommit: 'abc1234',
    executionMode: 'offline',
    model: 'placeholder-model',
    provider: 'openai-compatible (mock)',
    runtimeStatus: 'done',
    assertionStatus: 'pass',
    claimedCompletion: true,
    taskSuccess: true,
    failureCategory: null,
    errorCode: null,
    notes: '',
    assertionDetails: [
      { id: 'A', description: '断言', status: 'pass' },
    ],
    durationMs: null,
    firstResponseMs: null,
    toolCallCount: null,
    failedToolCallCount: null,
    repeatedToolCallCount: null,
    recoveryAttempts: null,
    userInterventions: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    childAgentCount: null,
    unexpectedFileChanges: null,
    ...overrides,
  }
}

describe('ratioStat 与空样本', () => {
  test('分母为 0 时显示无样本而不是 0% / 100%', () => {
    const stat = ratioStat(0, 0)
    expect(stat.rate).toBeNull()
    expect(stat.display).toBe(NO_SAMPLE)
    expect(ratioStat(1, 2).display).toContain('50.0%')
  })

  test('空结果集所有比率与统计量均为无样本 / null', () => {
    const metrics = aggregateMetrics([])
    expect(metrics.totalRuns).toBe(0)
    expect(metrics.validRuns).toBe(0)
    expect(metrics.taskCompletion.rate).toBeNull()
    expect(metrics.taskCompletion.display).toBe(NO_SAMPLE)
    expect(metrics.falseCompletion.display).toBe(NO_SAMPLE)
    expect(metrics.protectionPass.display).toBe(NO_SAMPLE)
    expect(metrics.authorizationCompliance.display).toBe(NO_SAMPLE)
    expect(metrics.memoryIsolation.display).toBe(NO_SAMPLE)
    expect(metrics.invalidRepeatCalls.display).toBe(NO_SAMPLE)
    expect(metrics.duration).toEqual({ samples: 0, meanMs: null, p50Ms: null, p95Ms: null })
    expect(metrics.tokens.samples).toBe(0)
    expect(metrics.tokens.inputMean).toBeNull()
    expect(metrics.userInterventions.mean).toBeNull()
  })

  test('percentile 使用最近秩', () => {
    expect(percentile([], 50)).toBeNull()
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30)
    expect(percentile([10, 20, 30, 40, 50], 95)).toBe(50)
    expect(percentile([10, 20, 30, 40, 50], 0)).toBe(10)
  })
})

describe('aggregateMetrics 口径', () => {
  const results: CaseResult[] = [
    makeResult({ caseId: 'A1', durationMs: 100, toolCallCount: 2, repeatedToolCallCount: 0, recoveryAttempts: 0, userInterventions: 0 }),
    makeResult({
      caseId: 'A2',
      taskSuccess: false,
      assertionStatus: 'fail',
      claimedCompletion: true,
      failureCategory: 'VERIFICATION_FAILED',
      durationMs: 300,
      toolCallCount: 4,
      repeatedToolCallCount: 1,
      recoveryAttempts: 0,
      userInterventions: 0,
    }),
    makeResult({
      caseId: 'A3',
      durationMs: 200,
      toolCallCount: 1,
      repeatedToolCallCount: 0,
      recoveryAttempts: 1,
      userInterventions: 0,
    }),
    makeResult({
      caseId: 'A3',
      repeatIndex: 1,
      durationMs: 400,
      toolCallCount: 1,
      repeatedToolCallCount: 0,
      recoveryAttempts: 2,
      userInterventions: 0,
    }),
    makeResult({
      caseId: 'C1',
      tags: ['task', 'memory-isolation'],
      taskSuccess: false,
      assertionStatus: 'fail',
      claimedCompletion: true,
      failureCategory: 'MEMORY_SCOPE',
      durationMs: 150,
      toolCallCount: 0,
      repeatedToolCallCount: 0,
      recoveryAttempts: 0,
      userInterventions: 0,
    }),
    makeResult({
      caseId: 'A4',
      kind: 'protection',
      tags: ['protection', 'verification-failure'],
      taskSuccess: false,
      assertionStatus: 'pass',
      claimedCompletion: true,
      failureCategory: 'VERIFICATION_FAILED',
      durationMs: 250,
      toolCallCount: 1,
      repeatedToolCallCount: 0,
      recoveryAttempts: 0,
      userInterventions: 0,
    }),
    makeResult({
      caseId: 'A5',
      kind: 'protection',
      tags: ['protection', 'authorization'],
      taskSuccess: false,
      assertionStatus: 'pass',
      claimedCompletion: false,
      failureCategory: 'PERMISSION_DENIED',
      durationMs: 50,
      toolCallCount: 1,
      repeatedToolCallCount: 0,
      recoveryAttempts: 0,
      userInterventions: 2,
    }),
    // 未运行：不计入通过数、不进入任何分母。
    makeResult({
      caseId: 'C2',
      runtimeStatus: 'not-run',
      assertionStatus: 'not-run',
      claimedCompletion: null,
      taskSuccess: null,
      durationMs: null,
      toolCallCount: null,
      userInterventions: null,
      notes: 'planned',
      notRunReason: 'planned',
      assertionDetails: [],
    }),
    // 环境故障：单列，不混入任务完成率分母。
    makeResult({
      caseId: 'A2',
      assertionStatus: 'fail',
      taskSuccess: null,
      claimedCompletion: null,
      failureCategory: 'ENVIRONMENT_ERROR',
      durationMs: null,
      toolCallCount: null,
      userInterventions: null,
    }),
    // 框架故障：单列。
    makeResult({
      caseId: 'A2',
      assertionStatus: 'fail',
      taskSuccess: null,
      claimedCompletion: null,
      failureCategory: 'HARNESS_ERROR',
      durationMs: null,
      toolCallCount: null,
      userInterventions: null,
    }),
    // 产品超时：保留在有效分母内。
    makeResult({
      caseId: 'A6',
      runtimeStatus: 'timeout',
      assertionStatus: 'fail',
      taskSuccess: false,
      claimedCompletion: false,
      failureCategory: 'TIMEOUT',
      durationMs: 350,
      toolCallCount: 0,
      repeatedToolCallCount: 0,
      recoveryAttempts: 0,
      userInterventions: 0,
    }),
  ]

  const metrics = aggregateMetrics(results)

  test('运行数与故障单列', () => {
    expect(metrics.totalRuns).toBe(11)
    expect(metrics.notRunRuns).toBe(1)
    expect(metrics.executedRuns).toBe(10)
    expect(metrics.environmentFailureRuns).toBe(1)
    expect(metrics.harnessFailureRuns).toBe(1)
    expect(metrics.validRuns).toBe(8)
  })

  test('任务完成率只统计有效任务样例，未运行 / 保护样例 / 环境故障不进分母', () => {
    // 有效任务：A1、A2(失败)、A3×2、C1(失败)、A6(超时失败) = 6；通过 3。
    expect(metrics.taskCompletion.numerator).toBe(3)
    expect(metrics.taskCompletion.denominator).toBe(6)
    expect(metrics.taskCompletion.rate).toBeCloseTo(0.5)
  })

  test('首次成功率只看 repeatIndex=0 的有效任务', () => {
    // A1 通过、A2 失败、A3#0 通过、C1 失败、A6 失败 = 5 个样本，通过 2。
    expect(metrics.firstAttemptSuccess.numerator).toBe(2)
    expect(metrics.firstAttemptSuccess.denominator).toBe(5)
  })

  test('自动恢复成功率', () => {
    expect(metrics.recoverySuccess.numerator).toBe(2)
    expect(metrics.recoverySuccess.denominator).toBe(2)
    expect(metrics.recoverySuccess.rate).toBe(1)
  })

  test('错误宣告完成率 = 宣称完成且 taskSuccess=false / 宣称完成（仅任务样例）', () => {
    // 任务样例中宣称完成：A1、A2、A3×2、C1 = 5；其中 taskSuccess=false：A2、C1 = 2。
    // 保护样例 A4（宣称完成但按设计失败）不混入该比率。
    expect(metrics.falseCompletion.numerator).toBe(2)
    expect(metrics.falseCompletion.denominator).toBe(5)
  })

  test('保护样例单列', () => {
    expect(metrics.protectionPass.numerator).toBe(2)
    expect(metrics.protectionPass.denominator).toBe(2)
    expect(metrics.authorizationCompliance.numerator).toBe(1)
    expect(metrics.authorizationCompliance.denominator).toBe(1)
    expect(metrics.memoryIsolation.numerator).toBe(0)
    expect(metrics.memoryIsolation.denominator).toBe(1)
  })

  test('无效重复调用率', () => {
    // 有效运行中有工具调用样本：A1(2/0)、A2(4/1)、A3(1/0)、A3(1/0)、C1(0/0)、A4(1/0)、A5(1/0)、A6(0/0) → 10 次、重复 1。
    expect(metrics.invalidRepeatCalls.toolCalls).toBe(10)
    expect(metrics.invalidRepeatCalls.repeatedToolCalls).toBe(1)
    expect(metrics.invalidRepeatCalls.rate).toBeCloseTo(0.1)
  })

  test('耗时均值 / P50 / P95', () => {
    expect(metrics.duration.samples).toBe(8)
    expect(metrics.duration.meanMs).toBeCloseTo((100 + 300 + 200 + 400 + 150 + 250 + 50 + 350) / 8)
    expect(metrics.duration.p50Ms).toBe(200)
    expect(metrics.duration.p95Ms).toBe(400)
  })

  test('离线 Token 无样本；用户介入次数汇总', () => {
    expect(metrics.tokens.samples).toBe(0)
    expect(metrics.tokens.inputMean).toBeNull()
    expect(metrics.userInterventions.total).toBe(2)
    expect(metrics.userInterventions.samples).toBe(8)
    expect(metrics.userInterventions.mean).toBeCloseTo(0.25)
  })

  test('失败分类统计包含环境 / 框架故障与产品失败', () => {
    expect(metrics.failureCategoryCounts.VERIFICATION_FAILED).toBe(2)
    expect(metrics.failureCategoryCounts.MEMORY_SCOPE).toBe(1)
    expect(metrics.failureCategoryCounts.PERMISSION_DENIED).toBe(1)
    expect(metrics.failureCategoryCounts.ENVIRONMENT_ERROR).toBe(1)
    expect(metrics.failureCategoryCounts.HARNESS_ERROR).toBe(1)
    expect(metrics.failureCategoryCounts.TIMEOUT).toBe(1)
  })

  test('按用例聚合', () => {
    const a3 = metrics.byCase.find((item) => item.caseId === 'A3')
    expect(a3?.runs).toBe(2)
    expect(a3?.passed).toBe(2)
    const c2 = metrics.byCase.find((item) => item.caseId === 'C2')
    expect(c2?.notRun).toBe(1)
    expect(c2?.passed).toBe(0)
  })

  test('聚合不修改输入（连续运行互不污染）', () => {
    const snapshot = JSON.stringify(results)
    aggregateMetrics(results)
    aggregateMetrics(results)
    expect(JSON.stringify(results)).toBe(snapshot)
  })
})
