/**
 * Round 24.4.1 P1-2：24.4.2 dry-run 入口与按重复轮次交替计划验证。
 * 不发起真实模型请求；验证零授权守卫、预算硬上限、checkpoint/resume 与记录口径。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BudgetGuard, validateBudgetLimits } from '../round24.3/budget'
import { resolveRunStatePaths } from '../round24.3/checkpoint'
import {
  buildPerRepeatAlternatingSchedule,
  summarizeAlternationEvidence,
} from './schedule'
import {
  ROUND_2442_LIMITS,
  ROUND_2442_SCENARIOS,
  assertRealModelExecutionAllowed,
  createRound2442DryRun,
  runRound2442Real,
} from './round2442-dry-run'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
})

describe('P1-2 按重复轮次交替与 24.4.2 dry-run', () => {
  it('按重复轮次交替 AD/DA：单场景重复 5 次不再出现连续全部 A 再全部 D', () => {
    const schedule = buildPerRepeatAlternatingSchedule({
      scenarios: ['browser_task'],
      modes: ['A', 'D'] as const,
      repeats: 5,
    })
    expect(schedule.tasks.map((task) => task.mode)).toEqual(['A', 'D', 'D', 'A', 'A', 'D', 'D', 'A', 'A', 'D'])
    const evidence = summarizeAlternationEvidence(schedule)
    expect(evidence.alternatesEveryRepeat).toBe(true)
    expect(evidence.contiguousAllAThenAllD).toBe(false)
    expect(evidence.maxConsecutiveSameMode).toBeLessThanOrEqual(2)
    expect(evidence.pairs.map((pair) => pair.order)).toEqual([
      ['A', 'D'],
      ['D', 'A'],
      ['A', 'D'],
      ['D', 'A'],
      ['A', 'D'],
    ])
    // 六场景三轮：每个重复轮次整体交替 AD → DA → AD
    const six = buildPerRepeatAlternatingSchedule({
      scenarios: [...ROUND_2442_SCENARIOS],
      modes: ['A', 'D'] as const,
      repeats: 3,
    })
    const sixEvidence = summarizeAlternationEvidence(six)
    expect(six.tasks).toHaveLength(36)
    expect(sixEvidence.perRepeatOrders.map((item) => item.order)).toEqual([
      ['A', 'D'],
      ['D', 'A'],
      ['A', 'D'],
    ])
    expect(sixEvidence.alternatesEveryRepeat).toBe(true)
    expect(sixEvidence.contiguousAllAThenAllD).toBe(false)
    expect(sixEvidence.maxConsecutiveSameMode).toBeLessThanOrEqual(2)
    // 每个重复轮次内同一场景的 A/D 相邻成对
    for (let repeatIndex = 0; repeatIndex < 3; repeatIndex += 1) {
      const repeatTasks = six.tasks.filter((task) => task.repeatIndex === repeatIndex)
      for (const scenario of ROUND_2442_SCENARIOS) {
        const pair = repeatTasks.filter((task) => task.scenarioId === scenario)
        expect(pair.map((task) => task.mode).slice().sort()).toEqual(['A', 'D'])
        expect(Math.abs(pair[0]!.order - pair[1]!.order)).toBe(1)
      }
    }
  })

  it('dry-run 生成独立 runId、硬上限、交替计划、checkpoint/resume 与零授权守卫', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'nioma-r2442-dry-'))
    cleanups.push(() => rmSync(stateRoot, { recursive: true, force: true }))
    const reportA = await createRound2442DryRun({ stateDir: stateRoot, offlineObservedRequests: 114 })
    const reportB = await createRound2442DryRun({ stateDir: stateRoot, offlineObservedRequests: 114 })
    expect(reportA.runId).not.toBe(reportB.runId)
    expect(reportA.dryRun).toBe(true)
    expect(reportA.authorized).toBe(false)
    expect(reportA.realModelCalls).toBe(0)
    expect(reportA.networkRequestsMade).toBe(0)
    expect(reportA.provider).toBe('openai-compatible')
    expect(reportA.model).toBe('deepseek-flash')
    expect(reportA.tasks).toHaveLength(36)
    expect(reportA.schedule.strategy).toBe('per-repeat-alternating')
    expect(reportA.schedule.alternationEvidence.perRepeatOrders.map((item) => item.order)).toEqual([
      ['A', 'D'],
      ['D', 'A'],
      ['A', 'D'],
    ])
    expect(reportA.schedule.alternationEvidence.contiguousAllAThenAllD).toBe(false)
    expect(reportA.limits.maxRequests).toBe(ROUND_2442_LIMITS.maxRequests)
    expect(reportA.limits.maxInputTokens).toBeGreaterThan(0)
    expect(reportA.limits.maxOutputTokens).toBeGreaterThan(0)
    expect(reportA.limits.maxTotalTokens).toBeGreaterThan(0)
    expect(reportA.limits.maxCost).toBeGreaterThan(0)
    expect(reportA.failStop).toBe(true)
    expect(reportA.resumeEnabled).toBe(true)
    expect(reportA.estimate.expectedRequestsFromOffline).toBe(114)
    expect(reportA.estimate.expectedCostCnyFrom2438Average).toBeGreaterThan(0)
    expect(reportA.estimate.worstCaseCostCnyIfCapsConsumed).toBeLessThanOrEqual(ROUND_2442_LIMITS.maxCost!)
    expect(reportA.recordingSchema.realProviderUsage).toContain('record provider usage')
    expect(reportA.recordingSchema.cacheReadTokens).toContain('cacheReadTokens')
    expect(reportA.recordingSchema.cacheWriteTokens).toContain('cacheWriteTokens')
    expect(reportA.recordingSchema.firstByteLatencyMs).toContain('TTFT')
    expect(reportA.recordingSchema.declarationDiffBeforeAfter).toContain('declared tool schema')
    expect(reportA.checkpointResume.initialTasks).toBe(0)
    expect(reportA.checkpointResume.resumeSimulation.verified).toBe(true)
    expect(reportA.checkpointResume.resumeSimulation.completedSkipped).toBe(true)
    expect(reportA.checkpointResume.resumeSimulation.resumedRemainingTasks).toBe(35)
    expect(reportA.checkpointResume.resumeSimulation.budgetStatePreserved).toBe(true)
    // 报告中的路径经过脱敏（<home>），校验文件存在必须用真实 stateRoot 重新解析。
    const pathA = resolveRunStatePaths(stateRoot, reportA.runId).checkpointPath
    const pathB = resolveRunStatePaths(stateRoot, reportB.runId).checkpointPath
    expect(existsSync(pathA)).toBe(true)
    expect(existsSync(pathB)).toBe(true)
    expect(pathA).not.toBe(pathB)
    expect(reportA.checkpointResume.checkpointPath).not.toBe(reportB.checkpointResume.checkpointPath)
    expect(reportA.zeroGrantGuard.verified).toBe(true)
    expect(reportA.warnings.some((item) => item.includes('未调用真实模型'))).toBe(true)
    // 复用预算控制校验
    expect(() => validateBudgetLimits(ROUND_2442_LIMITS)).not.toThrow()
    expect(() => validateBudgetLimits({ ...ROUND_2442_LIMITS, maxRequests: 0 })).toThrow()
    const guard = new BudgetGuard(ROUND_2442_LIMITS, undefined, {
      provider: 'openai-compatible',
      model: 'deepseek-flash',
      costGuarantee: 'local-upper-bound',
    })
    expect(guard.snapshot().requests).toBe(0)
    expect(guard.snapshot().cost.amount).toBe(0)
  })

  it('零授权守卫：未授权/零凭据/未允许网络/dryRun 均拒绝且 fetch 调用次数为 0', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}')) as unknown as typeof fetch
    expect(() =>
      assertRealModelExecutionAllowed(
        { authorized: false, credentialsAvailable: true, allowRealNetwork: true },
        false,
      ),
    ).toThrow(/未获得真实模型执行授权/)
    expect(() =>
      assertRealModelExecutionAllowed(
        { authorized: true, credentialsAvailable: false, allowRealNetwork: true },
        false,
      ),
    ).toThrow(/缺少真实凭据/)
    expect(() =>
      assertRealModelExecutionAllowed(
        { authorized: true, credentialsAvailable: true, allowRealNetwork: false },
        false,
      ),
    ).toThrow(/未允许真实网络访问/)
    expect(() =>
      assertRealModelExecutionAllowed(
        { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
        true,
      ),
    ).toThrow(/dry-run 模式禁止调用真实模型/)
    await expect(
      runRound2442Real({
        dryRun: false,
        authorization: { authorized: false, credentialsAvailable: false, allowRealNetwork: false },
        fetchImpl: fetchSpy,
      }),
    ).rejects.toThrow(/未获得真实模型执行授权/)
    await expect(
      runRound2442Real({
        dryRun: true,
        authorization: { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
        fetchImpl: fetchSpy,
      }),
    ).rejects.toThrow(/dry-run 模式禁止调用真实模型/)
    await expect(
      runRound2442Real({
        dryRun: false,
        authorization: { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
        fetchImpl: fetchSpy,
      }),
    ).rejects.toThrow(/尚未在本轮启用/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
