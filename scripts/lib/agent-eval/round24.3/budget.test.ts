import { describe, expect, it } from 'vitest'
import {
  BudgetExceededError,
  BudgetGuard,
  computeInputTokenUpperBound,
  validateBudgetLimits,
  validatePriceConfig,
  type BudgetLimits,
  type UsageRecord,
} from './budget'

function limits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return {
    maxRequests: 10,
    maxInputTokens: 100_000,
    maxOutputTokens: 10_000,
    maxTotalTokens: 110_000,
    maxCost: null,
    price: null,
    strict: true,
    ...overrides,
  }
}

function usage(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    latencyMs: 5,
    providerUsagePresent: true,
    ...overrides,
  }
}

describe('Round 24.3 预算硬限制（请求前预留 + 保守记账）', () => {
  it('校验非法配置：负数/NaN/Infinity/非整数/未知价格设上限/非法价格', () => {
    expect(() => validateBudgetLimits(limits({ maxRequests: 0 }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxRequests: -1 }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxRequests: Number.NaN }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxRequests: Number.POSITIVE_INFINITY }))).toThrow(
      BudgetExceededError,
    )
    expect(() => validateBudgetLimits(limits({ maxInputTokens: 1.5 }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxOutputTokens: -5 }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxTotalTokens: Number.NaN }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxCost: -1 }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxCost: Number.NaN }))).toThrow(BudgetExceededError)
    expect(() => validateBudgetLimits(limits({ maxCost: Number.POSITIVE_INFINITY }))).toThrow(
      BudgetExceededError,
    )
    expect(() => validateBudgetLimits(limits({ maxCost: 1, price: null }))).toThrow(
      /价格未知|禁止/,
    )
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        validatePriceConfig({
          inputPerMillionTokens: bad,
          outputPerMillionTokens: 1,
          currency: 'CNY',
          cacheReadPerMillionTokens: null,
          cacheWritePerMillionTokens: null,
        }),
      ).toThrow(BudgetExceededError)
      expect(() =>
        validatePriceConfig({
          inputPerMillionTokens: 1,
          outputPerMillionTokens: bad,
          currency: 'CNY',
          cacheReadPerMillionTokens: null,
          cacheWritePerMillionTokens: null,
        }),
      ).toThrow(BudgetExceededError)
    }
    expect(() =>
      validatePriceConfig({
        inputPerMillionTokens: 1,
        outputPerMillionTokens: 2,
        currency: '',
        cacheReadPerMillionTokens: null,
        cacheWritePerMillionTokens: null,
      }),
    ).toThrow(BudgetExceededError)
  })

  it('输入上界基于完整序列化请求体字节数，不是 chars/4，且缺失/不可序列化在严格模式拒绝', () => {
    const small = computeInputTokenUpperBound('{"a":"hi"}')
    expect(small.ok).toBe(true)
    if (!small.ok) return
    expect(small.method).toBe('utf8-bytes-json-body-v1')
    expect(small.bound).toBe(Buffer.byteLength('{"a":"hi"}', 'utf8') + small.overheadTokens)
    // 中文 UTF-8 字节上界明显高于 chars/4（至少不低）
    const chinese = computeInputTokenUpperBound(JSON.stringify({ content: '你好世界'.repeat(20) }))
    expect(chinese.ok).toBe(true)
    if (chinese.ok) {
      expect(chinese.bound).toBeGreaterThan(Math.ceil('你好世界'.repeat(20).length / 4))
    }
    for (const invalid of [null, undefined, '', 123 as unknown, {} as unknown]) {
      expect(computeInputTokenUpperBound(invalid).ok).toBe(false)
    }
    const strict = new BudgetGuard(limits())
    expect(() =>
      strict.reserve({ serializedRequest: '', requestedMaxOutputTokens: 100 }),
    ).toThrowError(BudgetExceededError)
    try {
      strict.reserve({ serializedRequest: undefined, requestedMaxOutputTokens: 100 })
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceededError)
      expect((error as BudgetExceededError).reason).toBe('unknown_input_bound')
    }
    expect(strict.snapshot().exceeded).toBe(true)

    const relaxed = new BudgetGuard(limits({ strict: false }))
    const reservation = relaxed.reserve({
      serializedRequest: undefined,
      requestedMaxOutputTokens: 10,
      allowUnbounded: true,
    })
    expect(reservation.effectiveMaxOutputTokens).toBe(10)
    expect(relaxed.snapshot().reliability.hardLimitsReliable).toBe(false)
    expect(relaxed.snapshot().reliability.costHardLimitReliable).toBe(false)
  })

  it('请求前预留：完整序列化消息/系统/工具 Schema 计入输入上界，动态限制 maxOutputTokens', () => {
    const budget = new BudgetGuard(limits({ maxRequests: 3, maxInputTokens: 1000, maxOutputTokens: 100, maxTotalTokens: 1100 }))
    const body = JSON.stringify({
      system: 'system prompt',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    })
    const result = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 4096 })
    expect(result.effectiveMaxOutputTokens).toBe(100)
    expect(result.inputTokenUpperBound).toBeGreaterThanOrEqual(Buffer.byteLength(body, 'utf8'))
    expect(result.inputTokenUpperBound).toBeLessThanOrEqual(1000)
    expect(budget.snapshot().reserved.requests).toBe(1)
    expect(budget.snapshot().reserved.outputTokens).toBe(100)
    expect(budget.snapshot().pendingReservations).toHaveLength(1)
  })

  it('费用上限边界：等于上限允许完成，达到上限后下一次请求停止；价格未知不编造费用', () => {
    const price = {
      inputPerMillionTokens: 1,
      outputPerMillionTokens: 1,
      currency: 'CNY',
      cacheReadPerMillionTokens: 1,
      cacheWritePerMillionTokens: 1,
    }
    const budget = new BudgetGuard(limits({ maxCost: 0.01, price }))
    const body = JSON.stringify({ content: 'x'.repeat(100) })
    const bound = computeInputTokenUpperBound(body)
    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    // 预留费用将超过 0.01 时拒绝，并按剩余费用动态限制输出
    const reservation = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 10000 })
    const inputCost = reservation.inputTokenUpperBound * 0.000001
    const maxAffordable = Math.floor((0.01 - inputCost) / 0.000001)
    expect(reservation.effectiveMaxOutputTokens).toBeLessThanOrEqual(maxAffordable)
    expect(reservation.costUpperBound ?? 0).toBeLessThanOrEqual(0.01)
    expect(reservation.effectiveMaxOutputTokens).toBeGreaterThanOrEqual(1)
    const chargedInput = reservation.inputTokenUpperBound
    const chargedOutput = reservation.effectiveMaxOutputTokens
    // 实际 usage 恰好在限额内（模拟刚好到上限）
    const exactCost = ((chargedInput + chargedOutput) * 1) / 1_000_000
    expect(exactCost).toBeLessThanOrEqual(0.0100001)
    budget.settle(reservation.reservation.id, {
      usage: usage({ inputTokens: chargedInput, outputTokens: chargedOutput }),
    })
    // 到达/接近上限后不得再发起请求
    expect(() => budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 1 })).toThrow(
      BudgetExceededError,
    )

    const exactLimit = new BudgetGuard(limits({ maxCost: 0.002, price }))
    const r = exactLimit.reserve({ serializedRequest: body, requestedMaxOutputTokens: 100 })
    exactLimit.settle(r.reservation.id, {
      usage: usage({ inputTokens: 1000, outputTokens: 1000 }),
    })
    const snap = exactLimit.snapshot()
    expect(snap.cost.amount).toBeCloseTo(0.002, 8)
    expect(snap.exceeded).toBe(true)
    expect(() => exactLimit.reserve({ serializedRequest: body, requestedMaxOutputTokens: 1 })).toThrow(
      /费用|上限/,
    )

    const unknown = new BudgetGuard(limits({ maxCost: null, price: null }))
    const r2 = unknown.reserve({ serializedRequest: body, requestedMaxOutputTokens: 50 })
    unknown.settle(r2.reservation.id, { usage: usage({ inputTokens: 30, outputTokens: 5 }) })
    expect(unknown.snapshot().cost.known).toBe(false)
    expect(unknown.snapshot().cost.amount).toBeNull()
    expect(unknown.snapshot().cost.currency).toBeNull()
  })

  it('请求次数、输入/输出/总 Token 边界：等于上限后停止，预留计入占用', () => {
    const req = new BudgetGuard(limits({ maxRequests: 2 }))
    const body = '{"x":1}'
    const r1 = req.reserve({ serializedRequest: body, requestedMaxOutputTokens: 10 })
    const r2 = req.reserve({ serializedRequest: body, requestedMaxOutputTokens: 10 })
    // 两个 pending 已占满 requests=2
    expect(() => req.reserve({ serializedRequest: body, requestedMaxOutputTokens: 1 })).toThrow(
      BudgetExceededError,
    )
    req.settle(r1.reservation.id, { usage: usage({ inputTokens: 10, outputTokens: 1 }) })
    req.settle(r2.reservation.id, { usage: usage({ inputTokens: 10, outputTokens: 1 }) })
    expect(req.snapshot().requests).toBe(2)
    expect(req.snapshot().exceeded).toBe(true)

    const output = new BudgetGuard(limits({ maxOutputTokens: 100 }))
    const out1 = output.reserve({ serializedRequest: body, requestedMaxOutputTokens: 80 })
    expect(out1.effectiveMaxOutputTokens).toBe(80)
    output.settle(out1.reservation.id, { usage: usage({ outputTokens: 80 }) })
    const out2 = output.reserve({ serializedRequest: body, requestedMaxOutputTokens: 80 })
    expect(out2.effectiveMaxOutputTokens).toBe(20)
    // 预留已占满剩余输出预算
    expect(() => output.reserve({ serializedRequest: body, requestedMaxOutputTokens: 1 })).toThrow(
      /输出 Token|预算/,
    )

    const tot = new BudgetGuard(
      limits({ maxInputTokens: 1000, maxOutputTokens: 1000, maxTotalTokens: 500 }),
    )
    const bound = computeInputTokenUpperBound(body)
    if (!bound.ok) throw new Error('bound')
    const t1 = tot.reserve({ serializedRequest: body, requestedMaxOutputTokens: 300 })
    expect(t1.effectiveMaxOutputTokens).toBeLessThanOrEqual(500 - bound.bound)
    tot.settle(t1.reservation.id, {
      usage: usage({ inputTokens: bound.bound, outputTokens: t1.effectiveMaxOutputTokens }),
    })
    expect(tot.snapshot().exceeded).toBe(true)

    const inputSmall = new BudgetGuard(limits({ maxInputTokens: 50 }))
    expect(() =>
      inputSmall.reserve({ serializedRequest: body, requestedMaxOutputTokens: 10 }),
    ).toThrow(/输入 Token/)
  })

  it('usage 缺失/异常/失败时按预留上界保守记账，不按零成本继续', () => {
    const price = {
      inputPerMillionTokens: 1000,
      outputPerMillionTokens: 2000,
      currency: 'CNY',
      cacheReadPerMillionTokens: 500,
      cacheWritePerMillionTokens: 800,
    }
    for (const record of [
      usage({ providerUsagePresent: false }),
      usage({ inputTokens: null, outputTokens: null }),
      usage({ inputTokens: -5 }),
      usage({ usageAnomaly: true }),
    ]) {
      const budget = new BudgetGuard(limits({ price, maxCost: 1 }))
      const body = JSON.stringify({ content: 'hello world' })
      const r = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 50 })
      budget.settle(r.reservation.id, { usage: record })
      const snap = budget.snapshot()
      expect(snap.inputTokens).toBe(r.inputTokenUpperBound)
      expect(snap.outputTokens).toBe(50)
      expect(snap.usageUnavailableRequests).toBe(1)
      expect(snap.cost.amount).toBeCloseTo(r.costUpperBound ?? 0, 10)
      expect(snap.cost.amount).toBeGreaterThan(0)
      expect(snap.cost.known).toBe(false)
      expect(snap.cost.upperBound).toBe(true)
      expect(snap.cost.exact).toBe(false)
    }
    const failed = new BudgetGuard(limits({ price, maxCost: 1 }))
    const r = failed.reserve({ serializedRequest: '{"a":1}', requestedMaxOutputTokens: 20 })
    failed.settle(r.reservation.id, { failure: true, failureReason: 'provider_timeout' })
    expect(failed.snapshot().outputTokens).toBe(20)
    expect(failed.snapshot().cost.amount).toBeGreaterThan(0)
    expect(failed.snapshot().cost.known).toBe(false)
  })

  it('缓存输入/写入正确计费；未知缓存单价按安全上界并标注不完整', () => {
    const priced = new BudgetGuard(
      limits({
        price: {
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20,
          currency: 'CNY',
          cacheReadPerMillionTokens: 5,
          cacheWritePerMillionTokens: 12,
        },
      }),
    )
    const r = priced.reserve({ serializedRequest: '{"x":1}', requestedMaxOutputTokens: 100 })
    priced.settle(r.reservation.id, {
      usage: usage({
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 60,
        cacheWriteTokens: 40,
      }),
    })
    const snap = priced.snapshot()
    // noncached=100*10 + cacheRead60*5 + cacheWrite40*12 + output50*20 = 1000+300+480+1000=2780 /1e6
    expect(snap.cost.amount).toBeCloseTo(0.00278, 10)
    expect(snap.cost.known).toBe(true)
    expect(snap.cacheReadTokens).toBe(60)
    expect(snap.cacheWriteTokens).toBe(40)

    const unknownCachePrice = new BudgetGuard(
      limits({
        price: {
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 40,
          currency: 'CNY',
          cacheReadPerMillionTokens: null,
          cacheWritePerMillionTokens: null,
        },
      }),
    )
    const r2 = unknownCachePrice.reserve({
      serializedRequest: '{"x":1}',
      requestedMaxOutputTokens: 100,
    })
    unknownCachePrice.settle(r2.reservation.id, {
      usage: usage({
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
      }),
    })
    const conservative = unknownCachePrice.snapshot()
    // 未知缓存按已知最高单价 40/M 上界：noncached70*10 + 20*40 +10*40 +10*40 = 700+800+400+400=2300
    expect(conservative.cost.amount).toBeCloseTo(0.0023, 10)
    expect(conservative.cost.known).toBe(false)
    expect(conservative.cost.upperBound).toBe(true)
  })

  it('预留原子导出/恢复与未确认预留保守入账，不重复获得额度', () => {
    const budget = new BudgetGuard(limits({ maxRequests: 3, price: null }))
    const r = budget.reserve({ serializedRequest: '{"x":123}', requestedMaxOutputTokens: 50 })
    const exported = budget.exportState()
    expect(exported.pendingReservations).toHaveLength(1)
    expect(exported.requests).toBe(0)

    const restored = new BudgetGuard(limits({ maxRequests: 3, price: null }), exported)
    const reconciled = restored.reconcilePendingReservations()
    expect(reconciled.reconciled).toBe(1)
    const snap = restored.snapshot()
    expect(snap.requests).toBe(1)
    expect(snap.inputTokens).toBe(r.inputTokenUpperBound)
    expect(snap.outputTokens).toBe(50)
    expect(snap.thisRun.requests).toBe(0)
    expect(snap.thisRun.reconciledPendingRequests).toBe(1)
    expect(restored.exportState().pendingReservations).toHaveLength(0)
    expect(restored.reconcilePendingReservations().reconciled).toBe(0)
  })
})
