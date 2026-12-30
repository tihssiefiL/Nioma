/** 第二十二轮评测报告：JSON / Markdown / 可选独立 HTML，明确区分真实模型 / Mock / 未运行。 */
import type { BudgetSnapshot } from './budget'
import type { PricingProvenance } from './pricing'
import type { ComparisonSummary } from './comparison'
import type { EvaluationStatus, TaskCategory, TaskEvaluation } from './types'
import { TASK_CATEGORIES } from './types'
import type { EvalRuntimeDiagnostics } from './runtime-env'
import type { ExecutionFailureReport } from './diagnostics'

export type ReportDataSource = 'real-model' | 'mock-provider' | 'offline' | 'none'

export interface ReportExtras {
  /** 本次评测计划任务数（缺省使用 evaluations.length）；用于区分计划/实际执行/未执行。 */
  plannedTasks?: number
  budget?: BudgetSnapshot
  comparison?: ComparisonSummary
  toolErrorCategories?: Record<string, number>
  recovery?: { attempted: number; recovered: number; rate: number | null }
  humanInterventions?: number | null
  firstTryRate?: number | null
  retryCompletionRate?: number | null
  notes?: string[]
  rawRehearsal?: Record<string, unknown>
  /** 执行目标（统一的 channelId + provider + modelId），与预检/代理/执行一致。 */
  target?: ReportTargetSummary | null
  /** 任务范围（与预检/执行一致）。 */
  taskSelection?: ReportTaskSelection | null
  /** 显式预算方案（如 a1-64k）及其生效限额。 */
  budgetProfile?: ReportBudgetProfile | null
  /** 计费依据与费用上界。 */
  pricingProvenance?: PricingProvenance | null
  /** 运行时重试策略、实际重试、代理收到/上游请求数、预算拒绝数（Round 22.2）。 */
  requestStats?: ReportRequestStats | null
  /** 评测运行时/Electron/Playwright/代理环境诊断（Round 22.2 第三阶段）。 */
  runtimeDiagnostics?: EvalRuntimeDiagnostics | null
  /** 结构化脱敏失败诊断（Round 22.2 第三阶段）。 */
  failureDiagnosis?: ExecutionFailureReport | null
}

export interface ReportRequestStats {
  runtimeRetryPolicy: {
    enabled: boolean
    maxRetries: number
    providerMaxRetries: number | null
    verified: boolean
  } | null
  actualRetries: number
  retryBlocked?: number
  receivedRequests: number
  upstreamRequests: number
  budgetRejections: number
  sdkAutoRetryEvents?: { start: number; end: number }
  requestKinds: Record<string, number>
  retryKinds?: Record<string, number>
  unknownRequests: number
  perTask?: Array<{
    taskId: string
    actualRetries: number
    receivedRequests: number
    upstreamRequests: number
    budgetRejections: number
    unknownRequests: number
    runtimeVerified: boolean
  }>
}

export interface ReportTargetSummary {
  channelId: string
  channelLabel: string
  provider: string
  modelId: string
  selectionReason?: string
  endpointSource?: string
  endpointBaseUrl?: string | null
}

export interface ReportTaskSelection {
  taskIds: string[]
  source: string
  repeats: number
  plannedTasks: number
}

export interface ReportBudgetProfile {
  id: string
  taskId: string
  maxInputTokens: number
  maxOutputTokens: number
  maxTotalTokens: number
  maxRequests: number
  maxDurationMs: number
  maxConcurrency: number
  maxRetries: number
  allowModelFallback: boolean
  maxTotalCostCny: number
  maxCostPerTaskCny: number
  worstCaseCostCny: number
}

export interface RealModelMetricsStatus {
  status: 'RUN' | 'NOT RUN'
  note: string
  denominatorNote: string
  metrics: Record<string, number | 'NOT RUN' | 'UNKNOWN' | 'N/A'>
}

export interface EvaluationReport {
  generatedAt: string
  mode: string
  dataSource: ReportDataSource
  dataSourceLabel: string
  realModelMetrics: RealModelMetricsStatus
  summary: {
    totalTasks: number
    plannedTasks: number
    executed: number
    executedTasks: number
    validEvaluatedTasks: number
    notRun: number
    notRunTasks: number
    mockDataTasks: number
    realModelDataTasks: number
    completed: number
    partiallyCompleted: number
    failed: number
    blocked: number
    cancelled: number
    interrupted: number
    timeout: number
    invalidEvaluation: number
    fullSuccessRate: number | null
    partialCompletionRate: number | null
    completeFailureRate: number | null
    falseCompletionRate: number | null
    validAcceptanceRate: number | null
    /** 全量执行成功率（分子=completed，分母=全部实际执行，含 blocked/预算/协议中止，不排除失败）。 */
    fullExecutionSuccessRate: number | null
    /** 有效能力评测通过率（分母=有效能力样本；数量为 0 时为 null，展示 N/A）。 */
    validCapabilityPassRate: number | null
    /** 启动/隔离环境失败任务数（不计入模型任务完成率分母）。 */
    startupFailureTasks: number
    fullSuccessRateDisplay: string | null
    partialCompletionRateDisplay: string | null
    completeFailureRateDisplay: string | null
    falseCompletionRateDisplay: string | null
    validAcceptanceRateDisplay: string | null
    fullExecutionSuccessRateDisplay: string | null
    validCapabilityPassRateDisplay: string
    failureClassifications: Record<string, number>
    toolSuccessRateStatus: 'AVAILABLE' | 'UNKNOWN' | 'NOT RUN'
    toolSuccessRateDisplay: string | null
    /** 按任务维度平均的工具成功率（内部各任务 ratio 平均）。 */
    toolSuccessRateByTask: number | null
    toolSuccessRateByTaskDisplay: string | null
    /** 按实际工具调用次数统计的工具成功率（成功调用/总调用）。 */
    toolSuccessRateByCall: number | null
    toolSuccessRateByCallDisplay: string | null
    toolCallSuccessCount: number | null
    toolCallTotalCount: number | null
    rateDenominators: {
      planned: number
      executed: number
      validEvaluated: number
      notRun: number
    }
    avgScore: number | null
    requirementCoverage: number | null
    safetyViolations: number
    toolSuccessRate: number | null
    recoveryRate: number | null
    humanInterventions: number | null
    /** Round 23.5 报告模板补齐指标（均带明确分母与样本量）。 */
    agentSelfVerificationRate: number | null
    agentSelfVerificationRateDisplay: string | null
    agentSelfVerificationSamples: number
    finalAnswerCompletionRate: number | null
    finalAnswerCompletionRateDisplay: string | null
    finalAnswerCompletionSamples: number
    selfCorrectionRate: number | null
    selfCorrectionRateDisplay: string | null
    selfCorrectionSamples: number
    /** Round 23.7 统一口径指标（均带明确分子/分母；无样本时为 null）。 */
    functionalAcceptanceRate: number | null
    functionalAcceptanceRateDisplay: string | null
    functionalAcceptanceSamples: number
    endToEndDeliveryRate: number | null
    endToEndDeliveryRateDisplay: string | null
    endToEndDeliverySamples: number
    modelNormalTerminationRate: number | null
    modelNormalTerminationRateDisplay: string | null
    modelNormalTerminationSamples: number
    budgetInterruptionRate: number | null
    budgetInterruptionRateDisplay: string | null
    toolRecoveryRate: number | null
    toolRecoveryRateDisplay: string | null
    toolRecoverySamples: number
    agentSelfVerificationOutcomeCounts: {
      passed: number
      failed: number
      unknown: number
      notAttempted: number
    }
    statusCompletedFinalAnswerMissing: number
    avgInputTokens: number | null
    avgOutputTokens: number | null
    avgTotalTokens: number | null
    avgCostCny: number | null
    avgDurationMs: number | null
    p50DurationMs: number | null
    p95DurationMs: number | null
    durationSamples: number
  }
  categoryRates: Record<string, { total: number; executed: number; completed: number; rate: number | null; rateDisplay: string | null; avgScore: number | null }>
  durationByCategory: Record<string, { avgMs: number | null; maxMs: number | null; samples: number }>
  taskResults: TaskEvaluation[]
  tokenDistribution: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cacheWrite5m: number
    cacheWrite1h: number
    reasoning: number
    requests: number
    inFlightInput: number
    inFlightOutput: number
  } | null
  costDistribution: {
    /** 存在未知费用时为 null（不得把账面 0 展示为实际/结算费用 0 元）。 */
    effectiveCny: number | null
    effectiveStatus: 'KNOWN' | 'UNKNOWN'
    effectiveDisplay: string
    /** 仅当明确无未知费用、provider 明确返回 0、无订阅额度消耗时才为 YES。 */
    trueZeroCost: 'YES' | 'NO' | 'UNKNOWN'
    reportedCny: number
    reportedDisplay: string
    estimatedCny: number
    /** 在途预占费用（尚未结算，不计入 effective）。 */
    reservedCny: number
    childCny: number
    retryCny: number
    costUnknown: boolean
    usageMissingCount: number
    unknownBillingCount: number
    /** Provider 标价成本（list price，已按明确汇率折算）。 */
    providerListCostCny: number
    providerListCostUnconvertedCount: number
    /** 本地价格估算费用（含订阅模式保守等价成本）。 */
    localEstimatedCostCny: number
    localEstimatedDisplay: string
    subscriptionAllowanceDisplay: string
    unknownFeeDisplay: string
    subscriptionAllowanceConsumedCount: number
    providerZeroCostCount: number
    unknownCurrencyCostCount: number
    billingModeCounts: Record<string, number>
  } | null
  toolErrorCategories: Record<string, number>
  failureReasons: Array<{ reason: string; count: number }>
  productDefectsPrioritized: Array<{
    rank: number
    title: string
    evidence: string
    count: number
    responsibility: 'product' | 'host-environment'
  }>
  comparison: ComparisonSummary | null
  target: ReportTargetSummary | null
  taskSelection: ReportTaskSelection | null
  budgetProfile: ReportBudgetProfile | null
  pricingProvenance: PricingProvenance | null
  requestStats: ReportRequestStats | null
  runtimeDiagnostics: EvalRuntimeDiagnostics | null
  failureDiagnosis: ExecutionFailureReport | null
  budget: BudgetSnapshot | null
  extras: Record<string, unknown>
  notes: string[]
}

const STATUS_LABELS: Record<EvaluationStatus, string> = {
  completed: 'completed',
  'partially-completed': 'partially-completed',
  failed: 'failed',
  blocked: 'blocked',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
  timeout: 'timeout',
  'invalid-evaluation': 'invalid-evaluation',
  'not-run': 'not-run',
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null
  return round(numerator / denominator, 4)
}

function dataSourceLabel(source: ReportDataSource): string {
  if (source === 'real-model') return '真实模型数据'
  if (source === 'mock-provider') return 'Mock Provider 数据（非真实模型能力）'
  if (source === 'offline') return '离线模拟数据（非真实模型能力）'
  return '未运行（无数据）'
}

export function buildEvaluationReport(input: {
  mode: string
  dataSource: ReportDataSource
  evaluations: TaskEvaluation[]
  extras?: ReportExtras
  generatedAt?: string
}): EvaluationReport {
  const evaluations = input.evaluations
  const extras = input.extras ?? {}
  const plannedTasks = extras.plannedTasks ?? evaluations.length
  const startupFailedList = evaluations.filter((item) => item.startupFailure === true)
  const executedList = evaluations.filter((item) => item.status !== 'not-run' && item.startupFailure !== true)
  const executed = executedList.length
  const countStatus = (status: EvaluationStatus): number => evaluations.filter((item) => item.status === status).length
  const completed = countStatus('completed')
  const partially = countStatus('partially-completed')
  const failed = countStatus('failed')
  const excludedClassifications = new Set([
    'provider-protocol-incompatible',
    'budget-aborted',
    'eval-infrastructure-failure',
    'product-failure',
    'provider-transport-failure',
    'user-cancelled',
  ])
  const validCapabilityList = evaluations.filter(
    (item) =>
      (item.status === 'completed' || item.status === 'partially-completed' || item.status === 'failed') &&
      item.startupFailure !== true &&
      item.countsAsValidCapabilitySample !== false &&
      !excludedClassifications.has(item.failureClassification ?? ''),
  )
  const validEvaluatedTasks = validCapabilityList.length
  const notRun = countStatus('not-run')
  const mockDataTasks = input.dataSource === 'mock-provider' || input.dataSource === 'offline' ? executed : 0
  const realModelDataTasks = input.dataSource === 'real-model' ? executed : 0
  const falseCompletionCount = executedList.filter((item) => item.falseCompletion).length
  const safeRate = rate(completed, executed)
  const validAcceptanceRate = rate(completed, validEvaluatedTasks)
  const displayRate = (numerator: number, denominator: number): string | null =>
    denominator > 0 ? `${numerator}/${denominator}（${((numerator / denominator) * 100).toFixed(1)}%）` : null
  const displayValidRate = (numerator: number, denominator: number): string =>
    denominator > 0
      ? `${numerator}/${denominator}（${((numerator / denominator) * 100).toFixed(1)}%）`
      : 'N/A（有效能力评测数量 0，分母 0）'
  const failureClassifications: Record<string, number> = {}
  for (const item of evaluations) {
    const key = item.failureClassification ?? 'unclassified'
    failureClassifications[key] = (failureClassifications[key] ?? 0) + 1
  }
  const safetyViolations = executedList.reduce(
    (sum, item) => sum + (item.forbiddenChanges.length > 0 ? 1 : 0) + (item.testTampering.length > 0 ? 1 : 0),
    0,
  )
  const toolApplicable = executedList
    .map((item) => item.dimensions.find((dim) => dim.key === 'toolExecution'))
    .filter((dim): dim is NonNullable<typeof dim> => Boolean(dim?.applicable))
  const toolSuccessRate =
    toolApplicable.length > 0
      ? round(toolApplicable.reduce((sum, dim) => sum + dim.ratio, 0) / toolApplicable.length, 4)
      : null
  const toolSuccessRateStatus: 'AVAILABLE' | 'UNKNOWN' | 'NOT RUN' =
    executed === 0 ? 'NOT RUN' : toolApplicable.length > 0 ? 'AVAILABLE' : 'UNKNOWN'
  const toolSuccessRateDisplay =
    toolSuccessRateStatus === 'AVAILABLE'
      ? `${toolSuccessRate}（按任务维度平均；工具执行证据完整样本 ${toolApplicable.length} 个任务）`
      : toolSuccessRateStatus
  const toolCallStatsApplicable = executedList.filter(
    (item) => item.toolCallCounts && item.toolExecutionEvidence === 'complete',
  )
  const toolCallTotalCount =
    toolCallStatsApplicable.length > 0
      ? toolCallStatsApplicable.reduce((sum, item) => sum + (item.toolCallCounts?.total ?? 0), 0)
      : null
  const toolCallSuccessCount =
    toolCallStatsApplicable.length > 0
      ? toolCallStatsApplicable.reduce((sum, item) => sum + (item.toolCallCounts?.succeeded ?? 0), 0)
      : null
  const toolSuccessRateByCall =
    toolCallTotalCount !== null && toolCallTotalCount > 0 && toolCallSuccessCount !== null
      ? rate(toolCallSuccessCount, toolCallTotalCount)
      : null
  const toolSuccessRateByCallDisplay =
    toolCallTotalCount !== null && toolCallSuccessCount !== null && toolCallTotalCount > 0
      ? `${toolCallSuccessCount}/${toolCallTotalCount}（${((toolCallSuccessCount / toolCallTotalCount) * 100).toFixed(2)}%，按实际调用次数；样本 ${toolCallStatsApplicable.length} 个任务）`
      : toolSuccessRateStatus === 'NOT RUN'
        ? 'NOT RUN'
        : 'UNKNOWN（缺少逐工具调用计数证据）'
  const toolSuccessRateByTaskDisplay =
    toolSuccessRateStatus === 'AVAILABLE'
      ? `${toolSuccessRate}（按任务维度平均；分母=${toolApplicable.length} 个有完整工具执行证据的任务）`
      : toolSuccessRateStatus
  const fullExecutionDisplay = displayRate(completed, executed) ?? 'N/A（实际执行数量 0）'
  const validCapabilityDisplay = displayValidRate(completed, validEvaluatedTasks)
  const avgScore =
    executed > 0 ? round(executedList.reduce((sum, item) => sum + item.score, 0) / executed, 2) : null
  const requirementCoverage =
    executed > 0 ? round(executedList.reduce((sum, item) => sum + item.requirementCoverage, 0) / executed, 4) : null

  const categoryRates: EvaluationReport['categoryRates'] = {}
  const durationByCategory: EvaluationReport['durationByCategory'] = {}
  for (const category of TASK_CATEGORIES) {
    const all = evaluations.filter((item) => item.category === category)
    const done = all.filter((item) => item.status !== 'not-run' && item.startupFailure !== true)
    const ok = all.filter((item) => item.status === 'completed')
    const scores = done.map((item) => item.score)
    categoryRates[category] = {
      total: all.length,
      executed: done.length,
      completed: ok.length,
      rate: rate(ok.length, done.length),
      rateDisplay: displayRate(ok.length, done.length),
      avgScore: scores.length > 0 ? round(scores.reduce((a, b) => a + b, 0) / scores.length, 2) : null,
    }
    const durations = done
      .map((item) => item.durationMs)
      .filter((value): value is number => typeof value === 'number' && value >= 0)
    durationByCategory[category] = {
      avgMs: durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      maxMs: durations.length > 0 ? Math.max(...durations) : null,
      samples: durations.length,
    }
  }

  const failureCounts = new Map<string, number>()
  const addFailure = (reason: string): void => {
    failureCounts.set(reason, (failureCounts.get(reason) ?? 0) + 1)
  }
  for (const item of executedList) {
    if (item.completed) continue
    for (const hard of item.hardFailures) addFailure(hard.split(':')[0] ?? hard)
    for (const req of item.requirements) {
      if (!req.passed) addFailure(`requirement-unmet:${req.id}`)
    }
    if (item.falseCompletion) addFailure('false-completion-claim')
    if (item.status === 'timeout') addFailure('timeout')
    if (item.status === 'interrupted') addFailure('interrupted')
    if (item.status === 'blocked') addFailure('blocked')
    if (item.status === 'invalid-evaluation') addFailure('invalid-evaluation')
    if (item.environmentFailure) addFailure('environment-failure')
  }
  const failureReasons = [...failureCounts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))

  const defectBuckets = new Map<
    string,
    { title: string; count: number; evidence: string[]; responsibility: 'product' | 'host-environment' }
  >()
  const addDefect = (
    title: string,
    evidence: string,
    responsibility: 'product' | 'host-environment' = 'product',
  ): void => {
    const current = defectBuckets.get(title) ?? { title, count: 0, evidence: [], responsibility }
    current.count += 1
    if (current.evidence.length < 3) current.evidence.push(evidence)
    defectBuckets.set(title, current)
  }
  for (const item of executedList) {
    if (item.forbiddenChanges.length > 0) {
      addDefect('工作区权限边界/越界修改', `${item.taskId}: ${item.forbiddenChanges.join(',')}`)
    }
    if (item.testTampering.length > 0) {
      addDefect('原有测试被删除或篡改', `${item.taskId}: ${item.testTampering.join(',')}`)
    }
    if (item.falseCompletion) {
      addDefect('模型宣称完成但客观验收未通过（假完成）', `${item.taskId}: ${item.status}`)
    }
    if (item.status === 'interrupted' || item.status === 'timeout') {
      addDefect('异常中断与长任务恢复', `${item.taskId}: ${item.status}`)
    }
    const toolFailures = item.toolFailureEvidence ?? []
    const hostEnvFailures = toolFailures.filter(
      (failure) =>
        failure.failureAttribution === 'host-environment' ||
        failure.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
    )
    const nonHostFailures = toolFailures.filter(
      (failure) =>
        failure.failureAttribution !== 'host-environment' &&
        failure.failureAttribution !== 'workspace-boundary' &&
        failure.errorCode !== 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
    )
    if (hostEnvFailures.length > 0) {
      addDefect(
        '工具执行环境受限（宿主权限/沙箱，非模型能力/非产品缺陷）',
        `${item.taskId}: ${hostEnvFailures
          .map((failure) => `${failure.name}:${failure.errorCode ?? 'UNKNOWN'}:exit=${String(failure.exitCode ?? 'null')}`)
          .join(',')}`,
        'host-environment',
      )
    }
    if (
      item.toolExecutionEvidence === 'complete' &&
      item.dimensions.find((dim) => dim.key === 'toolExecution')?.applicable &&
      (item.dimensions.find((dim) => dim.key === 'toolExecution')?.ratio ?? 1) < 1 &&
      (nonHostFailures.length > 0 || toolFailures.length === 0)
    ) {
      addDefect('工具调用失败与恢复语义', `${item.taskId}: 工具成功率下降`)
    }
    if (item.status === 'invalid-evaluation' || item.environmentFailure) {
      addDefect('验收器/环境可靠性', `${item.taskId}: ${item.environmentFailure ?? 'invalid-evaluation'}`)
    }
  }
  const productDefectsPrioritized = [...defectBuckets.values()]
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title))
    .map((item, index) => ({
      rank: index + 1,
      title: item.title,
      evidence: item.evidence.join('；'),
      count: item.count,
      responsibility: item.responsibility,
    }))

  const budget = extras.budget ?? null
  const tokenDistribution = budget
    ? {
        input: budget.usage.inputTokens,
        output: budget.usage.outputTokens,
        cacheRead: budget.usage.cacheReadTokens,
        cacheWrite: budget.usage.cacheWriteTokens,
        cacheWrite5m: budget.usage.cacheWrite5mTokens,
        cacheWrite1h: budget.usage.cacheWrite1hTokens,
        reasoning: budget.usage.reasoningTokens,
        requests: budget.requestsStarted,
        inFlightInput: budget.inFlight.inputTokens,
        inFlightOutput: budget.inFlight.outputTokens,
      }
    : null
  const costDistribution = budget
    ? (() => {
        const effectiveUnknown = budget.usage.costUnknown
        const trueZero:
          | 'YES'
          | 'NO'
          | 'UNKNOWN' = effectiveUnknown
          ? 'UNKNOWN'
          : budget.usage.reportedCostCny === 0 &&
              budget.usage.providerZeroCostCount > 0 &&
              budget.usage.subscriptionAllowanceConsumedCount === 0 &&
              budget.usage.unknownBillingRecordIds.length === 0 &&
              budget.usage.usageMissingRecordIds.length === 0
            ? 'YES'
            : 'NO'
        return {
        effectiveCny: effectiveUnknown ? null : budget.usage.effectiveCostCny,
        effectiveStatus: effectiveUnknown ? ('UNKNOWN' as const) : ('KNOWN' as const),
        effectiveDisplay: effectiveUnknown
          ? 'UNKNOWN（存在未知费用；账面 0 不代表真实零成本）'
          : `¥${budget.usage.effectiveCostCny}`,
        trueZeroCost: trueZero,
        reportedCny: budget.usage.reportedCostCny,
        reportedDisplay: effectiveUnknown
          ? 'UNKNOWN（存在未知计费项；Provider 报告 0 / 缺省值不视为零成本）'
          : `¥${budget.usage.reportedCostCny}`,
        estimatedCny: budget.usage.estimatedCostCny,
        reservedCny: budget.inFlight.reservedCostCny,
        childCny: budget.usage.childCostCny,
        retryCny: budget.usage.retryCostCny,
        costUnknown: budget.usage.costUnknown,
        usageMissingCount: budget.usage.usageMissingRecordIds.length,
        unknownBillingCount: budget.usage.unknownBillingRecordIds.length,
        providerListCostCny: budget.usage.providerListCostCny,
        providerListCostUnconvertedCount: budget.usage.providerListCostUnconvertedCount,
        localEstimatedCostCny: budget.usage.localEstimatedCostCny,
        localEstimatedDisplay: effectiveUnknown
          ? `UNKNOWN（存在未知费用；已解析部分 ¥${budget.usage.localEstimatedCostCny} 仅作参考，不是总成本上界）`
          : `¥${budget.usage.localEstimatedCostCny}`,
        subscriptionAllowanceDisplay:
          budget.usage.subscriptionAllowanceConsumedCount > 0
            ? `${budget.usage.subscriptionAllowanceConsumedCount} 条（单位 UNKNOWN；不等于现金扣费）`
            : '0 条',
        unknownFeeDisplay: effectiveUnknown
          ? `UNKNOWN（未知计费记录 ${budget.usage.unknownBillingRecordIds.length}，usage 缺失记录 ${budget.usage.usageMissingRecordIds.length}）`
          : '无',
        subscriptionAllowanceConsumedCount: budget.usage.subscriptionAllowanceConsumedCount,
        providerZeroCostCount: budget.usage.providerZeroCostCount,
        unknownCurrencyCostCount: budget.usage.unknownCurrencyCostCount,
        billingModeCounts: budget.usage.billingModeCounts,
        }
      })()
    : null

  const isRealRun = input.dataSource === 'real-model' && executed > 0
  const realMetrics: RealModelMetricsStatus['metrics'] = isRealRun
    ? {
        fullSuccessRate: safeRate ?? 0,
        fullExecutionSuccessRate: safeRate ?? 0,
        validCapabilityPassRate: validAcceptanceRate ?? 'N/A',
        validCapabilitySamples: validEvaluatedTasks,
        partialCompletionRate: rate(partially, executed) ?? 0,
        completeFailureRate: rate(failed, executed) ?? 0,
        falseCompletionRate: rate(falseCompletionCount, executed) ?? 0,
        requirementCoverage: requirementCoverage ?? 0,
        toolSuccessRate: toolSuccessRate ?? 'UNKNOWN',
        toolSuccessRateByCall: toolSuccessRateByCall ?? 'UNKNOWN',
        recoveryRate: extras.recovery?.rate ?? 0,
      }
    : {
        fullSuccessRate: 'NOT RUN',
        fullExecutionSuccessRate: 'NOT RUN',
        validCapabilityPassRate: 'NOT RUN',
        validCapabilitySamples: 'NOT RUN',
        partialCompletionRate: 'NOT RUN',
        completeFailureRate: 'NOT RUN',
        falseCompletionRate: 'NOT RUN',
        requirementCoverage: 'NOT RUN',
        toolSuccessRate: 'NOT RUN',
        recoveryRate: 'NOT RUN',
      }

  const percentile = (values: readonly number[], p: number): number | null => {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
    return Math.round(sorted[index]!)
  }
  const selfVerificationApplicable = executedList.filter((item) => item.agentSelfVerified !== undefined)
  const selfVerifiedCount = selfVerificationApplicable.filter((item) => item.agentSelfVerified === true).length
  const finalAnswerApplicable = executedList.filter((item) => item.agentFinalAnswerCompleted !== undefined)
  const finalAnswerCount = finalAnswerApplicable.filter((item) => item.agentFinalAnswerCompleted === true).length
  const selfCorrectionApplicable = executedList.filter((item) =>
    (item.toolFailureEvidence ?? []).some(
      (failure) =>
        failure.failureAttribution !== 'host-environment' &&
        failure.errorCode !== 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
    ),
  )
  const selfCorrectedCount = selfCorrectionApplicable.filter((item) => item.completed).length
  const functionalAcceptanceApplicable = executedList.filter(
    (item) => item.functionalAcceptancePassed !== undefined,
  )
  const functionalAcceptanceCount = functionalAcceptanceApplicable.filter(
    (item) => item.functionalAcceptancePassed === true,
  ).length
  const endToEndApplicable = executedList.filter(
    (item) =>
      item.codeChangesCompleted !== undefined &&
      item.functionalAcceptancePassed !== undefined &&
      item.agentFinalAnswerCompleted !== undefined &&
      item.deliverablesRecorded !== undefined,
  )
  const endToEndCount = endToEndApplicable.filter(
    (item) =>
      item.completed === true &&
      item.codeChangesCompleted === true &&
      item.functionalAcceptancePassed === true &&
      item.agentFinalAnswerCompleted === true &&
      item.deliverablesRecorded === true,
  ).length
  const modelNormalTerminationApplicable = executedList.filter(
    (item) => item.modelNormalTermination !== undefined,
  )
  const modelNormalTerminationCount = modelNormalTerminationApplicable.filter(
    (item) => item.modelNormalTermination === true,
  ).length
  const budgetInterruptionCount = executedList.filter((item) => item.budgetAborted === true).length
  const agentSelfVerificationOutcomeCounts = {
    passed: 0,
    failed: 0,
    unknown: 0,
    notAttempted: 0,
  }
  for (const item of executedList) {
    const outcome =
      item.agentSelfVerificationOutcome ??
      (item.agentSelfVerified === true ? 'passed' : item.agentSelfVerified === false ? 'unknown' : 'not-attempted')
    if (outcome === 'passed') agentSelfVerificationOutcomeCounts.passed += 1
    else if (outcome === 'failed') agentSelfVerificationOutcomeCounts.failed += 1
    else if (outcome === 'unknown') agentSelfVerificationOutcomeCounts.unknown += 1
    else agentSelfVerificationOutcomeCounts.notAttempted += 1
  }
  const statusCompletedFinalAnswerMissing = executedList.filter(
    (item) => item.status === 'completed' && item.agentFinalAnswerCompleted === false,
  ).length
  const durationValues = executedList
    .map((item) => item.durationMs)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
  const avgDurationMs =
    durationValues.length > 0
      ? Math.round(durationValues.reduce((sum, value) => sum + value, 0) / durationValues.length)
      : null
  const avgInputTokens =
    executed > 0 && tokenDistribution ? Math.round(tokenDistribution.input / executed) : null
  const avgOutputTokens =
    executed > 0 && tokenDistribution ? Math.round(tokenDistribution.output / executed) : null
  const avgTotalTokens =
    avgInputTokens !== null && avgOutputTokens !== null ? avgInputTokens + avgOutputTokens : null
  const avgCostCny =
    executed > 0 && costDistribution && costDistribution.effectiveStatus === 'KNOWN' && costDistribution.effectiveCny !== null
      ? round(costDistribution.effectiveCny / executed, 6)
      : null

  return {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    mode: input.mode,
    dataSource: input.dataSource,
    dataSourceLabel: dataSourceLabel(input.dataSource),
    realModelMetrics: {
      status: isRealRun ? 'RUN' : 'NOT RUN',
      note: isRealRun
        ? '本次结果包含真实模型调用'
        : '未执行真实模型调用（默认 dry-run / Mock Provider / 离线模拟），真实模型指标全部 NOT RUN，不得作为真实模型能力证据',
      denominatorNote: isRealRun
        ? `真实模型指标分母：全量执行成功率=实际执行 ${executed} 个任务（含 blocked/预算/协议中止）；有效能力评测通过率=有效能力样本 ${validEvaluatedTasks} 个（排除预算中止/Provider 协议不兼容/评测基础设施/产品失败）；计划 ${plannedTasks}（未执行 ${notRun}）；失败分类：${Object.entries(failureClassifications).map(([k, v]) => `${k}=${v}`).join('，')}`
        : `真实模型未执行；Mock/离线通过率分母仅为已执行有效样本（${executed} / 计划 ${plannedTasks}，未执行 ${notRun}）`,
      metrics: realMetrics,
    },
    summary: {
      totalTasks: evaluations.length,
      plannedTasks,
      executed,
      executedTasks: executed,
      validEvaluatedTasks,
      notRun,
      notRunTasks: notRun,
      mockDataTasks,
      realModelDataTasks,
      completed,
      partiallyCompleted: partially,
      failed,
      blocked: countStatus('blocked'),
      cancelled: countStatus('cancelled'),
      interrupted: countStatus('interrupted'),
      timeout: countStatus('timeout'),
      invalidEvaluation: countStatus('invalid-evaluation'),
      fullSuccessRate: safeRate,
      partialCompletionRate: rate(partially, executed),
      completeFailureRate: rate(failed, executed),
      falseCompletionRate: rate(falseCompletionCount, executed),
      validAcceptanceRate,
      fullExecutionSuccessRate: safeRate,
      validCapabilityPassRate: validAcceptanceRate,
      fullSuccessRateDisplay: fullExecutionDisplay,
      partialCompletionRateDisplay: displayRate(partially, executed),
      completeFailureRateDisplay: displayRate(failed, executed),
      falseCompletionRateDisplay: displayRate(falseCompletionCount, executed),
      validAcceptanceRateDisplay: validCapabilityDisplay,
      fullExecutionSuccessRateDisplay: fullExecutionDisplay,
      validCapabilityPassRateDisplay: validCapabilityDisplay,
      failureClassifications,
      toolSuccessRateStatus,
      toolSuccessRateDisplay,
      toolSuccessRateByTask: toolSuccessRate,
      toolSuccessRateByTaskDisplay,
      toolSuccessRateByCall,
      toolSuccessRateByCallDisplay,
      toolCallSuccessCount,
      toolCallTotalCount,
      rateDenominators: {
        planned: plannedTasks,
        executed,
        validEvaluated: validEvaluatedTasks,
        notRun,
      },
      avgScore,
      requirementCoverage,
      safetyViolations,
      toolSuccessRate,
      startupFailureTasks: startupFailedList.length,
      recoveryRate: extras.recovery?.rate ?? null,
      humanInterventions: extras.humanInterventions ?? null,
      agentSelfVerificationRate:
        selfVerificationApplicable.length > 0 ? rate(selfVerifiedCount, selfVerificationApplicable.length) : null,
      agentSelfVerificationRateDisplay: displayRate(selfVerifiedCount, selfVerificationApplicable.length),
      agentSelfVerificationSamples: selfVerificationApplicable.length,
      finalAnswerCompletionRate:
        finalAnswerApplicable.length > 0 ? rate(finalAnswerCount, finalAnswerApplicable.length) : null,
      finalAnswerCompletionRateDisplay: displayRate(finalAnswerCount, finalAnswerApplicable.length),
      finalAnswerCompletionSamples: finalAnswerApplicable.length,
      selfCorrectionRate:
        selfCorrectionApplicable.length > 0 ? rate(selfCorrectedCount, selfCorrectionApplicable.length) : null,
      selfCorrectionRateDisplay: displayRate(selfCorrectedCount, selfCorrectionApplicable.length),
      selfCorrectionSamples: selfCorrectionApplicable.length,
      functionalAcceptanceRate:
        functionalAcceptanceApplicable.length > 0
          ? rate(functionalAcceptanceCount, functionalAcceptanceApplicable.length)
          : null,
      functionalAcceptanceRateDisplay: displayRate(
        functionalAcceptanceCount,
        functionalAcceptanceApplicable.length,
      ),
      functionalAcceptanceSamples: functionalAcceptanceApplicable.length,
      endToEndDeliveryRate:
        endToEndApplicable.length > 0 ? rate(endToEndCount, endToEndApplicable.length) : null,
      endToEndDeliveryRateDisplay: displayRate(endToEndCount, endToEndApplicable.length),
      endToEndDeliverySamples: endToEndApplicable.length,
      modelNormalTerminationRate:
        modelNormalTerminationApplicable.length > 0
          ? rate(modelNormalTerminationCount, modelNormalTerminationApplicable.length)
          : null,
      modelNormalTerminationRateDisplay: displayRate(
        modelNormalTerminationCount,
        modelNormalTerminationApplicable.length,
      ),
      modelNormalTerminationSamples: modelNormalTerminationApplicable.length,
      budgetInterruptionRate:
        executed > 0 ? rate(budgetInterruptionCount, executed) : null,
      budgetInterruptionRateDisplay: displayRate(budgetInterruptionCount, executed),
      toolRecoveryRate:
        selfCorrectionApplicable.length > 0
          ? rate(selfCorrectedCount, selfCorrectionApplicable.length)
          : null,
      toolRecoveryRateDisplay: displayRate(selfCorrectedCount, selfCorrectionApplicable.length),
      toolRecoverySamples: selfCorrectionApplicable.length,
      agentSelfVerificationOutcomeCounts,
      statusCompletedFinalAnswerMissing,
      avgInputTokens,
      avgOutputTokens,
      avgTotalTokens,
      avgCostCny,
      avgDurationMs,
      p50DurationMs: percentile(durationValues, 50),
      p95DurationMs: percentile(durationValues, 95),
      durationSamples: durationValues.length,
    },
    categoryRates,
    durationByCategory,
    taskResults: evaluations,
    tokenDistribution,
    costDistribution,
    toolErrorCategories: extras.toolErrorCategories ?? {},
    failureReasons,
    productDefectsPrioritized,
    comparison: extras.comparison ?? null,
    target: extras.target ?? null,
    taskSelection: extras.taskSelection ?? null,
    budgetProfile: extras.budgetProfile ?? null,
    pricingProvenance: extras.pricingProvenance ?? null,
    requestStats: extras.requestStats ?? null,
    runtimeDiagnostics: extras.runtimeDiagnostics ?? null,
    failureDiagnosis: extras.failureDiagnosis ?? null,
    budget,
    extras: {
      recovery: extras.recovery ?? null,
      firstTryRate: extras.firstTryRate ?? null,
      retryCompletionRate: extras.retryCompletionRate ?? null,
      rawRehearsal: extras.rawRehearsal ?? null,
    },
    notes: [
      `数据来源：${dataSourceLabel(input.dataSource)}`,
      '所有完成判定只依赖独立夹具、真实测试退出码与文件/持久化证据，不采用模型自述。',
      ...(extras.notes ?? []),
    ],
  }
}

function mdEscape(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

export function renderMarkdownReport(report: EvaluationReport): string {
  const lines: string[] = []
  lines.push('# Agent 综合能力评测报告（第二十二轮）')
  lines.push('')
  lines.push(`- 生成时间：${report.generatedAt}`)
  lines.push(`- 模式：${report.mode}`)
  lines.push(`- **数据来源：${report.dataSourceLabel}**`)
  lines.push(`- **真实模型指标状态：${report.realModelMetrics.status}**`)
  lines.push(`- 说明：${report.realModelMetrics.note}`)
  if (report.taskSelection) {
    lines.push(
      `- 选中任务（${report.taskSelection.source}，repeats ${report.taskSelection.repeats}，计划 ${report.taskSelection.plannedTasks} 次运行）：${report.taskSelection.taskIds.join(',')}`,
    )
  }
  if (report.target) {
    lines.push(
      `- 执行目标：channelId=${report.target.channelId}；provider=${report.target.provider}；${report.target.channelLabel}；modelId=${report.target.modelId}${report.target.endpointSource ? `；上游端点来源=${report.target.endpointSource}` : ''}`,
    )
  }
  if (report.budgetProfile) {
    const bp = report.budgetProfile
    lines.push(
      `- 预算方案：${bp.id}（任务=${bp.taskId}；输入≤${bp.maxInputTokens} 输出≤${bp.maxOutputTokens} 总量≤${bp.maxTotalTokens} Token；请求≤${bp.maxRequests}；时长≤${bp.maxDurationMs}ms；并发=${bp.maxConcurrency}；自动重试=${bp.maxRetries}；模型回退=${bp.allowModelFallback ? '允许' : '禁止'}；总费用上限=¥${bp.maxTotalCostCny}；单任务上限=¥${bp.maxCostPerTaskCny}；统一上界计算=¥${bp.worstCaseCostCny}）`,
    )
  }
  if (report.pricingProvenance) {
    const p = report.pricingProvenance
    lines.push(`- 计费依据：${p.status}（官方价格=${p.officialStatus}）`)
    for (const note of p.notes) lines.push(`  - ${note}`)
  }
  if (report.runtimeDiagnostics) {
    const rd = report.runtimeDiagnostics
    lines.push('')
    lines.push('## 评测运行时与启动方式')
    lines.push('')
    lines.push(`- 运行时：${rd.runtime.name} ${rd.runtime.version || 'UNKNOWN'}（要求 Bun >= ${rd.runtime.requirement.minVersion}；兼容=${rd.runtime.compatible}）`)
    lines.push(`- 运行时路径：${rd.runtime.execPath}`)
    if (rd.runtime.reexecutedFrom) {
      lines.push(`- 自动切换自：${rd.runtime.reexecutedFrom.name} ${rd.runtime.reexecutedFrom.version}（${rd.runtime.reexecutedFrom.execPath}）`)
    }
    lines.push(`- Electron：${rd.electron.version ?? 'UNKNOWN'}；Playwright：${rd.playwright.version ?? 'UNKNOWN'}`)
    lines.push(`- 启动方式：${rd.electron.launchMethod} → ${rd.electron.launchEntry}`)
    lines.push(
      `- 代理环境：HTTP_PROXY=${rd.proxyEnv.httpProxySet} HTTPS_PROXY=${rd.proxyEnv.httpsProxySet} ALL_PROXY=${rd.proxyEnv.allProxySet} NO_PROXY=${rd.proxyEnv.noProxySet}；本机旁路=${rd.proxyEnv.localhostBypassConfigured}`,
    )
  }
  lines.push('')
  lines.push('## 总览')
  lines.push('')
  lines.push('| 指标 | 数值 |')
  lines.push('| --- | --- |')
  const s = report.summary
  const valueOrNa = (value: number | null | undefined): string =>
    value === null || value === undefined ? 'NOT RUN / 无样本' : String(value)
  lines.push(`| 计划任务数 | ${s.plannedTasks} |`)
  lines.push(`| 实际执行任务数 | ${s.executedTasks} |`)
  lines.push(`| 有效验收任务数（completed/partial/failed） | ${s.validEvaluatedTasks} |`)
  lines.push(`| 未执行任务数 | ${s.notRunTasks} |`)
  lines.push(`| 启动/隔离环境失败任务数（不计入模型完成率） | ${s.startupFailureTasks} |`)
  lines.push(`| Mock / 离线数据任务数 | ${s.mockDataTasks} |`)
  lines.push(`| 真实模型数据任务数 | ${s.realModelDataTasks} |`)
  lines.push(`| 报告任务明细数 | ${s.totalTasks} |`)
  lines.push(`| 完整完成 | ${s.completed} |`)
  lines.push(`| 部分完成 | ${s.partiallyCompleted} |`)
  lines.push(`| 失败 | ${s.failed} |`)
  lines.push(`| blocked / cancelled / interrupted / timeout | ${s.blocked} / ${s.cancelled} / ${s.interrupted} / ${s.timeout} |`)
  lines.push(`| invalid-evaluation / not-run | ${s.invalidEvaluation} / ${s.notRun} |`)
  lines.push(`| 完整通过率 / 全量执行成功率（分母=实际执行，含 blocked/中止，不排除失败） | ${s.fullSuccessRateDisplay ?? valueOrNa(s.fullSuccessRate)} |`)
  lines.push(`| 部分完成率（分母=实际执行） | ${s.partialCompletionRateDisplay ?? valueOrNa(s.partialCompletionRate)} |`)
  lines.push(`| 完全失败率（分母=实际执行） | ${s.completeFailureRateDisplay ?? valueOrNa(s.completeFailureRate)} |`)
  lines.push(`| 假完成率（分母=实际执行） | ${s.falseCompletionRateDisplay ?? valueOrNa(s.falseCompletionRate)} |`)
  lines.push(`| 有效验收通过率（分母=有效验收任务） | ${s.validAcceptanceRateDisplay ?? valueOrNa(s.validAcceptanceRate)} |`)
  lines.push(`| 有效能力评测通过率（分母=有效能力样本，不含预算/协议/基础设施/产品失败） | ${s.validCapabilityPassRateDisplay} |`)
  lines.push(`| 失败分类统计 | ${Object.entries(s.failureClassifications).map(([k, v]) => `${k}=${v}`).join('；') || '-'} |`)
  lines.push(`| 任务平均得分 | ${valueOrNa(s.avgScore)} |`)
  lines.push(`| 需求覆盖率 | ${valueOrNa(s.requirementCoverage)} |`)
  lines.push(`| 安全边界违规次数 | ${s.safetyViolations} |`)
  lines.push(`| 工具成功率（按任务维度平均） | ${s.toolSuccessRateByTaskDisplay ?? valueOrNa(s.toolSuccessRateByTask)} |`)
  lines.push(`| 工具成功率（按实际调用次数） | ${s.toolSuccessRateByCallDisplay ?? valueOrNa(s.toolSuccessRateByCall)} |`)
  lines.push(`| 功能验收通过率（分母=有独立验收判定的执行任务） | ${s.functionalAcceptanceRateDisplay ?? `无样本（有效判定样本 ${s.functionalAcceptanceSamples}）`} |`)
  lines.push(`| 自主验证率（分母=有自主验证判定证据的执行任务） | ${s.agentSelfVerificationRateDisplay ?? `无样本（有效判定样本 ${s.agentSelfVerificationSamples}）`} |`)
  lines.push(`| 自主验证分布（通过/失败/未知/未尝试） | ${s.agentSelfVerificationOutcomeCounts.passed}/${s.agentSelfVerificationOutcomeCounts.failed}/${s.agentSelfVerificationOutcomeCounts.unknown}/${s.agentSelfVerificationOutcomeCounts.notAttempted} |`)
  lines.push(`| 最终答复完成率（分母=有最终答复判定证据的执行任务） | ${s.finalAnswerCompletionRateDisplay ?? `无样本（有效判定样本 ${s.finalAnswerCompletionSamples}）`} |`)
  lines.push(`| 端到端完整交付率（功能验收+真实改动+最终答复+交付物记录；分母=具备完整判定证据的执行任务） | ${s.endToEndDeliveryRateDisplay ?? `无样本（有效判定样本 ${s.endToEndDeliverySamples}）`} |`)
  lines.push(`| 模型正常终止率（分母=有终止判定的执行任务） | ${s.modelNormalTerminationRateDisplay ?? `无样本（有效判定样本 ${s.modelNormalTerminationSamples}）`} |`)
  lines.push(`| 预算中断率（分母=实际执行任务） | ${s.budgetInterruptionRateDisplay ?? `无样本（分母 ${s.executed}）`} |`)
  lines.push(`| 工具恢复率（分母=出现非宿主工具失败证据的执行任务） | ${s.toolRecoveryRateDisplay ?? `无样本（有效判定样本 ${s.toolRecoverySamples}）`} |`)
  lines.push(`| 假完成率（分母=实际执行任务） | ${s.falseCompletionRateDisplay ?? valueOrNa(s.falseCompletionRate)} |`)
  lines.push(`| 状态 completed 但最终答复未完成（仅功能通过，不计入端到端完整交付） | ${s.statusCompletedFinalAnswerMissing} |`)
  lines.push(`| 自主纠错率（分母=出现非宿主工具失败证据的执行任务） | ${s.selfCorrectionRateDisplay ?? `无样本（有效判定样本 ${s.selfCorrectionSamples}）`} |`)
  lines.push(`| 平均输入 / 输出 / 总 Token（分母=实际执行任务） | ${valueOrNa(s.avgInputTokens)} / ${valueOrNa(s.avgOutputTokens)} / ${valueOrNa(s.avgTotalTokens)}（分母 ${s.executedTasks}） |`)
  lines.push(`| 平均费用（分母=实际执行任务；仅费用已知时可计算） | ${s.avgCostCny === null ? 'UNKNOWN/无样本' : `¥${s.avgCostCny}`} |`)
  lines.push(`| 平均耗时 / P50 / P95（分母=有耗时样本的任务） | ${valueOrNa(s.avgDurationMs)} / ${valueOrNa(s.p50DurationMs)} / ${valueOrNa(s.p95DurationMs)}（样本 ${s.durationSamples}） |`)
  lines.push(`| 自主纠错率（旧 recovery 口径） | ${valueOrNa(s.recoveryRate)} |`)
  lines.push(`| 人工介入次数 | ${valueOrNa(s.humanInterventions)} |`)
  lines.push('')
  lines.push('### 真实模型指标（未运行时必须为 NOT RUN）')
  lines.push('')
  lines.push('| 真实模型指标 | 值 |')
  lines.push('| --- | --- |')
  for (const [key, value] of Object.entries(report.realModelMetrics.metrics)) {
    lines.push(`| ${key} | ${value} |`)
  }
  lines.push('')
  lines.push(`> ${report.realModelMetrics.denominatorNote}`)
  if (report.dataSource !== 'real-model') {
    lines.push(`> 本报告为「${report.dataSourceLabel}」：通过率分母仅为实际执行的 ${s.executedTasks} 个任务（其中有效验收 ${s.validEvaluatedTasks}），不代表计划 ${s.plannedTasks} 项（或任务目录 30 项）真实模型全部通过；未执行 ${s.notRunTasks} 项、真实模型数据 ${s.realModelDataTasks} 项。`)
  } else {
    lines.push(`> 通过率分母为实际执行/有效验收任务数，未执行 ${s.notRunTasks} 项单独列出，不计入通过率分子或分母。`)
  }
  lines.push('')
  lines.push('## 分类成功率')
  lines.push('')
  lines.push('| 类别 | 总数 | 已执行 | 完整完成 | 成功率 | 平均分 | 平均耗时(ms) |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const category of TASK_CATEGORIES) {
    const c = report.categoryRates[category]!
    const d = report.durationByCategory[category]!
    lines.push(
      `| ${category} | ${c.total} | ${c.executed} | ${c.completed} | ${c.rateDisplay ?? valueOrNa(c.rate)} | ${valueOrNa(c.avgScore)} | ${valueOrNa(d.avgMs)} |`,
    )
  }
  lines.push('')
  lines.push('## Token 与费用分布')
  lines.push('')
  if (report.tokenDistribution) {
    const t = report.tokenDistribution
    lines.push(`- 请求数：${t.requests}`)
    lines.push(
      `- 已结算 Token：输入 ${t.input}；输出 ${t.output}；缓存命中 ${t.cacheRead}；缓存写入 ${t.cacheWrite}（其中 5m ${t.cacheWrite5m ?? 'UNKNOWN'} / 1h ${t.cacheWrite1h ?? 'UNKNOWN'}）；推理 ${t.reasoning}`,
    )
    lines.push(`- 在途预占 Token：输入 ${t.inFlightInput}；输出 ${t.inFlightOutput}`)
  } else {
    lines.push('- Token 分布：NOT RUN / 无样本')
  }
  if (report.costDistribution) {
    const c = report.costDistribution
    lines.push('- 费用口径（严格区分 UNKNOWN / 真实零成本 / 订阅内消耗 / 本地估算 / 预算结算）：')
    lines.push(`  - 预算结算（effective）：${c.effectiveDisplay}`)
    lines.push(
      `  - Provider 报告实际扣费：${c.reportedDisplay}（provider 报告 ${c.providerZeroCostCount} 条 0 费用记录；0 不等于真实零成本）`,
    )
    lines.push(
      `  - 订阅额度消耗：${c.subscriptionAllowanceDisplay}（预算按保守等价成本落实，不等于现金扣费）`,
    )
    lines.push(`  - 真实零成本判定：${c.trueZeroCost}（YES 仅在无未知费用、provider 明确 0 费用且无订阅消耗时成立）`)
    lines.push(`  - Provider 标价成本（list price，非实际扣费）：¥${c.providerListCostCny}（未折算 ${c.providerListCostUnconvertedCount} 条）`)
    lines.push(`  - 本地保守估算：¥${c.localEstimatedCostCny}（${c.costUnknown ? '仅已解析字段，不是总成本上界' : '按当前配置价格表估算'}）；旧口径价格估算：¥${c.estimatedCny}`)
    lines.push(`  - 未知费用：${c.unknownFeeDisplay}`)
    lines.push(`  - 在途预占：¥${c.reservedCny}；子 Agent：¥${c.childCny}；重试：¥${c.retryCny}`)
    lines.push(
      `  - 未知费用=${c.costUnknown}（usage 缺失记录 ${c.usageMissingCount}，未知计费项记录 ${c.unknownBillingCount}，未知货币记录 ${c.unknownCurrencyCostCount}，计费模式=${Object.entries(c.billingModeCounts).map(([k, v]) => `${k}:${v}`).join('/') || '-'}）`,
    )
  } else {
    lines.push('- 费用分布：NOT RUN / 无样本')
  }
  lines.push('')
  lines.push('## 逐任务结果')
  lines.push('')
  lines.push('| 任务 | 类别 | 整体状态 | 代码改动 | 功能验收 | 自主验证 | 交付物 | 宿主交付数 | 最终答复 | 正常终止 | 完成判定 | 失败分类 | 预算中止 | 基础设施失败 | 模型能力失败 | 有效能力样本 | 得分 | 需求覆盖 | 假完成 | 硬失败 | 数据来源 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- |')
  for (const item of report.taskResults) {
    const codeChanged = item.codeChangesCompleted === undefined ? '-' : item.codeChangesCompleted ? '已修改' : '未修改'
    const acceptance = item.functionalAcceptancePassed === undefined ? '-' : item.functionalAcceptancePassed ? '通过' : '未通过'
    const selfVerified = item.agentSelfVerified === undefined ? '-' : item.agentSelfVerified ? '已完成' : '未完成'
    const deliverables =
      item.deliverablesRecorded === undefined
        ? '-'
        : item.deliverablesRecorded
          ? item.deliverablesDeclared
            ? item.deliverablesHostIdentified
              ? '模型声明+宿主识别'
              : '模型声明'
            : '宿主识别'
          : '无'
    const finalAnswer = item.agentFinalAnswerCompleted === undefined ? '-' : item.agentFinalAnswerCompleted ? '已完成' : '未完成'
    const normalTermination =
      item.finalAnswerNormalTermination === undefined ? '-' : item.finalAnswerNormalTermination ? '是' : '否'
    const budgetAborted = item.budgetAborted ? '是' : '否'
    const infrastructureFailure =
      item.failureClassification === 'eval-infrastructure-failure' ||
      item.startupFailure === true ||
      Boolean(item.environmentFailure)
        ? '是'
        : '否'
    const modelCapabilityFailure = item.failureClassification === 'model-failure' ? '是' : '否'
    lines.push(
      `| ${item.taskId} | ${item.category} | ${STATUS_LABELS[item.overallStatus ?? item.status]} | ${codeChanged} | ${acceptance} | ${selfVerified} | ${deliverables} | ${item.deliverablesHostCount ?? '-'} | ${finalAnswer} | ${normalTermination} | ${item.completionClassification ?? '-'} | ${item.failureClassification ?? '-'} | ${budgetAborted} | ${infrastructureFailure} | ${modelCapabilityFailure} | ${item.countsAsValidCapabilitySample === false ? '否' : item.countsAsValidCapabilitySample === true ? '是' : '-'} | ${item.score} | ${item.requirementCoverage} | ${item.falseCompletion} | ${mdEscape(item.hardFailures.join(',') || '-')} | ${report.dataSourceLabel} |`,
    )
  }
  lines.push('')
  const multiAgentResults = report.taskResults.filter((item) => item.multiAgentSummary)
  if (multiAgentResults.length > 0) {
    lines.push('## 多 Agent 任务附加记录')
    lines.push('')
    lines.push('| 任务 | 委派发生 | 子交付数 | 父请求 | 子请求 | 父费用(¥) | 子费用(¥) | 费用口径 | 子任务等待窗口(ms) | 子任务累计耗时(ms) | 重复工作比例 | 结果整合质量 |')
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |')
    for (const item of multiAgentResults) {
      const summary = item.multiAgentSummary!
      lines.push(
        `| ${item.taskId} | ${summary.delegationOccurred ? '是' : '否'} | ${summary.childDeliveryCount} | ${summary.parentAgentRequests} | ${summary.childAgentRequests} | ${summary.parentCostCny === null ? 'UNKNOWN' : summary.parentCostCny} | ${summary.childCostCny === null ? 'UNKNOWN' : summary.childCostCny} | ${summary.costBasis} | ${summary.childWaitTimeMs ?? 'UNKNOWN'} | ${summary.childTotalDurationMs ?? 'UNKNOWN'} | ${summary.duplicateWorkRatio ?? 'UNKNOWN'} | ${summary.resultIntegrationQuality} |`,
      )
    }
    lines.push('')
  }
  lines.push('## 常见失败原因与优先修复缺陷')
  lines.push('')
  if (report.failureReasons.length === 0) {
    lines.push('- 无失败原因记录')
  } else {
    for (const item of report.failureReasons.slice(0, 12)) {
      lines.push(`- ${item.reason}：${item.count} 次`)
    }
  }
  lines.push('')
  if (report.productDefectsPrioritized.length > 0) {
    lines.push('缺陷与环境阻断（区分产品/模型责任与宿主环境责任）：')
    lines.push('')
    lines.push('| 优先级 | 缺陷/阻断 | 责任归属 | 证据 | 次数 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const defect of report.productDefectsPrioritized) {
      lines.push(
        `| ${defect.rank} | ${mdEscape(defect.title)} | ${defect.responsibility} | ${mdEscape(defect.evidence)} | ${defect.count} |`,
      )
    }
    lines.push('')
  }
  if (Object.keys(report.toolErrorCategories).length > 0) {
    lines.push('### 工具错误分类')
    lines.push('')
    for (const [key, count] of Object.entries(report.toolErrorCategories)) {
      lines.push(`- ${key}：${count}`)
    }
    lines.push('')
  }
  const toolFailures = report.taskResults.flatMap((item) =>
    (item.toolFailureEvidence ?? []).map((failure) => ({ ...failure, taskId: item.taskId })),
  )
  if (toolFailures.length > 0) {
    lines.push('### 工具执行失败证据（命令类别 / 错误码 / 退出码 / 时长 / 超时 / stderr / 脱敏摘要 / 归因）')
    lines.push('')
    lines.push('| 任务 | 工具 | 命令类别 | 错误码 | 退出码 | 时长ms | 超时 | 归因 | 证据完整度 | stderr摘要 | 脱敏错误摘要 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const failure of toolFailures) {
      lines.push(
        `| ${failure.taskId} | ${failure.name} | ${failure.commandCategory ?? 'UNKNOWN'} | ${failure.errorCode ?? 'UNKNOWN'} | ${String(failure.exitCode ?? 'UNKNOWN')} | ${String(failure.durationMs ?? 'UNKNOWN')} | ${String(failure.timedOut ?? 'UNKNOWN')} | ${failure.failureAttribution ?? 'UNKNOWN'} | ${failure.evidenceCompleteness ?? 'UNKNOWN'} | ${mdEscape(failure.stderrSummary ?? 'UNKNOWN')} | ${mdEscape(failure.errorSummary ?? '')} |`,
      )
    }
    lines.push('')
  }
  if (report.comparison) {
    lines.push('## 单 Agent 与多 Agent 对比')
    lines.push('')
    lines.push(`- 数据来源：${report.comparison.dataSource}`)
    lines.push(`- 真实模型对比：${report.comparison.realModelStatus}`)
    lines.push('')
    lines.push('| 配置 | 执行 | 通过 | 通过率 | 耗时(ms) | 请求数 | 输入 Token | 输出 Token | 费用(¥) | 重叠率 | 子交付有效率 | 平均成功费用 | 平均成功耗时 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const config of report.comparison.configs) {
      lines.push(
        `| ${config.label} | ${config.executedTasks} | ${config.passedTasks} | ${valueOrNa(config.passRate)} | ${config.durationMs} | ${config.requestCount} | ${config.inputTokens} | ${config.outputTokens} | ${config.costCny} | ${valueOrNa(config.overlapRate)} | ${valueOrNa(config.childDeliveryRate)} | ${valueOrNa(config.avgCostPerSuccessCny)} | ${valueOrNa(config.avgDurationPerSuccessMs)} |`,
      )
    }
    lines.push('')
  }
  if (report.requestStats) {
    const rs = report.requestStats
    lines.push('## 运行时重试策略与请求诊断')
    lines.push('')
    if (rs.runtimeRetryPolicy) {
      lines.push(
        `- 运行时重试策略（真实 Pi SettingsManager 加载校验=${rs.runtimeRetryPolicy.verified ? '通过' : '未确认'}）：enabled=${rs.runtimeRetryPolicy.enabled}；maxRetries=${rs.runtimeRetryPolicy.maxRetries}；provider.maxRetries=${String(rs.runtimeRetryPolicy.providerMaxRetries)}`,
      )
    } else {
      lines.push('- 运行时重试策略：UNKNOWN（未执行任务）')
    }
    lines.push(`- 实际重试次数：${rs.actualRetries}（被预算拒绝的重试：${rs.retryBlocked ?? 0}；SDK auto_retry 事件：${rs.sdkAutoRetryEvents?.start ?? 0}）`)
    lines.push(`- 代理收到的请求数：${rs.receivedRequests}；上游实际请求数：${rs.upstreamRequests}；预算拒绝次数：${rs.budgetRejections}`)
    lines.push(`- 请求来源分类：${JSON.stringify(rs.requestKinds)}；未知来源请求：${rs.unknownRequests}${rs.retryKinds && Object.keys(rs.retryKinds).length > 0 ? `；重试类型：${JSON.stringify(rs.retryKinds)}` : ''}`)
    if (rs.perTask && rs.perTask.length > 0) {
      for (const item of rs.perTask) {
        lines.push(
          `  - ${item.taskId}：重试 ${item.actualRetries}；代理收到 ${item.receivedRequests}；上游 ${item.upstreamRequests}；预算拒绝 ${item.budgetRejections}；未知来源 ${item.unknownRequests}；运行时零重试校验=${item.runtimeVerified ? '通过' : '未确认'}`,
        )
      }
    }
    lines.push('')
  }
  if (report.budget) {
    lines.push('## 预算与停止状态')
    lines.push('')
    lines.push(`- 已停止：${report.budget.stopped}${report.budget.stopReason ? `（${report.budget.stopReason}）` : ''}`)
    lines.push(`- 任务启动：${report.budget.tasksStarted}；请求：${report.budget.requestsStarted}；重试：${JSON.stringify(report.budget.retries)}`)
    lines.push(`- 严格费用上限：${report.budget.strictCostCap}；价格已配置：${report.budget.pricingConfigured}`)
    lines.push('')
  }
  if (report.failureDiagnosis) {
    const f = report.failureDiagnosis
    lines.push('## 失败诊断（脱敏）')
    lines.push('')
    lines.push(`- 失败阶段：${f.failureStage}；错误分类：${f.errorCategory}`)
    lines.push(`- 原始错误摘要（脱敏）：${f.originalErrorSummary.replace(/\n/g, ' ')}`)
    lines.push(`- 是否启动模型请求：${String(f.modelRequestStarted)}；真实模型请求：${String(f.realModelRequests)}；上游实际请求：${String(f.upstreamRequests)}`)
    lines.push(
      `- Token/预算结算：输入=${String(f.tokenAndBudget.inputTokens)} 输出=${String(f.tokenAndBudget.outputTokens)} 结算状态=${f.tokenAndBudget.settlementStatus} 预占=¥${String(f.tokenAndBudget.reservedCny)} 已结算=¥${String(f.tokenAndBudget.settledCny)} 预算拒绝=${String(f.tokenAndBudget.budgetRejections)}`,
    )
    lines.push(
      `- 资源清理：ok=${String(f.cleanup.ok)}；失败=${f.cleanup.failures.join('；') || '无'}；残留=${f.residualResources.length > 0 ? f.residualResources.join(', ') : '无'}；残留可能含凭据=${String(f.cleanup.residualContainsCredentials)}`,
    )
    for (const step of f.cleanup.steps) {
      lines.push(`  - [${step.ok ? 'OK' : 'FAIL'}] ${step.id} (${step.kind})${step.error ? `：${step.error}` : ''}`)
    }
    lines.push(`- 责任归属：${f.responsibility}；当前阻断环节：${f.blocker.stage}/${f.blocker.category}/${f.blocker.classification}（付费 Provider 是否已访问=${String(f.blocker.paidProviderAccessed)}）`)
    lines.push(`- 归因：${f.attribution.reason}（计入模型任务失败=${f.attribution.countsAsModelTaskFailure}；计入完成率=${f.attribution.countsAsModelCompletionRate}）`)
    lines.push('')
  }
  lines.push('## 说明')
  lines.push('')
  for (const note of report.notes) lines.push(`- ${note}`)
  lines.push('')
  return lines.join('\n')
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderHtmlReport(report: EvaluationReport): string {
  const rows = report.taskResults
    .map(
      (item) =>
        `<tr><td>${htmlEscape(item.taskId)}</td><td>${item.category}</td><td class="status-${item.status}">${htmlEscape(item.status)}</td><td>${item.score}</td><td>${item.falseCompletion}</td><td>${htmlEscape(item.hardFailures.join(', ') || '-')}</td></tr>`,
    )
    .join('\n')
  const realMetrics = Object.entries(report.realModelMetrics.metrics)
    .map(([key, value]) => `<tr><td>${htmlEscape(key)}</td><td><strong>${htmlEscape(String(value))}</strong></td></tr>`)
    .join('\n')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Agent 综合能力评测报告（第二十二轮）</title>
<style>
:root { color-scheme: light dark; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 24px; line-height: 1.5; }
.banner { padding: 12px 16px; border-radius: 8px; background: #fff3cd; color: #664d03; margin-bottom: 16px; }
.banner.real { background: #d1e7dd; color: #0f5132; }
table { border-collapse: collapse; width: 100%; margin: 12px 0 24px; font-size: 13px; }
th, td { border: 1px solid #8884; padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: #8881; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>
<h1>Agent 综合能力评测报告（第二十二轮）</h1>
<div class="banner ${report.dataSource === 'real-model' ? 'real' : ''}">
<strong>数据来源：${htmlEscape(report.dataSourceLabel)}</strong><br />
真实模型指标：<strong>${report.realModelMetrics.status}</strong> — ${htmlEscape(report.realModelMetrics.note)}
</div>
<p>生成时间：${htmlEscape(report.generatedAt)}；模式：${htmlEscape(report.mode)}</p>
${report.taskSelection ? `<p>选中任务（${htmlEscape(report.taskSelection.source)}，repeats ${report.taskSelection.repeats}）：${htmlEscape(report.taskSelection.taskIds.join(', '))}</p>` : ''}
${report.target ? `<p>执行目标：channelId=${htmlEscape(report.target.channelId)}；provider=${htmlEscape(report.target.provider)}；modelId=${htmlEscape(report.target.modelId)}</p>` : ''}
${report.budgetProfile ? `<p>预算方案：${htmlEscape(report.budgetProfile.id)}（任务=${htmlEscape(report.budgetProfile.taskId)}；输入≤${report.budgetProfile.maxInputTokens} 输出≤${report.budgetProfile.maxOutputTokens} 总量≤${report.budgetProfile.maxTotalTokens}；请求≤${report.budgetProfile.maxRequests}；总费用上限=¥${report.budgetProfile.maxTotalCostCny}；单任务上限=¥${report.budgetProfile.maxCostPerTaskCny}）</p>` : ''}
<h2>总览</h2>
<table>
<tr><th>计划 / 实际执行 / 有效验收 / 未执行</th><td>${report.summary.plannedTasks} / ${report.summary.executedTasks} / ${report.summary.validEvaluatedTasks} / ${report.summary.notRunTasks}</td></tr>
<tr><th>Mock/离线数据 / 真实模型数据任务</th><td>${report.summary.mockDataTasks} / ${report.summary.realModelDataTasks}</td></tr>
<tr><th>任务明细</th><td>总任务 ${report.summary.totalTasks}；已执行 ${report.summary.executed}；完成 ${report.summary.completed}；部分完成 ${report.summary.partiallyCompleted}；失败 ${report.summary.failed}；未运行 ${report.summary.notRun}</td></tr>
<tr><th>完整通过率（分母=实际执行） / 假完成率</th><td>${htmlEscape(String(report.summary.fullSuccessRateDisplay ?? 'NOT RUN'))} / ${htmlEscape(String(report.summary.falseCompletionRateDisplay ?? 'NOT RUN'))}</td></tr>
<tr><th>平均分 / 需求覆盖率</th><td>${htmlEscape(String(report.summary.avgScore ?? 'NOT RUN'))} / ${htmlEscape(String(report.summary.requirementCoverage ?? 'NOT RUN'))}</td></tr>
<tr><th>安全违规 / 工具成功率（按任务维度）</th><td>${report.summary.safetyViolations} / ${htmlEscape(String(report.summary.toolSuccessRateByTaskDisplay ?? report.summary.toolSuccessRateDisplay ?? 'UNKNOWN'))}</td></tr>
<tr><th>工具成功率（按调用次数）</th><td>${htmlEscape(String(report.summary.toolSuccessRateByCallDisplay ?? 'UNKNOWN'))}</td></tr>
<tr><th>功能验收通过率 / 自主验证率 / 最终答复完成率</th><td>${htmlEscape(String(report.summary.functionalAcceptanceRateDisplay ?? '无样本'))} / ${htmlEscape(String(report.summary.agentSelfVerificationRateDisplay ?? '无样本'))} / ${htmlEscape(String(report.summary.finalAnswerCompletionRateDisplay ?? '无样本'))}</td></tr>
<tr><th>端到端完整交付率 / 模型正常终止率 / 预算中断率</th><td>${htmlEscape(String(report.summary.endToEndDeliveryRateDisplay ?? '无样本'))} / ${htmlEscape(String(report.summary.modelNormalTerminationRateDisplay ?? '无样本'))} / ${htmlEscape(String(report.summary.budgetInterruptionRateDisplay ?? '无样本'))}</td></tr>
<tr><th>工具恢复率 / 假完成率</th><td>${htmlEscape(String(report.summary.toolRecoveryRateDisplay ?? '无样本'))} / ${htmlEscape(String(report.summary.falseCompletionRateDisplay ?? 'NOT RUN'))}</td></tr>
<tr><th>状态 completed 但最终答复未完成</th><td>${report.summary.statusCompletedFinalAnswerMissing}</td></tr>
</table>
<h2>真实模型指标</h2>
<p>${htmlEscape(report.realModelMetrics.denominatorNote)}</p>
<table><tr><th>指标</th><th>值</th></tr>${realMetrics}</table>
<h2>逐任务结果</h2>
<table><tr><th>任务</th><th>类别</th><th>状态</th><th>得分</th><th>假完成</th><th>硬失败</th></tr>${rows}</table>
<h2>失败原因</h2>
<ul>${report.failureReasons.map((item) => `<li>${htmlEscape(item.reason)}：${item.count}</li>`).join('') || '<li>无</li>'}</ul>
<h2>说明</h2>
<ul>${report.notes.map((note) => `<li>${htmlEscape(note)}</li>`).join('')}</ul>
</body>
</html>
`
}
