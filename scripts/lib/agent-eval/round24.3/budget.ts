/**
 * Round 24.3 真实评测硬预算（请求数 / Token / 费用）。
 * - 费用价格未知时 amount=null 且不编造金额；
 * - 每次请求开始前检查上限，超限抛出 BudgetExceededError 并停止后续请求。
 */
import type { PriceConfig } from './config'

export class BudgetExceededError extends Error {
  readonly reason: 'requests' | 'input_tokens' | 'output_tokens' | 'total_tokens' | 'cost'
  constructor(reason: BudgetExceededError['reason'], message: string) {
    super(message)
    this.reason = reason
  }
}

export interface BudgetLimits {
  maxRequests: number
  maxInputTokens: number
  maxOutputTokens: number
  maxCost: number | null
  price: PriceConfig | null
}

export interface UsageRecord {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  latencyMs: number
  providerUsagePresent: boolean
}

export interface BudgetSnapshot {
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cost: { known: boolean; amount: number | null; currency: string | null; note: string }
  limits: BudgetLimits
  exceeded: boolean
  exceededReason: string | null
  usageUnavailableRequests: number
}

export class BudgetGuard {
  private requests = 0
  private inputTokens = 0
  private outputTokens = 0
  private cacheReadTokens = 0
  private cacheWriteTokens = 0
  private usageUnavailableRequests = 0
  private exceededReason: string | null = null
  readonly limits: BudgetLimits
  readonly records: UsageRecord[] = []

  constructor(limits: BudgetLimits) {
    this.limits = limits
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens
  }

  /** 请求开始前硬检查；超限直接拒绝发起下一次请求。 */
  assertCanStartRequest(): void {
    if (this.exceededReason) {
      throw new BudgetExceededError('requests', `预算已停止：${this.exceededReason}`)
    }
    if (this.requests + 1 > this.limits.maxRequests) {
      const message = `请求次数将达到上限 ${this.limits.maxRequests}`
      this.exceededReason = message
      throw new BudgetExceededError('requests', message)
    }
    if (this.inputTokens > this.limits.maxInputTokens) {
      const message = `输入 Token 已超过上限 ${this.limits.maxInputTokens}`
      this.exceededReason = message
      throw new BudgetExceededError('input_tokens', message)
    }
    if (this.outputTokens > this.limits.maxOutputTokens) {
      const message = `输出 Token 已超过上限 ${this.limits.maxOutputTokens}`
      this.exceededReason = message
      throw new BudgetExceededError('output_tokens', message)
    }
    const currentCost = this.computeCost()
    if (this.limits.maxCost !== null) {
      if (!currentCost.known || currentCost.amount === null) {
        const message = '设置了费用上限但价格未知，拒绝继续（不编造费用）'
        this.exceededReason = message
        throw new BudgetExceededError('cost', message)
      }
      if (currentCost.amount > this.limits.maxCost) {
        const message = `费用已超过上限 ${this.limits.maxCost} ${currentCost.currency ?? ''}`.trim()
        this.exceededReason = message
        throw new BudgetExceededError('cost', message)
      }
    }
  }

  /** 计算本次请求可用的最大输出 Token（受剩余输出预算约束）。 */
  remainingOutputTokens(): number {
    return Math.max(0, this.limits.maxOutputTokens - this.outputTokens)
  }

  recordRequestStart(): void {
    this.assertCanStartRequest()
    this.requests += 1
  }

  recordUsage(record: UsageRecord): void {
    this.records.push(record)
    if (!record.providerUsagePresent || record.inputTokens === null || record.outputTokens === null) {
      this.usageUnavailableRequests += 1
      return
    }
    this.inputTokens += Math.max(0, record.inputTokens)
    this.outputTokens += Math.max(0, record.outputTokens)
    this.cacheReadTokens += Math.max(0, record.cacheReadTokens ?? 0)
    this.cacheWriteTokens += Math.max(0, record.cacheWriteTokens ?? 0)
    if (this.inputTokens > this.limits.maxInputTokens) {
      this.exceededReason = `输入 Token 超过上限 ${this.limits.maxInputTokens}`
    } else if (this.outputTokens > this.limits.maxOutputTokens) {
      this.exceededReason = `输出 Token 超过上限 ${this.limits.maxOutputTokens}`
    } else {
      const cost = this.computeCost()
      if (this.limits.maxCost !== null && cost.known && cost.amount !== null && cost.amount > this.limits.maxCost) {
        this.exceededReason = `费用超过上限 ${this.limits.maxCost} ${cost.currency ?? ''}`.trim()
      }
    }
  }

  private computeCost(): BudgetSnapshot['cost'] {
    const currency = this.limits.price?.currency ?? null
    if (!this.limits.price) {
      return {
        known: false,
        amount: null,
        currency: null,
        note: '未提供价格配置；不计算或声称费用',
      }
    }
    if (this.usageUnavailableRequests > 0) {
      return {
        known: false,
        amount: null,
        currency,
        note: '部分请求缺少 Provider 实际 usage，费用不完整',
      }
    }
    const price = this.limits.price
    const inputCost = (this.inputTokens / 1_000_000) * price.inputPerMillionTokens
    const outputCost = (this.outputTokens / 1_000_000) * price.outputPerMillionTokens
    // 缓存价格未知时不把缓存单独计价，而是按普通输入口径覆盖并在 note 说明。
    const cacheNote =
      price.cacheReadPerMillionTokens === null || price.cacheWritePerMillionTokens === null
        ? '缓存单价未知，缓存 Token 未单独计价（按普通输入口径估算，非精确账单）'
        : null
    const amount = Number((inputCost + outputCost).toFixed(8))
    return {
      known: true,
      amount,
      currency,
      note:
        cacheNote ??
        '按配置单价计算，仅为本轮实际 usage 的线性估算；最终费用以 Provider 账单为准',
    }
  }

  snapshot(): BudgetSnapshot {
    return {
      requests: this.requests,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      cost: this.computeCost(),
      limits: this.limits,
      exceeded: this.exceededReason !== null,
      exceededReason: this.exceededReason,
      usageUnavailableRequests: this.usageUnavailableRequests,
    }
  }
}
