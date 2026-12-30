import { describe, expect, it } from 'vitest'
import { OFFLINE_SCENARIOS } from '../round24.2/offline-eval'
import { ROUND_2421_SCENARIOS } from './scenarios'
import { EVAL_MODE_SPECS, evaluateOfflineModes2421 } from './offline-eval'
import { evaluateDiscoveryBenchmark } from './discovery-benchmark'
import { evaluateCategoryBenchmark } from './category-benchmark'

describe('Round 24.2.1 离线 A/B/C/D 对比评测', () => {
  it('保留原有 14 场景并补充独立测试场景，总计 >= 30', () => {
    expect(ROUND_2421_SCENARIOS.length).toBeGreaterThanOrEqual(30)
    for (const original of OFFLINE_SCENARIOS) {
      const kept = ROUND_2421_SCENARIOS.find((item) => item.id === original.id)
      expect(kept).toBeTruthy()
      expect(kept?.userInput).toBe(original.userInput)
      expect(kept?.plannedCalls).toEqual(original.plannedCalls)
      expect(kept?.category).toBe(original.category)
    }
  })

  it('A/B/C/D 在理想上限与非理想条件下输出完整指标且全部标注离线估算', async () => {
    const result = await evaluateOfflineModes2421()
    expect(result.realModelCalls).toBe(0)
    expect(result.scenarioCount).toBe(ROUND_2421_SCENARIOS.length)
    expect(result.scenarios).toHaveLength(ROUND_2421_SCENARIOS.length * EVAL_MODE_SPECS.length)
    expect(result.methodology.provider).toContain('mock')
    expect(result.methodology.tokenEstimate).toContain('chars/4')
    expect(result.methodology.providerActual).toContain('unavailable')
    expect(result.methodology.cacheHitRate).toContain('unavailable')
    expect(result.methodology.deterministicSimulationNote).toContain('不代表真实模型')
    for (const row of result.scenarios) {
      expect(row.tokenMeasurement).toBe('conservative-estimate')
      expect(row.providerActual).toBe('unavailable')
      expect(row.cacheHitRate.measurement).toBe('unavailable')
      expect(row.modelRequests).toBeGreaterThanOrEqual(1)
      expect(row.cumulativeEstimatedTokens).toBeGreaterThanOrEqual(row.firstRequestEstimatedTokens)
      expect(typeof row.goalAchieved).toBe('boolean')
      expect(['passed', 'partial', 'failed']).toContain(row.taskGoalStatus)
      expect(row.totalChecks).toBeGreaterThan(0)
    }
    for (const key of ['A', 'B_ideal', 'B_realistic', 'C_ideal', 'C_realistic', 'D_ideal', 'D_realistic'] as const) {
      expect(result.aggregates[key].scenarios).toBe(ROUND_2421_SCENARIOS.length)
      expect(result.aggregates[key].taskGoalValidationPassRate).toBeGreaterThanOrEqual(0)
      expect(result.aggregates[key].toolCallSuccessRate).toBeGreaterThanOrEqual(0)
    }
  })

  it('任务目标验证率与工具调用成功率分离，且错误完成/部分完成单独统计', async () => {
    const result = await evaluateOfflineModes2421()
    const a = result.aggregates.A
    expect(a.toolCallSuccessRate).not.toBe(a.taskGoalValidationPassRate)
    expect(a.flowCompletionRate).not.toBe(a.taskGoalValidationPassRate)
    expect(a.falseCompletionRate).not.toBeNull()
    expect(a.falseCompletionRate!).toBeGreaterThan(0)
    expect(a.partialCompletionRate).toBeGreaterThan(0)
    // 存在“工具调用成功但目标未达成”的场景，必须被目标验证器判失败/部分完成。
    const mismatch = result.scenarios.find(
      (row) => row.modeKey === 'A' && row.scenarioId === 'file_edit_wrong_value',
    )!
    expect(mismatch.toolCallSuccessRate).toBe(1)
    expect(mismatch.goalAchieved).toBe(false)
    expect(mismatch.falseCompletion).toBe(true)
  })

  it('B 非理想条件使用用户查询而非目标工具名，并给出回退与退化场景', async () => {
    const result = await evaluateOfflineModes2421()
    const ideal = result.aggregates.B_ideal
    const realistic = result.aggregates.B_realistic
    expect(realistic.discoveryAttempts).toBeGreaterThan(0)
    expect(ideal.discoveryAttempts).toBeGreaterThan(0)
    expect(realistic.discoveryAccuracy ?? 0).toBeLessThanOrEqual(1)
    // 非理想条件至少存在一次错误候选/无结果回退，且比理想上限至少不更高。
    expect(realistic.fallbackCount).toBeGreaterThanOrEqual(ideal.fallbackCount)
    expect(result.idealVsRealisticGaps.B.tokenGapPercent).toBeDefined()
    expect(result.relativeToA.B_realistic.regressionScenarios.length).toBeGreaterThan(0)
  })

  it('C/D 真实条件不读取场景类别，类别准确率存在真实退化空间', async () => {
    const result = await evaluateOfflineModes2421()
    expect(result.aggregates.C_ideal.categoryAccuracy).toBe(1)
    expect(result.aggregates.C_realistic.categoryAccuracy).toBeLessThanOrEqual(1)
    expect(result.aggregates.C_realistic.categoryAccuracy).toBeGreaterThan(0.7)
    expect(result.aggregates.D_realistic.categoryAccuracy).toBeLessThanOrEqual(1)
    expect(result.aggregates.D_realistic.fallbackCount).toBeLessThanOrEqual(
      result.aggregates.C_realistic.fallbackCount,
    )
    // 误分类场景在 C_realistic 下产生类别缺失回退。
    const mis = result.scenarios.find(
      (row) => row.modeKey === 'C_realistic' && row.scenarioId === 'misclassification_browser_search',
    )!
    expect(mis.fallbackReasons).toContain('category_tool_missing')
  })

  it('发现基准与类别基准指标完整，理想上限不低于非理想条件', () => {
    const discovery = evaluateDiscoveryBenchmark()
    expect(discovery.realistic.summary.totalQueries).toBe(discovery.idealUpperBound.summary.totalQueries)
    expect(discovery.realistic.summary.recallAt5).toBeGreaterThanOrEqual(discovery.realistic.summary.recallAt3)
    expect(discovery.idealUpperBound.summary.recallAt1).toBeGreaterThanOrEqual(
      discovery.realistic.summary.recallAt1,
    )
    expect(discovery.methodology.determinism).toContain('NOT real model')
    const category = evaluateCategoryBenchmark()
    expect(category.splitIntegrity.overlappingInputs).toBe(0)
    expect(category.midTaskSequences).toHaveLength(2)
    expect(category.toolCoverageByMode.ideal_expected).toBeGreaterThanOrEqual(
      category.toolCoverageByMode.C_routed,
    )
  })
})
