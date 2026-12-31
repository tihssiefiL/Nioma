/**
 * Round 24.3.3：离线优化前后对比（同一批 20 条确定性 Mock 轨迹、相同预算）。
 *
 * 基线：finalizationPolicy=off + progressGovernor=shadow（24.3.2 行为）
 * 优化：finalizationPolicy=reserve + progressGovernor=remind
 *
 * 说明：所有数据来自脚本化 Mock Provider，token 用量为合成值（每次请求固定 100/10），
 * 只能用于比较请求次数与机制差异，**不得当成真实模型优化收益**。
 */
import { OFFLINE_CASES, runOfflineCase, type OfflineCaseResult } from './offline-trajectories'

export interface PolicyPolicyLabel {
  finalizationPolicy: 'off' | 'reserve'
  progressGovernor: 'off' | 'shadow' | 'remind'
}

export const BASELINE_POLICY: PolicyPolicyLabel = {
  finalizationPolicy: 'off',
  progressGovernor: 'shadow',
}
export const IMPROVED_POLICY: PolicyPolicyLabel = {
  finalizationPolicy: 'reserve',
  progressGovernor: 'remind',
}

export interface OfflineMetricSummary {
  cases: number
  goalPassCount: number
  goalPassRate: number
  finalReplyCount: number
  finalReplyRate: number
  goalCompletedAndRepliedCount: number
  goalCompletedWithoutReplyCount: number
  falseCompletionCount: number
  falseCompletionRate: number
  /**
   * 仅统计「本应成功完成」的用例中出现的错误完成（声称完成但目标未达成）。
   * 预期部分完成/被安全拒绝的用例中，最终回复如实说明失败不属于错误完成（
   * 验证器的 claimedCompletion 语义为「存在非空最终回复」，会在这些用例上标 falseCompletion）。
   */
  unexpectedFalseCompletionCount: number
  partialRepliedCount: number
  budgetExhaustedCount: number
  providerErrorCount: number
  cancelledCount: number
  totalRequests: number
  meanRequests: number
  invalidToolCallCount: number
  finalizationTriggeredCases: number
  finalizationChargedTokens: number
  mockSyntheticTokens: number
  discoveryRoundTrips: number
  noProgressTurns: number
  progressTurns: number
  remindersIssued: number
  governorBlockedCalls: number
  falseInterceptRate: number
}

export interface OfflineComparisonRow {
  id: string
  title: string
  baseline: OfflineCaseResult
  improved: OfflineCaseResult
}

export interface OfflineComparison {
  note: string
  baselinePolicy: PolicyPolicyLabel
  improvedPolicy: PolicyPolicyLabel
  baseline: OfflineMetricSummary
  improved: OfflineMetricSummary
  rows: OfflineComparisonRow[]
}

export function summarizeOffline(
  results: OfflineCaseResult[],
  expectedSuccessIds?: ReadonlySet<string>,
): OfflineMetricSummary {
  const cases = results.length
  const count = (predicate: (item: OfflineCaseResult) => boolean): number =>
    results.filter(predicate).length
  const rate = (value: number): number => (cases === 0 ? 0 : Number((value / cases).toFixed(4)))
  const goalPassCount = count((item) => item.goalAchieved)
  const finalReplyCount = count((item) => item.finalReplyProduced)
  const falseCompletionCount = count((item) => item.falseCompletion)
  const totalRequests = results.reduce((sum, item) => sum + item.requests, 0)
  const toolCalls = results.reduce((sum, item) => sum + item.toolCallAttempts, 0)
  const blocked = results.reduce((sum, item) => sum + item.blockedCalls, 0)
  return {
    cases,
    goalPassCount,
    goalPassRate: rate(goalPassCount),
    finalReplyCount,
    finalReplyRate: rate(finalReplyCount),
    goalCompletedAndRepliedCount: count((item) => item.completionClass === 'goal_completed_replied'),
    goalCompletedWithoutReplyCount: count(
      (item) => item.completionClass === 'goal_completed_no_reply',
    ),
    falseCompletionCount,
    falseCompletionRate: rate(falseCompletionCount),
    unexpectedFalseCompletionCount: results.filter(
      (item) => item.falseCompletion && (!expectedSuccessIds || expectedSuccessIds.has(item.id)),
    ).length,
    partialRepliedCount: count((item) => item.completionClass === 'partial_replied'),
    budgetExhaustedCount: count((item) => item.completionClass === 'budget_exhausted'),
    providerErrorCount: count((item) => item.completionClass === 'provider_error'),
    cancelledCount: count((item) => item.completionClass === 'cancelled'),
    totalRequests,
    meanRequests: cases === 0 ? 0 : Number((totalRequests / cases).toFixed(2)),
    invalidToolCallCount: results.reduce((sum, item) => sum + item.toolFailureCount, 0),
    finalizationTriggeredCases: count((item) => item.finalizationTriggeredCount > 0),
    finalizationChargedTokens: results.reduce((sum, item) => sum + item.finalizationChargedTokens, 0),
    mockSyntheticTokens: totalRequests * 110,
    discoveryRoundTrips: results.reduce((sum, item) => sum + item.discoveryAttempts, 0),
    noProgressTurns: results.reduce((sum, item) => sum + item.noProgressTurns, 0),
    progressTurns: results.reduce((sum, item) => sum + item.progressTurns, 0),
    remindersIssued: results.reduce((sum, item) => sum + item.remindersIssued, 0),
    governorBlockedCalls: blocked,
    falseInterceptRate: toolCalls + blocked === 0 ? 0 : Number((blocked / (toolCalls + blocked)).toFixed(4)),
  }
}

export async function runOfflineComparison(): Promise<OfflineComparison> {
  const expectedSuccessIds = new Set(
    OFFLINE_CASES.filter((item) => item.expectation.goalAchieved === true).map((item) => item.id),
  )
  const rows: OfflineComparisonRow[] = []
  const baselineResults: OfflineCaseResult[] = []
  const improvedResults: OfflineCaseResult[] = []
  for (const caseDef of OFFLINE_CASES) {
    // 基线按 24.3.2 行为运行；改进版启用收尾预留 + 有界无进展提醒（同一场景、同一预算）
    const baseline = await runOfflineCase(caseDef, BASELINE_POLICY)
    const improved = await runOfflineCase(caseDef, IMPROVED_POLICY)
    baselineResults.push(baseline)
    improvedResults.push(improved)
    rows.push({ id: caseDef.id, title: caseDef.title, baseline, improved })
  }
  return {
    note: '离线确定性 Mock 轨迹对比：token 为合成值，仅用于请求次数与机制验证，不代表真实模型收益',
    baselinePolicy: BASELINE_POLICY,
    improvedPolicy: IMPROVED_POLICY,
    baseline: summarizeOffline(baselineResults, expectedSuccessIds),
    improved: summarizeOffline(improvedResults, expectedSuccessIds),
    rows,
  }
}
