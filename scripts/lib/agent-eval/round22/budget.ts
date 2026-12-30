/**
 * 第二十二轮真实模型调用预算与费用守卫（Round 22.1：请求级预占/结算/释放）。
 *
 * 设计目标：
 * - 请求发送前原子预占（reserveRequest），在途请求与已结算 usage 共同参与限额判断；
 * - 请求完成后按 Provider 真实 usage 结算（settleRequest），支持流式中断、异常、无 usage、
 *   重复结算幂等与取消释放；
 * - 严格费用上限模式下缺少可靠价格/估算或存在未知计费项时拒绝继续调用，绝不按 0 费用放行；
 * - 明确区分 Provider 真实费用、Provider usage、按当前已配置价格的估算、缓存/推理 Token；
 * - 父子 Agent 用量按记录 id 与 includesChildUsage/includedRecordIds 去重，禁止重复统计；
 * - 任务各自独立费用/Token/时长上限（*ByTask），不会被所有任务中的最大限额替代；
 * - 全局预算在主 Agent、子 Agent、自动重试之间共享（request 级记账天然覆盖）。
 */
import type {
  CostBasis,
  CostSourceType,
  ModelUsageRecord,
  UsageAllowanceInfo,
  UsageCostInfo,
  UsageCostReport,
} from './types'
import { DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST } from './token-estimate'
import { resolveCacheWriteRatesCny } from './pricing'

export interface TokenLimits {
  input?: number
  output?: number
  total?: number
}

export interface PriceTable {
  /** 人民币 / 百万输入 Token（未声明缓存折扣时按全价保守估算）。 */
  inputPerMillionCny?: number
  outputPerMillionCny?: number
  cacheReadPerMillionCny?: number
  cacheWritePerMillionCny?: number
  /** 可选：5m/1h TTL 缓存写单价；未配置时按公开兼容协议倍率取保守值。 */
  cacheWrite5mPerMillionCny?: number
  cacheWrite1hPerMillionCny?: number
  reasoningPerMillionCny?: number
}

export interface BudgetLimits {
  maxTasks?: number
  maxRequests?: number
  /** 单任务 Token 上限（统一值，或按任务 id 的映射）。 */
  maxTokensPerTask?: TokenLimits | Record<string, TokenLimits>
  /** 按任务覆盖 Token 上限；键为任务 id（或 `taskId#run` 的基任务 id）。 */
  maxTokensPerTaskByTask?: Record<string, TokenLimits>
  maxTotalInputTokens?: number
  maxTotalOutputTokens?: number
  maxDurationMs?: number
  maxTaskDurationMs?: number
  maxTaskDurationMsByTask?: Record<string, number>
  /** 单任务费用上限（统一值，或按任务 id 的映射）。 */
  maxCostPerTaskCny?: number | Record<string, number>
  /** 按任务覆盖单任务费用上限；避免用所有任务中的最大值替代各自限额。 */
  maxCostPerTaskCnyByTask?: Record<string, number>
  maxTotalCostCny?: number
  /** 单次请求允许的最大输出 Token（发送前同时用于限制请求体输出上限）。 */
  maxOutputTokensPerRequest?: number
  maxRetries?: number
  maxConcurrency?: number
  /** 严格费用上限：无可靠价格/费用/估算时必须阻断。 */
  strictCostCap?: boolean
  pricing?: PriceTable
  /** 计费模式与汇率配置（Round 22.2 第五阶段）：未确认汇率时不得把 USD 直接当作 CNY。 */
  billing?: {
    mode?: BillingMode
    fxUsdToCny?: number
    fxSource?: string
  }
}

export interface BudgetUsageSummary {
  totalRecords: number
  countedRecords: number
  duplicateRecordIds: string[]
  excludedChildRecordIds: string[]
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  reasoningTokens: number
  /** Provider 真实返回的费用合计（仅统计给出的记录）。 */
  reportedCostCny: number
  /** 当前配置价格估算的费用合计（无 provider 费用时）。 */
  estimatedCostCny: number
  /** 预算判定采用的费用（优先 provider 真实费用）。 */
  effectiveCostCny: number
  /** 子 Agent 独立费用（信息项，已包含在 effective 中且不重复相加）。 */
  childCostCny: number
  childInputTokens: number
  childOutputTokens: number
  /** 自动重试产生的费用（信息项，已包含在 effective 中）。 */
  retryCostCny: number
  retryInputTokens: number
  retryOutputTokens: number
  /** 已结算记录中归属为 retry 或带重试标记的数量。 */
  retryRecordCount: number
  /** 请求来源未识别（ownership=unknown）的记录数量。 */
  unknownOwnershipCount: number
  /** 按请求来源分类统计（含 unknown）。 */
  requestKinds: Record<string, number>
  /** 存在无法确定费用的记录。 */
  costUnknown: boolean
  unknownCostRecordIds: string[]
  /** Provider 未返回 usage 或计费项未知的记录。 */
  usageMissingRecordIds: string[]
  /** 费用类未知记录（未知计费项）。 */
  unknownBillingRecordIds: string[]
  pricingConfigured: boolean
  providerReportedCount: number
  estimatedCount: number
  /** Provider 标价成本（list price）合计（已按明确配置汇率折算者）。 */
  providerListCostCny: number
  /** 标价成本因缺少明确汇率未能折算为 CNY 的条数。 */
  providerListCostUnconvertedCount: number
  /** 本地价格估算费用合计（所有记录，含订阅模式保守等价成本）。 */
  localEstimatedCostCny: number
  /** 存在订阅额度消耗的记录数。 */
  subscriptionAllowanceConsumedCount: number
  /** Provider 报告费用为 0 的记录数（不代表零成本，不用于绕过预算）。 */
  providerZeroCostCount: number
  /** 未知货币费用记录数。 */
  unknownCurrencyCostCount: number
  /** 按计费模式统计的记录数。 */
  billingModeCounts: Record<string, number>
  /** Provider 报告费用由 USD 折算为 CNY 的记录数。 */
  providerUsdConvertedCount: number
}

export type BudgetDecisionCode =
  | 'STOPPED'
  | 'MAX_TASKS'
  | 'MAX_REQUESTS'
  | 'TASK_TOKEN_LIMIT'
  | 'TOTAL_INPUT_LIMIT'
  | 'TOTAL_OUTPUT_LIMIT'
  | 'DURATION_LIMIT'
  | 'TASK_DURATION_LIMIT'
  | 'TASK_COST_LIMIT'
  | 'TOTAL_COST_LIMIT'
  | 'COST_UNKNOWN'
  | 'ESTIMATE_UNAVAILABLE'
  | 'INVALID_ESTIMATE'
  | 'UNKNOWN_RESERVATION'
  | 'MAX_CONCURRENCY'
  | 'NO_RETRY_BUDGET'

export interface BudgetDecision {
  allowed: boolean
  code?: BudgetDecisionCode
  reason?: string
}

export interface ReservationDecision extends BudgetDecision {
  reservationId?: string
  reservation?: RequestReservation
}

export interface RequestReservation {
  id: string
  taskId: string
  agentId: string
  ownership: ModelUsageRecord['ownership']
  estimatedInputTokens: number
  estimatedOutputTokens: number
  reservedCostCny: number | null
  createdAt: number
  state: 'active' | 'settled' | 'released'
  requestId?: string
  requestKind?: string
  retryKind?: string
  requestTraceIntent?: string
}

export interface CapturedUsageInput {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  reasoningTokens?: number
  meteringValues?: Record<string, number>
  providerCostCny?: number | null
  providerRequestId?: string
  unknownBillingItems?: string[]
  /** 未知/异常计费字段的脱敏结构化诊断（路径/类型/拦截依据）。 */
  unknownBillingDiagnostics?: ModelUsageRecord['unknownBillingDiagnostics']
  /** 结构化费用/单位/订阅额度信息（Round 22.2 第五阶段）。 */
  costInfo?: UsageCostInfo
  partialUsage?: boolean
}

export interface SettlementInput {
  /** Provider 捕获到的 usage；缺失时传 undefined/null（将保守按预占上界结算并标记 unknown）。 */
  usage?: Partial<CapturedUsageInput> | null
  usageReported?: boolean
  outcome?: 'completed' | 'error' | 'cancelled' | 'aborted' | 'timeout'
  providerRequestId?: string
  providerCostCny?: number | null
  error?: string
  source?: ModelUsageRecord['source']
}

export interface SettlementResult {
  found: boolean
  settled: boolean
  duplicate: boolean
  record?: ModelUsageRecord
  stopped: boolean
  reason?: string
  taskStopped?: string
  overReservation?: { inputTokens: number; outputTokens: number; costCny: number }
}

export interface ReleaseResult {
  found: boolean
  released: boolean
  duplicate: boolean
  reason?: string
}

export interface ReservationSnapshot {
  id: string
  taskId: string
  agentId: string
  ownership: ModelUsageRecord['ownership']
  estimatedInputTokens: number
  estimatedOutputTokens: number
  reservedCostCny: number | null
  createdAt: number
  state: RequestReservation['state']
  requestId?: string
}

export interface BudgetSnapshot {
  limits: BudgetLimits
  stopped: boolean
  stopReason?: string
  stopCode?: BudgetDecisionCode
  userStopped: boolean
  tasksStarted: number
  requestsStarted: number
  activeTasks: number
  activeRequests: number
  settledRequests: number
  releasedRequests: number
  duplicateSettlements: number
  inFlight: {
    inputTokens: number
    outputTokens: number
    reservedCostCny: number
    costUnknown: boolean
    reservations: ReservationSnapshot[]
  }
  retries: Record<string, number>
  elapsedMs: number
  usage: BudgetUsageSummary
  taskUsage: Record<
    string,
    {
      requests: number
      inputTokens: number
      outputTokens: number
      effectiveCostCny: number
      costUnknown: boolean
      inFlightInputTokens: number
      inFlightOutputTokens: number
      inFlightCostCny: number
      stopped?: string
    }
  >
  pricingConfigured: boolean
  strictCostCap: boolean
}

export interface ParsedUsageRecord extends ModelUsageRecord {
  usageMissing?: boolean
  unknownBillingItems?: string[]
}

function validPriceValue(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function pricingConfigured(pricing?: PriceTable): boolean {
  if (!pricing) return false
  if (!validPriceValue(pricing.inputPerMillionCny) || !validPriceValue(pricing.outputPerMillionCny)) return false
  for (const optional of [
    pricing.cacheReadPerMillionCny,
    pricing.cacheWritePerMillionCny,
    pricing.cacheWrite5mPerMillionCny,
    pricing.cacheWrite1hPerMillionCny,
    pricing.reasoningPerMillionCny,
  ]) {
    if (optional !== undefined && !validPriceValue(optional)) return false
  }
  return true
}

function computeLocalEstimateCny(record: ModelUsageRecord, pricing?: PriceTable): number | null {
  if (!pricingConfigured(pricing) || !pricing) return null
  const inputPrice = pricing.inputPerMillionCny ?? 0
  const outputPrice = pricing.outputPerMillionCny ?? 0
  const cacheReadPrice = pricing.cacheReadPerMillionCny ?? inputPrice
  const cacheWriteRates = resolveCacheWriteRatesCny(pricing)
  const reasoningPrice = pricing.reasoningPerMillionCny ?? outputPrice
  const cacheRead = Math.min(record.cacheReadTokens ?? 0, record.inputTokens)
  const reportedCacheWrite = Math.max(0, record.cacheWriteTokens ?? 0)
  // 分项（5m/1h）各自按 TTL 费率计费；聚合与分项不重复累计：
  // - 若只有分项：总写入量 = 分项之和；
  // - 若聚合与分项共存：分项按各自 TTL 计费，剩余部分（若有）按聚合保守费率计费；
  // - 若只有聚合：全部按聚合保守费率（至少输入价 ×2，避免低估 1h 写入）。
  const hasBreakdown =
    record.cacheWrite5mTokens !== undefined || record.cacheWrite1hTokens !== undefined
  const write5m = Math.max(0, record.cacheWrite5mTokens ?? 0)
  const write1h = Math.max(0, record.cacheWrite1hTokens ?? 0)
  const breakdownSum = write5m + write1h
  const cacheWriteTotal = Math.max(reportedCacheWrite, hasBreakdown ? breakdownSum : 0)
  const residualAggregateWrite = hasBreakdown
    ? Math.max(0, cacheWriteTotal - breakdownSum)
    : cacheWriteTotal
  // 不对缓存写做静默截断：即使缓存读+缓存写超过 inputTokens，也按完整 Token 计费，
  // 防止高费率缓存写入被低估；明文输入最低为 0。
  const plainInput = Math.max(0, record.inputTokens - cacheRead - cacheWriteTotal)
  const reasoning = Math.min(record.reasoningTokens ?? 0, record.outputTokens)
  const plainOutput = Math.max(0, record.outputTokens - reasoning)
  const cost =
    (plainInput * inputPrice +
      cacheRead * cacheReadPrice +
      write5m * cacheWriteRates.fiveMinute +
      write1h * cacheWriteRates.oneHour +
      residualAggregateWrite * cacheWriteRates.aggregate +
      plainOutput * outputPrice +
      reasoning * reasoningPrice) /
    1_000_000
  return Math.round(cost * 1_000_000) / 1_000_000
}

export function estimateCostCny(record: ModelUsageRecord, pricing?: PriceTable): number | null {
  if (record.unknownBillingItems && record.unknownBillingItems.length > 0) return null
  return computeLocalEstimateCny(record, pricing)
}

function configuredFx(billing?: BudgetLimits['billing']): number | null {
  const fx = billing?.fxUsdToCny
  return typeof fx === 'number' && Number.isFinite(fx) && fx > 0 ? fx : null
}

function convertCostReport(
  report: UsageCostReport,
  billing?: BudgetLimits['billing'],
): { cny: number | null; convertedFromUsd: boolean } {
  if (report.currency === 'CNY') return { cny: roundCost(report.amount), convertedFromUsd: false }
  if (report.currency === 'USD') {
    const fx = configuredFx(billing)
    if (fx === null) return { cny: null, convertedFromUsd: false }
    return { cny: roundCost(report.amount * fx), convertedFromUsd: true }
  }
  return { cny: null, convertedFromUsd: false }
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

export interface ResolvedRecordCost {
  effectiveCostCny: number | null
  reportedCostCny: number | null
  listCostCny: number | null
  localEstimateCny: number | null
  basis: CostBasis
  billingMode: 'subscription' | 'payg' | 'unknown'
  allowance?: UsageAllowanceInfo
  providerReportedZero: boolean
  providerUsdConverted: boolean
  unknownCurrency: boolean
}

/**
 * 解析单条记录用于严格预算的费用（Round 22.2 第五阶段）。
 *
 * - 结构化费用信息：区分实际报告/标价成本/订阅额度/本地估算；
 * - 订阅模式下（或存在订阅额度消耗）按已确认的保守等价成本（本地价目表估算，取
 *   list_cost 折算值中的较大者）落实预算限制，绝不因 provider cost=0 放行；
 * - 按量模式下同样禁止 cost=0 绕过预算：取实际报告（确认货币）、标价成本与本地
 *   保守估算中的较大者；
 * - 货币未确认、字段冲突、缺少汇率等保持严格未知保护。
 */
export function resolveRecordCost(
  record: ModelUsageRecord,
  pricing?: PriceTable,
  billing?: BudgetLimits['billing'],
): ResolvedRecordCost {
  const info = record.costInfo
  const reportedZeroFlag = info?.providerReportedZero === true
  if (!info) {
    const local = computeLocalEstimateCny(record, pricing)
    if (record.unknownBillingItems && record.unknownBillingItems.length > 0) {
      return {
        effectiveCostCny: null,
        reportedCostCny: typeof record.providerCostCny === 'number' ? record.providerCostCny : null,
        listCostCny: null,
        localEstimateCny: local,
        basis: 'unknown',
        billingMode: 'unknown',
        providerReportedZero: record.providerCostCny === 0,
        providerUsdConverted: false,
        unknownCurrency: false,
      }
    }
    if (typeof record.providerCostCny === 'number' && Number.isFinite(record.providerCostCny)) {
      if (record.providerCostCny > 0) {
        return {
          effectiveCostCny: roundCost(record.providerCostCny),
          reportedCostCny: roundCost(record.providerCostCny),
          listCostCny: null,
          localEstimateCny: local,
          basis: 'provider-reported',
          billingMode: billing?.mode === 'subscription' ? 'subscription' : 'payg',
          providerReportedZero: false,
          providerUsdConverted: false,
          unknownCurrency: false,
        }
      }
      // Provider cost=0 不得直接作为零成本：回退到本地估算/已填估算；都没有则费用未知。
      const fallback =
        typeof record.estimatedCostCny === 'number' && Number.isFinite(record.estimatedCostCny)
          ? roundCost(record.estimatedCostCny)
          : local
      return {
        effectiveCostCny: fallback,
        reportedCostCny: 0,
        listCostCny: null,
        localEstimateCny: local,
        basis: fallback !== null ? 'local-price-estimate' : 'unknown',
        billingMode: billing?.mode === 'subscription' ? 'subscription' : 'payg',
        providerReportedZero: true,
        providerUsdConverted: false,
        unknownCurrency: false,
      }
    }
    if (typeof record.estimatedCostCny === 'number' && Number.isFinite(record.estimatedCostCny)) {
      return {
        effectiveCostCny: roundCost(record.estimatedCostCny),
        reportedCostCny: null,
        listCostCny: null,
        localEstimateCny: local,
        basis: 'local-price-estimate',
        billingMode: billing?.mode === 'subscription' ? 'subscription' : 'payg',
        providerReportedZero: reportedZeroFlag,
        providerUsdConverted: false,
        unknownCurrency: false,
      }
    }
    return {
      effectiveCostCny: local,
      reportedCostCny: null,
      listCostCny: null,
      localEstimateCny: local,
      basis: local !== null ? 'local-price-estimate' : 'unknown',
      billingMode: billing?.mode === 'subscription' ? 'subscription' : 'payg',
      providerReportedZero: reportedZeroFlag,
      providerUsdConverted: false,
      unknownCurrency: false,
    }
  }

  const localEstimate = record.unknownBillingItems?.length
    ? null
    : computeLocalEstimateCny(record, pricing)
  const reports = info.reports ?? []
  let reportedCostCny: number | null = null
  let listCostCny: number | null = null
  let providerUsdConverted = false
  let unknownCurrency = false
  let unconvertibleNonZeroReport = false
  for (const report of reports) {
    const converted = convertCostReport(report, billing)
    if (report.currency === 'UNKNOWN' && report.amount > 0) unknownCurrency = true
    if (report.source === 'provider-reported') {
      if (converted.cny === null) {
        if (report.amount > 0) unconvertibleNonZeroReport = true
      } else {
        reportedCostCny = reportedCostCny === null ? converted.cny : Math.max(reportedCostCny, converted.cny)
        if (converted.convertedFromUsd) providerUsdConverted = true
      }
    } else if (report.source === 'provider-list-price') {
      if (converted.cny !== null) {
        listCostCny = listCostCny === null ? converted.cny : Math.max(listCostCny, converted.cny)
      }
    }
  }
  const allowance = info.allowance
  const allowanceConsumed = Boolean(allowance?.consumed)
  const configuredMode = billing?.mode ?? 'auto'
  const billingMode: 'subscription' | 'payg' =
    configuredMode === 'subscription' || configuredMode === 'payg'
      ? configuredMode
      : allowanceConsumed || info.billingModeHint === 'subscription'
        ? 'subscription'
        : 'payg'

  if (
    record.unknownBillingItems?.length ||
    unknownCurrency ||
    unconvertibleNonZeroReport ||
    (info.conflicts && info.conflicts.length > 0)
  ) {
    return {
      effectiveCostCny: null,
      reportedCostCny,
      listCostCny,
      localEstimateCny: null,
      basis: 'unknown',
      billingMode,
      ...(allowance ? { allowance } : {}),
      providerReportedZero: reportedZeroFlag || reportedCostCny === 0,
      providerUsdConverted,
      unknownCurrency,
    }
  }

  const candidates: Array<{ value: number; basis: CostSourceType }> = []
  if (reportedCostCny !== null && reportedCostCny > 0) {
    candidates.push({ value: reportedCostCny, basis: 'provider-reported' })
  }
  if (listCostCny !== null && listCostCny > 0) {
    candidates.push({ value: listCostCny, basis: 'provider-list-price' })
  }
  if (localEstimate !== null) {
    candidates.push({ value: localEstimate, basis: 'local-price-estimate' })
  }
  const chosen =
    candidates.length > 0
      ? candidates.reduce((max, item) => (item.value > max.value ? item : max))
      : null
  return {
    effectiveCostCny: chosen ? roundCost(chosen.value) : null,
    reportedCostCny,
    listCostCny,
    localEstimateCny: localEstimate,
    basis: chosen ? chosen.basis : 'unknown',
    billingMode,
    ...(allowance ? { allowance } : {}),
    providerReportedZero: reportedZeroFlag || reportedCostCny === 0,
    providerUsdConverted,
    unknownCurrency,
  }
}

export function recordCostCny(
  record: ModelUsageRecord,
  pricing?: PriceTable,
  billing?: BudgetLimits['billing'],
): number | null {
  return resolveRecordCost(record, pricing, billing).effectiveCostCny
}

export function normalizeUsageRecords(
  records: readonly ModelUsageRecord[],
  pricing?: PriceTable,
  billing?: BudgetLimits['billing'],
): BudgetUsageSummary {
  const seen = new Set<string>()
  const duplicateRecordIds: string[] = []
  const unique: ModelUsageRecord[] = []
  for (const record of records) {
    if (seen.has(record.id)) {
      duplicateRecordIds.push(record.id)
      continue
    }
    seen.add(record.id)
    unique.push(record)
  }
  const excluded = new Set<string>()
  for (const record of unique) {
    for (const id of record.includedRecordIds ?? []) excluded.add(id)
  }
  // 父记录声明 includesChildUsage 但未列出子 id 时，约定同一 taskId 下 ownership=child 的记录不重复计入。
  const aggregateTasks = new Set(
    unique
      .filter((record) => record.includesChildUsage === true && !(record.includedRecordIds?.length))
      .map((record) => `${record.taskId}\u0000${record.ownership}`),
  )
  const counted: ModelUsageRecord[] = []
  const excludedChildRecordIds: string[] = []
  for (const record of unique) {
    if (excluded.has(record.id)) {
      excludedChildRecordIds.push(record.id)
      continue
    }
    if (record.ownership === 'child') {
      const aggregateMarker = `${record.taskId}\u0000parent`
      if (aggregateTasks.has(aggregateMarker)) {
        const hasAggregate = unique.some(
          (item) =>
            item.taskId === record.taskId &&
            item.ownership === 'parent' &&
            item.includesChildUsage === true &&
            !(item.includedRecordIds?.length),
        )
        if (hasAggregate) {
          excludedChildRecordIds.push(record.id)
          continue
        }
      }
    }
    counted.push(record)
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let cacheWrite5mTokens = 0
  let cacheWrite1hTokens = 0
  let reasoningTokens = 0
  let reportedCostCny = 0
  let estimatedCostCny = 0
  let effectiveCostCny = 0
  let childCostCny = 0
  let childInputTokens = 0
  let childOutputTokens = 0
  let retryCostCny = 0
  let retryInputTokens = 0
  let retryOutputTokens = 0
  let retryRecordCount = 0
  let unknownOwnershipCount = 0
  const requestKinds: Record<string, number> = {}
  const unknownCostRecordIds: string[] = []
  const usageMissingRecordIds: string[] = []
  const unknownBillingRecordIds: string[] = []
  let providerReportedCount = 0
  let estimatedCount = 0
  let providerListCostCny = 0
  let providerListCostUnconvertedCount = 0
  let localEstimatedCostCny = 0
  let subscriptionAllowanceConsumedCount = 0
  let providerZeroCostCount = 0
  let unknownCurrencyCostCount = 0
  let providerUsdConvertedCount = 0
  const billingModeCounts: Record<string, number> = {}

  const resolvedOf = (record: ModelUsageRecord): ResolvedRecordCost =>
    resolveRecordCost(record, pricing, billing)
  const costOf = (record: ModelUsageRecord): number | null => resolvedOf(record).effectiveCostCny
  for (const record of unique) {
    const extended = record as ParsedUsageRecord
    if (extended.usageMissing === true) usageMissingRecordIds.push(record.id)
    if (extended.unknownBillingItems && extended.unknownBillingItems.length > 0) {
      unknownBillingRecordIds.push(record.id)
    }
    if (excludedChildRecordIds.includes(record.id)) {
      // 子记录虽然不重复计入预算，仍单独汇总子 Agent 独立费用信息（来自子记录本身，不叠加到 effective）。
      const resolvedChild = resolvedOf(record)
      const childCost = resolvedChild.effectiveCostCny
      if (record.ownership === 'child') {
        if (childCost !== null) childCostCny += childCost
        childInputTokens += record.inputTokens
        childOutputTokens += record.outputTokens
      }
      continue
    }
  }
  for (const record of counted) {
    inputTokens += record.inputTokens
    outputTokens += record.outputTokens
    cacheReadTokens += record.cacheReadTokens ?? 0
    cacheWriteTokens += record.cacheWriteTokens ?? 0
    cacheWrite5mTokens += record.cacheWrite5mTokens ?? 0
    cacheWrite1hTokens += record.cacheWrite1hTokens ?? 0
    reasoningTokens += record.reasoningTokens ?? 0
    const resolved = resolvedOf(record)
    const cost = resolved.effectiveCostCny
    if (cost === null || (record as ParsedUsageRecord).usageMissing === true) {
      if (cost === null) unknownCostRecordIds.push(record.id)
    }
    if (resolved.reportedCostCny !== null) {
      providerReportedCount += 1
      reportedCostCny += resolved.reportedCostCny
    }
    if (cost !== null && (resolved.reportedCostCny === null || resolved.reportedCostCny <= 0)) {
      estimatedCount += 1
      estimatedCostCny += cost
    }
    if (resolved.listCostCny !== null) {
      providerListCostCny += resolved.listCostCny
    } else if (
      (record.costInfo?.reports ?? []).some((item) => item.source === 'provider-list-price')
    ) {
      providerListCostUnconvertedCount += 1
    }
    if (resolved.localEstimateCny !== null) localEstimatedCostCny += resolved.localEstimateCny
    if (resolved.allowance?.consumed) subscriptionAllowanceConsumedCount += 1
    if (resolved.providerReportedZero) providerZeroCostCount += 1
    if (resolved.unknownCurrency) unknownCurrencyCostCount += 1
    if (resolved.providerUsdConverted) providerUsdConvertedCount += 1
    billingModeCounts[resolved.billingMode] = (billingModeCounts[resolved.billingMode] ?? 0) + 1
    if (cost !== null) effectiveCostCny += cost
    if (record.ownership === 'child') {
      if (cost !== null) childCostCny += cost
      childInputTokens += record.inputTokens
      childOutputTokens += record.outputTokens
    }
    if (record.ownership === 'unknown') unknownOwnershipCount += 1
    const kind = record.requestKind ?? (record.ownership === 'retry' ? 'retry' : 'unknown')
    requestKinds[kind] = (requestKinds[kind] ?? 0) + 1
    if (record.ownership === 'retry' || record.retryKind) {
      retryRecordCount += 1
      if (cost !== null) retryCostCny += cost
      retryInputTokens += record.inputTokens
      retryOutputTokens += record.outputTokens
    }
  }

  return {
    totalRecords: records.length,
    countedRecords: counted.length,
    duplicateRecordIds,
    excludedChildRecordIds,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    reasoningTokens,
    reportedCostCny: Math.round(reportedCostCny * 1_000_000) / 1_000_000,
    estimatedCostCny: Math.round(estimatedCostCny * 1_000_000) / 1_000_000,
    effectiveCostCny: Math.round(effectiveCostCny * 1_000_000) / 1_000_000,
    childCostCny: Math.round(childCostCny * 1_000_000) / 1_000_000,
    childInputTokens,
    childOutputTokens,
    retryCostCny: Math.round(retryCostCny * 1_000_000) / 1_000_000,
    retryInputTokens,
    retryOutputTokens,
    retryRecordCount,
    unknownOwnershipCount,
    requestKinds,
    costUnknown:
      unknownCostRecordIds.length > 0 ||
      usageMissingRecordIds.length > 0 ||
      unknownBillingRecordIds.length > 0,
    unknownCostRecordIds,
    usageMissingRecordIds,
    unknownBillingRecordIds,
    pricingConfigured: pricingConfigured(pricing),
    providerReportedCount,
    estimatedCount,
    providerListCostCny: Math.round(providerListCostCny * 1_000_000) / 1_000_000,
    providerListCostUnconvertedCount,
    localEstimatedCostCny: Math.round(localEstimatedCostCny * 1_000_000) / 1_000_000,
    subscriptionAllowanceConsumedCount,
    providerZeroCostCount,
    unknownCurrencyCostCount,
    billingModeCounts,
    providerUsdConvertedCount,
  }
}

interface InternalReservation extends RequestReservation {
  legacy: boolean
  /** 预占时是否带可靠估算（严格模式下不可靠估算已拒绝）。 */
  reliable: boolean
  recordId: string
}

interface ComputedUsage {
  input: number
  output: number
  cost: number
  unknown: boolean
}

interface CheckCommitted {
  summary: BudgetUsageSummary
  activeInput: number
  activeOutput: number
  activeCost: number
  activeCostUnknown: boolean
  task: ComputedUsage
  taskActiveInput: number
  taskActiveOutput: number
  taskActiveCost: number
  taskActiveCostUnknown: boolean
}

let controllerSequence = 0

export class BudgetController {
  private readonly instanceId: string
  private readonly records: ModelUsageRecord[] = []
  private readonly reservations = new Map<string, InternalReservation>()
  private readonly activeReservationIds = new Set<string>()
  private readonly startedAt: number
  private stoppedReason?: string
  private stoppedCode?: BudgetDecisionCode
  private userStoppedFlag = false
  private tasksStarted = 0
  private requestsStarted = 0
  private activeTasks = 0
  private settledRequests = 0
  private releasedRequests = 0
  private duplicateSettlements = 0
  private reservationSequence = 0
  private readonly taskStartedAt = new Map<string, number>()
  private readonly taskRequests = new Map<string, number>()
  private readonly retries = new Map<string, number>()
  private readonly taskStops = new Map<string, string>()
  private readonly taskStopCodes = new Map<string, BudgetDecisionCode>()
  private readonly pendingLegacyChecks = new Map<
    string,
    { estimatedInputTokens: number; estimatedOutputTokens: number; estimatedCostCny?: number }
  >()
  private summary: BudgetUsageSummary

  constructor(
    readonly limits: BudgetLimits,
    private readonly now: () => number = Date.now,
  ) {
    controllerSequence += 1
    this.instanceId = `budget-${controllerSequence}`
    this.startedAt = this.now()
    this.summary = normalizeUsageRecords([], limits.pricing, limits.billing)
  }

  get stopped(): boolean {
    return this.stoppedReason !== undefined
  }

  get stopReason(): string | undefined {
    return this.stoppedReason
  }

  get stopCode(): BudgetDecisionCode | undefined {
    return this.stoppedCode
  }

  get userStopped(): boolean {
    return this.userStoppedFlag
  }

  private elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt)
  }

  private baseTaskId(taskId: string): string {
    const hash = taskId.indexOf('#')
    return hash >= 0 ? taskId.slice(0, hash) : taskId
  }

  private taskTokenLimits(taskId: string): TokenLimits | undefined {
    const base = this.baseTaskId(taskId)
    const override =
      this.limits.maxTokensPerTaskByTask?.[taskId] ??
      this.limits.maxTokensPerTaskByTask?.[base]
    if (override) return override
    const configured = this.limits.maxTokensPerTask
    if (!configured) return undefined
    if (
      typeof configured.input === 'number' ||
      typeof configured.output === 'number' ||
      typeof configured.total === 'number'
    ) {
      return configured as TokenLimits
    }
    const byTask = configured as Record<string, TokenLimits>
    return byTask[taskId] ?? byTask[base]
  }

  private taskCostLimit(taskId: string): number | undefined {
    const base = this.baseTaskId(taskId)
    const override =
      this.limits.maxCostPerTaskCnyByTask?.[taskId] ??
      this.limits.maxCostPerTaskCnyByTask?.[base]
    if (override !== undefined) return override
    const configured = this.limits.maxCostPerTaskCny
    if (typeof configured === 'number') return configured
    if (configured && typeof configured === 'object') {
      return configured[taskId] ?? configured[base]
    }
    return undefined
  }

  private taskDurationLimit(taskId: string): number | undefined {
    const base = this.baseTaskId(taskId)
    return (
      this.limits.maxTaskDurationMsByTask?.[taskId] ??
      this.limits.maxTaskDurationMsByTask?.[base] ??
      this.limits.maxTaskDurationMs
    )
  }

  private reservationCost(input: {
    estimatedInputTokens: number
    estimatedOutputTokens: number
    estimatedCostCny?: number
  }): number | null {
    const explicit =
      typeof input.estimatedCostCny === 'number' &&
      Number.isFinite(input.estimatedCostCny) &&
      input.estimatedCostCny >= 0
        ? input.estimatedCostCny
        : undefined
    if (!pricingConfigured(this.limits.pricing) || !this.limits.pricing) {
      return explicit ?? null
    }
    const computed =
      (input.estimatedInputTokens * (this.limits.pricing.inputPerMillionCny ?? 0) +
        input.estimatedOutputTokens * (this.limits.pricing.outputPerMillionCny ?? 0)) /
      1_000_000
    const rounded = Math.round(computed * 1_000_000) / 1_000_000
    if (explicit === undefined) return rounded
    return Math.max(explicit, rounded)
  }

  private activeReservationsFor(taskId?: string): InternalReservation[] {
    const list: InternalReservation[] = []
    for (const id of this.activeReservationIds) {
      const reservation = this.reservations.get(id)
      if (!reservation || reservation.state !== 'active') continue
      if (taskId !== undefined && reservation.taskId !== taskId) continue
      list.push(reservation)
    }
    return list
  }

  private settledTaskUsage(taskId: string): ComputedUsage {
    const taskRecords = this.records.filter((record) => record.taskId === taskId)
    const summary = normalizeUsageRecords(taskRecords, this.limits.pricing, this.limits.billing)
    return {
      input: summary.inputTokens,
      output: summary.outputTokens,
      cost: summary.effectiveCostCny,
      unknown: summary.costUnknown,
    }
  }

  private committedFor(taskId: string): CheckCommitted {
    const active = this.activeReservationsFor()
    let activeInput = 0
    let activeOutput = 0
    let activeCost = 0
    let activeCostUnknown = false
    for (const reservation of active) {
      activeInput += reservation.estimatedInputTokens
      activeOutput += reservation.estimatedOutputTokens
      if (reservation.reservedCostCny === null) activeCostUnknown = true
      else activeCost += reservation.reservedCostCny
    }
    const taskActive = this.activeReservationsFor(taskId)
    let taskActiveInput = 0
    let taskActiveOutput = 0
    let taskActiveCost = 0
    let taskActiveCostUnknown = false
    for (const reservation of taskActive) {
      taskActiveInput += reservation.estimatedInputTokens
      taskActiveOutput += reservation.estimatedOutputTokens
      if (reservation.reservedCostCny === null) taskActiveCostUnknown = true
      else taskActiveCost += reservation.reservedCostCny
    }
    return {
      summary: this.summary,
      activeInput,
      activeOutput,
      activeCost,
      activeCostUnknown,
      task: this.settledTaskUsage(taskId),
      taskActiveInput,
      taskActiveOutput,
      taskActiveCost,
      taskActiveCostUnknown,
    }
  }

  private refreshSummary(): void {
    this.summary = normalizeUsageRecords(this.records, this.limits.pricing, this.limits.billing)
  }

  stop(reason: string, code: BudgetDecisionCode = 'STOPPED'): void {
    if (!this.stoppedReason) {
      this.stoppedReason = reason
      this.stoppedCode = code
    }
  }

  userStop(): void {
    this.userStoppedFlag = true
    this.stop('用户中止评测', 'STOPPED')
  }

  acquireTaskSlot(taskId: string): BudgetDecision {
    if (this.stopped) return { allowed: false, code: 'STOPPED', reason: this.stoppedReason }
    if (this.limits.maxDurationMs !== undefined && this.elapsedMs() >= this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限（${this.limits.maxDurationMs}ms）`, 'DURATION_LIMIT')
      return { allowed: false, code: 'DURATION_LIMIT', reason: this.stoppedReason }
    }
    if (this.limits.maxTasks !== undefined && this.tasksStarted >= this.limits.maxTasks) {
      return { allowed: false, code: 'MAX_TASKS', reason: `已达到最大任务数量 ${this.limits.maxTasks}` }
    }
    if (this.limits.maxConcurrency !== undefined && this.activeTasks >= this.limits.maxConcurrency) {
      return { allowed: false, code: 'MAX_CONCURRENCY', reason: `并发已达到上限 ${this.limits.maxConcurrency}` }
    }
    this.tasksStarted += 1
    this.activeTasks += 1
    this.taskStartedAt.set(taskId, this.now())
    this.taskRequests.set(taskId, 0)
    this.taskStops.delete(taskId)
    this.taskStopCodes.delete(taskId)
    return { allowed: true }
  }

  releaseTaskSlot(taskId: string): void {
    this.activeTasks = Math.max(0, this.activeTasks - 1)
    this.taskStartedAt.delete(taskId)
  }

  consumeRetry(taskId: string): boolean {
    const used = this.retries.get(taskId) ?? 0
    const max = this.limits.maxRetries ?? 0
    if (used >= max) return false
    this.retries.set(taskId, used + 1)
    return true
  }

  private checkRequestInternal(input: {
    taskId: string
    estimatedInputTokens?: number
    estimatedOutputTokens?: number
    estimatedCostCny?: number
    reliable?: boolean
    estimateReason?: string
  }): { decision: BudgetDecision; estimatedInput: number; estimatedOutput: number; estimatedCost: number | null } {
    const rawInput = input.estimatedInputTokens
    const rawOutput = input.estimatedOutputTokens
    const estimatedInput = rawInput === undefined ? 0 : rawInput
    const estimatedOutput = rawOutput === undefined ? 0 : rawOutput
    if (
      !Number.isFinite(estimatedInput) ||
      !Number.isFinite(estimatedOutput) ||
      estimatedInput < 0 ||
      estimatedOutput < 0
    ) {
      return {
        decision: {
          allowed: false,
          code: 'INVALID_ESTIMATE',
          reason: '请求 Token 预占估算无效（必须为有限非负数）',
        },
        estimatedInput: 0,
        estimatedOutput: 0,
        estimatedCost: null,
      }
    }
    if (this.stopped) {
      return {
        decision: { allowed: false, code: this.stoppedCode ?? 'STOPPED', reason: this.stoppedReason },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }
    const existingTaskStop = this.taskStops.get(input.taskId)
    if (existingTaskStop) {
      return {
        decision: {
          allowed: false,
          code: this.taskStopCodes.get(input.taskId) ?? 'TASK_TOKEN_LIMIT',
          reason: existingTaskStop,
        },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }
    const now = this.now()
    if (this.limits.maxDurationMs !== undefined && now - this.startedAt >= this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限（${this.limits.maxDurationMs}ms）`, 'DURATION_LIMIT')
      return {
        decision: { allowed: false, code: 'DURATION_LIMIT', reason: this.stoppedReason },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }
    const taskStart = this.taskStartedAt.get(input.taskId)
    const taskDuration = this.taskDurationLimit(input.taskId)
    if (
      taskDuration !== undefined &&
      taskStart !== undefined &&
      now - taskStart >= taskDuration
    ) {
      return {
        decision: {
          allowed: false,
          code: 'TASK_DURATION_LIMIT',
          reason: `任务 ${input.taskId} 超过最大执行时间 ${taskDuration}ms`,
        },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }
    if (this.limits.maxRequests !== undefined && this.requestsStarted >= this.limits.maxRequests) {
      this.stop(`已达到最大模型请求数量 ${this.limits.maxRequests}`, 'MAX_REQUESTS')
      return {
        decision: { allowed: false, code: 'MAX_REQUESTS', reason: this.stopReason },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }

    const committed = this.committedFor(input.taskId)
    const taskInput = committed.task.input
    const taskOutput = committed.task.output
    const activeTaskInput = committed.taskActiveInput
    const activeTaskOutput = committed.taskActiveOutput
    const tokenLimits = this.taskTokenLimits(input.taskId)
    if (tokenLimits) {
      if (
        tokenLimits.input !== undefined &&
        taskInput + activeTaskInput + estimatedInput > tokenLimits.input
      ) {
        const reason = `任务 ${input.taskId} 输入 Token 将超过单任务上限（已用 ${taskInput} + 在途 ${activeTaskInput} + 本次 ${estimatedInput} > ${tokenLimits.input}）`
        this.taskStops.set(input.taskId, reason)
        this.taskStopCodes.set(input.taskId, 'TASK_TOKEN_LIMIT')
        return {
          decision: { allowed: false, code: 'TASK_TOKEN_LIMIT', reason },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
      if (
        tokenLimits.output !== undefined &&
        taskOutput + activeTaskOutput + estimatedOutput > tokenLimits.output
      ) {
        const reason = `任务 ${input.taskId} 输出 Token 将超过单任务上限（已用 ${taskOutput} + 在途 ${activeTaskOutput} + 本次 ${estimatedOutput} > ${tokenLimits.output}）`
        this.taskStops.set(input.taskId, reason)
        this.taskStopCodes.set(input.taskId, 'TASK_TOKEN_LIMIT')
        return {
          decision: { allowed: false, code: 'TASK_TOKEN_LIMIT', reason },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
      if (
        tokenLimits.total !== undefined &&
        taskInput +
          taskOutput +
          activeTaskInput +
          activeTaskOutput +
          estimatedInput +
          estimatedOutput >
          tokenLimits.total
      ) {
        const reason = `任务 ${input.taskId} 总 Token 将超过单任务上限`
        this.taskStops.set(input.taskId, reason)
        this.taskStopCodes.set(input.taskId, 'TASK_TOKEN_LIMIT')
        return {
          decision: {
            allowed: false,
            code: 'TASK_TOKEN_LIMIT',
            reason,
          },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
    }

    const summary = committed.summary
    const committedTotalInput = summary.inputTokens + committed.activeInput
    const committedTotalOutput = summary.outputTokens + committed.activeOutput
    if (
      this.limits.maxTotalInputTokens !== undefined &&
      committedTotalInput + estimatedInput > this.limits.maxTotalInputTokens
    ) {
      this.stop(
        `总输入 Token 将超过上限 ${this.limits.maxTotalInputTokens}（已结算 ${summary.inputTokens} + 在途 ${committed.activeInput} + 本次 ${estimatedInput}）`,
        'TOTAL_INPUT_LIMIT',
      )
      return {
        decision: { allowed: false, code: 'TOTAL_INPUT_LIMIT', reason: this.stopReason },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }
    if (
      this.limits.maxTotalOutputTokens !== undefined &&
      committedTotalOutput + estimatedOutput > this.limits.maxTotalOutputTokens
    ) {
      this.stop(
        `总输出 Token 将超过上限 ${this.limits.maxTotalOutputTokens}（已结算 ${summary.outputTokens} + 在途 ${committed.activeOutput} + 本次 ${estimatedOutput}）`,
        'TOTAL_OUTPUT_LIMIT',
      )
      return {
        decision: { allowed: false, code: 'TOTAL_OUTPUT_LIMIT', reason: this.stopReason },
        estimatedInput,
        estimatedOutput,
        estimatedCost: null,
      }
    }

    if (this.limits.strictCostCap) {
      if (input.reliable === false) {
        this.stop(
          `严格费用上限模式下无法可靠估算请求 Token 上界，拒绝调用${input.estimateReason ? `：${input.estimateReason}` : ''}`,
          'ESTIMATE_UNAVAILABLE',
        )
        return {
          decision: { allowed: false, code: 'ESTIMATE_UNAVAILABLE', reason: this.stopReason },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
      if (!pricingConfigured(this.limits.pricing)) {
        this.stop('严格费用上限模式下缺少可用价格配置，拒绝发起调用', 'COST_UNKNOWN')
        return {
          decision: { allowed: false, code: 'COST_UNKNOWN', reason: this.stopReason },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
      if (committed.task.unknown || summary.costUnknown || committed.activeCostUnknown) {
        this.stop('严格费用上限模式下存在费用未知的记录或在途请求，拒绝继续调用', 'COST_UNKNOWN')
        return {
          decision: { allowed: false, code: 'COST_UNKNOWN', reason: this.stopReason },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
    }

    const estimatedCost = this.reservationCost({
      estimatedInputTokens: estimatedInput,
      estimatedOutputTokens: estimatedOutput,
      ...(input.estimatedCostCny !== undefined ? { estimatedCostCny: input.estimatedCostCny } : {}),
    })
    const taskCostLimit = this.taskCostLimit(input.taskId)
    if (taskCostLimit !== undefined) {
      if (estimatedCost === null) {
        return {
          decision: {
            allowed: false,
            code: 'COST_UNKNOWN',
            reason: `任务 ${input.taskId} 配置了费用上限但无法估算本次请求费用`,
          },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
      const committedTaskCost =
        committed.task.cost + committed.taskActiveCost + estimatedCost
      if (committedTaskCost > taskCostLimit) {
        const reason = `任务 ${input.taskId} 费用预估 ${committedTaskCost.toFixed(6)} 超过单任务上限 ${taskCostLimit}（已结算 ${committed.task.cost.toFixed(6)} + 在途 ${committed.taskActiveCost.toFixed(6)} + 本次 ${estimatedCost.toFixed(6)}）`
        this.taskStops.set(input.taskId, reason)
        this.taskStopCodes.set(input.taskId, 'TASK_COST_LIMIT')
        return {
          decision: {
            allowed: false,
            code: 'TASK_COST_LIMIT',
            reason,
          },
          estimatedInput,
          estimatedOutput,
          estimatedCost,
        }
      }
    }
    if (this.limits.maxTotalCostCny !== undefined) {
      if (estimatedCost === null) {
        this.stop('总费用上限启用但无法估算本次请求费用', 'COST_UNKNOWN')
        return {
          decision: { allowed: false, code: 'COST_UNKNOWN', reason: this.stopReason },
          estimatedInput,
          estimatedOutput,
          estimatedCost: null,
        }
      }
      const committedTotalCost =
        summary.effectiveCostCny + committed.activeCost + estimatedCost
      if (committedTotalCost > this.limits.maxTotalCostCny) {
        this.stop(
          `总费用预估将超过上限 ${this.limits.maxTotalCostCny} 元（已结算 ${summary.effectiveCostCny.toFixed(6)} + 在途 ${committed.activeCost.toFixed(6)} + 本次 ${estimatedCost.toFixed(6)}）`,
          'TOTAL_COST_LIMIT',
        )
        return {
          decision: { allowed: false, code: 'TOTAL_COST_LIMIT', reason: this.stopReason },
          estimatedInput,
          estimatedOutput,
          estimatedCost,
        }
      }
    }
    return {
      decision: { allowed: true },
      estimatedInput,
      estimatedOutput,
      estimatedCost,
    }
  }

  /**
   * 兼容旧调用：仅检查不预占。新链路必须使用 reserveRequest（原子预占）并在完成后
   * settleRequest / releaseRequest。
   */
  beforeRequest(input: {
    taskId: string
    estimatedInputTokens?: number
    estimatedOutputTokens?: number
    estimatedCostCny?: number
    reliable?: boolean
    estimateReason?: string
  }): BudgetDecision {
    const checked = this.checkRequestInternal(input)
    // 记录本次检查估算，供旧版 beforeRequest + recordRequestStart 流转为在途预占。
    if (checked.decision.allowed) {
      this.pendingLegacyChecks.set(input.taskId, {
        estimatedInputTokens: checked.estimatedInput,
        estimatedOutputTokens: checked.estimatedOutput,
        ...(input.estimatedCostCny !== undefined ? { estimatedCostCny: input.estimatedCostCny } : {}),
      })
    }
    return checked.decision
  }

  /**
   * 原子预占：检查与占位在同一同步临界区完成（JS 单线程事件循环内无 await），
   * 并发请求不会同时通过同一笔剩余预算。
   */
  reserveRequest(input: {
    taskId: string
    agentId?: string
    ownership?: ModelUsageRecord['ownership']
    estimatedInputTokens: number
    estimatedOutputTokens: number
    estimatedCostCny?: number
    reliable?: boolean
    estimateReason?: string
    requestId?: string
    requestKind?: string
    retryKind?: string
    requestTraceIntent?: string
  }): ReservationDecision {
    const checked = this.checkRequestInternal(input)
    if (!checked.decision.allowed) return checked.decision
    this.reservationSequence += 1
    const id = `${this.instanceId}-res-${this.reservationSequence}`
    const reservation: InternalReservation = {
      id,
      taskId: input.taskId,
      agentId: input.agentId ?? 'main',
      ownership: input.ownership ?? 'main',
      estimatedInputTokens: checked.estimatedInput,
      estimatedOutputTokens: checked.estimatedOutput,
      reservedCostCny: checked.estimatedCost,
      createdAt: this.now(),
      state: 'active',
      legacy: false,
      reliable: input.reliable !== false,
      recordId: `${this.instanceId}-record-${this.reservationSequence}`,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.requestKind ? { requestKind: input.requestKind } : {}),
      ...(input.retryKind ? { retryKind: input.retryKind } : {}),
      ...(input.requestTraceIntent ? { requestTraceIntent: input.requestTraceIntent } : {}),
    }
    this.reservations.set(id, reservation)
    this.activeReservationIds.add(id)
    this.requestsStarted += 1
    this.taskRequests.set(input.taskId, (this.taskRequests.get(input.taskId) ?? 0) + 1)
    // 已通过预占，清除该任务待确认的旧检查快照。
    this.pendingLegacyChecks.delete(input.taskId)
    const publicReservation: RequestReservation = {
      id: reservation.id,
      taskId: reservation.taskId,
      agentId: reservation.agentId,
      ownership: reservation.ownership,
      estimatedInputTokens: reservation.estimatedInputTokens,
      estimatedOutputTokens: reservation.estimatedOutputTokens,
      reservedCostCny: reservation.reservedCostCny,
      createdAt: reservation.createdAt,
      state: reservation.state,
      ...(reservation.requestId ? { requestId: reservation.requestId } : {}),
      ...(reservation.requestKind ? { requestKind: reservation.requestKind } : {}),
      ...(reservation.retryKind ? { retryKind: reservation.retryKind } : {}),
      ...(reservation.requestTraceIntent ? { requestTraceIntent: reservation.requestTraceIntent } : {}),
    }
    return { allowed: true, reservationId: id, reservation: publicReservation }
  }

  /**
   * 兼容旧调用：若传入 reservationId 则确认已预占请求；否则按最近一次 beforeRequest
   * 的估算创建在途预占。旧链路在随后的 recordUsage 中自动关闭该预占。
   */
  recordRequestStart(taskId: string, reservationId?: string): string | undefined {
    if (reservationId) {
      const existing = this.reservations.get(reservationId)
      if (existing && existing.state === 'active') return reservationId
      return undefined
    }
    const pending = this.pendingLegacyChecks.get(taskId)
    this.pendingLegacyChecks.delete(taskId)
    this.reservationSequence += 1
    const id = `${this.instanceId}-res-${this.reservationSequence}`
    const estimatedInputTokens = pending?.estimatedInputTokens ?? 0
    const estimatedOutputTokens = pending?.estimatedOutputTokens ?? 0
    const reservation: InternalReservation = {
      id,
      taskId,
      agentId: 'main',
      ownership: 'main',
      estimatedInputTokens,
      estimatedOutputTokens,
      reservedCostCny: this.reservationCost({
        estimatedInputTokens,
        estimatedOutputTokens,
        ...(pending?.estimatedCostCny !== undefined ? { estimatedCostCny: pending.estimatedCostCny } : {}),
      }),
      createdAt: this.now(),
      state: 'active',
      legacy: true,
      reliable: true,
      recordId: `${this.instanceId}-record-${this.reservationSequence}`,
    }
    this.reservations.set(id, reservation)
    this.activeReservationIds.add(id)
    this.requestsStarted += 1
    this.taskRequests.set(taskId, (this.taskRequests.get(taskId) ?? 0) + 1)
    return id
  }

  /** 请求完成：按实际 usage 结算；结算后清掉在途预占，重复结算幂等忽略。 */
  settleRequest(reservationId: string, settlement: SettlementInput = {}): SettlementResult {
    const reservation = this.reservations.get(reservationId)
    if (!reservation) {
      return {
        found: false,
        settled: false,
        duplicate: false,
        stopped: this.stopped,
        ...(this.stopReason ? { reason: this.stopReason } : {}),
      }
    }
    if (reservation.state === 'settled') {
      this.duplicateSettlements += 1
      return {
        found: true,
        settled: false,
        duplicate: true,
        stopped: this.stopped,
        ...(this.stopReason ? { reason: this.stopReason } : {}),
      }
    }
    if (reservation.state === 'released') {
      this.duplicateSettlements += 1
      return {
        found: true,
        settled: false,
        duplicate: true,
        stopped: this.stopped,
        ...(this.stopReason ? { reason: this.stopReason } : { reason: '预占已释放，忽略迟到结算' }),
      }
    }
    reservation.state = 'settled'
    this.activeReservationIds.delete(reservationId)
    this.settledRequests += 1

    const rawUsage = settlement.usage
    const hasNumericUsage =
      Boolean(rawUsage) &&
      typeof rawUsage?.inputTokens === 'number' &&
      Number.isFinite(rawUsage.inputTokens) &&
      rawUsage.inputTokens >= 0 &&
      typeof rawUsage?.outputTokens === 'number' &&
      Number.isFinite(rawUsage.outputTokens) &&
      rawUsage.outputTokens >= 0
    const usageReported = settlement.usageReported === false ? false : hasNumericUsage
    const inputTokens = usageReported
      ? Math.max(0, Math.floor(rawUsage?.inputTokens ?? 0))
      : reservation.estimatedInputTokens
    const outputTokens = usageReported
      ? Math.max(0, Math.floor(rawUsage?.outputTokens ?? 0))
      : reservation.estimatedOutputTokens
    const cacheReadTokens = usageReported ? Math.max(0, Math.floor(rawUsage?.cacheReadTokens ?? 0)) : 0
    const cacheWriteTokens = usageReported ? Math.max(0, Math.floor(rawUsage?.cacheWriteTokens ?? 0)) : 0
    const cacheWrite5mTokens = usageReported
      ? Math.max(0, Math.floor(rawUsage?.cacheWrite5mTokens ?? 0))
      : 0
    const cacheWrite1hTokens = usageReported
      ? Math.max(0, Math.floor(rawUsage?.cacheWrite1hTokens ?? 0))
      : 0
    const reasoningTokens = usageReported ? Math.max(0, Math.floor(rawUsage?.reasoningTokens ?? 0)) : 0
    const providerCost =
      typeof rawUsage?.providerCostCny === 'number' && Number.isFinite(rawUsage.providerCostCny)
        ? rawUsage.providerCostCny
        : typeof settlement.providerCostCny === 'number' && Number.isFinite(settlement.providerCostCny)
          ? settlement.providerCostCny
          : null
    const unknownBillingItems = usageReported ? rawUsage?.unknownBillingItems : undefined
    const rawCostInfo = usageReported ? rawUsage?.costInfo : undefined
    const unknownBillingDiagnostics =
      (usageReported ? rawUsage?.unknownBillingDiagnostics : undefined) ??
      rawCostInfo?.unknownBillingDiagnostics

    const base: ParsedUsageRecord = {
      id: reservation.recordId,
      taskId: reservation.taskId,
      agentId: reservation.agentId,
      ownership: reservation.ownership,
      ...(reservation.requestKind ? { requestKind: reservation.requestKind } : {}),
      ...(reservation.retryKind ? { retryKind: reservation.retryKind } : {}),
      ...(reservation.requestTraceIntent ? { requestTraceIntent: reservation.requestTraceIntent } : {}),
      source:
        settlement.source ??
        (providerCost !== null ? 'provider-cost' : usageReported ? 'provider-reported' : 'price-estimate'),
      ...(settlement.providerRequestId ?? rawUsage?.providerRequestId
        ? { providerRequestId: settlement.providerRequestId ?? rawUsage?.providerRequestId }
        : {}),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(rawUsage?.cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens } : {}),
      ...(rawUsage?.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
      reasoningTokens,
      ...(rawUsage?.meteringValues ? { meteringValues: rawUsage.meteringValues } : {}),
      providerCostCny: providerCost,
      timestamp: this.now(),
      ...(usageReported
        ? {}
        : { usageMissing: true, ...(settlement.error ? { note: settlement.error } : {}) }),
      ...(unknownBillingItems && unknownBillingItems.length > 0 ? { unknownBillingItems } : {}),
      ...(unknownBillingDiagnostics && unknownBillingDiagnostics.length > 0
        ? { unknownBillingDiagnostics }
        : {}),
      ...(rawCostInfo ? { costInfo: rawCostInfo } : {}),
    }
    const resolvedCost = resolveRecordCost(base, this.limits.pricing, this.limits.billing)
    base.estimatedCostCny = resolvedCost.localEstimateCny
    base.costBasis = resolvedCost.basis
    base.billingMode = resolvedCost.billingMode
    if (resolvedCost.providerReportedZero) base.providerReportedZeroCost = true
    if (resolvedCost.allowance?.consumed) base.subscriptionAllowanceConsumed = true
    if (resolvedCost.listCostCny !== null) base.providerListCostCny = resolvedCost.listCostCny
    if (!usageReported) base.usageMissing = true
    this.records.push(base)
    this.refreshSummary()

    let taskStopped: string | undefined
    const taskAfter = this.settledTaskUsage(reservation.taskId)
    const tokenLimits = this.taskTokenLimits(reservation.taskId)
    if (tokenLimits) {
      if (tokenLimits.input !== undefined && taskAfter.input > tokenLimits.input) {
        taskStopped = `任务 ${reservation.taskId} 输入 Token 超限`
      }
      if (tokenLimits.output !== undefined && taskAfter.output > tokenLimits.output) {
        taskStopped = `任务 ${reservation.taskId} 输出 Token 超限`
      }
      if (tokenLimits.total !== undefined && taskAfter.input + taskAfter.output > tokenLimits.total) {
        taskStopped = `任务 ${reservation.taskId} 总 Token 超限`
      }
    }
    if (taskStopped) {
      this.taskStops.set(reservation.taskId, taskStopped)
      this.taskStopCodes.set(reservation.taskId, 'TASK_TOKEN_LIMIT')
    }
    const taskCostLimit = this.taskCostLimit(reservation.taskId)
    if (taskCostLimit !== undefined && taskAfter.cost > taskCostLimit) {
      taskStopped = `任务 ${reservation.taskId} 费用超过单任务上限`
      this.taskStops.set(reservation.taskId, taskStopped)
      this.taskStopCodes.set(reservation.taskId, 'TASK_COST_LIMIT')
    }
    if (this.limits.strictCostCap && (taskAfter.unknown || this.summary.costUnknown)) {
      const reason = !usageReported
        ? '严格费用上限模式下 Provider 未返回 usage，无法确认实际费用，停止后续调用'
        : '严格费用上限模式下出现费用未知记录，停止后续调用'
      this.stop(reason, 'COST_UNKNOWN')
    }
    if (
      this.limits.maxTotalCostCny !== undefined &&
      this.summary.effectiveCostCny > this.limits.maxTotalCostCny
    ) {
      this.stop(
        `总费用 ${this.summary.effectiveCostCny.toFixed(6)} 超过上限 ${this.limits.maxTotalCostCny} 元`,
        'TOTAL_COST_LIMIT',
      )
    }
    if (
      this.limits.maxTotalInputTokens !== undefined &&
      this.summary.inputTokens > this.limits.maxTotalInputTokens
    ) {
      this.stop(`总输入 Token ${this.summary.inputTokens} 超过上限`, 'TOTAL_INPUT_LIMIT')
    }
    if (
      this.limits.maxTotalOutputTokens !== undefined &&
      this.summary.outputTokens > this.limits.maxTotalOutputTokens
    ) {
      this.stop(`总输出 Token ${this.summary.outputTokens} 超过上限`, 'TOTAL_OUTPUT_LIMIT')
    }
    if (this.limits.maxDurationMs !== undefined && this.elapsedMs() > this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限 ${this.limits.maxDurationMs}ms`, 'DURATION_LIMIT')
    }

    const reservedCost = reservation.reservedCostCny ?? 0
    const actualCost = recordCostCny(base, this.limits.pricing, this.limits.billing) ?? 0
    const overReservation = {
      inputTokens: Math.max(0, inputTokens - reservation.estimatedInputTokens),
      outputTokens: Math.max(0, outputTokens - reservation.estimatedOutputTokens),
      costCny: Math.max(0, actualCost - reservedCost),
    }
    return {
      found: true,
      settled: true,
      duplicate: false,
      record: base,
      stopped: this.stopped,
      ...(this.stopReason ? { reason: this.stopReason } : {}),
      ...(taskStopped ? { taskStopped } : {}),
      overReservation,
    }
  }

  /** 请求取消/未发送时释放预占（不发往上游不产生费用）。重复释放幂等忽略。 */
  releaseRequest(reservationId: string, reason = '请求取消，释放预占'): ReleaseResult {
    const reservation = this.reservations.get(reservationId)
    if (!reservation) return { found: false, released: false, duplicate: false, reason: '未找到预占' }
    if (reservation.state !== 'active') {
      return { found: true, released: false, duplicate: true, reason: '预占已结算或已释放' }
    }
    reservation.state = 'released'
    this.activeReservationIds.delete(reservationId)
    this.releasedRequests += 1
    this.requestsStarted = Math.max(0, this.requestsStarted - 1)
    const current = this.taskRequests.get(reservation.taskId) ?? 0
    this.taskRequests.set(reservation.taskId, Math.max(0, current - 1))
    return { found: true, released: true, duplicate: false, reason }
  }

  /** 兼容旧调用：记录一条最终 usage（重复 id 忽略；同时关闭该任务最早的旧版在途预占）。 */
  recordUsage(record: ModelUsageRecord): { stopped: boolean; reason?: string; taskStopped?: string; duplicate?: boolean } {
    const duplicate = this.records.some((item) => item.id === record.id)
    if (!duplicate) this.records.push(record)
    // 旧链路 beforeRequest + recordRequestStart 后的 recordUsage 视为关闭该请求预占，避免双计。
    const legacyActive = this.activeReservationsFor(record.taskId).find((item) => item.legacy)
    if (legacyActive) {
      legacyActive.state = 'settled'
      this.activeReservationIds.delete(legacyActive.id)
      this.settledRequests += 1
    }
    this.refreshSummary()
    const task = this.settledTaskUsage(record.taskId)
    let taskStopped: string | undefined
    const tokenLimit = this.taskTokenLimits(record.taskId)
    if (tokenLimit) {
      if (tokenLimit.input !== undefined && task.input > tokenLimit.input) taskStopped = `任务 ${record.taskId} 输入 Token 超限`
      if (tokenLimit.output !== undefined && task.output > tokenLimit.output) taskStopped = `任务 ${record.taskId} 输出 Token 超限`
      if (tokenLimit.total !== undefined && task.input + task.output > tokenLimit.total) taskStopped = `任务 ${record.taskId} 总 Token 超限`
    }
    if (taskStopped) {
      this.taskStops.set(record.taskId, taskStopped)
      this.taskStopCodes.set(record.taskId, 'TASK_TOKEN_LIMIT')
    }
    const taskCostLimit = this.taskCostLimit(record.taskId)
    if (taskCostLimit !== undefined && task.cost > taskCostLimit) {
      taskStopped = `任务 ${record.taskId} 费用超过单任务上限`
      this.taskStops.set(record.taskId, taskStopped)
      this.taskStopCodes.set(record.taskId, 'TASK_COST_LIMIT')
    }
    if (this.limits.strictCostCap && (task.unknown || this.summary.costUnknown)) {
      this.stop('严格费用上限模式下出现费用未知记录，停止后续调用', 'COST_UNKNOWN')
    }
    if (
      this.limits.maxTotalCostCny !== undefined &&
      this.summary.effectiveCostCny > this.limits.maxTotalCostCny
    ) {
      this.stop(`总费用 ${this.summary.effectiveCostCny} 超过上限 ${this.limits.maxTotalCostCny} 元`, 'TOTAL_COST_LIMIT')
    }
    if (
      this.limits.maxTotalInputTokens !== undefined &&
      this.summary.inputTokens > this.limits.maxTotalInputTokens
    ) {
      this.stop(`总输入 Token ${this.summary.inputTokens} 超过上限`, 'TOTAL_INPUT_LIMIT')
    }
    if (
      this.limits.maxTotalOutputTokens !== undefined &&
      this.summary.outputTokens > this.limits.maxTotalOutputTokens
    ) {
      this.stop(`总输出 Token ${this.summary.outputTokens} 超过上限`, 'TOTAL_OUTPUT_LIMIT')
    }
    if (this.limits.maxDurationMs !== undefined && this.elapsedMs() > this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限 ${this.limits.maxDurationMs}ms`, 'DURATION_LIMIT')
    }
    return {
      stopped: this.stopped,
      ...(this.stopReason ? { reason: this.stopReason } : {}),
      ...(taskStopped ? { taskStopped } : {}),
      ...(duplicate ? { duplicate: true } : {}),
    }
  }

  summaryNow(): BudgetUsageSummary {
    return normalizeUsageRecords(this.records, this.limits.pricing, this.limits.billing)
  }

  /** 取某任务/运行结算后的 usage 记录（用于证据与报告，避免与请求级结算重复）。 */
  recordsForTask(taskId: string): ModelUsageRecord[] {
    return this.records.filter((record) => record.taskId === taskId)
  }

  activeRequestSnapshots(): RequestReservation[] {
    return this.activeReservationsFor().map((reservation) => ({
      id: reservation.id,
      taskId: reservation.taskId,
      agentId: reservation.agentId,
      ownership: reservation.ownership,
      estimatedInputTokens: reservation.estimatedInputTokens,
      estimatedOutputTokens: reservation.estimatedOutputTokens,
      reservedCostCny: reservation.reservedCostCny,
      createdAt: reservation.createdAt,
      state: reservation.state,
      ...(reservation.requestId ? { requestId: reservation.requestId } : {}),
      ...(reservation.requestKind ? { requestKind: reservation.requestKind } : {}),
      ...(reservation.retryKind ? { retryKind: reservation.retryKind } : {}),
      ...(reservation.requestTraceIntent ? { requestTraceIntent: reservation.requestTraceIntent } : {}),
    }))
  }

  snapshot(): BudgetSnapshot {
    const active = this.activeReservationsFor()
    let activeInput = 0
    let activeOutput = 0
    let activeCost = 0
    let activeCostUnknown = false
    for (const reservation of active) {
      activeInput += reservation.estimatedInputTokens
      activeOutput += reservation.estimatedOutputTokens
      if (reservation.reservedCostCny === null) activeCostUnknown = true
      else activeCost += reservation.reservedCostCny
    }
    const taskUsage: BudgetSnapshot['taskUsage'] = {}
    const taskIds = new Set([
      ...this.records.map((item) => item.taskId),
      ...this.taskRequests.keys(),
      ...active.map((item) => item.taskId),
    ])
    for (const taskId of taskIds) {
      const usage = this.settledTaskUsage(taskId)
      const stopReason = this.taskStops.get(taskId)
      const taskActive = this.activeReservationsFor(taskId)
      let taskActiveInput = 0
      let taskActiveOutput = 0
      let taskActiveCost = 0
      for (const reservation of taskActive) {
        taskActiveInput += reservation.estimatedInputTokens
        taskActiveOutput += reservation.estimatedOutputTokens
        taskActiveCost += reservation.reservedCostCny ?? 0
      }
      taskUsage[taskId] = {
        requests: this.taskRequests.get(taskId) ?? 0,
        inputTokens: usage.input,
        outputTokens: usage.output,
        effectiveCostCny: usage.cost,
        costUnknown: usage.unknown,
        inFlightInputTokens: taskActiveInput,
        inFlightOutputTokens: taskActiveOutput,
        inFlightCostCny: Math.round(taskActiveCost * 1_000_000) / 1_000_000,
        ...(stopReason ? { stopped: stopReason } : {}),
      }
    }
    return {
      limits: this.limits,
      stopped: this.stopped,
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      ...(this.stoppedCode ? { stopCode: this.stoppedCode } : {}),
      userStopped: this.userStoppedFlag,
      tasksStarted: this.tasksStarted,
      requestsStarted: this.requestsStarted,
      activeTasks: this.activeTasks,
      activeRequests: active.length,
      settledRequests: this.settledRequests,
      releasedRequests: this.releasedRequests,
      duplicateSettlements: this.duplicateSettlements,
      inFlight: {
        inputTokens: activeInput,
        outputTokens: activeOutput,
        reservedCostCny: Math.round(activeCost * 1_000_000) / 1_000_000,
        costUnknown: activeCostUnknown,
        reservations: this.activeRequestSnapshots().map((item) => ({
          id: item.id,
          taskId: item.taskId,
          agentId: item.agentId,
          ownership: item.ownership,
          estimatedInputTokens: item.estimatedInputTokens,
          estimatedOutputTokens: item.estimatedOutputTokens,
          reservedCostCny: item.reservedCostCny,
          createdAt: item.createdAt,
          state: item.state,
          ...(item.requestId ? { requestId: item.requestId } : {}),
          ...(item.requestKind ? { requestKind: item.requestKind } : {}),
          ...(item.retryKind ? { retryKind: item.retryKind } : {}),
          ...(item.requestTraceIntent ? { requestTraceIntent: item.requestTraceIntent } : {}),
        })),
      },
      retries: Object.fromEntries(this.retries),
      elapsedMs: this.elapsedMs(),
      usage: this.summaryNow(),
      taskUsage,
      pricingConfigured: pricingConfigured(this.limits.pricing),
      strictCostCap: this.limits.strictCostCap === true,
    }
  }
}

/** 有界并发执行（不依赖外部库）；停止后不再启动后续任务。 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<Array<{ item: T; index: number; result?: R; skipped?: boolean }>> {
  const limit = Math.max(1, Math.floor(concurrency))
  const output: Array<{ item: T; index: number; result?: R; skipped?: boolean }> = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      const item = items[index]!
      if (shouldStop?.()) {
        output[index] = { item, index, skipped: true }
        continue
      }
      const result = await worker(item, index)
      output[index] = { item, index, result }
    }
  })
  await Promise.all(runners)
  return output
}

export { DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST }
