/**
 * Round 23.9：十项任务统计口径（P2）。
 *
 * 每个指标显式给出分子、分母与分母定义；UNKNOWN 与不适用单独计数，
 * 既不计为 0 也不自动算成功。原始真实成绩由调用方保留，本模块只汇总。
 */

export type TriState = boolean | 'unknown' | 'not-applicable'

export interface StatisticSample {
  taskId: string
  category?: string
  executed: boolean
  validAcceptance: boolean
  infrastructureAnomaly: boolean
  functionalCompleted: TriState
  endToEndDelivered: TriState
  verificationAttempted: TriState
  verificationPassed: TriState
  requirements?: { passed: number; total: number } | null
  toolCalls?: { total: number; succeeded: number; unknown?: number } | null
  modelNormalTermination: TriState
  delegationOccurred: TriState
  analysisCollaborationPassed: TriState
  independentWriteCollaboration: TriState
  budgetInterrupted: TriState
  falseCompletion: TriState
}

export interface StatisticMetric {
  key: string
  label: string
  numerator: number | null
  denominator: number | null
  value: number | null
  display: string
  denominatorDefinition: string
  unknownCount: number
  notApplicableCount: number
  note?: string
}

export interface Round239Statistics {
  metrics: Record<string, StatisticMetric>
  orderedKeys: string[]
  unknownAndNotApplicable: {
    unknownByMetric: Record<string, number>
    notApplicableByMetric: Record<string, number>
    totalUnknownFields: number
    totalNotApplicableFields: number
  }
  denominators: {
    allExecutedTasks: number
    validAcceptanceSamples: number
    infrastructureAnomalies: number
  }
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function countTriStates(
  samples: readonly StatisticSample[],
  accessor: (sample: StatisticSample) => TriState,
): { yes: number; no: number; unknown: number; notApplicable: number } {
  let yes = 0
  let no = 0
  let unknown = 0
  let notApplicable = 0
  for (const sample of samples) {
    const value = accessor(sample)
    if (value === true) yes += 1
    else if (value === false) no += 1
    else if (value === 'unknown') unknown += 1
    else notApplicable += 1
  }
  return { yes, no, unknown, notApplicable }
}

function rateMetric(
  key: string,
  label: string,
  yes: number,
  no: number,
  unknown: number,
  notApplicable: number,
  denominatorDefinition: string,
  numerator: number | null = yes,
  denominator: number | null = yes + no,
  note?: string,
): StatisticMetric {
  const den = denominator ?? 0
  const num = numerator ?? 0
  const value = den > 0 ? round4(num / den) : null
  const display =
    den > 0
      ? `${num}/${den}（${(value! * 100).toFixed(2)}%）${unknown > 0 ? `；UNKNOWN=${unknown}` : ''}${notApplicable > 0 ? `；N/A=${notApplicable}` : ''}`
      : `无有效样本（UNKNOWN=${unknown}；N/A=${notApplicable}）`
  return {
    key,
    label,
    numerator,
    denominator,
    value,
    display,
    denominatorDefinition,
    unknownCount: unknown,
    notApplicableCount: notApplicable,
    ...(note ? { note } : {}),
  }
}

export function computeRound239Statistics(samples: readonly StatisticSample[]): Round239Statistics {
  const executed = samples.filter((sample) => sample.executed)
  const valid = executed.filter((sample) => sample.validAcceptance)
  const infra = executed.filter((sample) => sample.infrastructureAnomaly)

  const functional = countTriStates(valid, (sample) => sample.functionalCompleted)
  const endToEnd = countTriStates(valid, (sample) => sample.endToEndDelivered)
  const verificationAttempt = countTriStates(valid, (sample) => sample.verificationAttempted)
  const verificationPass = { yes: 0, no: 0, unknown: 0, notApplicable: 0 }
  for (const sample of valid) {
    if (sample.verificationAttempted !== true || sample.verificationPassed === 'not-applicable') {
      verificationPass.notApplicable += 1
    } else if (sample.verificationPassed === true) {
      verificationPass.yes += 1
    } else if (sample.verificationPassed === false) {
      verificationPass.no += 1
    } else {
      verificationPass.unknown += 1
    }
  }
  const termination = countTriStates(valid, (sample) => sample.modelNormalTermination)
  const delegation = countTriStates(valid, (sample) => sample.delegationOccurred)
  const analysisCollab = countTriStates(valid, (sample) => sample.analysisCollaborationPassed)
  const independentWrite = countTriStates(valid, (sample) => sample.independentWriteCollaboration)
  const budget = countTriStates(valid, (sample) => sample.budgetInterrupted)
  const falseCompletion = countTriStates(valid, (sample) => sample.falseCompletion)

  const coverageSamples = valid.filter(
    (sample): sample is StatisticSample & { requirements: { passed: number; total: number } } =>
      Boolean(sample.requirements && sample.requirements.total > 0),
  )
  const coveragePassed = coverageSamples.reduce((sum, sample) => sum + sample.requirements.passed, 0)
  const coverageTotal = coverageSamples.reduce((sum, sample) => sum + sample.requirements.total, 0)
  const coverageUnknown = valid.length - coverageSamples.length

  const toolSamples = valid.filter(
    (sample): sample is StatisticSample & { toolCalls: { total: number; succeeded: number; unknown?: number } } =>
      Boolean(sample.toolCalls && sample.toolCalls.total > 0),
  )
  const toolTotal = toolSamples.reduce((sum, sample) => sum + sample.toolCalls.total, 0)
  const toolSucceeded = toolSamples.reduce((sum, sample) => sum + sample.toolCalls.succeeded, 0)
  const toolUnknownCalls = toolSamples.reduce((sum, sample) => sum + (sample.toolCalls.unknown ?? 0), 0)
  const toolMissing = valid.length - toolSamples.length

  const metrics: StatisticMetric[] = [
    {
      key: 'executedTasks',
      label: '全部执行任务数',
      numerator: executed.length,
      denominator: samples.length,
      value: executed.length,
      display: `${executed.length}/${samples.length}`,
      denominatorDefinition: '十项计划任务总数',
      unknownCount: 0,
      notApplicableCount: 0,
      note: '包含基础设施异常但仍实际执行了模型请求的任务',
    },
    {
      key: 'validAcceptanceSamples',
      label: '有效验收样本数',
      numerator: valid.length,
      denominator: executed.length,
      value: valid.length,
      display: `${valid.length}/${executed.length}`,
      denominatorDefinition: '实际执行任务数（排除评测基础设施异常）',
      unknownCount: 0,
      notApplicableCount: 0,
    },
    {
      key: 'infrastructureAnomalies',
      label: '基础设施异常数',
      numerator: infra.length,
      denominator: executed.length,
      value: infra.length,
      display: `${infra.length}/${executed.length}`,
      denominatorDefinition: '实际执行任务数',
      unknownCount: 0,
      notApplicableCount: 0,
    },
    rateMetric(
      'functionalCompletionRate',
      '功能完成率',
      functional.yes,
      functional.no,
      functional.unknown,
      functional.notApplicable,
      '有效验收样本中功能验收结果已知的样本',
    ),
    rateMetric(
      'endToEndDeliveryRate',
      '端到端交付率',
      endToEnd.yes,
      endToEnd.no,
      endToEnd.unknown,
      endToEnd.notApplicable,
      '有效验收样本中端到端交付判定适用且已知的样本（非文件任务按适用条件判定）',
    ),
    rateMetric(
      'verificationAttemptRate',
      '自主验证尝试率',
      verificationAttempt.yes,
      verificationAttempt.no,
      verificationAttempt.unknown,
      verificationAttempt.notApplicable,
      '有效验收样本中验证适用且可判断是否尝试的样本（纯记忆/纯问答记不适用）',
    ),
    rateMetric(
      'verificationPassRate',
      '自主验证通过率',
      verificationPass.yes,
      verificationPass.no,
      verificationPass.unknown,
      verificationPass.notApplicable,
      '已尝试自主验证且结果可判定的样本（UNKNOWN 不计入分母，也不视为通过）',
    ),
    rateMetric(
      'requirementCoverage',
      '需求覆盖率',
      coveragePassed,
      Math.max(0, coverageTotal - coveragePassed),
      coverageUnknown,
      0,
      '有需求清单的有效验收样本需求总点数',
      coveragePassed,
      coverageTotal,
      '原始需求点覆盖；离线 v2 重判结果单独展示',
    ),
    rateMetric(
      'toolCallSuccessRate',
      '工具调用成功率',
      toolSucceeded,
      Math.max(0, toolTotal - toolSucceeded),
      0,
      toolMissing,
      '有完整工具调用证据的有效验收样本的调用总次数',
      toolSucceeded,
      toolTotal,
      toolUnknownCalls > 0 ? `另有 ${toolUnknownCalls} 次工具结果未知，未计为成功` : undefined,
    ),
    rateMetric(
      'modelNormalTerminationRate',
      '模型正常终止率',
      termination.yes,
      termination.no,
      termination.unknown,
      termination.notApplicable,
      '有效验收样本中终止判定已知的样本',
    ),
    rateMetric(
      'realDelegationRate',
      '真实委派发生率',
      delegation.yes,
      delegation.no,
      delegation.unknown,
      delegation.notApplicable,
      '多 Agent 适用样本（非多 Agent 任务记不适用）',
    ),
    rateMetric(
      'analysisCollaborationSuccessRate',
      '分析协作成功率',
      analysisCollab.yes,
      analysisCollab.no,
      analysisCollab.unknown,
      analysisCollab.notApplicable,
      '多 Agent 适用样本',
    ),
    rateMetric(
      'independentWriteCollaborationRate',
      '独立写入协作成功率',
      independentWrite.yes,
      independentWrite.no,
      independentWrite.unknown,
      independentWrite.notApplicable,
      '多 Agent 适用样本（模式 B 父 Agent 汇聚写入单独记录，不伪造子 Agent 落盘）',
    ),
    rateMetric(
      'budgetInterruptionRate',
      '预算中断率',
      budget.yes,
      budget.no,
      budget.unknown,
      budget.notApplicable,
      '有效验收样本中预算中断状态已知的样本',
    ),
    rateMetric(
      'falseCompletionRate',
      '假完成率',
      falseCompletion.yes,
      falseCompletion.no,
      falseCompletion.unknown,
      falseCompletion.notApplicable,
      '有效验收样本中假完成判定已知的样本',
    ),
  ]

  const unknownByMetric: Record<string, number> = {}
  const notApplicableByMetric: Record<string, number> = {}
  for (const metric of metrics) {
    unknownByMetric[metric.key] = metric.unknownCount
    notApplicableByMetric[metric.key] = metric.notApplicableCount
  }
  return {
    metrics: Object.fromEntries(metrics.map((metric) => [metric.key, metric])),
    orderedKeys: metrics.map((metric) => metric.key),
    unknownAndNotApplicable: {
      unknownByMetric,
      notApplicableByMetric,
      totalUnknownFields: metrics.reduce((sum, metric) => sum + metric.unknownCount, 0),
      totalNotApplicableFields: metrics.reduce((sum, metric) => sum + metric.notApplicableCount, 0),
    },
    denominators: {
      allExecutedTasks: executed.length,
      validAcceptanceSamples: valid.length,
      infrastructureAnomalies: infra.length,
    },
  }
}

/**
 * 把一次真实评测的 TaskEvaluation 转成统计样本（供新的真实评测直接使用）。
 *
 * - 验证维度取自 Round 23.9 接入真实评测执行链路的独立字段；缺失时记 UNKNOWN；
 * - 非文件任务（deliverableApplicable=false）不因无文件交付物扣分；
 * - 多 Agent 交付模式 A/B（v2 语义）只做离线重判，真实评测样本的协作维度记
 *   UNKNOWN，不用 v1 的粗粒度摘要伪造 v2 结论。
 */
export function statisticSampleFromEvaluation(evaluation: {
  taskId: string
  category?: string
  status: string
  completed: boolean
  falseCompletion: boolean
  failureClassification?: string
  budgetAborted?: boolean
  countsAsValidCapabilitySample?: boolean
  startupFailure?: boolean
  environmentFailure?: string
  failureStage?: string
  requirements?: Array<{ passed: boolean; core?: boolean }>
  checks?: Array<{ passed: boolean }>
  functionalAcceptancePassed?: boolean
  agentFinalAnswerCompleted?: boolean
  deliverablesRecorded?: boolean
  deliverableApplicable?: boolean
  verificationAttempted?: boolean
  verificationPassed?: boolean | 'unknown' | 'not-applicable'
  verificationCoverage?: string
  modelNormalTermination?: boolean
  toolCallCounts?: { total: number; succeeded: number; unknown?: number } | null
  multiAgentSummary?: { delegationOccurred?: boolean } | null
}): StatisticSample {
  const requirements = evaluation.requirements ?? []
  const core = requirements.filter((req) => req.core !== false)
  const functionalSource = core.length > 0 ? core : requirements
  const functionalCompleted: TriState =
    functionalSource.length > 0
      ? functionalSource.every((req) => req.passed)
      : typeof evaluation.functionalAcceptancePassed === 'boolean'
        ? evaluation.functionalAcceptancePassed
        : 'unknown'
  const deliverableApplicable = evaluation.deliverableApplicable !== false
  const finalAnswerCompleted = evaluation.agentFinalAnswerCompleted === true
  const delivered = deliverableApplicable
    ? functionalCompleted === true && finalAnswerCompleted && evaluation.deliverablesRecorded === true
    : functionalCompleted === true && finalAnswerCompleted

  const isInfrastructure =
    evaluation.startupFailure === true ||
    evaluation.failureClassification === 'eval-infrastructure-failure' ||
    evaluation.failureClassification === 'environment-failure' ||
    typeof evaluation.environmentFailure === 'string'
  const validAcceptance =
    evaluation.countsAsValidCapabilitySample !== false &&
    !isInfrastructure &&
    evaluation.status !== 'invalid-evaluation' &&
    evaluation.status !== 'interrupted' &&
    evaluation.status !== 'cancelled'

  const verificationAttempted: TriState =
    evaluation.verificationCoverage === 'not-applicable'
      ? 'not-applicable'
      : typeof evaluation.verificationAttempted === 'boolean'
        ? evaluation.verificationAttempted
        : 'unknown'
  const verificationPassed: TriState =
    evaluation.verificationPassed === undefined ? 'unknown' : evaluation.verificationPassed

  const multiAgent = evaluation.multiAgentSummary
  const isMultiAgent = Boolean(multiAgent)
  return {
    taskId: evaluation.taskId,
    ...(evaluation.category ? { category: evaluation.category } : {}),
    executed: true,
    validAcceptance,
    infrastructureAnomaly: isInfrastructure,
    functionalCompleted,
    endToEndDelivered: validAcceptance ? delivered : 'unknown',
    verificationAttempted,
    verificationPassed,
    requirements:
      requirements.length > 0
        ? {
            passed: requirements.filter((req) => req.passed).length,
            total: requirements.length,
          }
        : null,
    toolCalls: evaluation.toolCallCounts
      ? {
          total: evaluation.toolCallCounts.total,
          succeeded: evaluation.toolCallCounts.succeeded,
          ...(evaluation.toolCallCounts.unknown !== undefined
            ? { unknown: evaluation.toolCallCounts.unknown }
            : {}),
        }
      : null,
    modelNormalTermination:
      typeof evaluation.modelNormalTermination === 'boolean'
        ? evaluation.modelNormalTermination
        : 'unknown',
    delegationOccurred: isMultiAgent
      ? typeof multiAgent?.delegationOccurred === 'boolean'
        ? multiAgent.delegationOccurred
        : 'unknown'
      : 'not-applicable',
    // v2 模式 A/B 协作语义仅离线重判；真实评测汇总不冒充 v2 结论。
    analysisCollaborationPassed: isMultiAgent ? 'unknown' : 'not-applicable',
    independentWriteCollaboration: isMultiAgent ? 'unknown' : 'not-applicable',
    budgetInterrupted:
      evaluation.budgetAborted === true
        ? true
        : evaluation.failureClassification === 'budget-interrupted' || evaluation.status === 'blocked'
          ? 'unknown'
          : false,
    falseCompletion: evaluation.falseCompletion === true,
  }
}
