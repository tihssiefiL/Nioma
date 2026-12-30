/**
 * 第二十二轮真实模型计费依据与费用上界。
 *
 * 原则：
 * - 官方公开价格（带来源 URL 与抓取日期）标记为 `verified-official`；
 * - 官方未公布/无法核实的渠道与模型一律标记 `UNKNOWN`，不得把本地假设写成官方价格；
 * - 本地预算使用人民币单价表，但必须不低于「官方 USD 单价 × 高峰倍率 × 保守汇率」的
 *   费用上界；低于该上界时预检失败，不能用更低的假设价格换取预检通过；
 * - 没有官方依据且用户未显式确认保守单价（`--confirm-pricing`）时状态为 `unverified`，
 *   无法建立可靠费用上界，真实执行必须被拒绝。
 */

export interface CnyPriceTable {
  inputPerMillionCny: number
  outputPerMillionCny: number
  cacheReadPerMillionCny: number
  cacheWritePerMillionCny: number
  /** 可选：5 分钟 TTL 缓存写单价（CNY/百万 Token）；未配置时按 max(缓存写单价, 输入单价×1.25) 保守取值。 */
  cacheWrite5mPerMillionCny?: number
  /** 可选：1 小时 TTL 缓存写单价（CNY/百万 Token）；未配置时按 max(缓存写单价, 输入单价×2) 保守取值。 */
  cacheWrite1hPerMillionCny?: number
  reasoningPerMillionCny: number
}

/** 缓存写 TTL 的公开兼容协议倍率（相对输入单价）：5m=1.25×，1h=2×（保守上界）。 */
export const CACHE_WRITE_TTL_MULTIPLIERS = { fiveMinute: 1.25, oneHour: 2 } as const

export interface CacheWriteEffectiveRatesCny {
  /** 聚合缓存写（未区分 TTL）的保守单价：取 max(配置值, 输入价×2)，避免低估 1h 高费率写入。 */
  aggregate: number
  /** 5 分钟 TTL 缓存写单价：取 max(配置值/缓存写价, 输入价×1.25)。 */
  fiveMinute: number
  /** 1 小时 TTL 缓存写单价：取 max(配置值/缓存写价, 输入价×2)。 */
  oneHour: number
}

/** 运行时统一缓存写有效单价（任何路径都不得低于公开兼容协议的 TTL 倍率上界）。 */
export function resolveCacheWriteRatesCny(
  table: Pick<
    CnyPriceTable,
    'inputPerMillionCny' | 'cacheWritePerMillionCny' | 'cacheWrite5mPerMillionCny' | 'cacheWrite1hPerMillionCny'
  >,
): CacheWriteEffectiveRatesCny {
  const input = finiteNonNegative(table.inputPerMillionCny) ? table.inputPerMillionCny : 0
  const configured =
    typeof table.cacheWritePerMillionCny === 'number' &&
    Number.isFinite(table.cacheWritePerMillionCny) &&
    table.cacheWritePerMillionCny >= 0
      ? table.cacheWritePerMillionCny
      : input
  const fiveConfigured =
    typeof table.cacheWrite5mPerMillionCny === 'number' &&
    Number.isFinite(table.cacheWrite5mPerMillionCny) &&
    table.cacheWrite5mPerMillionCny >= 0
      ? table.cacheWrite5mPerMillionCny
      : configured
  const oneHourConfigured =
    typeof table.cacheWrite1hPerMillionCny === 'number' &&
    Number.isFinite(table.cacheWrite1hPerMillionCny) &&
    table.cacheWrite1hPerMillionCny >= 0
      ? table.cacheWrite1hPerMillionCny
      : configured
  return {
    aggregate: Math.max(configured, input * CACHE_WRITE_TTL_MULTIPLIERS.oneHour),
    fiveMinute: Math.max(fiveConfigured, input * CACHE_WRITE_TTL_MULTIPLIERS.fiveMinute),
    oneHour: Math.max(oneHourConfigured, input * CACHE_WRITE_TTL_MULTIPLIERS.oneHour),
  }
}

/** 统一费用计算可接受的单价表（字段与 budget.PriceTable 兼容）。 */
export interface PricingTableInput {
  inputPerMillionCny?: number
  outputPerMillionCny?: number
  cacheReadPerMillionCny?: number
  cacheWritePerMillionCny?: number
  cacheWrite5mPerMillionCny?: number
  cacheWrite1hPerMillionCny?: number
  reasoningPerMillionCny?: number
}

/** 统一求解后的每百万 Token 有效费率（人民币）。 */
export interface UnifiedPriceRatesCny {
  /** 普通输入 Token 单价。 */
  input: number
  /** 普通输出 Token 单价。 */
  output: number
  /** 缓存读取单价。 */
  cacheRead: number
  /** 未区分 TTL 的聚合缓存写保守单价。 */
  cacheWriteAggregate: number
  /** 5 分钟 TTL 缓存写单价。 */
  cacheWrite5m: number
  /** 1 小时 TTL 缓存写单价。 */
  cacheWrite1h: number
  /** 推理 Token 单价。 */
  reasoning: number
  /** 输入侧（普通输入/缓存读/缓存写各 TTL）最高单价：请求预占上界使用。 */
  maxInputRate: number
  /** 输出侧（普通输出/推理）最高单价：请求预占上界使用。 */
  maxOutputRate: number
}

function validRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * 统一费率解析：所有路径（预检最坏费用、请求预占、任务限额、结算混合费用）共用。
 * 任一显式配置单价非法（负数/NaN/Infinity）或缺少必要 input/output 时返回 null，
 * 由严格费用模式拒绝调用，绝不按 0 放行。
 */
export function resolveUnifiedPriceRatesCny(table: PricingTableInput | undefined): UnifiedPriceRatesCny | null {
  if (!table) return null
  if (!validRate(table.inputPerMillionCny) || !validRate(table.outputPerMillionCny)) return null
  for (const optional of [
    table.cacheReadPerMillionCny,
    table.cacheWritePerMillionCny,
    table.cacheWrite5mPerMillionCny,
    table.cacheWrite1hPerMillionCny,
    table.reasoningPerMillionCny,
  ]) {
    if (optional !== undefined && !validRate(optional)) return null
  }
  const input = table.inputPerMillionCny
  const output = table.outputPerMillionCny
  const cacheWrite = resolveCacheWriteRatesCny({
    inputPerMillionCny: input,
    cacheWritePerMillionCny: table.cacheWritePerMillionCny ?? input,
    ...(table.cacheWrite5mPerMillionCny !== undefined
      ? { cacheWrite5mPerMillionCny: table.cacheWrite5mPerMillionCny }
      : {}),
    ...(table.cacheWrite1hPerMillionCny !== undefined
      ? { cacheWrite1hPerMillionCny: table.cacheWrite1hPerMillionCny }
      : {}),
  })
  const cacheRead = table.cacheReadPerMillionCny ?? input
  const reasoning = table.reasoningPerMillionCny ?? output
  return {
    input,
    output,
    cacheRead,
    cacheWriteAggregate: cacheWrite.aggregate,
    cacheWrite5m: cacheWrite.fiveMinute,
    cacheWrite1h: cacheWrite.oneHour,
    reasoning,
    maxInputRate: Math.max(input, cacheRead, cacheWrite.aggregate, cacheWrite.fiveMinute, cacheWrite.oneHour),
    maxOutputRate: Math.max(output, reasoning),
  }
}

export interface MixedTokenUsage {
  /** 标准计费口径的输入总 Token（含缓存读与缓存写）。 */
  inputTokens: number
  /** 标准计费口径的输出总 Token（含推理）。 */
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  reasoningTokens?: number
}

function roundCost6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function roundCost6Up(value: number): number {
  return Math.ceil(value * 1_000_000) / 1_000_000
}

/**
 * 混合 Token 实际费用（人民币）：按各分类费率精确计费且不重复累计。
 * - 缓存读不超过输入总量；缓存写 5m/1h 分项优先并各自按 TTL 费率；
 * - 聚合缓存写只对分项之外的剩余部分计费；
 * - 推理 Token 从输出总量中拆分，不重复计费；
 * - 不静默截断缓存写，避免高费率写入被低估。
 */
export function computeMixedUsageCostCny(
  usage: MixedTokenUsage,
  pricing: PricingTableInput | undefined,
): number | null {
  const rates = resolveUnifiedPriceRatesCny(pricing)
  if (!rates) return null
  const inputTokens = Math.max(0, usage.inputTokens)
  const outputTokens = Math.max(0, usage.outputTokens)
  const cacheRead = Math.min(Math.max(0, usage.cacheReadTokens ?? 0), inputTokens)
  const reportedCacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)
  const hasBreakdown = usage.cacheWrite5mTokens !== undefined || usage.cacheWrite1hTokens !== undefined
  const write5m = Math.max(0, usage.cacheWrite5mTokens ?? 0)
  const write1h = Math.max(0, usage.cacheWrite1hTokens ?? 0)
  const breakdownSum = write5m + write1h
  const cacheWriteTotal = Math.max(reportedCacheWrite, hasBreakdown ? breakdownSum : 0)
  const residualAggregateWrite = hasBreakdown ? Math.max(0, cacheWriteTotal - breakdownSum) : cacheWriteTotal
  const plainInput = Math.max(0, inputTokens - cacheRead - cacheWriteTotal)
  const reasoning = Math.min(Math.max(0, usage.reasoningTokens ?? 0), outputTokens)
  const plainOutput = Math.max(0, outputTokens - reasoning)
  const cost =
    (plainInput * rates.input +
      cacheRead * rates.cacheRead +
      write5m * rates.cacheWrite5m +
      write1h * rates.cacheWrite1h +
      residualAggregateWrite * rates.cacheWriteAggregate +
      plainOutput * rates.output +
      reasoning * rates.reasoning) /
    1_000_000
  return roundCost6(cost)
}

/**
 * 统一请求/任务费用上界（人民币）：
 * - 输入 Token 按输入侧最高费率（普通输入、缓存读、5m/1h 缓存写、聚合缓存写）计；
 * - 输出 Token 按输出侧最高费率（普通输出、推理）计；
 * - 不假设任何 Token 一定是便宜分类，因此覆盖全缓存写入/全推理的最坏情况；
 * - 微元向上取整，保证实际合法结算（分类之和等于总 Token）不超过预占上界。
 */
export function computeWorstCaseRequestCostCny(
  input: { estimatedInputTokens: number; estimatedOutputTokens: number },
  pricing: PricingTableInput | undefined,
): number | null {
  const rates = resolveUnifiedPriceRatesCny(pricing)
  if (!rates) return null
  const inputTokens = input.estimatedInputTokens
  const outputTokens = input.estimatedOutputTokens
  if (
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  ) {
    return null
  }
  const cost =
    (inputTokens * rates.maxInputRate + outputTokens * rates.maxOutputRate) / 1_000_000
  return roundCost6Up(cost)
}

export interface OfficialPricingProfile {
  provider: string
  modelId: string
  modelName: string
  currency: 'USD'
  /** 官方模型列表的输入/输出/缓存读单价（USD / 百万 Token）。 */
  inputPerMillionUsd: number
  outputPerMillionUsd: number
  cacheReadPerMillionUsd: number
  cacheWritePerMillionUsd: number | null
  /** 缓存写 TTL 计价依据说明（官方直接单价 / 兼容协议倍率推导 / 未知）。 */
  cacheWritePricingBasis?: string
  /** 5 分钟 / 1 小时 TTL 缓存写相对输入单价的倍率（公开兼容协议口径）。 */
  cacheWrite5mMultiplier?: number | null
  cacheWrite1hMultiplier?: number | null
  /** 官方高峰时段倍率（本周目录：周一至周五 UTC 01:00–04:00 与 06:00–10:00 为 2 倍）。 */
  peakMultiplier: number
  peakWindowsUtc: string[]
  billingMode: string
  billingNotes: string[]
  sources: Array<{ url: string; fetchedAt: string; what: string }>
  /** 本地保守汇率假设（不是官方报价）。 */
  fxUsdToCny: number
  fxAssumption: string
}

export const OFFICIAL_PRICING_PROFILES: Record<string, OfficialPricingProfile> = {
  'opencode-go/deepseek-v4.1-flash': {
    provider: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    modelName: 'DeepSeek V4.1 Flash 1214（Pi 目录别名 DeepSeek V4.1 Flash 1017）',
    currency: 'USD',
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    cacheReadPerMillionUsd: 0.003,
    cacheWritePerMillionUsd: null, // 官方模型列表未单列缓存写；不能用 0 作为费用上界
    cacheWritePricingBasis:
      '官方模型列表未给出该模型的 cache.write 单价；按 Anthropic 兼容协议 prompt cache TTL 公开倍率（5m=1.25× 输入、1h=2× 输入）推导保守上界',
    cacheWrite5mMultiplier: 1.25,
    cacheWrite1hMultiplier: 2,
    peakMultiplier: 2,
    peakWindowsUtc: ['周一至周五 UTC 01:00–04:00', '周一至周五 UTC 06:00–10:00'],
    billingMode: 'subscription-allowance（固定月费订阅 + 额度；可选 Use balance 回退按量余额付费）',
    billingNotes: [
      'OpenCode Go 是固定月费订阅：Go $10/月、Go Plus $40/月、Go Teams $20/成员/月；该模型 Go 计划月度使用额度 $100（Go Plus $200、Go Teams $105）。',
      '订阅额度按 5 小时（月额度 20%）/ 每周（月额度 50%）/ 每月重置；用尽后默认阻断请求，开启 Use balance 后才按工作区余额回退按量付费。',
      '官方文档说明 token 单价对 Go / Go Plus / Go Teams 相同；模型列表接口给出输入 $0.15/M、输出 $0.6/M、缓存读 $0.003/M，未单列缓存写与推理 Token 单价。',
      '官方模型列表带倍率：周一至周五 UTC 01:00–04:00 与 06:00–10:00 价格 ×2；本地上界已按 ×2 计入。',
      '汇率 1 USD = 7.3 CNY 是本地保守换算假设（非官方报价）；推理 Token 按输出单价保守估算。',
      '缓存写：官方模型列表未单列该模型的 cache.write 单价；协议层存在 cache_write_5m / cache_write_1h 等 TTL 分项，按兼容协议公开倍率（5m=1.25× 输入、1h=2× 输入）取保守上界，禁止按 0 或单倍输入价低估。',
    ],
    sources: [
      {
        url: 'https://opencode.ai/docs/console/go/',
        fetchedAt: '2026-12-29',
        what: '订阅方案与月度额度、5 小时/每周/每月限额、token 单价说明、Use balance 按量回退',
      },
      {
        url: 'https://opencode.ai/inference/go/v1/models',
        fetchedAt: '2026-12-29',
        what: '模型 deepseek-v4.1-flash 的输入/输出/缓存读单价、高峰倍率与 go.monthly_usage',
      },
    ],
    fxUsdToCny: 7.3,
    fxAssumption: '保守汇率假设（非官方报价）',
  },
}

export interface PricingDerivedCeilingCny {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite5m: number
  cacheWrite1h: number
  reasoning: number
}

export interface PricingProvenance {
  status: 'verified-official' | 'user-confirmed' | 'unverified'
  officialStatus: 'VERIFIED' | 'UNKNOWN'
  appliesTo: { channelId: string; provider: string; modelId: string } | null
  configuredCny: CnyPriceTable
  official: (OfficialPricingProfile & { derivedCnyCeiling: PricingDerivedCeilingCny }) | null
  checks: Array<{ id: string; passed: boolean; detail: string }>
  notes: string[]
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0
}

export function resolvePricingProvenance(args: {
  target: { channelId: string; provider: string; modelId: string } | null
  table: CnyPriceTable
  confirmPricing: boolean
  priceOverrides: { input: boolean; output: boolean }
}): PricingProvenance {
  const { table, target } = args
  const notes: string[] = []
  if (args.priceOverrides.input || args.priceOverrides.output) {
    notes.push(
      `人民币单价由命令行覆盖：input=${table.inputPerMillionCny}、output=${table.outputPerMillionCny}（缓存/推理沿用配置表）`,
    )
  }
  if (!target) {
    return {
      status: 'unverified',
      officialStatus: 'UNKNOWN',
      appliesTo: null,
      configuredCny: table,
      official: null,
      checks: [{ id: 'pricing-target', passed: false, detail: '未解析到渠道/模型，无法匹配价格配置' }],
      notes: [...notes, '价格配置必须与选中渠道和模型匹配；当前没有可用目标，无法建立费用上界'],
    }
  }
  const appliesTo = { channelId: target.channelId, provider: target.provider, modelId: target.modelId }
  const profile = OFFICIAL_PRICING_PROFILES[`${target.provider}/${target.modelId}`] ?? null
  if (!profile) {
    if (!args.confirmPricing) {
      return {
        status: 'unverified',
        officialStatus: 'UNKNOWN',
        appliesTo,
        configuredCny: table,
        official: null,
        checks: [
          {
            id: 'pricing-official',
            passed: false,
            detail: `官方价格未核实（UNKNOWN）：渠道/模型 ${target.provider}/${target.modelId} 没有可核实的官方价目；无法建立可靠费用上界（可用 --confirm-pricing 显式确认保守单价后再评估真实执行）`,
          },
        ],
        notes: [...notes, '未找到该渠道/模型的官方价目，状态标记 UNKNOWN；不得把本地保守假设描述为官方实际价格'],
      }
    }
    const configuredOk =
      finiteNonNegative(table.inputPerMillionCny) &&
      finiteNonNegative(table.outputPerMillionCny) &&
      finiteNonNegative(table.cacheReadPerMillionCny) &&
      finiteNonNegative(table.cacheWritePerMillionCny) &&
      (table.cacheWrite5mPerMillionCny === undefined ||
        finiteNonNegative(table.cacheWrite5mPerMillionCny)) &&
      (table.cacheWrite1hPerMillionCny === undefined ||
        finiteNonNegative(table.cacheWrite1hPerMillionCny)) &&
      finiteNonNegative(table.reasoningPerMillionCny)
    return {
      status: configuredOk ? 'user-confirmed' : 'unverified',
      officialStatus: 'UNKNOWN',
      appliesTo,
      configuredCny: table,
      official: null,
      checks: [
        {
          id: 'pricing-official',
          passed: configuredOk,
          detail: configuredOk
            ? `官方价格未核实（UNKNOWN）；已由用户显式确认保守单价：input=${table.inputPerMillionCny}、output=${table.outputPerMillionCny}（非官方报价）`
            : `官方价格未核实（UNKNOWN）且确认的人民币单价非法：input=${table.inputPerMillionCny}、output=${table.outputPerMillionCny}`,
        },
      ],
      notes: [...notes, '状态为 user-confirmed（非官方核实）：费用上界基于用户确认的保守单价，不代表官方实际计费'],
    }
  }
  const peak = profile.peakMultiplier
  const fx = profile.fxUsdToCny
  const inputCeiling = round4(profile.inputPerMillionUsd * peak * fx)
  const outputCeiling = round4(profile.outputPerMillionUsd * peak * fx)
  const cacheReadCeiling = round4(profile.cacheReadPerMillionUsd * peak * fx)
  const cacheWrite5mCeiling = round4(
    inputCeiling * (profile.cacheWrite5mMultiplier ?? CACHE_WRITE_TTL_MULTIPLIERS.fiveMinute),
  )
  const cacheWrite1hCeiling = round4(
    inputCeiling * (profile.cacheWrite1hMultiplier ?? CACHE_WRITE_TTL_MULTIPLIERS.oneHour),
  )
  const cacheWriteCeiling =
    profile.cacheWritePerMillionUsd === null
      ? Math.max(inputCeiling, cacheWrite1hCeiling)
      : round4(profile.cacheWritePerMillionUsd * peak * fx)
  const reasoningCeiling = outputCeiling
  const derived: PricingDerivedCeilingCny = {
    input: inputCeiling,
    output: outputCeiling,
    cacheRead: cacheReadCeiling,
    cacheWrite: cacheWriteCeiling,
    cacheWrite5m: cacheWrite5mCeiling,
    cacheWrite1h: cacheWrite1hCeiling,
    reasoning: reasoningCeiling,
  }
  const checks: PricingProvenance['checks'] = []
  const compare = (id: string, label: string, configured: number, ceiling: number): void => {
    const passed = Number.isFinite(configured) && configured >= ceiling
    checks.push({
      id,
      passed,
      detail: passed
        ? `${label} 配置 ${configured} CNY/M ≥ 官方上界 ${ceiling} CNY/M`
        : `${label} 配置 ${configured} CNY/M 低于官方价格上界 ${ceiling} CNY/M（USD ${profile.currency} 单价 × 高峰 ${peak}× × 汇率 ${fx}），不允许降低费用上界`,
    })
  }
  const effectiveCacheWrite = resolveCacheWriteRatesCny({
    inputPerMillionCny: table.inputPerMillionCny,
    cacheWritePerMillionCny: table.cacheWritePerMillionCny,
    ...(table.cacheWrite5mPerMillionCny !== undefined
      ? { cacheWrite5mPerMillionCny: table.cacheWrite5mPerMillionCny }
      : {}),
    ...(table.cacheWrite1hPerMillionCny !== undefined
      ? { cacheWrite1hPerMillionCny: table.cacheWrite1hPerMillionCny }
      : {}),
  })
  compare('pricing-input', '输入单价', table.inputPerMillionCny, inputCeiling)
  compare('pricing-output', '输出单价', table.outputPerMillionCny, outputCeiling)
  compare('pricing-cache-read', '缓存读单价', table.cacheReadPerMillionCny, cacheReadCeiling)
  compare('pricing-cache-write', '缓存写单价（聚合有效保守值）', effectiveCacheWrite.aggregate, cacheWriteCeiling)
  compare('pricing-cache-write-5m', '缓存写 5m 有效保守单价', effectiveCacheWrite.fiveMinute, cacheWrite5mCeiling)
  compare('pricing-cache-write-1h', '缓存写 1h 有效保守单价', effectiveCacheWrite.oneHour, cacheWrite1hCeiling)
  compare('pricing-reasoning', '推理单价', table.reasoningPerMillionCny, reasoningCeiling)
  const allPassed = checks.every((item) => item.passed)
  return {
    status: allPassed ? 'verified-official' : 'unverified',
    officialStatus: 'VERIFIED',
    appliesTo,
    configuredCny: table,
    official: { ...profile, derivedCnyCeiling: derived },
    checks,
    notes: [
      ...notes,
      `官方价格已核实（来源见 sources，抓取日期 ${profile.sources[0]?.fetchedAt ?? 'UNKNOWN'}）；官方计价币种为 USD，本地预算使用保守人民币上界（含高峰倍率与保守汇率假设）`,
      ...profile.billingNotes,
    ],
  }
}

/** 预检摘要：检查是否通过（verified-official 或 user-confirmed 且所有上界比较通过）。 */
export function pricingProvenancePassed(provenance: PricingProvenance): boolean {
  if (provenance.status === 'unverified') return false
  return provenance.checks.every((item) => item.passed)
}
