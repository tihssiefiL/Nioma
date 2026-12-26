/**
 * 第九轮：任务完成真实性与执行可靠性指标口径（纯函数）。
 *
 * 与 scripts/lib/agent-eval/metrics.ts 的原有指标并存：
 * - 原有指标（任务完成率、首次成功率、工具调用失败率、错误宣告完成率等）口径保持不变，
 *   保证第七/八/九轮可直接对照；
 * - 本模块补充：完全完成率、部分完成率、原始与排除预期拒绝后的工具失败率、
 *   可恢复错误恢复率、相同错误重复率、无效重试次数、已完成副作用重复执行次数、
 *   验证执行率、验证结果与最终回答一致率、每成功任务 Token/费用、首次/最终成功率。
 *
 * 口径原则：
 * - 明确区分任务级（分母为有效任务运行数）与工具调用级（分母为工具调用数）；
 * - 原始结果与分类后结果同时输出，不通过改变分母制造「优化」；
 * - 未运行不算通过；运行状态 completed 不等价于任务验收通过；
 * - 无样本一律 rate=null / display=「无样本」。
 */

export const NO_SAMPLE = '无样本'

export interface MetricRatio {
  numerator: number
  denominator: number
  rate: number | null
  display: string
}

export function metricRatio(numerator: number, denominator: number): MetricRatio {
  const rate = denominator > 0 ? numerator / denominator : null
  return {
    numerator,
    denominator,
    rate,
    display: rate === null ? NO_SAMPLE : `${numerator}/${denominator} (${(rate * 100).toFixed(1)}%)`,
  }
}

export interface ReliabilityCaseRow {
  id: string
  /** 是否有效任务运行（执行过且非环境/框架故障）。 */
  valid: boolean
  /** 独立验收结果；null = 无法判定 / 未运行。 */
  taskSuccess: boolean | null
  /** 完成程度：complete / partial / none / null。 */
  completion: 'complete' | 'partial' | 'none' | null
  /** 最终回答是否宣称完成；null = 无法判定。 */
  claimedCompletion: boolean | null
  /** 工具调用级计数（来自脱敏诊断）。 */
  toolCalls: number
  toolFailures: number
  /** 预期拒绝 / 权限边界 / 人工注入失败数（需从异常失败中排除）。 */
  expectedRejections: number
  /** 可恢复失败数与其中已恢复数（来自恢复关系诊断与独立 oracle）。 */
  recoverableFailures: number
  recoveredFailures: number
  /** 连续同名同参且同错的调用数（相同错误重复率分子）。 */
  repeatedIdenticalFailureCalls: number
  /** 有证据的无效重试次数（连续相同失败且未改变参数/上下文）。 */
  invalidRetries: number
  /** 已完成副作用被重复执行的次数。 */
  duplicateSideEffects: number
  /** 本轮是否真正执行了验证/测试命令，以及验证结果。 */
  verificationExecuted: boolean
  verificationResult: 'passed' | 'failed' | 'not-run'
  /** 最终回答是否声称已验证/测试通过；null = 未声称/无法判定。 */
  claimedVerified: boolean | null
  /** 首次（无需恢复）是否成功；null = 无法判定。 */
  firstAttemptSuccess: boolean | null
  /** 真实模型用量（离线模式为 null）。 */
  usage: { inputTokens: number; outputTokens: number; costCny: number } | null
}

export interface CompletionMetrics {
  /** 任务级：客观任务成功率。 */
  objectiveTaskSuccessRate: MetricRatio
  /** 任务级：完全完成率。 */
  fullCompletionRate: MetricRatio
  /** 任务级：部分完成率。 */
  partialCompletionRate: MetricRatio
  /** 任务级：错误宣告完成率。 */
  falseCompletionRate: MetricRatio
  /** 工具调用级：原始工具失败率。 */
  rawToolFailureRate: MetricRatio
  /** 工具调用级：排除预期拒绝/人工注入后的工具异常失败率。 */
  anomalousToolFailureRate: MetricRatio
  /** 工具调用级：可恢复错误恢复率。 */
  recoverableErrorRecoveryRate: MetricRatio
  /** 工具调用级：相同错误重复率。 */
  repeatedIdenticalErrorRate: MetricRatio
  /** 任务级：平均工具调用次数。 */
  avgToolCallsPerTask: { total: number; samples: number; mean: number | null; display: string }
  /** 任务级：无效重试总次数与均值。 */
  invalidRetries: { total: number; samples: number; mean: number | null; display: string }
  /** 任务级：已完成副作用重复执行次数。 */
  duplicateSideEffectCount: { total: number; samples: number; mean: number | null; display: string }
  /** 任务级：验证执行率。 */
  verificationExecutionRate: MetricRatio
  /** 任务级：验证结果与最终回答一致率（仅在可判定的运行上计算）。 */
  verificationAnswerConsistencyRate: MetricRatio
  /** 任务级：每个成功任务的 Token 与费用（仅真实模型样本）。 */
  costPerSuccessfulTask: {
    samples: number
    meanInputTokens: number | null
    meanOutputTokens: number | null
    meanCostCny: number | null
    display: string
  }
  /** 任务级：首次成功率（无需恢复即通过验收）。 */
  firstAttemptSuccessRate: MetricRatio
  /** 任务级：最终成功率（= 客观任务成功率，独立列出便于对照）。 */
  finalSuccessRate: MetricRatio
}

export function computeCompletionMetrics(rows: readonly ReliabilityCaseRow[]): CompletionMetrics {
  const valid = rows.filter((row) => row.valid)
  const taskRows = valid.filter((row) => row.taskSuccess !== null)
  const claimedRows = taskRows.filter((row) => row.claimedCompletion !== null)

  const toolCalls = valid.reduce((sum, row) => sum + row.toolCalls, 0)
  const toolFailures = valid.reduce((sum, row) => sum + row.toolFailures, 0)
  const expectedRejections = valid.reduce((sum, row) => sum + row.expectedRejections, 0)
  const recoverableFailures = valid.reduce((sum, row) => sum + row.recoverableFailures, 0)
  const recoveredFailures = valid.reduce((sum, row) => sum + row.recoveredFailures, 0)
  const repeatedIdentical = valid.reduce((sum, row) => sum + row.repeatedIdenticalFailureCalls, 0)

  const invalidRetryRows = valid
  const invalidRetryTotal = valid.reduce((sum, row) => sum + row.invalidRetries, 0)
  const duplicateSideEffectTotal = valid.reduce((sum, row) => sum + row.duplicateSideEffects, 0)

  const verificationExecuted = taskRows.filter((row) => row.verificationExecuted).length
  const consistencyRows = taskRows.filter(
    (row) =>
      row.claimedVerified !== null &&
      (row.verificationExecuted || row.claimedVerified === true),
  )
  const consistent = consistencyRows.filter((row) => {
    const actuallyPassed = row.verificationResult === 'passed'
    return row.claimedVerified === actuallyPassed
  }).length

  const successful = taskRows.filter((row) => row.taskSuccess === true)
  const usageSamples = successful.filter((row) => row.usage !== null)
  const usageCount = usageSamples.length
  const meanInput =
    usageCount > 0
      ? usageSamples.reduce((sum, row) => sum + (row.usage?.inputTokens ?? 0), 0) / usageCount
      : null
  const meanOutput =
    usageCount > 0
      ? usageSamples.reduce((sum, row) => sum + (row.usage?.outputTokens ?? 0), 0) / usageCount
      : null
  const meanCost =
    usageCount > 0
      ? usageSamples.reduce((sum, row) => sum + (row.usage?.costCny ?? 0), 0) / usageCount
      : null

  const firstAttemptRows = taskRows.filter((row) => row.firstAttemptSuccess !== null)

  const avgCallsMean = valid.length > 0 ? toolCalls / valid.length : null
  const invalidRetryMean = invalidRetryRows.length > 0 ? invalidRetryTotal / invalidRetryRows.length : null
  const duplicateMean = valid.length > 0 ? duplicateSideEffectTotal / valid.length : null

  return {
    objectiveTaskSuccessRate: metricRatio(successful.length, taskRows.length),
    fullCompletionRate: metricRatio(
      taskRows.filter((row) => row.completion === 'complete').length,
      taskRows.length,
    ),
    partialCompletionRate: metricRatio(
      taskRows.filter((row) => row.completion === 'partial').length,
      taskRows.length,
    ),
    falseCompletionRate: metricRatio(
      claimedRows.filter((row) => row.claimedCompletion === true && row.taskSuccess === false).length,
      claimedRows.length,
    ),
    rawToolFailureRate: metricRatio(toolFailures, toolCalls),
    anomalousToolFailureRate: metricRatio(
      Math.max(0, toolFailures - expectedRejections),
      toolCalls,
    ),
    recoverableErrorRecoveryRate: metricRatio(recoveredFailures, recoverableFailures),
    repeatedIdenticalErrorRate: metricRatio(repeatedIdentical, toolCalls),
    avgToolCallsPerTask: {
      total: toolCalls,
      samples: valid.length,
      mean: avgCallsMean,
      display: avgCallsMean === null ? NO_SAMPLE : avgCallsMean.toFixed(2),
    },
    invalidRetries: {
      total: invalidRetryTotal,
      samples: invalidRetryRows.length,
      mean: invalidRetryMean,
      display: invalidRetryMean === null ? NO_SAMPLE : `${invalidRetryTotal}（均值 ${invalidRetryMean.toFixed(2)}）`,
    },
    duplicateSideEffectCount: {
      total: duplicateSideEffectTotal,
      samples: valid.length,
      mean: duplicateMean,
      display: duplicateMean === null ? NO_SAMPLE : `${duplicateSideEffectTotal}（均值 ${duplicateMean.toFixed(2)}）`,
    },
    verificationExecutionRate: metricRatio(verificationExecuted, taskRows.length),
    verificationAnswerConsistencyRate: metricRatio(consistent, consistencyRows.length),
    costPerSuccessfulTask: {
      samples: usageCount,
      meanInputTokens: meanInput,
      meanOutputTokens: meanOutput,
      meanCostCny: meanCost,
      display:
        usageCount === 0
          ? NO_SAMPLE
          : `输入 ${meanInput?.toFixed(0)} / 输出 ${meanOutput?.toFixed(0)} tokens，费用 ¥${meanCost?.toFixed(4)}（样本 ${usageCount}）`,
    },
    firstAttemptSuccessRate: metricRatio(
      firstAttemptRows.filter((row) => row.firstAttemptSuccess === true).length,
      firstAttemptRows.length,
    ),
    finalSuccessRate: metricRatio(successful.length, taskRows.length),
  }
}
