/**
 * Round 24.2.3 严格预算保证范围测试：
 * - estimated / conservative / verified 计量等级区分；
 * - 未验证 Provider 不宣称可靠计费硬上界；
 * - 严格模式禁止 allowUnbounded 绕过、不得隐式降级；
 * - 更改 checkpoint 路径不影响预算（由 checkpoint/lock 测试覆盖）；
 * - 缓存读取/写入与输入 Token 不重复计费；
 * - 缺少价格/未知计费项明确提示；
 * - 请求次数/输出上限/累计预算保护仍然生效。
 */
import { describe, expect, it } from 'vitest'
import { BudgetExceededError, BudgetGuard, type BudgetLimits } from './budget'
import type { PriceConfig } from './config'
import {
  BudgetGuaranteeError,
  INPUT_BOUND_CONDITIONS,
  PROVIDER_MEASUREMENT_PROFILES,
  assessBudgetGuarantee,
  assertBudgetGuaranteeConfig,
  describeMissingPrices,
} from './measurement'

function limits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return {
    maxRequests: 20,
    maxInputTokens: 200_000,
    maxOutputTokens: 20_000,
    maxTotalTokens: 220_000,
    maxCost: null,
    price: null,
    strict: true,
    ...overrides,
  }
}

const BODY = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })

const FULL_PRICE: PriceConfig = {
  inputPerMillionTokens: 10,
  outputPerMillionTokens: 20,
  currency: 'CNY',
  cacheReadPerMillionTokens: 5,
  cacheWritePerMillionTokens: 8,
}

describe('Round 24.2.3 严格预算保证范围', () => {
  it('区分 estimated / conservative / verified：未验证 Provider 不宣称计费硬上界', () => {
    for (const provider of ['openai-compatible', 'anthropic-messages'] as const) {
      const profile = PROVIDER_MEASUREMENT_PROFILES[provider]
      expect(profile.verified).toBe(false)
      expect(profile.inputTokenSemantics).toBe('includes-cache-tokens')
      expect(profile.verificationBlockers.length).toBeGreaterThan(0)
      expect(profile.unknownBillingItems.length).toBeGreaterThan(0)
    }
    expect(INPUT_BOUND_CONDITIONS.length).toBeGreaterThanOrEqual(3)

    // conservative 本地硬限制 + local-upper-bound 费用上界：不声称 Provider 计费硬保证
    const guarded = new BudgetGuard(
      limits({ price: FULL_PRICE, maxCost: 5 }),
      null,
      { provider: 'openai-compatible', model: 'mock-model', costGuarantee: 'local-upper-bound' },
    )
    const snapshot = guarded.snapshot()
    expect(snapshot.reliability.localTokenHardLimits).toBe('conservative')
    expect(snapshot.reliability.costGuarantee).toBe('local-upper-bound')
    expect(snapshot.reliability.providerUsageVerified).toBe(false)
    expect(snapshot.reliability.costHardLimitReliable).toBe(false)
    expect(snapshot.reliability.missingPrices).toEqual([])
    expect(snapshot.reliability.unknownBillingItems.length).toBeGreaterThan(0)
    expect(snapshot.reliability.verificationBlockers.length).toBeGreaterThan(0)
    expect(snapshot.reliability.note).toContain('不是 Provider')
    expect(snapshot.reliability.measurement.claim).toContain('conservative')
    expect(snapshot.reliability.measurement.claim).toContain('local-upper-bound')

    // 声称 provider-verified 但实际未校准：评估结果不得伪造为 verified
    const claimed = new BudgetGuard(
      limits({ price: FULL_PRICE, maxCost: 5 }),
      null,
      { provider: 'anthropic-messages', model: 'mock-model', costGuarantee: 'provider-verified' },
    )
    expect(claimed.snapshot().reliability.providerUsageVerified).toBe(false)
    expect(claimed.snapshot().reliability.costGuarantee).toBe('none')
    expect(claimed.snapshot().reliability.costHardLimitReliable).toBe(false)

    // 未设置费用上限：costGuarantee = none
    const noCost = new BudgetGuard(limits(), null, { provider: 'openai-compatible', model: 'm' })
    expect(noCost.snapshot().reliability.costGuarantee).toBe('none')
    expect(noCost.snapshot().reliability.costHardLimitReliable).toBe(false)
  })

  it('严格模式禁止 allowUnbounded 绕过；非严格模式也不得隐式降级', () => {
    const strict = new BudgetGuard(limits())
    try {
      strict.reserve({
        serializedRequest: undefined,
        requestedMaxOutputTokens: 50,
        allowUnbounded: true,
      })
      throw new Error('应当拒绝')
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceededError)
      expect((error as BudgetExceededError).reason).toBe('unknown_input_bound')
      expect((error as Error).message).toContain('allowUnbounded')
    }
    expect(strict.snapshot().exceeded).toBe(true)

    // 非严格模式：未显式 allowUnbounded 时拒绝（不隐式降级）
    const relaxed = new BudgetGuard(limits({ strict: false }))
    expect(() =>
      relaxed.reserve({ serializedRequest: '', requestedMaxOutputTokens: 50 }),
    ).toThrowError(BudgetExceededError)
    const relaxed2 = new BudgetGuard(limits({ strict: false }))
    const reservation = relaxed2.reserve({
      serializedRequest: undefined,
      requestedMaxOutputTokens: 50,
      allowUnbounded: true,
    })
    expect(reservation.effectiveMaxOutputTokens).toBe(50)
    expect(relaxed2.snapshot().reliability.hardLimitsReliable).toBe(false)
    expect(relaxed2.snapshot().reliability.costHardLimitReliable).toBe(false)
  })

  it('缓存读取/写入与输入 Token 不重复计费；缓存与输入不一致时保守记账', () => {
    const guard = new BudgetGuard(
      limits({ price: FULL_PRICE, maxCost: 5 }),
      null,
      { provider: 'openai-compatible', model: 'mock-model', costGuarantee: 'local-upper-bound' },
    )
    const reservation = guard.reserve({ serializedRequest: BODY, requestedMaxOutputTokens: 50 })
    guard.settle(reservation.reservation.id, {
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        latencyMs: 1,
        providerUsagePresent: true,
      },
    })
    const snapshot = guard.snapshot()
    // nonCached = 100 - 40 - 10 = 50 → 50*10 + 40*5 + 10*8 + 20*20 = 1180 / 1e6
    expect(snapshot.cost.amount).toBeCloseTo(0.00118, 12)
    expect(snapshot.cost.exact).toBe(true)
    expect(snapshot.inputTokens).toBe(100)
    expect(snapshot.cacheReadTokens).toBe(40)
    expect(snapshot.cacheWriteTokens).toBe(10)

    // 缓存项之和超过 inputTokens：说明 Provider usage 口径不满足归一契约，
    // 不能安全拆分缓存/非缓存输入 → 按预留上界保守记账。
    const inconsistent = new BudgetGuard(
      limits({ price: FULL_PRICE, maxCost: 5 }),
      null,
      { provider: 'anthropic-messages', model: 'mock-model', costGuarantee: 'local-upper-bound' },
    )
    const second = inconsistent.reserve({ serializedRequest: BODY, requestedMaxOutputTokens: 50 })
    inconsistent.settle(second.reservation.id, {
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 80,
        cacheWriteTokens: 30,
        latencyMs: 1,
        providerUsagePresent: true,
      },
    })
    const conservative = inconsistent.snapshot()
    expect(conservative.usageUnavailableRequests).toBe(1)
    expect(conservative.inputTokens).toBe(second.reservation.inputTokenUpperBound)
    expect(conservative.outputTokens).toBe(50)
    expect(conservative.cost.known).toBe(false)
    expect(conservative.cost.upperBound).toBe(true)
    expect(conservative.cost.amount).toBeGreaterThan(0.00118)
  })

  it('缺少价格/未知计费项明确提示；严格模式拒绝不可确定上界的费用保证', () => {
    const noPrice = assessBudgetGuarantee({
      provider: 'openai-compatible',
      model: 'mock-model',
      price: null,
      maxCost: null,
      strict: true,
      costGuarantee: 'none',
    })
    expect(describeMissingPrices(null)).toEqual(['input', 'output', 'cacheRead', 'cacheWrite'])
    expect(noPrice.missingPrices).toEqual(['input', 'output', 'cacheRead', 'cacheWrite'])
    expect(noPrice.unknownBillingItems.length).toBeGreaterThan(0)
    expect(noPrice.costGuarantee).toBe('none')
    expect(noPrice.claim).toContain('none')
    expect(describeMissingPrices(FULL_PRICE)).toEqual([])
    expect(
      describeMissingPrices({ ...FULL_PRICE, cacheReadPerMillionTokens: null }),
    ).toEqual(['cacheRead'])

    const base = {
      provider: 'openai-compatible' as const,
      model: 'mock-model',
      price: FULL_PRICE,
      maxCost: 5,
      strict: true,
    }
    // 严格 + 费用上限 + 未声明保证等级 → 拒绝（不隐式降级）
    try {
      assertBudgetGuaranteeConfig({ ...base, costGuarantee: 'none' })
      throw new Error('应当拒绝')
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetGuaranteeError)
      expect((error as BudgetGuaranteeError).code).toBe('strict_cost_guarantee_required')
      expect((error as Error).message).toContain('不会静默降级')
    }
    // 声称 provider-verified 但 Provider 未校准 → 拒绝
    try {
      assertBudgetGuaranteeConfig({ ...base, costGuarantee: 'provider-verified' })
      throw new Error('应当拒绝')
    } catch (error) {
      expect((error as BudgetGuaranteeError).code).toBe('strict_cost_unverifiable')
      expect((error as Error).message).toContain('local-upper-bound')
    }
    // 显式 local-upper-bound 但缺少缓存单价（未知计费项）→ 拒绝并提示具体缺失项
    try {
      assertBudgetGuaranteeConfig({
        ...base,
        price: { ...FULL_PRICE, cacheReadPerMillionTokens: null },
        costGuarantee: 'local-upper-bound',
      })
      throw new Error('应当拒绝')
    } catch (error) {
      expect((error as BudgetGuaranteeError).code).toBe('strict_cost_unknown_billing')
      expect((error as Error).message).toContain('cacheRead')
      expect((error as Error).message).toContain('price-cache-read-per-mtok')
    }
    // 完整价格 + 显式声明 → 通过，并标注为本地保守上界
    const ok = assertBudgetGuaranteeConfig({ ...base, costGuarantee: 'local-upper-bound' })
    expect(ok.costGuarantee).toBe('local-upper-bound')
    expect(ok.providerUsageVerified).toBe(false)
    expect(ok.claim).toContain('以 Provider 账单为准')
    // 非严格模式：费用上限可用（不阻断），但等级仍非 verified
    const nonStrict = assertBudgetGuaranteeConfig({
      ...base,
      strict: false,
      costGuarantee: 'local-upper-bound',
      price: null,
    })
    expect(nonStrict.costGuarantee).toBe('local-upper-bound')
    expect(nonStrict.providerUsageVerified).toBe(false)
  })

  it('费用保证为 none 时仍保留请求次数、输出上限与累计预算保护', () => {
    const guard = new BudgetGuard(
      limits({ maxRequests: 2, maxOutputTokens: 100, maxTotalTokens: 1000, price: null }),
    )
    const first = guard.reserve({ serializedRequest: BODY, requestedMaxOutputTokens: 4096 })
    expect(first.effectiveMaxOutputTokens).toBeLessThanOrEqual(100)
    guard.settle(first.reservation.id, {
      usage: {
        inputTokens: 20,
        outputTokens: 60,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        latencyMs: 1,
        providerUsagePresent: true,
      },
    })
    const second = guard.reserve({ serializedRequest: BODY, requestedMaxOutputTokens: 4096 })
    expect(second.effectiveMaxOutputTokens).toBe(40)
    // 预留（输入上界 + 输出上限）落在剩余总 Token 预算内
    expect(second.inputTokenUpperBound + second.effectiveMaxOutputTokens).toBeLessThanOrEqual(
      1000 - 100,
    )
    guard.settle(second.reservation.id, {
      usage: {
        inputTokens: 10,
        outputTokens: 40,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        latencyMs: 1,
        providerUsagePresent: true,
      },
    })
    expect(guard.snapshot().requests).toBe(2)
    // 请求次数硬限制
    let threw: BudgetExceededError | null = null
    try {
      guard.reserve({ serializedRequest: BODY, requestedMaxOutputTokens: 10 })
    } catch (error) {
      threw = error as BudgetExceededError
    }
    expect(threw).toBeInstanceOf(BudgetExceededError)
    expect(threw?.reason).toBe('requests')
  })

  it('本地预算控制与 Provider 实际账单明确区分', () => {
    const guard = new BudgetGuard(
      limits({ price: FULL_PRICE, maxCost: 1 }),
      null,
      { provider: 'openai-compatible', model: 'mock-model', costGuarantee: 'local-upper-bound' },
    )
    const reservation = guard.reserve({ serializedRequest: BODY, requestedMaxOutputTokens: 20 })
    guard.settle(reservation.reservation.id, { failure: true, failureReason: 'timeout' })
    const snapshot = guard.snapshot()
    expect(snapshot.usageUnavailableRequests).toBe(1)
    expect(snapshot.cost.known).toBe(false)
    expect(snapshot.cost.exact).toBe(false)
    expect(snapshot.cost.upperBound).toBe(true)
    expect(snapshot.cost.note).toContain('保守')
    expect(snapshot.cost.amount).toBeGreaterThan(0)
    expect(snapshot.reliability.costHardLimitReliable).toBe(false)
    expect(snapshot.reliability.note).toContain('以服务商为准')
  })
})
