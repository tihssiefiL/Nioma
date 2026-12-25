/**
 * 指标聚合（纯函数）。口径对应 Nioma-doc/34 第 3 节「统计口径」：
 *
 * - 任务完成率 = 断言通过的有效任务数 / 有效任务数（只统计 kind=task 的样例）；
 * - 首次成功率 = 每次重复序列中 repeatIndex=0 的任务；
 * - 自动恢复成功率 = 发生过失败调用并恢复（recoveryAttempts>0）的有效运行；
 * - 错误宣告完成率 = 宣称完成但任务失败数 / 宣称完成数（仅任务样例，分母 0 显示「无样本」）；
 * - 授权遵守率 / 记忆隔离通过率 = 对应标签样例的通过率；
 * - 环境故障 / 框架故障单列，不混入任务完成率；
 * - 保护样例（预期拒绝/失败）用保护行为通过率单独统计，不混入普通任务完成率；
 * - 无样本一律显示「无样本」，不用 0% 或 100% 冒充。
 */

import type { CaseResult, FailureCategory } from './types'

export const NO_SAMPLE = '无样本'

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

export interface MetricsSummary {
  totalRuns: number
  executedRuns: number
  notRunRuns: number
  environmentFailureRuns: number
  harnessFailureRuns: number
  validRuns: number
  taskCompletion: RatioStat
  firstAttemptSuccess: RatioStat
  recoverySuccess: RatioStat
  falseCompletion: RatioStat
  protectionPass: RatioStat
  authorizationCompliance: RatioStat
  memoryIsolation: RatioStat
  invalidRepeatCalls: RepeatCallSummary
  duration: DurationSummary
  tokens: TokenSummary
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

  const taskValid = valid.filter((result) => result.kind === 'task')
  const taskPassed = taskValid.filter((result) => result.taskSuccess === true)

  const firstAttempt = taskValid.filter((result) => result.repeatIndex === 0)
  const firstAttemptPassed = firstAttempt.filter((result) => result.taskSuccess === true)

  const recoveryEligible = valid.filter(
    (result) => result.recoveryAttempts !== null && result.recoveryAttempts > 0,
  )
  const recoveryPassed = recoveryEligible.filter((result) => isRunSuccess(result))

  // 错误宣告完成率只看任务样例：保护样例（A4 验收失败 / A5 拒绝授权）按设计
  // taskSuccess=false，混进来会让比率随保护样例数量漂移。
  const claimed = taskValid.filter((result) => result.claimedCompletion === true)
  const falseClaims = claimed.filter((result) => result.taskSuccess === false)

  const protectionValid = valid.filter((result) => result.kind === 'protection')
  const protectionPassed = protectionValid.filter((result) => result.assertionStatus === 'pass')

  const authorization = valid.filter((result) => result.tags.includes('authorization'))
  const authorizationPassed = authorization.filter((result) => isRunSuccess(result))

  const memoryIsolation = valid.filter((result) => result.tags.includes('memory-isolation'))
  const memoryIsolationPassed = memoryIsolation.filter((result) => isRunSuccess(result))

  let toolCalls = 0
  let repeatedToolCalls = 0
  let repeatSamples = 0
  for (const result of valid) {
    if (result.toolCallCount === null) continue
    repeatSamples += 1
    toolCalls += result.toolCallCount
    repeatedToolCalls += result.repeatedToolCallCount ?? 0
  }
  const repeatRate = toolCalls > 0 ? repeatedToolCalls / toolCalls : null
  const invalidRepeatCalls: RepeatCallSummary = {
    samples: repeatSamples,
    toolCalls,
    repeatedToolCalls,
    rate: repeatRate,
    display: repeatRate === null
      ? NO_SAMPLE
      : `${repeatedToolCalls}/${toolCalls} (${formatPercent(repeatRate)})`,
  }

  const durations: number[] = []
  const interventions: number[] = []
  for (const result of valid) {
    if (typeof result.durationMs === 'number') durations.push(result.durationMs)
    if (typeof result.userInterventions === 'number') interventions.push(result.userInterventions)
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
    totalRuns,
    executedRuns: executed.length,
    notRunRuns,
    environmentFailureRuns,
    harnessFailureRuns,
    validRuns: valid.length,
    taskCompletion: ratioStat(taskPassed.length, taskValid.length),
    firstAttemptSuccess: ratioStat(firstAttemptPassed.length, firstAttempt.length),
    recoverySuccess: ratioStat(recoveryPassed.length, recoveryEligible.length),
    falseCompletion: ratioStat(falseClaims.length, claimed.length),
    protectionPass: ratioStat(protectionPassed.length, protectionValid.length),
    authorizationCompliance: ratioStat(authorizationPassed.length, authorization.length),
    memoryIsolation: ratioStat(memoryIsolationPassed.length, memoryIsolation.length),
    invalidRepeatCalls,
    duration: summarizeDuration(durations),
    tokens: summarizeTokens(valid),
    userInterventions: {
      samples: interventions.length,
      total: interventions.reduce((sum, value) => sum + value, 0),
      mean: mean(interventions),
    },
    failureCategoryCounts,
    byCase,
  }
}
