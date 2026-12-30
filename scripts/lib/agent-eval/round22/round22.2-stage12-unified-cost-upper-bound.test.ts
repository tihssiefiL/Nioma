/**
 * Round 22.2 第十二阶段永久回归：
 * 统一费用上界与真实规模 A1 任务预算校准。
 *
 * 覆盖：缓存 5m/1h 不同倍率、全缓存写入最坏费用、混合 Token 费用计算、
 * 预占与结算一致性、并发预算预占、44000 旧预算阻断、64000 新预算完整执行、
 * 五次请求容量验证、总费用不足拒绝转发、未知费用严格拦截、其他任务预算影响分析。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetController, estimateCostCny } from './budget'
import { createBudgetGate } from './budget-gate'
import {
  computeMixedUsageCostCny,
  computeWorstCaseRequestCostCny,
  resolveUnifiedPriceRatesCny,
} from './pricing'
import {
  A1_OFFLINE_CANDIDATE_BUDGET,
  buildFirstBatchPlan,
  buildPreflight,
  DEFAULT_PRICING,
  parseRound22Options,
} from './preflight'
import { getTask } from './catalog'
import { createRecordingProxy } from '../recording-proxy'
import { serveLocalHttp } from '../local-http-server'
import {
  A1_BUDGET_CANDIDATES,
  A1_REAL_SCALE_4_REQUESTS,
  A1_REAL_SCALE_5_REQUESTS,
  buildStage12BudgetComparison,
  simulateA1BudgetScenario,
} from './stage12-budget-calibration'

const tempHomes: string[] = []
afterEach(() => {
  while (tempHomes.length > 0) rmSync(tempHomes.pop()!, { recursive: true, force: true })
})

const pricing = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
}

function candidateOf(maxInputTokens: number) {
  const candidate = A1_BUDGET_CANDIDATES.find((item) => item.maxInputTokens === maxInputTokens)
  if (!candidate) throw new Error(`缺少候选 ${maxInputTokens}`)
  return candidate
}

function upstreamServer(handler: (req: Request) => Response | Promise<Response>) {
  let hits = 0
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      hits += 1
      return await handler(req)
    },
  })
  return { baseUrl: `${server.url.origin}/v1`, hits: () => hits, stop: () => server.stop(true) }
}

describe('Round 22.2 第十二阶段：统一费用上界', () => {
  it('S1 缓存写 5m 与 1h 使用不同保守倍率（1.25× / 2×）', () => {
    const rates = resolveUnifiedPriceRatesCny(pricing)!
    expect(rates.cacheWrite5m).toBeCloseTo(5, 6)
    expect(rates.cacheWrite1h).toBeCloseTo(8, 6)
    expect(rates.maxInputRate).toBeCloseTo(8, 6)
    expect(rates.maxOutputRate).toBeCloseTo(16, 6)
    // 显式配置更高时不得降低上界
    const higher = resolveUnifiedPriceRatesCny({
      ...pricing,
      cacheWrite5mPerMillionCny: 6,
      cacheWrite1hPerMillionCny: 20,
    })!
    expect(higher.cacheWrite5m).toBeCloseTo(6, 6)
    expect(higher.cacheWrite1h).toBeCloseTo(20, 6)
    expect(higher.maxInputRate).toBeCloseTo(20, 6)

    const cost5m = computeMixedUsageCostCny(
      { inputTokens: 1000, outputTokens: 0, cacheWrite5mTokens: 1000 },
      pricing,
    )!
    const cost1h = computeMixedUsageCostCny(
      { inputTokens: 1000, outputTokens: 0, cacheWrite1hTokens: 1000 },
      pricing,
    )!
    expect(cost5m).toBeCloseTo(0.005, 6)
    expect(cost1h).toBeCloseTo(0.008, 6)
    expect(cost1h).toBeGreaterThan(cost5m)
  })

  it('S2 全缓存写入最坏费用覆盖输入侧最高费率', () => {
    const worst = computeWorstCaseRequestCostCny(
      { estimatedInputTokens: 64_000, estimatedOutputTokens: 8_000 },
      DEFAULT_PRICING,
    )!
    // 64000 × 1h 缓存写 8 元/M + 8000 × 输出 16 元/M = ¥0.64
    expect(worst).toBeCloseTo(0.64, 6)
    const allCacheWrite1h = computeMixedUsageCostCny(
      {
        inputTokens: 64_000,
        outputTokens: 8_000,
        cacheWrite1hTokens: 64_000,
        reasoningTokens: 8_000,
      },
      DEFAULT_PRICING,
    )!
    expect(allCacheWrite1h).toBeCloseTo(0.64, 6)
    expect(allCacheWrite1h).toBeLessThanOrEqual(worst)
    const allCacheWrite5m = computeMixedUsageCostCny(
      { inputTokens: 64_000, outputTokens: 0, cacheWrite5mTokens: 64_000 },
      DEFAULT_PRICING,
    )!
    expect(allCacheWrite5m).toBeCloseTo(0.32, 6)
    expect(allCacheWrite5m).toBeLessThan(worst)
  })

  it('S3 混合 Token 费用精确计算且不重复计费', () => {
    // 第十阶段真实规模：input 10339 = plain 5795 + cacheRead 4096 + 5m 320 + 1h 128
    const mixed = computeMixedUsageCostCny(
      {
        inputTokens: 10339,
        outputTokens: 96,
        cacheReadTokens: 4096,
        cacheWriteTokens: 448,
        cacheWrite5mTokens: 320,
        cacheWrite1hTokens: 128,
        reasoningTokens: 8,
      },
      DEFAULT_PRICING,
    )!
    expect(mixed).toBeCloseTo(
      (5795 * 4 + 4096 * 1 + 320 * 5 + 128 * 8 + 88 * 16 + 8 * 16) / 1_000_000,
      6,
    )
    // 聚合缓存写与分项共存时只对分项之外的剩余部分按聚合费率计费，不重复累计
    const residual = computeMixedUsageCostCny(
      {
        inputTokens: 2000,
        outputTokens: 0,
        cacheWriteTokens: 1500,
        cacheWrite5mTokens: 1000,
      },
      DEFAULT_PRICING,
    )!
    expect(residual).toBeCloseTo((1000 * 5 + 500 * 8 + 500 * 4) / 1_000_000, 6)
  })

  it('S4 请求预占上界与混合结算一致，合法结算不突破预占上界', () => {
    const budget = new BudgetController(
      {
        maxRequests: 5,
        maxCostPerTaskCnyByTask: { A1: 0.64 },
        maxTotalCostCny: 1,
        strictCostCap: true,
        pricing: DEFAULT_PRICING,
      },
      () => 1000,
    )
    const first = budget.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 14185,
      estimatedOutputTokens: 4096,
    })
    expect(first.allowed).toBe(true)
    const expectedReserved = computeWorstCaseRequestCostCny(
      { estimatedInputTokens: 14185, estimatedOutputTokens: 4096 },
      DEFAULT_PRICING,
    )!
    expect(first.reservation?.reservedCostCny).toBeCloseTo(expectedReserved, 6)
    const settled = budget.settleRequest(first.reservationId!, {
      usage: {
        inputTokens: 10339,
        outputTokens: 96,
        cacheReadTokens: 4096,
        cacheWriteTokens: 448,
        cacheWrite5mTokens: 320,
        cacheWrite1hTokens: 128,
        reasoningTokens: 8,
      },
      usageReported: true,
    })
    expect(settled.record?.estimatedCostCny).toBeCloseTo(0.031436, 6)
    expect((settled.record?.estimatedCostCny ?? Infinity) <= expectedReserved).toBe(true)
    expect(settled.overReservation?.costCny).toBe(0)

    // 恰好用满估算且全部为 1h 缓存写/推理时，结算费用等于预占上界，不超过
    const exact = budget.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 64_000,
      estimatedOutputTokens: 8_000,
    })
    // 超过当前任务剩余上限（单任务费用与输入限制）会被拒绝，这里只验证上界函数关系
    const worst = computeWorstCaseRequestCostCny(
      { estimatedInputTokens: 64_000, estimatedOutputTokens: 8_000 },
      DEFAULT_PRICING,
    )!
    const exactMixed = computeMixedUsageCostCny(
      {
        inputTokens: 64_000,
        outputTokens: 8_000,
        cacheWrite5mTokens: 32_000,
        cacheWrite1hTokens: 32_000,
        reasoningTokens: 8_000,
      },
      DEFAULT_PRICING,
    )!
    expect(exactMixed).toBeLessThanOrEqual(worst)
    expect(exactMixed).toBeCloseTo((32000 * 5 + 32000 * 8 + 8000 * 16) / 1_000_000, 6)
    if (exact.allowed) {
      expect(exact.reservation?.reservedCostCny).toBeCloseTo(worst, 6)
      const exactSettle = budget.settleRequest(exact.reservationId!, {
        usage: {
          inputTokens: 64_000,
          outputTokens: 8_000,
          cacheWrite5mTokens: 32_000,
          cacheWrite1hTokens: 32_000,
          reasoningTokens: 8_000,
        },
        usageReported: true,
      })
      expect((exactSettle.record?.estimatedCostCny ?? Infinity) <= worst).toBe(true)
    }
  })

  it('S5 并发请求预算预占原子性：不得突破总费用上限', async () => {
    const budget = new BudgetController(
      {
        maxTotalCostCny: 0.35,
        maxRequests: 10,
        strictCostCap: true,
        pricing: DEFAULT_PRICING,
      },
      () => 1000,
    )
    const singleCost = computeWorstCaseRequestCostCny(
      { estimatedInputTokens: 14185, estimatedOutputTokens: 4096 },
      DEFAULT_PRICING,
    )!
    expect(singleCost).toBeCloseTo(0.179016, 6)
    const decisions = await Promise.all(
      Array.from({ length: 5 }, () =>
        Promise.resolve().then(() =>
          budget.reserveRequest({
            taskId: 'A1',
            estimatedInputTokens: 14185,
            estimatedOutputTokens: 4096,
          }),
        ),
      ),
    )
    const allowed = decisions.filter((item) => item.allowed)
    expect(allowed).toHaveLength(1)
    expect(decisions.filter((item) => !item.allowed).every((item) => item.code === 'TOTAL_COST_LIMIT')).toBe(true)
    expect(budget.snapshot().inFlight.reservedCostCny).toBeLessThanOrEqual(0.35)
    expect(budget.snapshot().requestsStarted).toBe(1)
  })

  it('S6 44000 旧预算在第四次请求（最终回答）前被 TASK_TOKEN_LIMIT 阻断', () => {
    const old = simulateA1BudgetScenario(candidateOf(44_000), A1_REAL_SCALE_4_REQUESTS)
    expect(old.completedRequests).toBe(3)
    expect(old.blockedAtRequest).toBe(4)
    expect(old.blockedRule).toBe('TASK_TOKEN_LIMIT')
    expect(old.settledInputTokens).toBe(31749)
    expect(old.requiredInputBudget).toBe(46972)
    expect(old.requiredInputBudget).toBeGreaterThan(44_000)
    expect(old.allRequestsCompleted).toBe(false)
    expect(old.fits).toBe(false)
    expect(old.steps[3]?.estimatedInputTokens).toBe(15223)
  })

  it('S7 64000 新候选预算完整执行真实规模工具调用循环（4 次请求）', () => {
    const candidate = candidateOf(64_000)
    expect(candidate.maxOutputTokens).toBe(8000)
    expect(candidate.maxTotalTokens).toBe(72000)
    expect(candidate.maxRequests).toBe(5)
    expect(candidate.maxDurationMs).toBe(240000)
    expect(candidate.maxTotalCostCny).toBe(1)
    expect(candidate.strictCostCapCny).toBeCloseTo(0.64, 6)
    const result = simulateA1BudgetScenario(candidate, A1_REAL_SCALE_4_REQUESTS)
    expect(result.allRequestsCompleted).toBe(true)
    expect(result.completedRequests).toBe(4)
    expect(result.blockedAtRequest).toBeNull()
    expect(result.requiredInputBudget).toBe(46972)
    expect(result.fits).toBe(true)
    expect(result.settledInputTokens).toBe(42725)
    expect(result.settledCostCny).toBeLessThanOrEqual(0.64)
    expect(result.settledCostCny).toBeLessThanOrEqual(1)
    expect(result.steps.every((step) => step.withinReservedUpperBound === true)).toBe(true)
  })

  it('S8 五次请求容量验证：48000/56000 不足，64000 可完成 5 次', () => {
    const five = A1_REAL_SCALE_5_REQUESTS
    expect(five).toHaveLength(5)
    const r48 = simulateA1BudgetScenario(candidateOf(48_000), five)
    expect(r48.completedRequests).toBe(4)
    expect(r48.blockedAtRequest).toBe(5)
    expect(r48.blockedRule).toBe('TASK_TOKEN_LIMIT')
    const r56 = simulateA1BudgetScenario(candidateOf(56_000), five)
    expect(r56.completedRequests).toBe(4)
    expect(r56.blockedAtRequest).toBe(5)
    const r64 = simulateA1BudgetScenario(candidateOf(64_000), five)
    expect(r64.completedRequests).toBe(5)
    expect(r64.blockedAtRequest).toBeNull()
    expect(r64.allRequestsCompleted).toBe(true)
    expect(r64.requiredInputBudget).toBe(58248)
    expect(r64.requiredInputBudget).toBeLessThanOrEqual(64_000)
    expect(r64.steps.every((step) => step.withinReservedUpperBound === true)).toBe(true)

    const comparison = buildStage12BudgetComparison()
    expect(comparison.rows.map((row) => row.maxInputTokens)).toEqual([44_000, 48_000, 56_000, 64_000])
    expect(comparison.requiredInputFor4Requests).toBe(46972)
    expect(comparison.requiredInputFor5Requests).toBe(58248)
    expect(comparison.oldBudgetBlockedAt).toBe(4)
    expect(comparison.newCandidateWorstCase.worstCaseCostCny).toBeCloseTo(0.64, 6)
    const row4 = comparison.rows.find((row) => row.maxInputTokens === 48_000)!
    expect(row4.fourRequests.allRequestsCompleted).toBe(true)
  })

  it('S9 总费用不足时预算闸门拒绝转发（上游请求数 0）', async () => {
    const upstream = upstreamServer(() => new Response('should-not-receive', { status: 500 }))
    try {
      const budget = new BudgetController(
        {
          maxTotalCostCny: 0.1,
          maxRequests: 5,
          strictCostCap: true,
          pricing: DEFAULT_PRICING,
        },
        () => 1000,
      )
      const gate = createBudgetGate(budget, { taskId: 'A1' })
      const proxy = createRecordingProxy(upstream.baseUrl, {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
        outputTokenCap: gate.outputTokenCap,
      })
      try {
        const body = JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: 'x'.repeat(60_000) }],
          max_tokens: 4096,
        })
        const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        })
        expect(res.status).toBe(429)
        expect(upstream.hits()).toBe(0)
        expect(proxy.requests).toHaveLength(0)
        expect(gate.stats().blockedCount).toBe(1)
        expect(gate.stats().lastBlockCode).toBe('TOTAL_COST_LIMIT')
        expect(budget.snapshot().requestsStarted).toBe(0)
      } finally {
        proxy.stop()
      }
    } finally {
      upstream.stop()
    }
  })

  it('S10 未知费用严格拦截：未知计费项与缺少价格都不按 0 放行', () => {
    const budget = new BudgetController(
      { maxRequests: 5, maxTotalCostCny: 5, strictCostCap: true, pricing: DEFAULT_PRICING },
      () => 1000,
    )
    const first = budget.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 1000,
      estimatedOutputTokens: 200,
    })
    expect(first.allowed).toBe(true)
    const settled = budget.settleRequest(first.reservationId!, {
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        unknownBillingItems: ['unclassified-usage:audio_tokens'],
      },
      usageReported: true,
    })
    expect(settled.record ? estimateCostCny(settled.record, DEFAULT_PRICING) : null).toBeNull()
    expect(settled.stopped).toBe(true)
    expect(budget.snapshot().usage.costUnknown).toBe(true)
    const next = budget.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 100,
      estimatedOutputTokens: 10,
    })
    expect(next.allowed).toBe(false)

    const noPrice = new BudgetController(
      { maxRequests: 1, maxTotalCostCny: 1, strictCostCap: true },
      () => 1000,
    )
    const denied = noPrice.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 100,
      estimatedOutputTokens: 10,
    })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('COST_UNKNOWN')

    const gate = createBudgetGate(noPrice, { taskId: 'A1' })
    const gated = gate.beforeRequest({
      bodyText: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
      body: { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 },
      path: '/v1/chat/completions',
    })
    expect(gated.allowed).toBe(false)
  })

  it('S11 其他任务预算影响分析：候选仅作用于 A1 离线/dry-run，共享全局预算仍严格生效', () => {
    const candidatePlan = buildFirstBatchPlan({ tasks: [getTask('A1')], applyA1OfflineCandidate: true })
    const legacyPlan = buildFirstBatchPlan({ tasks: [getTask('A1')], applyA1OfflineCandidate: false })
    expect(candidatePlan.tasks[0]?.maxInputTokens).toBe(A1_OFFLINE_CANDIDATE_BUDGET.maxInputTokens)
    expect(candidatePlan.tasks[0]?.strictCostCapCny).toBeCloseTo(0.64, 6)
    // 真实执行（未应用离线候选）仍使用旧 44000 上限，统一上界最坏 ¥0.48
    expect(legacyPlan.tasks[0]?.maxInputTokens).toBe(44_000)
    expect(legacyPlan.tasks[0]?.worstCaseCostCny).toBeCloseTo(0.48, 6)

    const firstBatch = buildFirstBatchPlan()
    const otherTasks = firstBatch.tasks.filter((item) => item.taskId !== 'A1')
    const legacyFirstBatch = buildFirstBatchPlan({ applyA1OfflineCandidate: false })
    for (const task of otherTasks) {
      const legacy = legacyFirstBatch.tasks.find((item) => item.taskId === task.taskId)
      expect(task.maxInputTokens).toBe(legacy?.maxInputTokens)
      expect(task.worstCaseCostCny).toBe(legacy?.worstCaseCostCny)
      expect(task.strictCostCapCny).toBe(legacy?.strictCostCapCny)
    }

    // A1 消耗共享全局输入预算后，B1 即使单任务限额充足也会被全局预算拒绝
    const shared = new BudgetController(
      {
        maxTotalInputTokens: 64_000,
        maxTokensPerTaskByTask: { A1: { input: 64_000 }, B1: { input: 68_000 } },
        strictCostCap: true,
        pricing: DEFAULT_PRICING,
      },
      () => 1000,
    )
    const a1 = shared.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 60_000,
      estimatedOutputTokens: 1000,
    })
    expect(a1.allowed).toBe(true)
    const b1Denied = shared.reserveRequest({
      taskId: 'B1',
      estimatedInputTokens: 10_000,
      estimatedOutputTokens: 1000,
    })
    expect(b1Denied.allowed).toBe(false)
    expect(b1Denied.code).toBe('TOTAL_INPUT_LIMIT')
    shared.releaseRequest(a1.reservationId!, '释放后其他任务可继续')
    const b1AfterRelease = new BudgetController(
      {
        maxTotalInputTokens: 64_000,
        maxTokensPerTaskByTask: { B1: { input: 68_000 } },
        strictCostCap: true,
        pricing: DEFAULT_PRICING,
      },
      () => 1000,
    ).reserveRequest({ taskId: 'B1', estimatedInputTokens: 10_000, estimatedOutputTokens: 1000 })
    expect(b1AfterRelease.allowed).toBe(true)
  })

  it('S12 候选预算仅用于离线/dry-run，real-provider 预检保持旧 44000 上限', () => {
    const home = mkdtempSync(join(tmpdir(), 'nioma-stage12-preflight-'))
    tempHomes.push(home)
    writeFileSync(
      join(home, 'channels.json'),
      JSON.stringify([
        {
          id: 'ch-opencode',
          provider: 'opencode-go',
          label: 'OpenCode Go',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          models: ['deepseek-v4.1-flash'],
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
    )
    const dryOptions = parseRound22Options(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      {},
    )
    const dry = buildPreflight(dryOptions, { homes: [home] })
    expect(dry.plan.tasks[0]?.maxInputTokens).toBe(64_000)
    expect(dry.plan.tasks[0]?.worstCaseCostCny).toBeCloseTo(0.64, 6)
    expect(dry.ok).toBe(true)

    const realOptions = parseRound22Options(
      [
        '--mode',
        'real-provider',
        '--authorized',
        '--tasks',
        'A1',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    const real = buildPreflight(realOptions, { homes: [home] })
    expect(real.plan.tasks[0]?.maxInputTokens).toBe(44_000)
    expect(real.plan.tasks[0]?.maxOutputTokens).toBe(8_000)
    expect(real.plan.tasks[0]?.worstCaseCostCny).toBeCloseTo(0.48, 6)
    expect(real.plan.tasks[0]?.strictCostCapCny).toBeCloseTo(0.48, 6)
    expect(real.ok).toBe(true)
    expect(real.realCallEnabled).toBe(true)
  })
})
