import { describe, expect, it } from 'vitest'
import { BudgetController, estimateCostCny, mapWithConcurrency, normalizeUsageRecords } from './budget'
import type { ModelUsageRecord } from './types'

const pricing = { inputPerMillionCny: 10, outputPerMillionCny: 40, cacheReadPerMillionCny: 1, reasoningPerMillionCny: 40 }

function record(overrides: Partial<ModelUsageRecord> & { id: string }): ModelUsageRecord {
  return {
    taskId: 'A1',
    agentId: 'main',
    ownership: 'main',
    source: 'price-estimate',
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    timestamp: 1,
    ...overrides,
  }
}

describe('第二十二轮预算控制与费用区分', () => {
  it('区分配置价格估算、Provider 真实费用、缓存/推理/子 Agent/重试费用', () => {
    const records: ModelUsageRecord[] = [
      record({ id: 'r1', providerCostCny: 0.01, source: 'provider-cost', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 400 }),
      record({ id: 'r2', ownership: 'child', agentId: 'child-1', inputTokens: 500, outputTokens: 100 }),
      record({
        id: 'r3',
        ownership: 'retry',
        retryOf: 'r2',
        source: 'price-estimate',
        inputTokens: 200,
        outputTokens: 50,
        reasoningTokens: 20,
      }),
    ]
    const summary = normalizeUsageRecords(records, pricing)
    expect(summary.providerReportedCount).toBe(1)
    expect(summary.reportedCostCny).toBeCloseTo(0.01, 8)
    expect(summary.estimatedCount).toBe(2)
    expect(summary.estimatedCostCny).toBeGreaterThan(0)
    expect(summary.effectiveCostCny).toBeCloseTo(summary.reportedCostCny + summary.estimatedCostCny, 8)
    expect(summary.childInputTokens).toBe(500)
    expect(summary.retryInputTokens).toBe(200)
    expect(summary.cacheReadTokens).toBe(400)
    expect(summary.reasoningTokens).toBe(20)
    expect(summary.childCostCny).toBeGreaterThan(0)
    expect(summary.retryCostCny).toBeGreaterThan(0)
  })

  it('父子 Token 不重复统计（父聚合记录 + 子记录 + 重复 id）', () => {
    const records: ModelUsageRecord[] = [
      record({
        id: 'parent',
        ownership: 'parent',
        includesChildUsage: true,
        includedRecordIds: ['child-1'],
        inputTokens: 3000,
        outputTokens: 600,
      }),
      record({ id: 'child-1', ownership: 'child', inputTokens: 1200, outputTokens: 200 }),
      record({ id: 'parent', ownership: 'parent', inputTokens: 3000, outputTokens: 600 }),
    ]
    const summary = normalizeUsageRecords(records, pricing)
    expect(summary.totalRecords).toBe(3)
    expect(summary.countedRecords).toBe(1)
    expect(summary.duplicateRecordIds).toContain('parent')
    expect(summary.excludedChildRecordIds).toContain('child-1')
    expect(summary.inputTokens).toBe(3000)
    expect(summary.outputTokens).toBe(600)
    expect(summary.childInputTokens).toBe(1200)
  })

  it('最大任务数/最大请求数/并发/用户停止都阻止新启动', () => {
    const budget = new BudgetController({ maxTasks: 1, maxRequests: 1, maxConcurrency: 1, pricing })
    expect(budget.acquireTaskSlot('A1').allowed).toBe(true)
    expect(budget.acquireTaskSlot('A2').allowed).toBe(false)
    expect(budget.beforeRequest({ taskId: 'A1' }).allowed).toBe(true)
    budget.recordRequestStart('A1')
    const denied = budget.beforeRequest({ taskId: 'A1' })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('MAX_REQUESTS')
    expect(budget.stopped).toBe(true)
    budget.releaseTaskSlot('A1')
    expect(budget.acquireTaskSlot('A1').allowed).toBe(false)

    const userBudget = new BudgetController({ pricing })
    userBudget.acquireTaskSlot('B1')
    userBudget.userStop()
    const blocked = userBudget.beforeRequest({ taskId: 'B1' })
    expect(blocked.allowed).toBe(false)
    expect(blocked.code).toBe('STOPPED')
  })

  it('单任务 Token/费用上限触发后阻止该任务后续请求', () => {
    const budget = new BudgetController({
      maxTokensPerTask: { input: 1500, output: 300, total: 1800 },
      maxCostPerTaskCny: 0.1,
      pricing,
    })
    budget.acquireTaskSlot('A1')
    expect(budget.beforeRequest({ taskId: 'A1', estimatedInputTokens: 1000, estimatedOutputTokens: 200 }).allowed).toBe(true)
    budget.recordRequestStart('A1')
    budget.recordUsage(record({ id: 'u1', inputTokens: 1000, outputTokens: 200 }))
    const denied = budget.beforeRequest({ taskId: 'A1', estimatedInputTokens: 1000 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('TASK_TOKEN_LIMIT')
    const tooCostly = new BudgetController({ maxCostPerTaskCny: 0.001, pricing })
    tooCostly.acquireTaskSlot('A1')
    expect(tooCostly.beforeRequest({ taskId: 'A1', estimatedInputTokens: 1000, estimatedOutputTokens: 200 }).code).toBe('TASK_COST_LIMIT')
  })

  it('总输入/输出 Token、最大耗时、总费用上限会停止后续调用', () => {
    const budget = new BudgetController({
      maxTotalInputTokens: 1500,
      maxTotalOutputTokens: 400,
      maxTotalCostCny: 0.02,
      pricing,
    })
    budget.acquireTaskSlot('A1')
    budget.recordRequestStart('A1')
    budget.recordUsage(record({ id: 'u1', inputTokens: 1000, outputTokens: 200, providerCostCny: 0.015 }))
    expect(budget.stopped).toBe(false)
    const denied = budget.beforeRequest({ taskId: 'A1', estimatedInputTokens: 600 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('TOTAL_INPUT_LIMIT')
    expect(budget.stopped).toBe(true)

    let now = 0
    const timed = new BudgetController({ maxDurationMs: 1000, pricing }, () => now)
    timed.acquireTaskSlot('A1')
    now = 1500
    expect(timed.beforeRequest({ taskId: 'A1' }).code).toBe('DURATION_LIMIT')
  })

  it('严格费用上限下缺少价格或费用未知时拒绝调用', () => {
    const noPrice = new BudgetController({ strictCostCap: true })
    noPrice.acquireTaskSlot('A1')
    const denied = noPrice.beforeRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 50 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('COST_UNKNOWN')
    expect(noPrice.stopped).toBe(true)

    const unknownRecord = new BudgetController({ strictCostCap: true })
    unknownRecord.acquireTaskSlot('A1')
    unknownRecord.recordUsage(record({ id: 'u1', providerCostCny: null, estimatedCostCny: null }))
    expect(unknownRecord.stopped).toBe(true)
    expect(unknownRecord.snapshot().usage.costUnknown).toBe(true)
  })

  it('重试次数上限与并发上限生效', () => {
    const budget = new BudgetController({ maxRetries: 1, maxConcurrency: 2, pricing })
    expect(budget.consumeRetry('A1')).toBe(true)
    expect(budget.consumeRetry('A1')).toBe(false)
    expect(budget.acquireTaskSlot('A1').allowed).toBe(true)
    expect(budget.acquireTaskSlot('A2').allowed).toBe(true)
    expect(budget.acquireTaskSlot('A3').code).toBe('MAX_CONCURRENCY')
  })

  it('价格估算区分缓存与推理 Token', () => {
    const plain = estimateCostCny(record({ id: 'p', inputTokens: 1000, outputTokens: 100 }), pricing)!
    const cached = estimateCostCny(record({ id: 'c', inputTokens: 1000, outputTokens: 100, cacheReadTokens: 500 }), pricing)!
    expect(cached).toBeLessThan(plain)
    expect(cached).toBeGreaterThan(0)
  })

  it('mapWithConcurrency 不超过并发且停止后不启动新任务', async () => {
    let active = 0
    let peak = 0
    const items = Array.from({ length: 6 }, (_, i) => i)
    const results = await mapWithConcurrency(items, 2, async (item) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return item * 2
    })
    expect(peak).toBeLessThanOrEqual(2)
    expect(results.map((item) => item.result)).toEqual([0, 2, 4, 6, 8, 10])
    let stop = false
    const skipped = await mapWithConcurrency(items, 2, async (item) => {
      if (item === 2) stop = true
      return item
    }, () => stop)
    expect(skipped.some((item) => item.skipped)).toBe(true)
  })
})
