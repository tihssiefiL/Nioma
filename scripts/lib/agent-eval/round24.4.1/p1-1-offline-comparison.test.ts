/**
 * Round 24.4.1 P1-1：六类任务离线 A/D 对照（真实 Pi SDK + 本地 Mock Provider）。
 * 每类任务 A/D 各执行 3 次；断言真实模型调用次数 0、权限违规 0、D 目标完成率不低于 A。
 */
import { describe, expect, it } from 'vitest'
import { runOfflineComparison } from './offline-comparison'

describe('P1-1 六类离线 A/D 对照', () => {
  it('六类任务每类 A/D 各 3 次：记录指标、D 完成率不低于 A、权限违规 0', async () => {
    const report = await runOfflineComparison({ repeats: 3 })
    expect(report.realModelCalls).toBe(0)
    expect(report.scenarios).toHaveLength(6)
    expect(report.runs).toHaveLength(36)
    for (const scenario of report.scenarios) {
      for (const mode of ['A', 'D'] as const) {
        const runs = report.runs.filter((run) => run.scenarioId === scenario && run.mode === mode)
        expect(runs).toHaveLength(3)
      }
    }
    expect(report.permissionViolationsTotal).toBe(0)
    for (const run of report.runs) {
      expect(run.permissionViolations).toBe(0)
      expect(run.fallbackReasons).toEqual([])
      expect(run.goalAchieved).toBe(true)
      expect(run.finalResponseProduced).toBe(true)
      expect(run.falseCompletion).toBe(false)
      expect(run.finalClass).toBe('goal_and_reply')
      expect(typeof run.declaredCompletionClaimed).toBe('boolean')
      expect(typeof run.unknownCompletionClaim).toBe('boolean')
      expect(run.providerActualUsage).toBeNull()
      expect(run.cacheReadTokens).toBeNull()
      expect(run.cacheWriteTokens).toBeNull()
      expect(run.rounds.length).toBeGreaterThan(0)
      expect(run.toolCallCount).toBeGreaterThan(0)
      expect(run.toolCallSuccessRate).toBe(1)
      expect(run.localEstimatedPromptTokens).toBeGreaterThan(0)
      expect(run.simulatedUsagePromptTokens).toBeGreaterThan(0)
    }
    expect(report.overall.D.goalCompletionRate).toBeGreaterThanOrEqual(report.overall.A.goalCompletionRate)
    // 记录并区分测量口径
    expect(report.tokenMeasurementNotes.localEstimatedTokens).toContain('不是 Provider tokenizer')
    expect(report.tokenMeasurementNotes.simulatedUsage).toContain('模拟 usage')
    expect(report.tokenMeasurementNotes.cacheNote).toContain('不能用于证明真实缓存')
    // 六类均记录到指标（初始工具数量、声明字节、请求体字节等）
    for (const aggregate of report.aggregates) {
      expect(aggregate.runs).toBe(3)
      expect(aggregate.initialToolCountMean).toBeGreaterThan(0)
      expect(aggregate.initialToolSchemaUtf8BytesMean).toBeGreaterThan(0)
      expect(aggregate.initialSystemPromptUtf8BytesMean).toBeGreaterThan(0)
      expect(aggregate.initialRequestBodyUtf8BytesMean).toBeGreaterThan(0)
      expect(aggregate.permissionViolationsTotal).toBe(0)
      expect(aggregate.falseCompletionCount).toBe(0)
      // 完成声明按生产分类器分别统计（明确声称/虚假完成/未知等不混为一谈）
      const classTotal = Object.values(aggregate.completionClaimClassCounts).reduce((sum, value) => sum + value, 0)
      expect(classTotal).toBe(aggregate.runs)
      expect(aggregate.unknownCompletionClaimCount).toBeLessThanOrEqual(aggregate.runs)
      expect(aggregate.claimedCompletionCount).toBeLessThanOrEqual(aggregate.runs)
    }
  }, 120_000)
})
