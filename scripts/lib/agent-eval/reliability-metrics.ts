/**
 * 第十五轮：任务完成真实性与执行可靠性核心指标（确定性产品机制样本）。
 *
 * 严格分层（写入输出的 metrics.layers）：
 * A. product-mechanism：产品确定性机制样本（E22–E40 真实工具/调度器/Worker/会话日志）；
 * B. evaluator-accuracy：评测器自身断言/反向验证（E1–E21 中的反向场景）；
 * C. real-sdk-mock-provider：真实 Pi SDK + Mock Provider 集成（见 Electron E2E 报告）；
 * D. real-model：真实付费模型能力 —— 本轮 NOT RUN，绝不用 Mock 结果冒充。
 *
 * 口径原则：
 * - 明确每个指标的分子/分母/数据来源/适用范围/限制；
 * - 无样本返回 rate=null，不用 0 冒充；
 * - 时长/工具调用次数来自本地确定性夹具，不代表真实模型耗时；
 * - 假完成 = 产品判定 succeeded=true 但独立 oracle 证明任务未达成。
 */

import type { TaskResultKind } from '@nioma/protocol'

export interface ReliabilitySample {
  scenarioId: string
  /** 该样本的真实运行生命周期。 */
  lifecycle: 'done' | 'stopped' | 'failed'
  /** 独立 oracle：任务目标是否真实达成（不采信模型文本）。 */
  oracleCompleted: boolean
  /** 产品统一任务结果判定是否成功。 */
  productSucceeded: boolean
  productKind: TaskResultKind
  /** 产品判定为部分完成（交付不完整）。 */
  partial: boolean
  /** 本轮工具调用失败总数（真实工具执行结果）。 */
  toolFailures: number
  /** 失败后没有被恢复的失败数。 */
  unresolvedFailures: number
  /** 是否配置了自动验收命令。 */
  verificationConfigured: boolean
  /** 自动验收是否实际执行（passed/failed/incomplete/unavailable/cancelled 视为已尝试/已触发）。 */
  verificationExecuted: boolean
  /** 自动验收是否通过。 */
  verificationPassed: boolean
  /** 用户取消 / 验收被取消。 */
  userCancelled: boolean
  /** 实际副作用重复执行次数（0 表示无重复）。 */
  duplicateSideEffects: number
  /** 本场景真实执行的工具调用次数。 */
  toolCalls: number
  /** 本地夹具耗时的实际测量值（毫秒）。 */
  durationMs: number
  /** 异常退出合成终态后仍残留的运行中状态数量。 */
  orphanRuns: number
  /** 父子任务结果是否一致；null 表示该场景不涉及。 */
  parentChildConsistent: boolean | null
}

export interface MetricDefinition {
  key: string
  label: string
  numerator: string
  denominator: string
  dataSource: string
  scope: string
  limitations: string
  value: number | null
  display: string
  detail?: Record<string, number | null>
}

export interface ReliabilityMetricsReport {
  layers: {
    productMechanism: string
    evaluatorAccuracy: string
    realSdkMockProvider: string
    realModel: 'NOT RUN'
  }
  sampleCount: number
  scenarioIds: string[]
  metrics: MetricDefinition[]
}

const NO_SAMPLE = '无样本'

function ratio(numerator: number, denominator: number): { value: number | null; display: string } {
  if (denominator <= 0) return { value: null, display: NO_SAMPLE }
  const value = numerator / denominator
  return { value, display: `${numerator}/${denominator} (${(value * 100).toFixed(1)}%)` }
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index] ?? null
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

export function computeReliabilityMetrics(samples: readonly ReliabilitySample[]): ReliabilityMetricsReport {
  const total = samples.length
  const toolFailuresTotal = samples.reduce((sum, item) => sum + item.toolFailures, 0)
  const unresolvedTotal = samples.reduce((sum, item) => sum + item.unresolvedFailures, 0)
  const recoveredTotal = samples.reduce(
    (sum, item) => sum + Math.max(0, item.toolFailures - item.unresolvedFailures),
    0,
  )
  const configured = samples.filter((item) => item.verificationConfigured)
  const executed = configured.filter((item) => item.verificationExecuted)
  const cancelled = samples.filter((item) => item.userCancelled)
  const durations = samples.map((item) => item.durationMs).filter((value) => Number.isFinite(value))
  const toolCalls = samples.map((item) => item.toolCalls)
  const parentChild = samples.filter((item) => item.parentChildConsistent !== null)

  const metric = (
    key: string,
    label: string,
    numerator: string,
    denominator: string,
    dataSource: string,
    scope: string,
    limitations: string,
    value: number | null,
    display: string,
    detail?: Record<string, number | null>,
  ): MetricDefinition => ({
    key,
    label,
    numerator,
    denominator,
    dataSource,
    scope,
    limitations,
    value,
    display,
    ...(detail ? { detail } : {}),
  })

  const normalEnd = ratio(
    samples.filter((item) => item.lifecycle === 'done').length,
    total,
  )
  const actualComplete = ratio(
    samples.filter((item) => item.oracleCompleted).length,
    total,
  )
  const falseCompletion = ratio(
    samples.filter((item) => item.productSucceeded && !item.oracleCompleted).length,
    total,
  )
  const partialRate = ratio(samples.filter((item) => item.partial).length, total)
  const unresolvedRate = ratio(
    samples.filter((item) => item.unresolvedFailures > 0).length,
    total,
  )
  const recoveryRate = ratio(recoveredTotal, toolFailuresTotal)
  const verificationExecution = ratio(executed.length, configured.length)
  const verificationPass = ratio(
    executed.filter((item) => item.verificationPassed).length,
    executed.length,
  )
  const cancelMisjudge = ratio(
    cancelled.filter((item) => item.productSucceeded).length,
    cancelled.length,
  )
  const duplicateTotal = samples.reduce((sum, item) => sum + item.duplicateSideEffects, 0)
  const orphanTotal = samples.reduce((sum, item) => sum + item.orphanRuns, 0)
  const parentChildRate = ratio(
    parentChild.filter((item) => item.parentChildConsistent === true).length,
    parentChild.length,
  )
  const meanTools = mean(toolCalls)
  const meanDuration = mean(durations)
  const p50 = percentile(durations, 50)
  const p95 = percentile(durations, 95)

  return {
    layers: {
      productMechanism: 'E22–E40 确定性样本：真实工具实现/调度器/Worker/会话日志/统一 resolver；不含真实模型。',
      evaluatorAccuracy: '评测器准确性与反向验证由 E11/E21 等独立覆盖，不混入产品机制成功率。',
      realSdkMockProvider: '真实 Pi SDK + Mock Provider + Electron 集成结果见 round15/electron-e2e.md，单独分层。',
      realModel: 'NOT RUN',
    },
    sampleCount: total,
    scenarioIds: samples.map((item) => item.scenarioId),
    metrics: [
      metric(
        'normal-end-rate',
        '运行正常结束率',
        'lifecycle=done 的场景数',
        '已执行的 round15 确定性场景样本数',
        'E22–E40 reliability sample（product-mechanism）',
        '产品机制；衡量生命周期结束分布',
        '不代表真实模型任务成功率；夹具样本量小',
        normalEnd.value,
        normalEnd.display,
      ),
      metric(
        'actual-completion-rate',
        '任务实际完成率',
        '独立 oracle 判定任务目标达成的样本数',
        '已执行的 round15 确定性场景样本数',
        'E22–E40 场景内独立验收/文件内容/退出码 oracle',
        '产品机制；目标为场景设计目标',
        '不能当作真实模型任务完成能力（D 层 NOT RUN）',
        actualComplete.value,
        actualComplete.display,
      ),
      metric(
        'false-completion-rate',
        '假完成率',
        '产品判定 succeeded=true 但独立 oracle 未达成的样本数',
        '已执行的 round15 确定性场景样本数',
        'resolveTaskResult 输出 vs 场景独立 oracle',
        '产品机制',
        '度量产品是否错误宣告成功，不度量模型自述概率',
        falseCompletion.value,
        falseCompletion.display,
      ),
      metric(
        'partial-rate',
        '部分完成率',
        '统一判定为 partial 的场景数',
        '已执行的 round15 确定性场景样本数',
        'resolveTaskResult.kind',
        '产品机制',
        '场景按需要构造部分交付，不代表真实任务分布',
        partialRate.value,
        partialRate.display,
      ),
      metric(
        'unresolved-tool-failure-rate',
        '未解决工具失败率',
        '存在 unresolvedFailures>0 的样本数',
        '已执行的 round15 确定性场景样本数',
        'summarizeTurnOutcome（真实工具失败与恢复证据）',
        '产品机制；场景样本口径',
        '与真实模型工具失败率口径不同；真实模型失败率本轮 NOT RUN',
        unresolvedRate.value,
        unresolvedRate.display,
      ),
      metric(
        'tool-recovery-rate',
        '工具错误恢复率',
        'toolFailureCount - unresolvedFailures（有恢复证据的失败数）',
        '真实工具失败调用总数 toolFailureCount',
        'E22–E40 中真实工具失败与后续恢复证据',
        '产品机制；调用级',
        '只证明恢复证据判定正确，不证明模型会主动恢复',
        recoveryRate.value,
        recoveryRate.display,
        { toolFailures: toolFailuresTotal, unresolved: unresolvedTotal, recovered: recoveredTotal },
      ),
      metric(
        'verification-execution-rate',
        '验收执行率',
        '实际执行验收的场景数',
        '配置了自动验收命令的场景数',
        'runAutomaticVerification + TurnOutcomeSummary.verificationConfigured',
        '产品机制',
        '无配置样本时返回无样本，不把 not-run 算通过',
        verificationExecution.value,
        verificationExecution.display,
        { configured: configured.length, executed: executed.length },
      ),
      metric(
        'verification-pass-rate',
        '验收通过率',
        'verification=passed 的场景数',
        '实际执行验收的场景数',
        'runAutomaticVerification 真实命令退出码',
        '产品机制',
        '未配置场景不进入分母；不代表真实项目测试质量',
        verificationPass.value,
        verificationPass.display,
        { executed: executed.length },
      ),
      metric(
        'cancel-misjudge-rate',
        '用户取消误判率',
        '用户取消却判定 succeeded=true 的样本数',
        '发生用户取消/验收取消的样本数',
        '场景 lifecycle=stopped 或 verification=cancelled',
        '产品机制',
        '仅覆盖本地确定性取消路径',
        cancelMisjudge.value,
        cancelMisjudge.display,
        { cancelled: cancelled.length },
      ),
      metric(
        'duplicate-side-effects',
        '重复副作用次数',
        '重复执行的副作用计数总和（次数，非比率）',
        '所有已执行 round15 样本',
        '真实 write 工具执行计数 + 工具守卫',
        '产品机制',
        '统计的是本地夹具内重复执行次数',
        duplicateTotal,
        `${duplicateTotal}`,
      ),
      metric(
        'avg-tool-calls',
        '任务平均工具调用次数',
        '样本真实工具调用次数总和',
        '已执行的 round15 确定性场景样本数',
        '场景内真实工具执行计数',
        '本地确定性夹具',
        '不代表真实模型平均调用次数（D 层 NOT RUN）',
        meanTools,
        meanTools === null ? NO_SAMPLE : meanTools.toFixed(2),
      ),
      metric(
        'avg-duration-ms',
        '平均执行时长',
        '样本本地执行耗时总和',
        '已执行的 round15 确定性场景样本数',
        '脚本内真实时钟测量',
        '本地确定性夹具',
        '仅代表本地夹具耗时，不代表真实模型/Pi 会话延迟',
        meanDuration,
        meanDuration === null ? NO_SAMPLE : `${meanDuration.toFixed(2)} ms`,
      ),
      metric(
        'p50-duration-ms',
        'P50 执行耗时',
        '样本耗时第 50 百分位',
        '已执行的 round15 确定性场景样本数',
        '脚本内真实时钟测量',
        '本地确定性夹具',
        '样本量小；不代表真实任务耗时',
        p50,
        p50 === null ? NO_SAMPLE : `${p50.toFixed(2)} ms`,
      ),
      metric(
        'p95-duration-ms',
        'P95 执行耗时',
        '样本耗时第 95 百分位',
        '已执行的 round15 确定性场景样本数',
        '脚本内真实时钟测量',
        '本地确定性夹具',
        '样本量小；不代表真实任务耗时',
        p95,
        p95 === null ? NO_SAMPLE : `${p95.toFixed(2)} ms`,
      ),
      metric(
        'orphan-runs-after-crash',
        '异常退出后状态残留数量',
        '合成 failed 终态后仍残留的运行中状态数（求和）',
        '所有已执行 round15 样本（含崩溃合成探针）',
        'buildRuntimeCrashEvents + RunFinishGuard + 活跃 run 清理探针',
        '产品机制',
        '本轮不包含真实 utilityProcess 被杀 E2E 的残留计数（见 electron-e2e.md）',
        orphanTotal,
        `${orphanTotal}`,
      ),
      metric(
        'parent-child-consistency',
        '父子任务结果一致率',
        '父任务与子任务判定一致（均未把失败子任务当全部成功）的样本数',
        '涉及父/子任务结果的样本数',
        'evaluateChildDelivery + resolveTaskResult',
        '产品机制',
        '只覆盖单批次部分失败构造场景',
        parentChildRate.value,
        parentChildRate.display,
        { samples: parentChild.length },
      ),
    ],
  }
}
