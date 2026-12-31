/**
 * Round 24.3 真实评测硬预算（请求数 / 输入 Token / 输出 Token / 总 Token / 费用）。
 *
 * 关键语义：
 * - 请求发送前必须按「完整序列化请求体（system + messages + tools + 协议字段）」
 *   的 UTF-8 字节上界做预留（reservation），不再把 chars/4 估算当作可靠硬上界；
 * - 预留时根据剩余输出/总 Token/费用动态收紧 maxOutputTokens；
 * - 预留额度需在发送前由调用方原子写入 checkpoint；崩溃/中断后未确认预留按完整上界保守记账；
 * - Provider 未返回 usage、usage 异常、超时、响应中断时按预留上界保守记账，绝不按 0 成本继续；
 * - 价格未知且设置费用上限直接拒绝；未设置价格时不编造费用；
 * - 严格预算模式下，无法获得可靠输入上界或无法安全计费的请求直接拒绝，allowUnbounded 不得绕过；
 * - 计量等级区分 estimated / conservative / verified：本地强制的是 conservative 上界，
 *   未经验证的 Provider 不宣称具有可靠计费硬上界；
 * - 缓存读取/写入与输入 Token 不得重复计费：Provider usage 归一为“总输入含缓存”，
 *   结算按 nonCached = inputTokens - cacheRead - cacheWrite；不满足该不变量时按异常保守记账；
 * - 本地预算保护不等于 Provider 侧实际账单；Provider 侧以实际扣费/账单为准。
 */
import type { PriceConfig, ProviderKind } from './config'
import {
  assessBudgetGuarantee,
  type BudgetGuaranteeAssessment,
  type CostGuaranteeMode,
  type MeasurementLevel,
} from './measurement'

export type BudgetReason =
  | 'requests'
  | 'input_tokens'
  | 'output_tokens'
  | 'total_tokens'
  | 'cost'
  | 'unknown_input_bound'
  | 'invalid_config'
  | 'invalid_request'

export class BudgetExceededError extends Error {
  readonly reason: BudgetReason
  constructor(reason: BudgetReason, message: string) {
    super(message)
    this.name = 'BudgetExceededError'
    this.reason = reason
  }
}

export interface BudgetLimits {
  maxRequests: number
  maxInputTokens: number
  maxOutputTokens: number
  maxTotalTokens: number
  maxCost: number | null
  price: PriceConfig | null
  /** 严格预算模式（默认 true）：无法建立可靠输入上界/无法安全计费时拒绝请求。 */
  strict?: boolean
}

export interface UsageRecord {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  latencyMs: number
  providerUsagePresent: boolean
  /** Provider usage 字段存在但格式/数值异常。 */
  usageAnomaly?: boolean
  /** 本记录的记账来源：Provider 实际 usage / 预留上界保守记账 / 恢复时未确认预留。 */
  accounting?: 'provider_usage' | 'conservative_reservation' | 'reconciled_pending'
  note?: string
}

export interface RequestReservation {
  id: string
  taskKey: string | null
  requestIndex: number
  createdAt: string
  method: 'utf8-bytes-json-body-v1'
  inputTokenUpperBound: number
  maxOutputTokens: number
  costUpperBound: number | null
  currency: string | null
}

export interface ReserveInput {
  /** 完整 HTTP 请求体字符串（含 system、messages、tools schema 与协议字段）。 */
  serializedRequest: unknown
  /** 调用方期望的单请求输出上限；会被剩余预算动态收紧。 */
  requestedMaxOutputTokens: number
  taskKey?: string | null
  requestIndex?: number
  /** 仅用于测试/诊断：无法序列化时显式关闭严格拒绝（不推荐）。 */
  allowUnbounded?: boolean
}

export interface ReservationResult {
  reservation: RequestReservation
  effectiveMaxOutputTokens: number
  inputTokenUpperBound: number
  costUpperBound: number | null
  method: RequestReservation['method']
}

export interface CostSnapshot {
  known: boolean
  amount: number | null
  currency: string | null
  /** 是否所有请求都拿到了可信 Provider usage。 */
  exact: boolean
  /** 保守上界（存在缺失/异常 usage 或缓存单价未知时，金额为保守上界）。 */
  upperBound: boolean
  note: string
}

export interface UsageTotals {
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  usageUnavailableRequests: number
  cost: CostSnapshot
}

export interface BudgetSnapshot extends UsageTotals {
  limits: BudgetLimits
  reserved: {
    requests: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    costUpperBound: number | null
  }
  pendingReservations: RequestReservation[]
  exceeded: boolean
  exceededReason: string | null
  stoppedReason: BudgetReason | null
  /** 整个 run 累计（包含之前进程/恢复的消耗）。 */
  cumulative: UsageTotals
  /** 本次进程执行产生的消耗。 */
  thisRun: UsageTotals & { reconciledPendingRequests: number; conservativeRequests: number }
  reliability: {
    strictBudget: boolean
    hardLimitsReliable: boolean
    costHardLimitReliable: boolean
    inputBoundMethod: 'utf8-bytes-json-body-v1'
    /** 本地请求/Token 硬限制的计量等级（当前恒为 conservative）。 */
    localTokenHardLimits: MeasurementLevel
    costGuarantee: CostGuaranteeMode
    providerUsageVerified: boolean
    missingPrices: string[]
    unknownBillingItems: string[]
    verificationBlockers: string[]
    measurement: BudgetGuaranteeAssessment
    note: string
  }
}

export interface PersistedBudgetState {
  version: 1
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  usageUnavailableRequests: number
  costAmount: number | null
  costIncomplete: boolean
  costCurrency: string | null
  exceededReason: string | null
  stoppedReason: BudgetReason | null
  pendingReservations: RequestReservation[]
}

const PROTOCOL_OVERHEAD_TOKENS = 256

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isFinitePositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

export function validatePriceConfig(price: PriceConfig | null): void {
  if (price === null) return
  if (typeof price !== 'object') {
    throw new BudgetExceededError('invalid_config', '价格配置必须是对象或 null')
  }
  for (const [key, value] of [
    ['inputPerMillionTokens', price.inputPerMillionTokens],
    ['outputPerMillionTokens', price.outputPerMillionTokens],
  ] as const) {
    if (!isFiniteNonNegative(value) || value < 0) {
      throw new BudgetExceededError('invalid_config', `价格字段 ${key} 必须是非负有限数字`)
    }
  }
  for (const [key, value] of [
    ['cacheReadPerMillionTokens', price.cacheReadPerMillionTokens],
    ['cacheWritePerMillionTokens', price.cacheWritePerMillionTokens],
  ] as const) {
    if (value !== null && !isFiniteNonNegative(value)) {
      throw new BudgetExceededError('invalid_config', `价格字段 ${key} 必须是非负有限数字或 null`)
    }
  }
  if (typeof price.currency !== 'string' || price.currency.trim().length === 0) {
    throw new BudgetExceededError('invalid_config', '价格货币单位不能为空')
  }
}

export function validateBudgetLimits(limits: BudgetLimits): void {
  for (const [key, value] of [
    ['maxRequests', limits.maxRequests],
    ['maxInputTokens', limits.maxInputTokens],
    ['maxOutputTokens', limits.maxOutputTokens],
    ['maxTotalTokens', limits.maxTotalTokens],
  ] as const) {
    if (!isFinitePositiveInt(value)) {
      throw new BudgetExceededError('invalid_config', `${key} 必须是正整数，收到：${String(value)}`)
    }
  }
  if (limits.maxCost !== null && (!isFiniteNonNegative(limits.maxCost) || !Number.isFinite(limits.maxCost))) {
    throw new BudgetExceededError('invalid_config', 'maxCost 必须是非负有限数字或 null')
  }
  validatePriceConfig(limits.price)
  if (limits.maxCost !== null && limits.price === null) {
    throw new BudgetExceededError(
      'invalid_config',
      '设置了费用上限但价格未知：禁止执行（不编造价格/费用）',
    )
  }
  if (limits.maxTotalTokens > limits.maxInputTokens + limits.maxOutputTokens) {
    // 允许（更宽松的总上限仍受输入/输出上限约束），不视为配置错误。
  }
}

/**
 * 可靠输入 Token 上界：完整请求体的 UTF-8 字节数 + 固定协议开销。
 * 说明：对纯文本 JSON 请求体，BPE/字节级 tokenizer 的 token 数不会超过 UTF-8 字节数；
 * 这里额外加上协议/特殊标记开销。不会使用 chars/4 作为硬上界。
 */
export function computeInputTokenUpperBound(serializedRequest: unknown): {
  ok: true
  bound: number
  utf8Bytes: number
  overheadTokens: number
  method: RequestReservation['method']
} | { ok: false; reason: string } {
  if (typeof serializedRequest !== 'string' || serializedRequest.length === 0) {
    return { ok: false, reason: '请求未能序列化为非空字符串，无法建立可靠输入上界' }
  }
  if (serializedRequest.length > 50_000_000) {
    return { ok: false, reason: '请求体过大，无法安全建立上界' }
  }
  const utf8Bytes = Buffer.byteLength(serializedRequest, 'utf8')
  if (!Number.isSafeInteger(utf8Bytes) || utf8Bytes <= 0) {
    return { ok: false, reason: '请求体字节长度无效' }
  }
  return {
    ok: true,
    bound: utf8Bytes + PROTOCOL_OVERHEAD_TOKENS,
    utf8Bytes,
    overheadTokens: PROTOCOL_OVERHEAD_TOKENS,
    method: 'utf8-bytes-json-body-v1',
  }
}

function cloneReservation(reservation: RequestReservation): RequestReservation {
  return { ...reservation }
}

function emptyTotals(currency: string | null): UsageTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usageUnavailableRequests: 0,
    cost: {
      known: false,
      amount: null,
      currency,
      exact: false,
      upperBound: false,
      note: '尚无请求消耗',
    },
  }
}

export interface BudgetGuardOptions {
  provider?: ProviderKind
  model?: string
  /** 费用保证等级（显式声明；默认严格模式不声明费用保证，非严格模式为本地保守上界）。 */
  costGuarantee?: CostGuaranteeMode
}

export class BudgetGuard {
  private requests = 0
  private inputTokens = 0
  private outputTokens = 0
  private cacheReadTokens = 0
  private cacheWriteTokens = 0
  private usageUnavailableRequests = 0
  private exceededReason: string | null = null
  private stoppedReason: BudgetReason | null = null
  private costAmount: number | null
  private costIncomplete = false
  private pending: RequestReservation[] = []
  private reservationCounter = 0

  private thisRunRequests = 0
  private thisRunInputTokens = 0
  private thisRunOutputTokens = 0
  private thisRunCacheReadTokens = 0
  private thisRunCacheWriteTokens = 0
  private thisRunUsageUnavailableRequests = 0
  private thisRunReconciledPending = 0
  private thisRunConservativeRequests = 0
  private thisRunCostAmount: number | null
  private thisRunCostIncomplete = false

  private hardLimitsReliable = true
  private inputBoundMethod: RequestReservation['method'] = 'utf8-bytes-json-body-v1'

  readonly limits: BudgetLimits
  readonly records: UsageRecord[] = []

  private readonly providerKind: ProviderKind
  private readonly modelName: string
  private readonly costGuaranteeMode: CostGuaranteeMode

  constructor(
    limits: BudgetLimits,
    initialState?: PersistedBudgetState | null,
    options: BudgetGuardOptions = {},
  ) {
    this.limits = { ...limits }
    this.providerKind = options.provider ?? 'openai-compatible'
    this.modelName = options.model ?? ''
    this.costGuaranteeMode =
      options.costGuarantee ?? (this.limits.strict === false ? 'local-upper-bound' : 'none')
    validateBudgetLimits(this.limits)
    const currency = this.limits.price?.currency ?? null
    this.costAmount = this.limits.price === null ? null : 0
    this.thisRunCostAmount = this.limits.price === null ? null : 0
    if (initialState) {
      this.loadState(initialState)
    }
    this.currencyFallback = currency
  }

  private currencyFallback: string | null

  private loadState(state: PersistedBudgetState): void {
    if (!state || state.version !== 1) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预算状态版本无效或缺失')
    }
    const requiredInts = [
      'requests',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'usageUnavailableRequests',
    ] as const
    for (const key of requiredInts) {
      const value = state[key] as unknown
      if (!isFiniteNonNegative(value) || !Number.isInteger(value)) {
        throw new BudgetExceededError('invalid_config', `checkpoint 预算字段 ${key} 非法：${String(value)}`)
      }
    }
    if (!Array.isArray(state.pendingReservations)) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 缺少未确认预留列表')
    }
    if (typeof state.costIncomplete !== 'boolean') {
      throw new BudgetExceededError('invalid_config', 'checkpoint 缺少费用完整性标记')
    }
    if (state.exceededReason !== null && typeof state.exceededReason !== 'string') {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预算停止原因非法')
    }
    const currency = this.limits.price?.currency ?? null
    if (this.limits.price !== null) {
      if (!isFiniteNonNegative(state.costAmount)) {
        throw new BudgetExceededError('invalid_config', 'checkpoint 缺少有效的累计费用')
      }
      if (state.costCurrency !== null && state.costCurrency !== currency) {
        throw new BudgetExceededError('invalid_config', 'checkpoint 货币单位与当前配置不一致')
      }
      this.costAmount = state.costAmount
    } else {
      if (state.costAmount !== null) {
        throw new BudgetExceededError('invalid_config', '当前未配置价格但 checkpoint 含费用金额')
      }
      this.costAmount = null
    }
    this.requests = state.requests
    this.inputTokens = state.inputTokens
    this.outputTokens = state.outputTokens
    this.cacheReadTokens = state.cacheReadTokens
    this.cacheWriteTokens = state.cacheWriteTokens
    this.usageUnavailableRequests = state.usageUnavailableRequests
    this.costIncomplete = state.costIncomplete
    this.exceededReason = state.exceededReason
    this.stoppedReason = state.stoppedReason ?? null
    this.pending = state.pendingReservations.map((item) => {
      this.validateReservation(item)
      return cloneReservation(item)
    })
  }

  private validateReservation(item: RequestReservation): void {
    if (!item || typeof item !== 'object') {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预留记录非法')
    }
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预留缺少 id')
    }
    if (!isFinitePositiveInt(item.inputTokenUpperBound) || !isFinitePositiveInt(item.maxOutputTokens)) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预留 Token 数量非法')
    }
    if (item.method !== 'utf8-bytes-json-body-v1') {
      throw new BudgetExceededError('invalid_config', `不支持的预留上界方法：${String(item.method)}`)
    }
    if (
      item.costUpperBound !== null &&
      (!isFiniteNonNegative(item.costUpperBound) || !Number.isFinite(item.costUpperBound))
    ) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预留费用上界非法')
    }
    if (this.limits.price !== null && item.costUpperBound === null) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预留缺少费用上界')
    }
    if (this.limits.price === null && item.costUpperBound !== null) {
      throw new BudgetExceededError('invalid_config', 'checkpoint 预留包含未知价格费用上界')
    }
  }

  get strictBudget(): boolean {
    return this.limits.strict !== false
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens
  }

  private pendingRequests(): number {
    return this.pending.length
  }

  private pendingInputTokens(): number {
    return this.pending.reduce((sum, item) => sum + item.inputTokenUpperBound, 0)
  }

  private pendingOutputTokens(): number {
    return this.pending.reduce((sum, item) => sum + item.maxOutputTokens, 0)
  }

  private pendingTotalTokens(): number {
    return this.pendingInputTokens() + this.pendingOutputTokens()
  }

  private pendingCost(): number {
    return this.pending.reduce((sum, item) => sum + (item.costUpperBound ?? 0), 0)
  }

  private worstInputUnitPrice(price: PriceConfig): number {
    const cacheFallback = Math.max(price.inputPerMillionTokens, price.outputPerMillionTokens)
    return (
      Math.max(
        price.inputPerMillionTokens,
        price.cacheReadPerMillionTokens ?? price.inputPerMillionTokens,
        price.cacheWritePerMillionTokens ?? cacheFallback,
      ) / 1_000_000
    )
  }

  private actualCostFor(
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens: number,
    cacheWriteTokens: number,
  ): { amount: number; incomplete: boolean; note: string } {
    const price = this.limits.price!
    const cacheUnknownFallback = Math.max(price.inputPerMillionTokens, price.outputPerMillionTokens)
    const readUnit =
      (price.cacheReadPerMillionTokens ?? cacheUnknownFallback) / 1_000_000
    const writeUnit =
      (price.cacheWritePerMillionTokens ?? cacheUnknownFallback) / 1_000_000
    const nonCachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens)
    const amount =
      nonCachedInput * (price.inputPerMillionTokens / 1_000_000) +
      cacheReadTokens * readUnit +
      cacheWriteTokens * writeUnit +
      outputTokens * (price.outputPerMillionTokens / 1_000_000)
    const cachePricingUnknown =
      (cacheReadTokens > 0 && price.cacheReadPerMillionTokens === null) ||
      (cacheWriteTokens > 0 && price.cacheWritePerMillionTokens === null)
    return {
      amount,
      incomplete: cachePricingUnknown,
      note: cachePricingUnknown
        ? '缓存单价未配置：缓存 Token 按已知最高单价保守上界计费，非精确账单'
        : '按配置单价与 Provider usage 线性估算；最终以 Provider 账单为准',
    }
  }

  private costSnapshotFrom(
    amount: number | null,
    incomplete: boolean,
    usageUnavailable: number,
  ): CostSnapshot {
    const price = this.limits.price
    const currency = price?.currency ?? null
    if (!price) {
      return {
        known: false,
        amount: null,
        currency: null,
        exact: false,
        upperBound: false,
        note: '未提供价格配置：不计算、不编造、不声称费用',
      }
    }
    const exact = !incomplete && usageUnavailable === 0
    return {
      known: exact,
      amount: amount === null ? null : amount,
      currency,
      exact,
      upperBound: !exact,
      note: exact
        ? '按 Provider 实际 usage 与配置单价线性估算；最终费用以 Provider 账单为准'
        : incomplete
          ? '部分缓存单价未知或 usage 缺失：金额为保守上界（可能高于实际账单），非精确费用'
          : '存在未返回 usage / 异常 / 超时请求：金额按预留上界保守记账，避免零成本继续',
    }
  }

  private totals(
    requests: number,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens: number,
    cacheWriteTokens: number,
    usageUnavailable: number,
    costAmount: number | null,
    costIncomplete: boolean,
  ): UsageTotals {
    return {
      requests,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      usageUnavailableRequests: usageUnavailable,
      cost: this.costSnapshotFrom(costAmount, costIncomplete, usageUnavailable),
    }
  }

  private setExceeded(reason: BudgetReason, message: string): void {
    if (this.exceededReason === null) {
      this.exceededReason = message
      this.stoppedReason = reason
    }
  }

  private checkReachedLimits(): void {
    if (this.exceededReason !== null) return
    const price = this.limits.price
    const committedRequests = this.requests
    const committedInput = this.inputTokens
    const committedOutput = this.outputTokens
    const committedTotal = committedInput + committedOutput
    const committedCost = this.costAmount
    if (committedRequests >= this.limits.maxRequests) {
      this.setExceeded('requests', `请求次数已达到上限 ${this.limits.maxRequests}`)
      return
    }
    if (committedInput >= this.limits.maxInputTokens) {
      this.setExceeded('input_tokens', `输入 Token 已达到上限 ${this.limits.maxInputTokens}`)
      return
    }
    if (committedOutput >= this.limits.maxOutputTokens) {
      this.setExceeded('output_tokens', `输出 Token 已达到上限 ${this.limits.maxOutputTokens}`)
      return
    }
    if (committedTotal >= this.limits.maxTotalTokens) {
      this.setExceeded('total_tokens', `总 Token 已达到上限 ${this.limits.maxTotalTokens}`)
      return
    }
    if (
      price !== null &&
      this.limits.maxCost !== null &&
      committedCost !== null &&
      committedCost >= this.limits.maxCost
    ) {
      this.setExceeded('cost', `费用已达到上限 ${this.limits.maxCost} ${price.currency}`.trim())
    }
  }

  /** 请求开始前硬检查；超限直接拒绝发起下一次请求。 */
  assertCanStartRequest(): void {
    if (this.exceededReason) {
      throw new BudgetExceededError(
        this.stoppedReason ?? 'requests',
        `预算已停止：${this.exceededReason}`,
      )
    }
    if (this.requests + this.pendingRequests() + 1 > this.limits.maxRequests) {
      const message = `请求次数将达到上限 ${this.limits.maxRequests}`
      this.setExceeded('requests', message)
      throw new BudgetExceededError('requests', message)
    }
    if (this.inputTokens + this.pendingInputTokens() > this.limits.maxInputTokens) {
      const message = `输入 Token 已超过上限 ${this.limits.maxInputTokens}`
      this.setExceeded('input_tokens', message)
      throw new BudgetExceededError('input_tokens', message)
    }
    if (this.outputTokens + this.pendingOutputTokens() >= this.limits.maxOutputTokens) {
      const message = `输出 Token 已达到上限 ${this.limits.maxOutputTokens}`
      this.setExceeded('output_tokens', message)
      throw new BudgetExceededError('output_tokens', message)
    }
    if (this.totalTokens + this.pendingTotalTokens() >= this.limits.maxTotalTokens) {
      const message = `总 Token 已达到上限 ${this.limits.maxTotalTokens}`
      this.setExceeded('total_tokens', message)
      throw new BudgetExceededError('total_tokens', message)
    }
    if (this.limits.maxCost !== null) {
      if (this.limits.price === null) {
        const message = '设置了费用上限但价格未知，拒绝继续（不编造费用）'
        this.setExceeded('cost', message)
        throw new BudgetExceededError('cost', message)
      }
      const currentCost = this.costAmount ?? 0
      if (currentCost + this.pendingCost() >= this.limits.maxCost) {
        const message = `费用已达到上限 ${this.limits.maxCost} ${this.limits.price.currency}`.trim()
        this.setExceeded('cost', message)
        throw new BudgetExceededError('cost', message)
      }
    }
  }

  /** 计算本次请求可用的最大输出 Token（受剩余输出/总/费用预算约束）。 */
  remainingOutputTokens(): number {
    const remainingOutput = this.limits.maxOutputTokens - this.outputTokens - this.pendingOutputTokens()
    const remainingTotal =
      this.limits.maxTotalTokens - this.totalTokens - this.pendingTotalTokens()
    return Math.max(0, Math.min(remainingOutput, remainingTotal))
  }

  remainingCost(): number | null {
    if (this.limits.maxCost === null) return null
    return Math.max(0, this.limits.maxCost - (this.costAmount ?? 0) - this.pendingCost())
  }

  /**
   * 请求发送前预留预算：计算可靠输入上界、动态收紧 maxOutputTokens，
   * 并原子登记一条 pending reservation（调用方须在发送前将其持久化）。
   */
  reserve(input: ReserveInput): ReservationResult {
    this.assertCanStartRequest()
    if (!isFinitePositiveInt(input.requestedMaxOutputTokens)) {
      throw new BudgetExceededError(
        'invalid_request',
        `requestedMaxOutputTokens 必须是正整数，收到：${String(input.requestedMaxOutputTokens)}`,
      )
    }
    const bound = computeInputTokenUpperBound(input.serializedRequest)
    if (!bound.ok) {
      if (this.strictBudget) {
        // 严格模式绝不接受 allowUnbounded 绕过：无法建立可靠输入上界即拒绝。
        this.setExceeded('unknown_input_bound', bound.reason)
        throw new BudgetExceededError(
          'unknown_input_bound',
          `严格预算拒绝：${bound.reason}（strict 模式下 allowUnbounded 无效）`,
        )
      }
      if (input.allowUnbounded !== true) {
        // 非严格模式也不得隐式降级：必须显式声明 allowUnbounded。
        this.setExceeded('unknown_input_bound', bound.reason)
        throw new BudgetExceededError(
          'unknown_input_bound',
          `无法建立可靠输入上界：${bound.reason}（非严格模式也需显式 allowUnbounded 才能按最小协议开销继续）`,
        )
      }
      this.hardLimitsReliable = false
      if (this.limits.maxCost !== null) {
        this.setExceeded('cost', '无法建立可靠输入上界，不能声称费用硬限制成立')
        throw new BudgetExceededError('cost', '无法建立可靠输入上界，拒绝执行费用受限请求')
      }
      // 显式 allowUnbounded 的非严格模式：按最小协议开销继续，报告中不得声称硬限制成立。
    }
    const inputUpper =
      bound.ok ? bound.bound : PROTOCOL_OVERHEAD_TOKENS
    const inputBound = bound.ok ? bound : null

    const committedRequests = this.requests + this.pendingRequests()
    if (committedRequests + 1 > this.limits.maxRequests) {
      const message = `请求次数将达到上限 ${this.limits.maxRequests}`
      this.setExceeded('requests', message)
      throw new BudgetExceededError('requests', message)
    }
    const reservedInput = this.inputTokens + this.pendingInputTokens()
    const remainingInput = this.limits.maxInputTokens - reservedInput
    if (inputUpper > remainingInput) {
      const message = `输入 Token 预留上界 ${inputUpper} 超过剩余预算 ${Math.max(0, remainingInput)}（上限 ${this.limits.maxInputTokens}）`
      this.setExceeded('input_tokens', message)
      throw new BudgetExceededError('input_tokens', message)
    }
    const reservedOutput = this.outputTokens + this.pendingOutputTokens()
    const remainingOutput = this.limits.maxOutputTokens - reservedOutput
    if (remainingOutput < 1) {
      const message = `输出 Token 剩余预算不足（上限 ${this.limits.maxOutputTokens}）`
      this.setExceeded('output_tokens', message)
      throw new BudgetExceededError('output_tokens', message)
    }
    const reservedTotal = this.totalTokens + this.pendingTotalTokens()
    const remainingTotal = this.limits.maxTotalTokens - reservedTotal
    if (inputUpper + 1 > remainingTotal) {
      const message = `总 Token 剩余预算不足以容纳输入上界 ${inputUpper} 与至少 1 个输出 Token（上限 ${this.limits.maxTotalTokens}）`
      this.setExceeded('total_tokens', message)
      throw new BudgetExceededError('total_tokens', message)
    }

    let effectiveMaxOutput = Math.min(input.requestedMaxOutputTokens, remainingOutput, remainingTotal - inputUpper)
    let costUpperBound: number | null = null
    if (this.limits.price !== null) {
      const price = this.limits.price
      const worstInputUnit = this.worstInputUnitPrice(price)
      const inputCost = inputUpper * worstInputUnit
      const remainingCostBudget =
        this.limits.maxCost === null
          ? null
          : this.limits.maxCost - (this.costAmount ?? 0) - this.pendingCost()
      if (remainingCostBudget !== null) {
        if (inputCost > remainingCostBudget) {
          const message = `费用上界：输入预留成本 ${inputCost} 超过剩余费用预算 ${Math.max(0, remainingCostBudget)}`
          this.setExceeded('cost', message)
          throw new BudgetExceededError('cost', message)
        }
        const outputUnit = price.outputPerMillionTokens / 1_000_000
        const affordableOutput =
          outputUnit > 0
            ? Math.floor((remainingCostBudget - inputCost) / outputUnit)
            : remainingOutput
        if (affordableOutput < 1) {
          const message = `费用剩余预算不足以支付至少 1 个输出 Token（上限 ${this.limits.maxCost} ${price.currency}）`
          this.setExceeded('cost', message)
          throw new BudgetExceededError('cost', message)
        }
        effectiveMaxOutput = Math.min(effectiveMaxOutput, affordableOutput)
      }
      costUpperBound =
        inputUpper * worstInputUnit +
        effectiveMaxOutput * (price.outputPerMillionTokens / 1_000_000)
    }
    if (!Number.isInteger(effectiveMaxOutput) || effectiveMaxOutput < 1) {
      const message = '剩余预算不足以发起至少 1 个输出 Token 的请求'
      this.setExceeded('output_tokens', message)
      throw new BudgetExceededError('output_tokens', message)
    }

    this.reservationCounter += 1
    const reservation: RequestReservation = {
      id: `res-${Date.now().toString(36)}-${process.pid}-${this.reservationCounter}`,
      taskKey: input.taskKey ?? null,
      requestIndex: input.requestIndex ?? this.requests + this.pendingRequests(),
      createdAt: new Date().toISOString(),
      method: bound.ok ? bound.method : 'utf8-bytes-json-body-v1',
      inputTokenUpperBound: inputUpper,
      maxOutputTokens: effectiveMaxOutput,
      costUpperBound,
      currency: this.limits.price?.currency ?? null,
    }
    this.validateReservation(reservation)
    this.pending.push(reservation)
    if (!inputBound) this.inputBoundMethod = 'utf8-bytes-json-body-v1'
    return {
      reservation: cloneReservation(reservation),
      effectiveMaxOutputTokens: effectiveMaxOutput,
      inputTokenUpperBound: inputUpper,
      costUpperBound,
      method: reservation.method,
    }
  }

  private applyConservativeCharge(
    reservation: RequestReservation,
    source: 'conservative_reservation' | 'reconciled_pending',
    note: string,
  ): UsageRecord {
    const record: UsageRecord = {
      inputTokens: reservation.inputTokenUpperBound,
      outputTokens: reservation.maxOutputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      latencyMs: 0,
      providerUsagePresent: false,
      usageAnomaly: false,
      accounting: source,
      note,
    }
    this.commitCounters({
      inputTokens: reservation.inputTokenUpperBound,
      outputTokens: reservation.maxOutputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costDelta: reservation.costUpperBound,
      incomplete: true,
      usageUnavailable: 1,
      source,
    })
    this.records.push(record)
    return record
  }

  private commitCounters(input: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    costDelta: number | null
    incomplete: boolean
    usageUnavailable: number
    source: 'provider_usage' | 'conservative_reservation' | 'reconciled_pending'
  }): void {
    this.inputTokens += input.inputTokens
    this.outputTokens += input.outputTokens
    this.cacheReadTokens += input.cacheReadTokens
    this.cacheWriteTokens += input.cacheWriteTokens
    this.usageUnavailableRequests += input.usageUnavailable
    if (input.costDelta !== null) {
      this.costAmount = (this.costAmount ?? 0) + input.costDelta
    }
    if (input.incomplete) this.costIncomplete = true

    if (input.source !== 'reconciled_pending') {
      this.thisRunInputTokens += input.inputTokens
      this.thisRunOutputTokens += input.outputTokens
      this.thisRunCacheReadTokens += input.cacheReadTokens
      this.thisRunCacheWriteTokens += input.cacheWriteTokens
      this.thisRunUsageUnavailableRequests += input.usageUnavailable
      if (input.costDelta !== null) {
        this.thisRunCostAmount = (this.thisRunCostAmount ?? 0) + input.costDelta
      }
      if (input.incomplete) this.thisRunCostIncomplete = true
      if (input.source === 'conservative_reservation') this.thisRunConservativeRequests += 1
    } else {
      this.thisRunReconciledPending += 1
      this.thisRunCostIncomplete = true
    }
  }

  private settleWithUsage(
    reservation: RequestReservation,
    record: UsageRecord,
  ): UsageRecord[] {
    const usageValid =
      record.providerUsagePresent === true &&
      record.usageAnomaly !== true &&
      record.inputTokens !== null &&
      record.outputTokens !== null &&
      isFiniteNonNegative(record.inputTokens) &&
      isFiniteNonNegative(record.outputTokens) &&
      (record.cacheReadTokens === null || isFiniteNonNegative(record.cacheReadTokens)) &&
      (record.cacheWriteTokens === null || isFiniteNonNegative(record.cacheWriteTokens))
    if (!usageValid) {
      const conservative = this.applyConservativeCharge(
        reservation,
        'conservative_reservation',
        record.providerUsagePresent
          ? 'Provider usage 异常/不完整，按预留上界保守记账'
          : 'Provider 未返回 usage，按预留上界保守记账',
      )
      return [conservative, record]
    }
    const inputTokens = Math.trunc(record.inputTokens as number)
    const outputTokens = Math.trunc(record.outputTokens as number)
    const cacheRead = Math.trunc(record.cacheReadTokens ?? 0)
    const cacheWrite = Math.trunc(record.cacheWriteTokens ?? 0)
    if (cacheRead + cacheWrite > inputTokens) {
      // 归一契约：inputTokens 必须包含缓存读取/写入；不满足则该 usage 不可信，
      // 按预留上界保守记账，避免缓存项与输入项重复计费或漏计。
      const conservative = this.applyConservativeCharge(
        reservation,
        'conservative_reservation',
        `Provider usage 不一致：cacheRead(${cacheRead}) + cacheWrite(${cacheWrite}) 超过 inputTokens(${inputTokens})，按预留上界保守记账`,
      )
      return [conservative, record]
    }
    let costDelta: number | null = null
    let incomplete = false
    if (this.limits.price !== null) {
      const computed = this.actualCostFor(inputTokens, outputTokens, cacheRead, cacheWrite)
      costDelta = computed.amount
      incomplete = computed.incomplete
    }
    this.commitCounters({
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      costDelta,
      incomplete,
      usageUnavailable: 0,
      source: 'provider_usage',
    })
    const committed: UsageRecord = {
      ...record,
      inputTokens,
      outputTokens,
      cacheReadTokens: record.cacheReadTokens === null ? null : cacheRead,
      cacheWriteTokens: record.cacheWriteTokens === null ? null : cacheWrite,
      accounting: 'provider_usage',
    }
    this.records.push(committed)
    return [committed]
  }

  /** 结算预留：成功时按实际 usage；缺失/异常/失败时按预留上界保守记账。 */
  settle(
    reservationId: string,
    outcome: { usage?: UsageRecord; failure?: boolean; failureReason?: string },
  ): UsageRecord[] {
    const index = this.pending.findIndex((item) => item.id === reservationId)
    if (index < 0) {
      throw new BudgetExceededError('invalid_request', `未找到预留记录：${reservationId}`)
    }
    const [reservation] = this.pending.splice(index, 1)
    if (!reservation) {
      throw new BudgetExceededError('invalid_request', `未找到预留记录：${reservationId}`)
    }
    this.requests += 1
    this.thisRunRequests += 1
    let records: UsageRecord[]
    if (outcome.failure || !outcome.usage) {
      records = [
        this.applyConservativeCharge(
          reservation,
          'conservative_reservation',
          outcome.failureReason
            ? `请求失败/中断（${outcome.failureReason}），按预留上界保守记账`
            : '缺少 usage，按预留上界保守记账',
        ),
        ...(outcome.usage ? [outcome.usage] : []),
      ]
    } else {
      records = this.settleWithUsage(reservation, outcome.usage)
    }
    this.checkReachedLimits()
    return records
  }

  /** 恢复时：所有已发送但未确认的预留按完整上界保守入账，避免重复获得额度。 */
  reconcilePendingReservations(): { reconciled: number; records: UsageRecord[] } {
    const records: UsageRecord[] = []
    for (const reservation of this.pending.splice(0)) {
      this.requests += 1
      const record = this.applyConservativeCharge(
        reservation,
        'reconciled_pending',
        '上次进程在预留后/响应记账前中断：按预留完整上界保守记账',
      )
      records.push(record)
    }
    if (records.length > 0) this.checkReachedLimits()
    return { reconciled: records.length, records }
  }

  /** 兼容旧测试：无预留的请求计数（真实执行路径统一走 reserve/settle）。 */
  recordRequestStart(): void {
    this.assertCanStartRequest()
    this.requests += 1
    this.thisRunRequests += 1
    this.checkReachedLimits()
  }

  /** 兼容旧测试：直接记录一次 usage（真实执行路径统一走 reserve/settle）。 */
  recordUsage(record: UsageRecord): void {
    const previousPending = this.pending.length
    if (previousPending > 0) {
      // 不应与预留混用；保守结清最早预留。
      const first = this.pending[0]
      if (first) {
        this.settle(first.id, { usage: record })
        return
      }
    }
    if (
      !record.providerUsagePresent ||
      record.usageAnomaly ||
      record.inputTokens === null ||
      record.outputTokens === null ||
      !isFiniteNonNegative(record.inputTokens) ||
      !isFiniteNonNegative(record.outputTokens)
    ) {
      this.usageUnavailableRequests += 1
      this.thisRunUsageUnavailableRequests += 1
      this.costIncomplete = true
      this.thisRunCostIncomplete = true
      this.records.push({ ...record, accounting: 'conservative_reservation' })
      this.checkReachedLimits()
      return
    }
    const inputTokens = Math.trunc(record.inputTokens)
    const outputTokens = Math.trunc(record.outputTokens)
    const cacheRead = Math.trunc(record.cacheReadTokens ?? 0)
    const cacheWrite = Math.trunc(record.cacheWriteTokens ?? 0)
    let costDelta: number | null = null
    let incomplete = false
    if (this.limits.price !== null) {
      const computed = this.actualCostFor(inputTokens, outputTokens, cacheRead, cacheWrite)
      costDelta = computed.amount
      incomplete = computed.incomplete
    }
    this.commitCounters({
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      costDelta,
      incomplete,
      usageUnavailable: 0,
      source: 'provider_usage',
    })
    this.records.push({ ...record, accounting: 'provider_usage' })
    this.checkReachedLimits()
  }

  exportState(): PersistedBudgetState {
    return {
      version: 1,
      requests: this.requests,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      usageUnavailableRequests: this.usageUnavailableRequests,
      costAmount: this.limits.price === null ? null : (this.costAmount ?? 0),
      costIncomplete: this.costIncomplete,
      costCurrency: this.limits.price?.currency ?? null,
      exceededReason: this.exceededReason,
      stoppedReason: this.stoppedReason,
      pendingReservations: this.pending.map(cloneReservation),
    }
  }

  hasExceeded(): boolean {
    return this.exceededReason !== null
  }

  snapshot(): BudgetSnapshot {
    const cumulative = this.totals(
      this.requests,
      this.inputTokens,
      this.outputTokens,
      this.cacheReadTokens,
      this.cacheWriteTokens,
      this.usageUnavailableRequests,
      this.costAmount,
      this.costIncomplete,
    )
    const thisRun = {
      ...this.totals(
        this.thisRunRequests,
        this.thisRunInputTokens,
        this.thisRunOutputTokens,
        this.thisRunCacheReadTokens,
        this.thisRunCacheWriteTokens,
        this.thisRunUsageUnavailableRequests,
        this.thisRunCostAmount,
        this.thisRunCostIncomplete,
      ),
      reconciledPendingRequests: this.thisRunReconciledPending,
      conservativeRequests: this.thisRunConservativeRequests,
    }
    const assessment: BudgetGuaranteeAssessment = assessBudgetGuarantee({
      provider: this.providerKind,
      model: this.modelName,
      price: this.limits.price,
      maxCost: this.limits.maxCost,
      strict: this.strictBudget,
      costGuarantee: this.costGuaranteeMode,
    })
    const costHardLimitReliable =
      this.limits.maxCost !== null &&
      this.limits.price !== null &&
      this.hardLimitsReliable &&
      assessment.costGuarantee === 'provider-verified'
    return {
      ...cumulative,
      limits: { ...this.limits },
      reserved: {
        requests: this.pendingRequests(),
        inputTokens: this.pendingInputTokens(),
        outputTokens: this.pendingOutputTokens(),
        totalTokens: this.pendingTotalTokens(),
        costUpperBound: this.limits.price === null ? null : this.pendingCost(),
      },
      pendingReservations: this.pending.map(cloneReservation),
      exceeded: this.exceededReason !== null,
      exceededReason: this.exceededReason,
      stoppedReason: this.stoppedReason,
      cumulative,
      thisRun,
      reliability: {
        strictBudget: this.strictBudget,
        hardLimitsReliable: this.hardLimitsReliable,
        costHardLimitReliable,
        inputBoundMethod: this.inputBoundMethod,
        /** 本地请求/Token 硬限制的计量等级：conservative（非严格 + allowUnbounded 时为 false 可靠性）。 */
        localTokenHardLimits: assessment.localTokenHardLimits as MeasurementLevel,
        costGuarantee: assessment.costGuarantee,
        providerUsageVerified: assessment.providerUsageVerified,
        missingPrices: assessment.missingPrices,
        unknownBillingItems: assessment.unknownBillingItems,
        verificationBlockers: assessment.verificationBlockers,
        measurement: assessment,
        note:
          '本地预算保护（conservative 计量等级：请求前按完整序列化请求体 UTF-8 字节上界预留 + 实际 usage 结算 + 缺失/异常/中断保守记账）；' +
          '不是 Provider 侧账单限额，Provider 侧实际扣费/限额以服务商为准' +
          (costHardLimitReliable
            ? ''
            : '；Provider 计量未 verified，当前配置下不声称 Provider 计费硬上界成立'),
      },
      // 保持与旧字段兼容：顶层 usage 即整个 run 累计。
    }
  }
}
