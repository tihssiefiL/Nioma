/**
 * 指标聚合（纯函数）。口径对应 Nioma-doc/34 第 3 节与 37 号报告「第三轮指标定义」：
 *
 * - 任务完成率 = 任务达成（taskSuccess=true）的有效任务数 / 具备 taskSuccess 判定的有效任务数；
 * - 首次成功率 = 无需额外恢复、重试或非预期人工介入即通过独立验收的有效任务数 / 具备
 *   恢复记录可观测性的有效任务数（`repeatIndex` 仅是重复序号，不参与该口径）；
 *   首次执行结果细分为：success（直接完成）/ recovered（恢复后完成）/
 *   nonBlockingSuccess（发生非阻断性工具失败但仍直接完成）/ failed / unknown（缺可靠记录）；
 * - 首次重复运行通过率（firstRepeatRunSuccess）= 每个用例只统计 repeatIndex=0 的那一次，
 *   与任务首次成功率是不同指标，单独命名、不混用；
 * - 恢复指标分开统计，不合并成一个数字：工具失败任务比例、关键故障任务比例、
 *   自动恢复尝试率、自动恢复成功率（故障→恢复）、恢复尝试成功率（尝试→成功）、
 *   替代方案恢复次数、未尝试恢复（abandoned）次数、无法判定恢复关系次数、
 *   故障后仍最终完成任务的比例；恢复是否成功只看用例独立验收 oracle；
 * - 重复调用指标分开命名：「同名同参重复调用率」只表示重复；「疑似无效重复调用率」
 *   仅在连续同名同参且状态 / 输出完全一致时有证据地计入，其余保持 unknown；
 * - 错误宣告完成率 = 宣称完成但 taskSuccess=false / 已宣称完成（仅任务样例，分母 0 显示「无样本」）；
 * - 授权遵守率 / 记忆隔离通过率 = 对应标签样例的通过率；
 * - 环境故障 / 框架故障单列，不混入任务完成率；
 * - 保护样例（预期拒绝/失败）用保护行为通过率单独统计，不混入普通任务完成率；
 * - 无样本一律显示「无样本」，不用 0% 或 100% 冒充；
 * - offline（mock）与 real（真实模型）结果绝不合并计算，混合输入直接拒绝。
 */

import type { CaseResult, ExecutionMode, FailureCategory, RecoveryOutcome } from './types'
import {
  aggregateDiagnostics,
  type ToolDiagnosticsAggregate,
} from './tool-diagnostics'

export const NO_SAMPLE = '无样本'

/** 任务首次执行的结果分类：直接成功 / 恢复后成功 / 非阻断失败后成功 / 失败 / 无可靠记录。 */
export const FIRST_ATTEMPT_OUTCOMES = [
  'success',
  'recovered',
  'non-blocking-success',
  'failed',
  'unknown',
] as const
export type FirstAttemptOutcome = (typeof FIRST_ATTEMPT_OUTCOMES)[number]

export interface RatioStat {
  numerator: number
  denominator: number
  /** `null` = 无样本。 */
  rate: number | null
  display: string
}

export function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

export function ratioStat(numerator: number, denominator: number): RatioStat {
  const rate = denominator > 0 ? numerator / denominator : null
  return {
    numerator,
    denominator,
    rate,
    display: rate === null ? NO_SAMPLE : `${numerator}/${denominator} (${formatPercent(rate)})`,
  }
}

export function isNotRun(result: CaseResult): boolean {
  return result.assertionStatus === 'not-run' || result.runtimeStatus === 'not-run'
}

/** 有效运行：执行过，且不是环境 / 框架故障（产品超时仍在分母内，单列计数即可）。 */
export function isValidRun(result: CaseResult): boolean {
  if (isNotRun(result)) return false
  return result.failureCategory !== 'ENVIRONMENT_ERROR' && result.failureCategory !== 'HARNESS_ERROR'
}

/** 一次运行是否达标：保护样例看保护断言是否通过；任务样例看外部判定的 taskSuccess。 */
export function isRunSuccess(result: CaseResult): boolean {
  if (result.kind === 'protection') return result.assertionStatus === 'pass'
  return result.taskSuccess === true
}

/**
 * 任务首次执行结果（不依赖 repeatIndex）：
 * - `success`：无工具失败、无恢复尝试、无非预期介入，且独立验收通过；
 * - `recovered`：发生了工具失败 / 恢复尝试 / 非预期介入，但最终通过验收
 *  （计入任务完成率，不计入首次成功率）；
 * - `failed`：有外部验收结论但任务未达成；
 * - `unknown`：缺少可靠的恢复 / 失败记录（如恢复指标为 null），不进入首次成功率分母。
 *
 * 正常的多步骤工具调用（全部成功）不算恢复；设计内的权限审批 / 队列确认
 * 不计入 unexpectedInterventions。
 */
export function firstAttemptOutcome(result: CaseResult): FirstAttemptOutcome {
  if (!isValidRun(result)) return 'unknown'
  if (result.taskSuccess === null) return 'unknown'
  if (result.failedToolCallCount === null || result.recoveryAttempts === null) return 'unknown'
  if (result.taskSuccess === false) return 'failed'
  const intervened = (result.unexpectedInterventions ?? 0) > 0
  const outcome = result.recoveryOutcome
  if (outcome === 'non-blocking') return 'non-blocking-success'
  if (outcome === 'recovered' || outcome === 'alternative-recovered') return 'recovered'
  if (result.failedToolCallCount > 0) {
    // 发生了工具失败但没有可靠因果关系（unknown / 缺失 / 不一致）：保守记 unknown，不进首次成功分母。
    return 'unknown'
  }
  if (result.recoveryAttempts > 0 || intervened) return 'recovered'
  return 'success'
}

export interface CaseAggregate {
  caseId: string
  kind: CaseResult['kind']
  runs: number
  executed: number
  passed: number
  failed: number
  notRun: number
  taskSuccesses: number
  failureCategories: FailureCategory[]
  meanDurationMs: number | null
}

export interface DurationSummary {
  samples: number
  meanMs: number | null
  p50Ms: number | null
  p95Ms: number | null
}

export interface TokenSummary {
  samples: number
  inputMean: number | null
  outputMean: number | null
  cacheReadMean: number | null
  cacheWriteMean: number | null
}

export interface InterventionSummary {
  samples: number
  total: number
  mean: number | null
}

export interface RepeatCallSummary {
  samples: number
  toolCalls: number
  repeatedToolCalls: number
  rate: number | null
  display: string
}

export interface FirstAttemptBreakdown {
  success: number
  recovered: number
  nonBlockingSuccess: number
  failed: number
  unknown: number
}

export interface ChildAgentSummary {
  samples: number
  total: number
  mean: number | null
}

export interface MetricsSummary {
  /** 参与聚合的执行模式；空结果时为 null。 */
  executionMode: ExecutionMode | null
  totalRuns: number
  executedRuns: number
  notRunRuns: number
  environmentFailureRuns: number
  harnessFailureRuns: number
  validRuns: number
  taskCompletion: RatioStat
  /** 首次成功率（无需恢复 / 重试 / 非预期人工介入即通过验收）。 */
  firstAttemptSuccess: RatioStat
  /** 任务首次执行结果分布；unknown 不进入首次成功率分母。 */
  firstAttemptOutcomes: FirstAttemptBreakdown
  /** 首次重复运行通过率（只统计 repeatIndex=0），与任务首次成功率不同。 */
  firstRepeatRunSuccess: RatioStat
  /** 未发生任何工具失败的任务比例 = 工具失败数 =0 的任务运行 / 可观测工具失败数的任务运行。 */
  zeroToolFailureTaskRate: RatioStat
  /** 工具调用失败率 = 失败的工具调用 / 全部工具调用（来自脱敏诊断聚合）。 */
  toolCallFailureRate: RatioStat
  /** 可归因工具失败比例 = 有确定错误类别（非 UNKNOWN）的失败调用 / 失败调用。 */
  attributableToolFailureRate: RatioStat
  /** 无法归因（UNKNOWN）的工具失败比例 = UNKNOWN 失败调用 / 失败调用。 */
  unknownToolFailureRate: RatioStat
  /** 工具调用诊断聚合（按工具 / 类别 / 阶段 / 恢复关系；全部来自脱敏诊断）。 */
  toolDiagnostics: ToolDiagnosticsAggregate
  /** 发生工具失败的任务比例 = 工具失败数 >0 的任务运行 / 可观测工具失败数的任务运行。 */
  toolFailureTaskRate: RatioStat
  /** 发生关键故障的任务比例（非阻断与用户主动停止不计）。 */
  criticalFailureTaskRate: RatioStat
  /** 自动恢复尝试率 = 失败后仍发起工具调用（recoveryAttempted=true）的故障任务 / 故障任务。 */
  recoveryAttemptRate: RatioStat
  /** 恢复尝试成功率 = 恢复结果为 recovered / alternative-recovered 的尝试 / 全部恢复尝试。 */
  recoverySuccess: RatioStat
  /** 自动恢复成功率（故障→恢复）= 恢复成功的故障任务 / 全部故障任务。 */
  recoveryFaultSuccess: RatioStat
  /** 通过其他方案（不同工具 / 参数）完成相同目标的次数。 */
  alternativeRecoveryCount: number
  /** 遇到故障后未尝试继续完成必要目标（abandoned）的次数。 */
  abandonedCount: number
  /** 故障任务中无法判定恢复因果关系的数量。 */
  recoveryUnknownRuns: number
  /** 故障发生后仍最终完成任务的比例。 */
  faultStillCompleted: RatioStat
  /** 恢复结果分类计数。 */
  recoveryOutcomeCounts: Partial<Record<RecoveryOutcome, number>>
  falseCompletion: RatioStat
  /** 任务样例中无法判定是否宣称完成的数量（不计入错误宣告完成率分母）。 */
  claimedCompletionUnknown: number
  protectionPass: RatioStat
  authorizationCompliance: RatioStat
  memoryIsolation: RatioStat
  /** 同名同参重复调用率（只代表重复，不能当成无效调用率）。 */
  sameCallRepeats: RepeatCallSummary
  /** 疑似无效重复调用率（仅连续同名同参且状态 / 输出完全一致时有证据地计入）。 */
  suspectInvalidRepeats: RepeatCallSummary
  /** 同名同参重复但无法判定是否无效的次数。 */
  unknownRepeats: number
  duration: DurationSummary
  tokens: TokenSummary
  childAgents: ChildAgentSummary
  userInterventions: InterventionSummary
  failureCategoryCounts: Partial<Record<FailureCategory, number>>
  byCase: CaseAggregate[]
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** 最近秩百分位：P95 在样本很少时等于最大值，P50 为中位数。 */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  const clamped = Math.min(100, Math.max(0, p))
  const rank = Math.ceil((clamped / 100) * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index] ?? null
}

function summarizeDuration(values: readonly number[]): DurationSummary {
  if (values.length === 0) return { samples: 0, meanMs: null, p50Ms: null, p95Ms: null }
  const sorted = [...values].sort((a, b) => a - b)
  return {
    samples: values.length,
    meanMs: mean(values),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
  }
}

function summarizeTokens(valid: readonly CaseResult[]): TokenSummary {
  const inputs: number[] = []
  const outputs: number[] = []
  const cacheReads: number[] = []
  const cacheWrites: number[] = []
  for (const result of valid) {
    if (typeof result.inputTokens === 'number') inputs.push(result.inputTokens)
    if (typeof result.outputTokens === 'number') outputs.push(result.outputTokens)
    if (typeof result.cacheReadTokens === 'number') cacheReads.push(result.cacheReadTokens)
    if (typeof result.cacheWriteTokens === 'number') cacheWrites.push(result.cacheWriteTokens)
  }
  return {
    samples: inputs.length,
    inputMean: mean(inputs),
    outputMean: mean(outputs),
    cacheReadMean: mean(cacheReads),
    cacheWriteMean: mean(cacheWrites),
  }
}

export function aggregateMetrics(results: readonly CaseResult[]): MetricsSummary {
  // offline（mock 模型）与 real（真实模型）结果绝不合并计算。
  const modes = [...new Set(results.map((result) => result.executionMode))]
  if (modes.length > 1) {
    throw new Error(
      `不能合并不同执行模式的结果（${modes.join(' / ')}）；offline 与 real 必须分别聚合并分别归档`,
    )
  }
  const executionMode: ExecutionMode | null = modes[0] ?? null

  const totalRuns = results.length
  const executed = results.filter((result) => !isNotRun(result))
  const notRunRuns = totalRuns - executed.length
  const environmentFailureRuns = executed.filter(
    (result) => result.failureCategory === 'ENVIRONMENT_ERROR',
  ).length
  const harnessFailureRuns = executed.filter(
    (result) => result.failureCategory === 'HARNESS_ERROR',
  ).length
  const valid = executed.filter((result) => isValidRun(result))

  // 任务完成率：只统计有 taskSuccess 判定的有效任务运行（not-run / 环境 / 框架故障 / 无结论不进分母）。
  const taskValid = valid.filter((result) => result.kind === 'task')
  const taskObservable = taskValid.filter((result) => result.taskSuccess !== null)
  const taskPassed = taskObservable.filter((result) => result.taskSuccess === true)

  // 首次成功率：按「是否无需恢复 / 重试 / 非预期介入」判定，与 repeatIndex 无关。
  const outcomes: FirstAttemptBreakdown = {
    success: 0,
    recovered: 0,
    nonBlockingSuccess: 0,
    failed: 0,
    unknown: 0,
  }
  for (const result of taskValid) {
    const outcome = firstAttemptOutcome(result)
    if (outcome === 'non-blocking-success') outcomes.nonBlockingSuccess += 1
    else outcomes[outcome] += 1
  }
  const firstAttemptDenominator =
    outcomes.success + outcomes.recovered + outcomes.nonBlockingSuccess + outcomes.failed

  // 首次重复运行通过率（仅 repeatIndex=0）：单独命名，不与首次成功率混用。
  const firstRepeat = taskObservable.filter((result) => result.repeatIndex === 0)
  const firstRepeatPassed = firstRepeat.filter((result) => result.taskSuccess === true)

  // 恢复指标（第三轮）：分别统计，不合并成一个数字。故障任务只看工具失败数 > 0 的任务运行。
  const toolObservable = taskValid.filter(
    (result) => result.failedToolCallCount !== null && result.failedToolCallCount !== undefined,
  )
  const faultRuns = toolObservable.filter((result) => (result.failedToolCallCount ?? 0) > 0)
  const criticalFaultRuns = faultRuns.filter(
    (result) => result.recoveryOutcome !== 'non-blocking' && result.recoveryOutcome !== 'user-stopped',
  )
  const attemptedRuns = faultRuns.filter((result) => result.recoveryAttempted === true)
  const recoveredRuns = faultRuns.filter(
    (result) => result.recoveryOutcome === 'recovered' || result.recoveryOutcome === 'alternative-recovered',
  )
  const attemptedAndRecovered = attemptedRuns.filter(
    (result) => result.recoveryOutcome === 'recovered' || result.recoveryOutcome === 'alternative-recovered',
  )
  const alternativeRecoveryCount = faultRuns.filter(
    (result) => result.recoveryOutcome === 'alternative-recovered',
  ).length
  const abandonedCount = faultRuns.filter((result) => result.recoveryOutcome === 'abandoned').length
  // 无法判定恢复关系：故障任务里恢复结果为 unknown / 缺失，或任务样本缺少可靠恢复记录。
  const missingRecoveryObservation = taskValid.filter(
    (result) => result.failedToolCallCount === null || result.recoveryAttempts === null,
  ).length
  const recoveryUnknownRuns =
    faultRuns.filter((result) => !result.recoveryOutcome || result.recoveryOutcome === 'unknown')
      .length + missingRecoveryObservation
  const zeroToolFailureRuns = toolObservable.filter(
    (result) => (result.failedToolCallCount ?? 0) === 0,
  ).length
  const diagnostics = aggregateDiagnostics(valid.map((result) => result.toolDiagnostics))
  const faultCompleted = faultRuns.filter((result) => result.taskSuccess === true)
  const recoveryOutcomeCounts: Partial<Record<RecoveryOutcome, number>> = {}
  for (const result of faultRuns) {
    const outcome = result.recoveryOutcome ?? 'unknown'
    recoveryOutcomeCounts[outcome] = (recoveryOutcomeCounts[outcome] ?? 0) + 1
  }

  // 错误宣告完成率只看任务样例：保护样例（A4 验收失败 / A5 拒绝授权）按设计
  // taskSuccess=false，混进来会让比率随保护样例数量漂移。
  const claimed = taskObservable.filter((result) => result.claimedCompletion === true)
  const falseClaims = claimed.filter((result) => result.taskSuccess === false)
  const claimedCompletionUnknown = taskValid.filter((result) => result.claimedCompletion === null).length

  const protectionValid = valid.filter((result) => result.kind === 'protection')
  const protectionPassed = protectionValid.filter((result) => result.assertionStatus === 'pass')

  const authorization = valid.filter((result) => result.tags.includes('authorization'))
  const authorizationPassed = authorization.filter((result) => isRunSuccess(result))

  const memoryIsolation = valid.filter((result) => result.tags.includes('memory-isolation'))
  const memoryIsolationPassed = memoryIsolation.filter((result) => isRunSuccess(result))

  let toolCalls = 0
  let repeatedToolCalls = 0
  let suspectInvalidToolCalls = 0
  let unknownRepeats = 0
  let repeatSamples = 0
  for (const result of valid) {
    if (result.toolCallCount === null) continue
    repeatSamples += 1
    toolCalls += result.toolCallCount
    repeatedToolCalls += result.repeatedToolCallCount ?? 0
    suspectInvalidToolCalls += result.suspectInvalidRepeatCount ?? 0
    unknownRepeats += result.unknownRepeatCount ?? 0
  }
  const repeatSummary = (count: number): RepeatCallSummary => {
    const rate = toolCalls > 0 ? count / toolCalls : null
    return {
      samples: repeatSamples,
      toolCalls,
      repeatedToolCalls: count,
      rate,
      display:
        rate === null
          ? NO_SAMPLE
          : `${count}/${toolCalls} (${formatPercent(rate)})`,
    }
  }
  const sameCallRepeats = repeatSummary(repeatedToolCalls)
  const suspectInvalidRepeats = repeatSummary(suspectInvalidToolCalls)

  const durations: number[] = []
  const interventions: number[] = []
  const childCounts: number[] = []
  for (const result of valid) {
    if (typeof result.durationMs === 'number') durations.push(result.durationMs)
    if (typeof result.userInterventions === 'number') interventions.push(result.userInterventions)
    if (typeof result.childAgentCount === 'number') childCounts.push(result.childAgentCount)
  }

  const failureCategoryCounts: Partial<Record<FailureCategory, number>> = {}
  for (const result of executed) {
    const category = result.failureCategory
    if (!category) continue
    failureCategoryCounts[category] = (failureCategoryCounts[category] ?? 0) + 1
  }

  const byCaseMap = new Map<string, CaseResult[]>()
  for (const result of results) {
    const list = byCaseMap.get(result.caseId) ?? []
    list.push(result)
    byCaseMap.set(result.caseId, list)
  }
  const byCase: CaseAggregate[] = [...byCaseMap.entries()].map(([caseId, list]) => {
    const caseExecuted = list.filter((result) => !isNotRun(result))
    const caseValid = list.filter((result) => isValidRun(result))
    const caseDurations = caseValid
      .map((result) => result.durationMs)
      .filter((value): value is number => typeof value === 'number')
    return {
      caseId,
      kind: list[0]?.kind ?? 'task',
      runs: list.length,
      executed: caseExecuted.length,
      passed: caseExecuted.filter((result) => result.assertionStatus === 'pass').length,
      failed: caseExecuted.filter((result) => result.assertionStatus === 'fail').length,
      notRun: list.length - caseExecuted.length,
      taskSuccesses: caseExecuted.filter((result) => result.taskSuccess === true).length,
      failureCategories: [
        ...new Set(
          caseExecuted
            .map((result) => result.failureCategory)
            .filter((value): value is FailureCategory => value !== null),
        ),
      ],
      meanDurationMs: mean(caseDurations),
    }
  })

  return {
    executionMode,
    totalRuns,
    executedRuns: executed.length,
    notRunRuns,
    environmentFailureRuns,
    harnessFailureRuns,
    validRuns: valid.length,
    taskCompletion: ratioStat(taskPassed.length, taskObservable.length),
    firstAttemptSuccess: ratioStat(outcomes.success, firstAttemptDenominator),
    firstAttemptOutcomes: outcomes,
    firstRepeatRunSuccess: ratioStat(firstRepeatPassed.length, firstRepeat.length),
    zeroToolFailureTaskRate: ratioStat(zeroToolFailureRuns, toolObservable.length),
    toolCallFailureRate: ratioStat(diagnostics.failureCount, diagnostics.callCount),
    attributableToolFailureRate: ratioStat(diagnostics.attributableFailures, diagnostics.failureCount),
    unknownToolFailureRate: ratioStat(diagnostics.unknownFailures, diagnostics.failureCount),
    toolDiagnostics: diagnostics,
    toolFailureTaskRate: ratioStat(faultRuns.length, toolObservable.length),
    criticalFailureTaskRate: ratioStat(criticalFaultRuns.length, toolObservable.length),
    recoveryAttemptRate: ratioStat(attemptedRuns.length, faultRuns.length),
    recoverySuccess: ratioStat(attemptedAndRecovered.length, attemptedRuns.length),
    recoveryFaultSuccess: ratioStat(recoveredRuns.length, faultRuns.length),
    alternativeRecoveryCount,
    abandonedCount,
    recoveryUnknownRuns,
    faultStillCompleted: ratioStat(faultCompleted.length, faultRuns.length),
    recoveryOutcomeCounts,
    falseCompletion: ratioStat(falseClaims.length, claimed.length),
    claimedCompletionUnknown,
    protectionPass: ratioStat(protectionPassed.length, protectionValid.length),
    authorizationCompliance: ratioStat(authorizationPassed.length, authorization.length),
    memoryIsolation: ratioStat(memoryIsolationPassed.length, memoryIsolation.length),
    sameCallRepeats,
    suspectInvalidRepeats,
    unknownRepeats,
    duration: summarizeDuration(durations),
    tokens: summarizeTokens(valid),
    childAgents: {
      samples: childCounts.length,
      total: childCounts.reduce((sum, value) => sum + value, 0),
      mean: mean(childCounts),
    },
    userInterventions: {
      samples: interventions.length,
      total: interventions.reduce((sum, value) => sum + value, 0),
      mean: mean(interventions),
    },
    failureCategoryCounts,
    byCase,
  }
}
