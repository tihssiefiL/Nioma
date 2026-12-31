import { describe, expect, it } from 'vitest'
import {
  allocateScenarioPairBudget,
  evaluateBudgetCoverage,
  orderedModesForPair,
  planPairedBudget,
} from './budget-plan'

const scenarioIds = ['simple_qa', 'single_file_fix', 'search_and_locate', 'browser_task', 'mcp_tool_task', 'multi_agent_collab']

describe('Round 24.3.1 配对预算分配', () => {
  it('A/D 顺序可配置：ad / da / alternate', () => {
    expect(orderedModesForPair(['A', 'D'], 'ad', 1)).toEqual(['A', 'D'])
    expect(orderedModesForPair(['A', 'D'], 'da', 0)).toEqual(['D', 'A'])
    expect(orderedModesForPair(['A', 'D'], 'alternate', 0)).toEqual(['A', 'D'])
    expect(orderedModesForPair(['A', 'D'], 'alternate', 1)).toEqual(['D', 'A'])
    expect(orderedModesForPair(['A', 'D'], 'alternate', 2)).toEqual(['A', 'D'])
    expect(orderedModesForPair(['A'], 'alternate', 1)).toEqual(['A'])
  })

  it('为剩余场景预留最低完整配对额度，当前场景不超过单任务上限', () => {
    // 6 场景、A/D、总预算 60：第一个场景最多用 pairMin 之外的可用额度，但不超过上限 8*2=16
    const first = allocateScenarioPairBudget({
      remainingRequests: 60,
      remainingPairs: 6,
      modesCount: 2,
      repeat: 1,
      perTaskCap: 8,
    })
    expect(first.ok).toBe(true)
    if (first.ok) {
      // 为 5 个后续场景至少保留 5*2=10，剩余 50 可用但被 cap 8*2 限制
      expect(first.perTaskCap).toBe(8)
      expect(first.allocatedTotal).toBe(16)
    }
    // 后面场景吃紧时仍为后续场景预留每对 2 次
    const tight = allocateScenarioPairBudget({
      remainingRequests: 7,
      remainingPairs: 3,
      modesCount: 2,
      repeat: 1,
      perTaskCap: 8,
    })
    expect(tight.ok).toBe(true)
    if (tight.ok) {
      // 预留后续 2 对 * 2 = 4 → 当前最多 3 → 每任务 1
      expect(tight.perTaskCap).toBe(1)
      expect(tight.allocatedTotal).toBe(2)
    }
  })

  it('剩余额度无法支持完整配对时整对标记未完成（不会只跑 A 不跑 D）', () => {
    const impossible = allocateScenarioPairBudget({
      remainingRequests: 1,
      remainingPairs: 2,
      modesCount: 2,
      repeat: 1,
      perTaskCap: 8,
    })
    expect(impossible.ok).toBe(false)
    if (!impossible.ok) {
      expect(impossible.reason).toBe('insufficient_budget_for_complete_pair')
    }
    const plan = planPairedBudget({
      scenarios: scenarioIds.map((id) => ({ id, maxRequestsPerTask: 8 })),
      modes: ['A', 'D'],
      repeat: 1,
      maxRequests: 5,
      alreadyUsedRequests: 0,
      perTaskCap: null,
      orderPolicy: 'alternate',
    })
    // 预算 5：第一个场景可用 5-4=1? 预留后续 4，当前 max(2, 5-8?) → 当前 pairMin=2 → 2；剩余 3；第二场景 2；剩余 1；后续全部无法完整配对
    expect(plan.completePairs).toBe(2)
    expect(plan.incompletePairs).toEqual([
      'search_and_locate',
      'browser_task',
      'mcp_tool_task',
      'multi_agent_collab',
    ])
    for (const pair of plan.pairs) {
      const skipped = pair.tasks.filter((task) => !task.willExecute)
      if (pair.completePairPossible) {
        expect(pair.tasks).toHaveLength(2)
        expect(skipped).toHaveLength(0)
      } else {
        expect(skipped).toHaveLength(2)
        expect(pair.tasks.every((task) => task.skipReason === 'insufficient_budget_for_complete_pair')).toBe(true)
      }
    }
    // 场景内顺序交替：第 0 个 A→D，第 1 个 D→A
    expect(plan.pairs[0]!.tasks.map((task) => task.mode)).toEqual(['A', 'D'])
    expect(plan.pairs[1]!.tasks.map((task) => task.mode)).toEqual(['D', 'A'])
  })

  it('预算分配不改变用户授权的 maxRequests（绝不自动提高预算）', () => {
    const plan = planPairedBudget({
      scenarios: scenarioIds.map((id) => ({ id, maxRequestsPerTask: 8 })),
      modes: ['A', 'D'],
      repeat: 1,
      maxRequests: 60,
      alreadyUsedRequests: 0,
      perTaskCap: null,
      orderPolicy: 'ad',
    })
    expect(plan.totalBudget).toBe(60)
    const allocated = plan.pairs.reduce((sum, pair) => sum + pair.allocatedTotal, 0)
    // 分配总额度不超过授权上限
    expect(allocated).toBeLessThanOrEqual(60)
    expect(plan.completePairs).toBe(6)
    expect(plan.incompletePairs).toEqual([])
  })

  it('断点续跑已消耗请求会减少剩余可用额度', () => {
    const plan = planPairedBudget({
      scenarios: scenarioIds.map((id) => ({ id, maxRequestsPerTask: 8 })),
      modes: ['A', 'D'],
      repeat: 1,
      maxRequests: 60,
      alreadyUsedRequests: 57,
      perTaskCap: null,
      orderPolicy: 'ad',
    })
    // 仅剩 3 次：第一个场景用 2（每任务 1），剩余 1 无法支持后续配对
    expect(plan.completePairs).toBe(1)
    expect(plan.incompletePairs.length).toBe(5)
    expect(plan.pairs[0]!.allocatedTotal).toBe(2)
  })

  it('评估 60/80/100 请求预算的覆盖能力（按离线估算的每对请求数）', () => {
    // 每场景 A+D 离线估算（来自确定性离线模拟，非真实模型行为承诺）
    const pairs = [
      { scenarioId: 'simple_qa', estimatedRequests: 5, capPerTask: 8 },
      { scenarioId: 'single_file_fix', estimatedRequests: 7, capPerTask: 10 },
      { scenarioId: 'search_and_locate', estimatedRequests: 5, capPerTask: 8 },
      { scenarioId: 'browser_task', estimatedRequests: 12, capPerTask: 8 },
      { scenarioId: 'mcp_tool_task', estimatedRequests: 2, capPerTask: 8 },
      { scenarioId: 'multi_agent_collab', estimatedRequests: 4, capPerTask: 8 },
    ]
    const rows = evaluateBudgetCoverage({ budgets: [60, 80, 100], pairs })
    expect(rows.map((row) => row.budget)).toEqual([60, 80, 100])
    // 总估算需求 35 次：三个预算都能支持全部完整配对且不截断
    expect(rows[0]!.demand).toBe(35)
    for (const row of rows) {
      expect(row.allocatedRequests).toBeLessThanOrEqual(row.budget)
      expect(row.coversAllPairs).toBe(true)
      expect(row.completePairs).toBe(pairs.length)
      expect(row.truncatedPairs).toEqual([])
      expect(row.incompletePairs).toEqual([])
    }
    // 更小预算 10：不能覆盖全部配对（有场景整对未执行或额度被截断）
    const small = evaluateBudgetCoverage({ budgets: [10], pairs })[0]!
    expect(small.completePairs + small.incompletePairs.length).toBe(pairs.length)
    expect(small.coversAllPairs).toBe(false)
    // 需求 63 次：60 预算不足（最后一对被截断或未执行），80/100 覆盖
    const heavy = [
      { scenarioId: 'a', estimatedRequests: 7 },
      { scenarioId: 'b', estimatedRequests: 12 },
      { scenarioId: 'c', estimatedRequests: 14 },
      { scenarioId: 'd', estimatedRequests: 16 },
      { scenarioId: 'e', estimatedRequests: 4 },
      { scenarioId: 'f', estimatedRequests: 10 },
    ]
    const heavyRows = evaluateBudgetCoverage({ budgets: [60, 80, 100], pairs: heavy })
    expect(heavyRows[0]!.coversAllPairs).toBe(false)
    expect(heavyRows[0]!.truncatedPairs).toEqual(['f'])
    expect(heavyRows[1]!.coversAllPairs).toBe(true)
    expect(heavyRows[2]!.coversAllPairs).toBe(true)
  })
})
