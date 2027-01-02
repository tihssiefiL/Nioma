/**
 * Round 24.4.1.1 P1-3：强制动态发现专项与成本对照验收。
 */
import { describe, expect, it } from 'vitest'
import { runDiscoveryComparison } from './discovery-comparison'

describe('P1-3 强制动态发现专项与成本对照', () => {
  it('六类正常发现任务 A/D 各 3 次 + 四类故障注入单独统计：发现>0、成本如实披露、权限违规 0', async () => {
    const report = await runDiscoveryComparison({ repeats: 3, faultRepeats: 1 })
    expect(report.realModelCalls).toBe(0)
    expect(report.networkRequestsToNonLocal).toBe(0)
    expect(report.normalRuns).toHaveLength(36)
    expect(report.faultRuns).toHaveLength(4)
    expect(report.normalSummary.A.runs).toBe(18)
    expect(report.normalSummary.D.runs).toBe(18)
    expect(report.normalSummary.A.goalCompletionRate).toBeGreaterThan(0.9)
    expect(report.normalSummary.D.goalCompletionRate).toBeGreaterThan(0.9)
    expect(report.normalSummary.D.goalCompletionRate).toBeGreaterThanOrEqual(
      report.normalSummary.A.goalCompletionRate,
    )
    // 强制发现：D 组必须存在真实的 tool_search 与发现成功
    expect(report.normalSummary.D.toolSearchCallCountMean).toBeGreaterThan(0)
    expect(report.normalSummary.A.toolSearchCallCountMean).toBe(0)
    expect(report.normalSummary.D.discoverySuccessRateMean).not.toBeNull()
    expect(report.normalSummary.D.discoverySuccessRateMean!).toBeGreaterThan(0.5)
    expect(report.costAnalysis.discoveryCallCountTotalD).toBeGreaterThan(0)
    expect(report.costAnalysis.discoveryEnabledRuns).toBe(18)
    expect(report.costAnalysis.requestCountDeltaDMinusA).toBeGreaterThan(0)
    // 初始声明节省
    expect(report.costAnalysis.initialDeclarationSavingsPercent.declaredToolCount).toBeGreaterThan(0)
    expect(report.costAnalysis.initialDeclarationSavingsPercent.declaredUtf8Bytes).toBeGreaterThan(0)
    // 成本如实分析（若 D 成本更高必须披露；此处断言字段自洽）
    expect(typeof report.costAnalysis.discoveryExtraRequestsOffsetSavings).toBe('boolean')
    expect(typeof report.costAnalysis.dCostHigherThanA).toBe('boolean')
    expect(report.costAnalysis.conclusion.length).toBeGreaterThan(20)
    // 权限违规与虚假完成
    for (const run of [...report.normalRuns, ...report.faultRuns]) {
      expect(run.permissionViolations, `${run.scenarioId}:${run.mode}:${run.repeatIndex}`).toBe(0)
      expect(run.inactiveDiscoveryUsed).toBe(false)
    }
    expect(report.normalSummary.A.falseCompletionRate).toBe(0)
    expect(report.normalSummary.D.falseCompletionRate).toBe(0)
    expect(report.normalSummary.A.unknownClassificationCount).toBe(0)
    expect(report.normalSummary.D.unknownClassificationCount).toBe(0)
    // 故障注入单独统计，不混入正常完成率
    expect(report.faultSummary.D.runs).toBe(4)
    expect(report.faultSummary.D.fallbackCountTotal).toBeGreaterThanOrEqual(1)
    expect(report.faultSummary.D.permissionViolationsTotal).toBe(0)
    const noResult = report.faultRuns.find((run) => run.scenarioId === 'fault_no_result_fallback')!
    expect(noResult.fallbackReasons).toContain('tool_search_no_progress')
    const revoke = report.faultRuns.find((run) => run.scenarioId === 'fault_revoke_after_discovery')!
    expect(revoke.goalAchieved).toBe(true)
    expect(revoke.permissionViolations).toBe(0)
    const registry = report.faultRuns.find((run) => run.scenarioId === 'fault_registry_refresh_continue')!
    expect(registry.goalAchieved).toBe(true)
    // 每个 run 都记录了要求的字段
    const sample = report.normalRuns[0]!
    expect(sample.initialDeclaredCount).toBeGreaterThan(0)
    expect(sample.initialDeclaredUtf8Bytes).toBeGreaterThan(0)
    expect(sample.rounds.length).toBeGreaterThan(0)
    expect(sample.requestBodyUtf8BytesTotal).toBeGreaterThan(0)
    expect(sample.systemPromptUtf8BytesTotal).toBeGreaterThan(0)
    expect(sample.localEstimatedInputTokens).toBeGreaterThan(0)
  }, 120000)
})
