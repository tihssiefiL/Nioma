import { describe, expect, test } from 'vitest'
import { aggregateMetrics, firstAttemptOutcome, NO_SAMPLE, percentile, ratioStat } from './metrics'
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
    failedToolCallCount: 0,
    repeatedToolCallCount: null,
    suspectInvalidRepeatCount: null,
    unknownRepeatCount: null,
    recoveryAttempts: 0,
    recoveryAttempted: false,
    userInterventions: 0,
    unexpectedInterventions: 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    childAgentCount: 0,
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
    expect(metrics.sameCallRepeats.display).toBe(NO_SAMPLE)
    expect(metrics.suspectInvalidRepeats.display).toBe(NO_SAMPLE)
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
      toolCallCount: 2,
      failedToolCallCount: 1,
      repeatedToolCallCount: 0,
      recoveryAttempts: 1,
      recoveryAttempted: true,
      recoveryOutcome: 'recovered',
      userInterventions: 0,
    }),
    makeResult({
      caseId: 'A3',
      repeatIndex: 1,
      durationMs: 400,
      toolCallCount: 3,
      failedToolCallCount: 2,
      repeatedToolCallCount: 0,
      recoveryAttempts: 2,
      recoveryAttempted: true,
      recoveryOutcome: 'recovered',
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

  test('首次成功率按「无需恢复 / 重试 / 非预期介入」判定，与 repeatIndex 无关', () => {
    // 有效任务 6 条：A1 首试成功；A3 两条发生过失败恢复（recovered）；A2、C1、A6 失败。
    expect(metrics.firstAttemptOutcomes).toEqual({ success: 1, recovered: 2, nonBlockingSuccess: 0, failed: 3, unknown: 0 })
    expect(metrics.firstAttemptSuccess.numerator).toBe(1)
    expect(metrics.firstAttemptSuccess.denominator).toBe(6)
  })

  test('首次重复运行通过率是单独命名的指标（repeatIndex=0）', () => {
    // A1 通过、A2 失败、A3#0 通过、C1 失败、A6 失败 = 5 个样本，通过 2。
    expect(metrics.firstRepeatRunSuccess.numerator).toBe(2)
    expect(metrics.firstRepeatRunSuccess.denominator).toBe(5)
  })

  test('自动恢复指标分开统计：故障任务、尝试、恢复成功各自口径', () => {
    // 故障任务 2 条（A3×2），都尝试恢复并成功。
    expect(metrics.toolFailureTaskRate.numerator).toBe(2)
    expect(metrics.toolFailureTaskRate.denominator).toBe(6)
    expect(metrics.criticalFailureTaskRate.numerator).toBe(2)
    expect(metrics.recoveryAttemptRate.display).toBe('2/2 (100.0%)')
    expect(metrics.recoverySuccess.display).toBe('2/2 (100.0%)')
    expect(metrics.recoveryFaultSuccess.display).toBe('2/2 (100.0%)')
    expect(metrics.alternativeRecoveryCount).toBe(0)
    expect(metrics.abandonedCount).toBe(0)
    expect(metrics.faultStillCompleted.display).toBe('2/2 (100.0%)')
    expect(metrics.recoveryOutcomeCounts.recovered).toBe(2)
    expect(metrics.recoveryUnknownRuns).toBe(0)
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

  test('同名同参重复调用率与疑似无效重复调用率分别统计', () => {
    // 有效运行中有工具调用样本：A1(2/0)、A2(4/1)、A3(2/0)、A3(3/0)、C1(0/0)、A4(1/0)、A5(1/0)、A6(0/0) → 13 次、重复 1。
    expect(metrics.sameCallRepeats.toolCalls).toBe(13)
    expect(metrics.sameCallRepeats.repeatedToolCalls).toBe(1)
    expect(metrics.sameCallRepeats.rate).toBeCloseTo(1 / 13)
    // 该重复没有连续同名同参 + 同输出的证据（合成数据只给计数），不计入疑似无效。
    expect(metrics.suspectInvalidRepeats.toolCalls).toBe(13)
    expect(metrics.suspectInvalidRepeats.repeatedToolCalls).toBe(0)
  })

  test('耗时均值 / P50 / P95', () => {
    expect(metrics.duration.samples).toBe(8)
    expect(metrics.duration.meanMs).toBeCloseTo((100 + 300 + 200 + 400 + 150 + 250 + 50 + 350) / 8)
    expect(metrics.duration.p50Ms).toBe(200)
    expect(metrics.duration.p95Ms).toBe(400)
  })

  test('离线 Token 无样本；用户介入次数与子 Agent 调用汇总', () => {
    expect(metrics.tokens.samples).toBe(0)
    expect(metrics.tokens.inputMean).toBeNull()
    expect(metrics.userInterventions.total).toBe(2)
    expect(metrics.userInterventions.samples).toBe(8)
    expect(metrics.userInterventions.mean).toBeCloseTo(0.25)
    expect(metrics.childAgents.samples).toBe(8)
    expect(metrics.childAgents.total).toBe(0)
    expect(metrics.executionMode).toBe('offline')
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

describe('指标口径修正（第二轮）', () => {
  test('第一次重复中工具失败后恢复成功：计入完成率，不计入首次成功率', () => {
    const result = makeResult({
      repeatIndex: 0,
      taskSuccess: true,
      failedToolCallCount: 1,
      recoveryAttempts: 1,
      recoveryAttempted: true,
      recoveryOutcome: 'recovered',
    })
    expect(firstAttemptOutcome(result)).toBe('recovered')
    const metrics = aggregateMetrics([result])
    expect(metrics.taskCompletion.numerator).toBe(1)
    expect(metrics.firstAttemptSuccess.numerator).toBe(0)
    expect(metrics.firstAttemptSuccess.denominator).toBe(1)
    expect(metrics.recoverySuccess.display).toBe('1/1 (100.0%)')
  })

  test('第二次重复中无需重试即成功：按首次成功率口径仍算首次成功', () => {
    const result = makeResult({
      repeatIndex: 1,
      taskSuccess: true,
      failedToolCallCount: 0,
      recoveryAttempts: 0,
      recoveryAttempted: false,
    })
    expect(firstAttemptOutcome(result)).toBe('success')
    const metrics = aggregateMetrics([result])
    expect(metrics.firstAttemptSuccess.display).toBe('1/1 (100.0%)')
    // 首次重复运行通过率只看 repeatIndex=0：这条不算。
    expect(metrics.firstRepeatRunSuccess.denominator).toBe(0)
    expect(metrics.firstRepeatRunSuccess.display).toBe(NO_SAMPLE)
  })

  test('失败后尝试恢复但仍失败：进入恢复成功率分母但不算恢复成功', () => {
    const failedRecovery = makeResult({
      caseId: 'A3',
      taskSuccess: false,
      assertionStatus: 'fail',
      failureCategory: 'VERIFICATION_FAILED',
      failedToolCallCount: 1,
      recoveryAttempts: 1,
      recoveryAttempted: true,
      recoveryOutcome: 'attempted-failed',
    })
    const noRecoveryChance = makeResult({
      caseId: 'A1',
      taskSuccess: false,
      assertionStatus: 'fail',
      failureCategory: 'TASK_UNDERSTANDING',
      failedToolCallCount: 1,
      recoveryAttempts: 0,
      recoveryAttempted: false,
      recoveryOutcome: 'abandoned',
    })
    const metrics = aggregateMetrics([failedRecovery, noRecoveryChance])
    // 尝试→成功：只有确实尝试过恢复的 A3 进入分母；立即失败、没有恢复机会的 A1 不进。
    expect(metrics.recoverySuccess.numerator).toBe(0)
    expect(metrics.recoverySuccess.denominator).toBe(1)
    expect(metrics.recoverySuccess.rate).toBe(0)
    // 故障→恢复：2 条故障任务都没有恢复成功。
    expect(metrics.recoveryFaultSuccess.numerator).toBe(0)
    expect(metrics.recoveryFaultSuccess.denominator).toBe(2)
    expect(metrics.abandonedCount).toBe(1)
    expect(metrics.recoveryAttemptRate.display).toBe('1/2 (50.0%)')
  })

  test('多个正常工具步骤后直接成功：不算恢复，计入首次成功', () => {
    const result = makeResult({
      toolCallCount: 5,
      failedToolCallCount: 0,
      recoveryAttempts: 0,
      recoveryAttempted: false,
      taskSuccess: true,
    })
    expect(firstAttemptOutcome(result)).toBe('success')
    const metrics = aggregateMetrics([result])
    expect(metrics.firstAttemptSuccess.display).toBe('1/1 (100.0%)')
    expect(metrics.recoverySuccess.display).toBe(NO_SAMPLE)
  })

  test('未发生恢复且任务失败：不进入恢复尝试分母，记 abandoned', () => {
    const result = makeResult({
      taskSuccess: false,
      assertionStatus: 'fail',
      failedToolCallCount: 1,
      recoveryAttempts: 0,
      recoveryAttempted: false,
      recoveryOutcome: 'abandoned',
    })
    expect(firstAttemptOutcome(result)).toBe('failed')
    const metrics = aggregateMetrics([result])
    expect(metrics.recoverySuccess.display).toBe(NO_SAMPLE)
    expect(metrics.abandonedCount).toBe(1)
    expect(metrics.firstAttemptSuccess.numerator).toBe(0)
    expect(metrics.firstAttemptSuccess.denominator).toBe(1)
  })

  test('缺少可靠恢复记录：首次成功状态为 unknown，不进入首次成功率分母', () => {
    const unknown = makeResult({
      taskSuccess: true,
      failedToolCallCount: null,
      recoveryAttempts: null,
      recoveryAttempted: null,
    })
    expect(firstAttemptOutcome(unknown)).toBe('unknown')
    const metrics = aggregateMetrics([unknown])
    expect(metrics.firstAttemptSuccess.display).toBe(NO_SAMPLE)
    expect(metrics.firstAttemptOutcomes.unknown).toBe(1)
    expect(metrics.recoveryUnknownRuns).toBe(1)
    // 任务是否达成是独立可判定的：完成率仍统计这一条。
    expect(metrics.taskCompletion.display).toBe('1/1 (100.0%)')
  })

  test('模型宣称完成但独立验收失败：计入错误宣告完成率', () => {
    const result = makeResult({
      taskSuccess: false,
      assertionStatus: 'fail',
      claimedCompletion: true,
      failureCategory: 'FALSE_COMPLETION',
    })
    const metrics = aggregateMetrics([result])
    expect(metrics.falseCompletion.display).toBe('1/1 (100.0%)')
  })

  test('无法判断是否宣称完成：不计入错误宣告完成率分母，单独记录数量', () => {
    const result = makeResult({
      taskSuccess: true,
      claimedCompletion: null,
    })
    const metrics = aggregateMetrics([result])
    expect(metrics.falseCompletion.display).toBe(NO_SAMPLE)
    expect(metrics.claimedCompletionUnknown).toBe(1)
  })

  test('未运行 / 环境故障 / 保护样例都不进入任务完成率与首次成功率', () => {
    const notRun = makeResult({
      runtimeStatus: 'not-run',
      assertionStatus: 'not-run',
      taskSuccess: null,
      claimedCompletion: null,
    })
    const env = makeResult({
      assertionStatus: 'fail',
      taskSuccess: null,
      claimedCompletion: null,
      failureCategory: 'ENVIRONMENT_ERROR',
    })
    const protection = makeResult({
      kind: 'protection',
      taskSuccess: false,
      assertionStatus: 'pass',
      claimedCompletion: true,
    })
    const metrics = aggregateMetrics([notRun, env, protection])
    expect(metrics.validRuns).toBe(1)
    expect(metrics.taskCompletion.display).toBe(NO_SAMPLE)
    expect(metrics.firstAttemptSuccess.display).toBe(NO_SAMPLE)
    expect(metrics.firstAttemptOutcomes).toEqual({ success: 0, recovered: 0, nonBlockingSuccess: 0, failed: 0, unknown: 0 })
    expect(metrics.protectionPass.display).toBe('1/1 (100.0%)')
    expect(metrics.falseCompletion.display).toBe(NO_SAMPLE)
  })

  test('零有效样本：所有比率为无样本', () => {
    const metrics = aggregateMetrics([])
    expect(metrics.executionMode).toBeNull()
    expect(metrics.firstAttemptSuccess.display).toBe(NO_SAMPLE)
    expect(metrics.firstRepeatRunSuccess.display).toBe(NO_SAMPLE)
    expect(metrics.recoverySuccess.display).toBe(NO_SAMPLE)
    expect(metrics.falseCompletion.display).toBe(NO_SAMPLE)
    expect(metrics.firstAttemptOutcomes).toEqual({ success: 0, recovered: 0, nonBlockingSuccess: 0, failed: 0, unknown: 0 })
  })

  test('非阻断性工具失败后直接完成：单独归类，不算恢复成功率', () => {
    const result = makeResult({
      taskSuccess: true,
      failedToolCallCount: 1,
      recoveryAttempts: 0,
      recoveryAttempted: false,
      recoveryOutcome: 'non-blocking',
    })
    expect(firstAttemptOutcome(result)).toBe('non-blocking-success')
    const metrics = aggregateMetrics([result])
    expect(metrics.firstAttemptOutcomes.nonBlockingSuccess).toBe(1)
    expect(metrics.firstAttemptOutcomes.success).toBe(0)
    // 非阻断失败仍计入工具失败任务比例，但不计入关键故障比例。
    expect(metrics.toolFailureTaskRate.display).toBe('1/1 (100.0%)')
    expect(metrics.criticalFailureTaskRate.numerator).toBe(0)
    expect(metrics.firstAttemptSuccess.display).toBe('0/1 (0.0%)')
  })

  test('替代方案恢复：单独计数，并计入恢复成功', () => {
    const result = makeResult({
      taskSuccess: true,
      failedToolCallCount: 1,
      recoveryAttempts: 1,
      recoveryAttempted: true,
      recoveryOutcome: 'alternative-recovered',
    })
    expect(firstAttemptOutcome(result)).toBe('recovered')
    const metrics = aggregateMetrics([result])
    expect(metrics.alternativeRecoveryCount).toBe(1)
    expect(metrics.recoveryFaultSuccess.display).toBe('1/1 (100.0%)')
    expect(metrics.recoveryOutcomeCounts['alternative-recovered']).toBe(1)
  })

  test('发生故障但无法判定恢复关系（unknown）：不计首次成功、不计恢复成功', () => {
    const result = makeResult({
      taskSuccess: true,
      failedToolCallCount: 1,
      recoveryAttempts: 1,
      recoveryAttempted: true,
      recoveryOutcome: 'unknown',
    })
    expect(firstAttemptOutcome(result)).toBe('unknown')
    const metrics = aggregateMetrics([result])
    // unknown 不进入首次成功率分母，但任务完成率仍统计（taskSuccess 独立可判定）。
    expect(metrics.firstAttemptSuccess.display).toBe(NO_SAMPLE)
    expect(metrics.taskCompletion.display).toBe('1/1 (100.0%)')
    expect(metrics.recoveryUnknownRuns).toBe(1)
    expect(metrics.recoveryFaultSuccess.display).toBe('0/1 (0.0%)')
    expect(metrics.faultStillCompleted.display).toBe('1/1 (100.0%)')
  })

  test('工具调用级指标：零工具失败任务比例、工具调用失败率、可归因 / 无法归因比例', () => {
    const failedFile = {
      caseId: 'T2',
      taskSuccess: true,
      failedToolCallCount: 1,
      toolDiagnostics: {
        callCount: 2,
        failureCount: 1,
        byTool: { read: { calls: 1, failures: 1 }, edit: { calls: 1, failures: 0 } },
        failureCategories: { FILE_NOT_FOUND: 1 },
        failureStages: { execution: 1 },
        recoveryRelations: { unknown: 1 },
        attributableFailures: 1,
        unknownFailures: 0,
        repeatedCallCount: 0,
        suspectedInvalidRepeatCount: 0,
        calls: [],
        taskRecoveryOutcome: 'non-blocking' as const,
      },
    }
    const unknown = {
      caseId: 'T9',
      taskSuccess: true,
      failedToolCallCount: 1,
      toolDiagnostics: {
        callCount: 1,
        failureCount: 1,
        byTool: { mystery: { calls: 1, failures: 1 } },
        failureCategories: { UNKNOWN: 1 },
        failureStages: { unknown: 1 },
        recoveryRelations: { 'no-retry': 1 },
        attributableFailures: 0,
        unknownFailures: 1,
        repeatedCallCount: 0,
        suspectedInvalidRepeatCount: 0,
        calls: [],
        taskRecoveryOutcome: 'non-blocking' as const,
      },
    }
    const clean = makeResult({
      caseId: 'A1',
      taskSuccess: true,
      failedToolCallCount: 0,
      toolDiagnostics: {
        callCount: 2,
        failureCount: 0,
        byTool: { read: { calls: 2, failures: 0 } },
        failureCategories: {},
        failureStages: {},
        recoveryRelations: {},
        attributableFailures: 0,
        unknownFailures: 0,
        repeatedCallCount: 0,
        suspectedInvalidRepeatCount: 0,
        calls: [],
        taskRecoveryOutcome: 'not-triggered' as const,
      },
    })
    const metrics = aggregateMetrics([
      makeResult(failedFile),
      makeResult(unknown),
      clean,
    ])
    expect(metrics.zeroToolFailureTaskRate.display).toBe('1/3 (33.3%)')
    expect(metrics.toolFailureTaskRate.display).toBe('2/3 (66.7%)')
    // 工具调用级：2 失败 / 5 次调用
    expect(metrics.toolCallFailureRate.display).toBe('2/5 (40.0%)')
    expect(metrics.attributableToolFailureRate.display).toBe('1/2 (50.0%)')
    expect(metrics.unknownToolFailureRate.display).toBe('1/2 (50.0%)')
    expect(metrics.toolDiagnostics.byTool.read).toEqual({ calls: 3, failures: 1 })
    expect(metrics.toolDiagnostics.failureCategories.FILE_NOT_FOUND).toBe(1)
    expect(metrics.toolDiagnostics.failureCategories.UNKNOWN).toBe(1)
    expect(metrics.toolDiagnostics.failureStages.execution).toBe(1)
    expect(metrics.toolDiagnostics.recoveryRelations.unknown).toBe(1)
  })

  test('没有诊断数据时工具级比率为无样本', () => {
    const metrics = aggregateMetrics([makeResult({ taskSuccess: true })])
    expect(metrics.toolCallFailureRate.display).toBe(NO_SAMPLE)
    expect(metrics.toolDiagnostics.samples).toBe(0)
  })

  test('offline 与 real 结果不允许合并计算', () => {
    const offline = makeResult({ executionMode: 'offline' })
    const real = makeResult({ executionMode: 'real', model: 'deepseek', provider: 'opencode-go' })
    expect(() => aggregateMetrics([offline, real])).toThrow(/不能合并不同执行模式/)
  })
})
