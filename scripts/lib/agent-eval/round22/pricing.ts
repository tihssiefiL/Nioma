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
  reasoningPerMillionCny: number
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
    cacheWritePerMillionUsd: 0, // 官方模型列表未单列缓存写；Pi 内置目录记为 0，本地上界按输入单价保守处理
    peakMultiplier: 2,
    peakWindowsUtc: ['周一至周五 UTC 01:00–04:00', '周一至周五 UTC 06:00–10:00'],
    billingMode: 'subscription-allowance（固定月费订阅 + 额度；可选 Use balance 回退按量余额付费）',
    billingNotes: [
      'OpenCode Go 是固定月费订阅：Go $10/月、Go Plus $40/月、Go Teams $20/成员/月；该模型 Go 计划月度使用额度 $100（Go Plus $200、Go Teams $105）。',
      '订阅额度按 5 小时（月额度 20%）/ 每周（月额度 50%）/ 每月重置；用尽后默认阻断请求，开启 Use balance 后才按工作区余额回退按量付费。',
      '官方文档说明 token 单价对 Go / Go Plus / Go Teams 相同；模型列表接口给出输入 $0.15/M、输出 $0.6/M、缓存读 $0.003/M，未单列缓存写与推理 Token 单价。',
      '官方模型列表带倍率：周一至周五 UTC 01:00–04:00 与 06:00–10:00 价格 ×2；本地上界已按 ×2 计入。',
      '汇率 1 USD = 7.3 CNY 是本地保守换算假设（非官方报价）；缓存写与推理 Token 分别按输入/输出单价保守估算。',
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
  const cacheWriteCeiling =
    profile.cacheWritePerMillionUsd === null ? inputCeiling : round4(profile.cacheWritePerMillionUsd * peak * fx)
  const reasoningCeiling = outputCeiling
  const derived: PricingDerivedCeilingCny = {
    input: inputCeiling,
    output: outputCeiling,
    cacheRead: cacheReadCeiling,
    cacheWrite: cacheWriteCeiling,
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
  compare('pricing-input', '输入单价', table.inputPerMillionCny, inputCeiling)
  compare('pricing-output', '输出单价', table.outputPerMillionCny, outputCeiling)
  compare('pricing-cache-read', '缓存读单价', table.cacheReadPerMillionCny, cacheReadCeiling)
  compare('pricing-cache-write', '缓存写单价', table.cacheWritePerMillionCny, cacheWriteCeiling)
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
