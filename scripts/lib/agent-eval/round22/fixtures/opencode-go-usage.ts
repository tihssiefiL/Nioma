/**
 * OpenCode Go usage 夹具（Round 22.2 第五/七/十一阶段）。
 *
 * 所有夹具严格区分「真实观测值」与「合成值」，不得把合成值写成真实观测：
 * - 第四阶段真实响应（stage4）：仅字段结构与标准 Token 数值可核实
 *   （输入 10340、输出 88、缓存读 512、推理 8，见 failure-diagnosis.json）；
 *   opencode.list_cost / allowance 的具体数值未持久化，以下使用**明确标注的合成值**。
 * - 第六阶段真实响应（stage6）：输入 10340、输出 134、缓存读 0、推理 8，
 *   opencode.list_cost=0.0016314、opencode.allowance=0.00097884 来自 request-diagnostics；
 *   billing_source 的字符串值未持久化，以下使用合成字符串 'subscription'。
 * - 第十阶段真实宿主响应（stage10）：输入 10339、输出 96、缓存读 4096、推理 8，
 *   opencode.list_cost=0.00201268、opencode.allowance=0.00120761 来自 request-diagnostics；
 *   cache_write_5m / cache_write_1h 的具体数值**未持久化**，以下使用明确标注的合成值。
 */
export const OPENCODE_GO_A1_USAGE_FIXTURE_PROVENANCE = {
  origin: 'synthetic-fixture-from-redacted-real-field-structure',
  realEvidence: 'raw/round22.2-stage4-a1-real-run/task-A1.json（字段结构与标准 Token 数值）',
  syntheticFields: [
    'opencode.list_cost',
    'opencode.allowance',
    'opencode.tokens.input',
    'opencode.tokens.output',
    'opencode.tokens.cache_read',
  ],
  note: 'opencode.* 数值为合成值，不代表真实 A1 响应的实际数值；不得在报告中写成真实观测值。',
} as const

export const OPENCODE_GO_STAGE4_USAGE_PROVENANCE = {
  realFields: {
    promptTokens: 10340,
    completionTokens: 88,
    cacheReadTokens: 512,
    reasoningTokens: 8,
    providerCost: 0,
    fieldNames: [
      'opencode.list_cost',
      'opencode.allowance',
      'opencode.tokens.input',
      'opencode.tokens.output',
      'opencode.tokens.reasoning',
      'opencode.tokens.cache_read',
    ],
  },
  syntheticFields: ['opencode.list_cost', 'opencode.allowance'],
  note: 'list_cost / allowance 的真实数值在第四阶段未持久化，此夹具使用明确标注的合成值。',
} as const

export const OPENCODE_GO_STAGE6_USAGE_PROVENANCE = {
  realFields: {
    promptTokens: 10340,
    completionTokens: 134,
    cacheReadTokens: 0,
    reasoningTokens: 8,
    providerCost: 0,
    listCostUsd: 0.0016314,
    allowance: 0.00097884,
    fieldNames: ['opencode.billing_source'],
  },
  syntheticFields: ['opencode.billing_source（字符串值，真实值未持久化）'],
  note: 'billing_source 使用合成字符串 subscription 以匹配非空字符串结构。',
} as const

export const OPENCODE_GO_STAGE10_USAGE_PROVENANCE = {
  realFields: {
    promptTokens: 10339,
    completionTokens: 96,
    cacheReadTokens: 4096,
    reasoningTokens: 8,
    providerCost: 0,
    listCostUsd: 0.00201268,
    allowance: 0.00120761,
    fieldNames: ['opencode.tokens.cache_write_5m', 'opencode.tokens.cache_write_1h'],
  },
  syntheticFields: [
    'opencode.tokens.cache_write_5m（真实数值未持久化）',
    'opencode.tokens.cache_write_1h（真实数值未持久化）',
    'opencode.billing_source（真实值未持久化）',
  ],
  note: '第十阶段真实证据只保留了 cache_write_5m/cache_write_1h 的字段名与 number 类型，未保留数值；夹具默认值均为合成样例，不得当作真实观测值。',
} as const

/** 与真实 A1 响应字段结构一致的合成 usage（标准 + OpenCode 扩展 + provider cost=0）。 */
export function opencodeGoA1SyntheticUsage(options: {
  /** 合成标价成本（USD/request），默认 0.003057（高峰 ×2 列表价近似）。 */
  listCostUsd?: number
  /** 合成订阅额度数值（非真实值，仅用于表示存在额度消耗）。 */
  allowance?: number
  /** 合成 provider 报告费用（默认 0，模拟真实运行中 provider 返回 cost=0）。 */
  providerCost?: number
  /** 合成 billing_source 元数据（Round 22.2 第六阶段真实 A1 响应出现该字段名；字段值未持久化，传入值为合成）。 */
  billingSource?: string
  promptTokens?: number
  completionTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
  /** 仅在显式传入时注入 cache_write_5m / cache_write_1h / cache_write 聚合字段。 */
  cacheWriteTokens?: number
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  /** 控制 tokens.input 是否按「去缓存读」口径（默认 true，与 stage4 夹具一致）。 */
  subtractCacheReadFromInput?: boolean
} = {}): Record<string, unknown> {
  const prompt = options.promptTokens ?? 10340
  const completion = options.completionTokens ?? 88
  const cacheRead = options.cacheReadTokens ?? 512
  const reasoning = options.reasoningTokens ?? 8
  const listCost = options.listCostUsd ?? 0.003057
  const subtractCacheRead = options.subtractCacheReadFromInput ?? true
  const totalCacheWrite =
    options.cacheWriteTokens ??
    (options.cacheWrite5mTokens !== undefined || options.cacheWrite1hTokens !== undefined
      ? (options.cacheWrite5mTokens ?? 0) + (options.cacheWrite1hTokens ?? 0)
      : 0)
  const tokens: Record<string, unknown> = {
    input: Math.max(0, subtractCacheRead ? prompt - cacheRead - totalCacheWrite : prompt),
    output: Math.max(0, completion - reasoning),
    reasoning,
    cache_read: cacheRead,
  }
  if (options.cacheWriteTokens !== undefined) tokens.cache_write = options.cacheWriteTokens
  if (options.cacheWrite5mTokens !== undefined) tokens.cache_write_5m = options.cacheWrite5mTokens
  if (options.cacheWrite1hTokens !== undefined) tokens.cache_write_1h = options.cacheWrite1hTokens
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cacheRead },
    completion_tokens_details: { reasoning_tokens: reasoning },
    cost: options.providerCost ?? 0,
    opencode: {
      list_cost: listCost,
      allowance: options.allowance ?? listCost,
      tokens,
      ...(options.billingSource ? { billing_source: options.billingSource } : {}),
    },
  }
}

/** 第四阶段真实响应结构回放夹具（数值：标准 Token 真实；list_cost/allowance 合成）。 */
export function opencodeGoStage4Usage(): Record<string, unknown> {
  return opencodeGoA1SyntheticUsage({
    promptTokens: 10340,
    completionTokens: 88,
    cacheReadTokens: 512,
    reasoningTokens: 8,
    providerCost: 0,
    // 合成值（真实 list_cost/allowance 未持久化）
    listCostUsd: 0.0025,
    allowance: 0.0015,
    subtractCacheReadFromInput: true,
  })
}

/** 第六阶段真实响应结构回放夹具（标准 Token 与 list_cost/allowance 数值真实；billing_source 合成）。 */
export function opencodeGoStage6Usage(): Record<string, unknown> {
  return opencodeGoA1SyntheticUsage({
    promptTokens: 10340,
    completionTokens: 134,
    cacheReadTokens: 0,
    reasoningTokens: 8,
    providerCost: 0,
    listCostUsd: 0.0016314,
    allowance: 0.00097884,
    billingSource: 'subscription', // 合成字符串值（真实值未持久化）
    subtractCacheReadFromInput: true,
  })
}

/**
 * 第十阶段真实宿主响应结构回放夹具。
 * 标准 Token / list_cost / allowance 来自真实 request-diagnostics；
 * cache_write_5m / cache_write_1h 数值未持久化，默认使用明确标注的合成值。
 */
export function opencodeGoStage10Usage(options: {
  /** 传 null 表示省略该字段；默认合成值 320。 */
  cacheWrite5mTokens?: number | null
  /** 传 null 表示省略该字段；默认合成值 128。 */
  cacheWrite1hTokens?: number | null
  cacheWriteTokens?: number
  billingSource?: string
} = {}): Record<string, unknown> {
  const has5m = options.cacheWrite5mTokens !== null
  const has1h = options.cacheWrite1hTokens !== null
  return opencodeGoA1SyntheticUsage({
    promptTokens: 10339,
    completionTokens: 96,
    cacheReadTokens: 4096,
    reasoningTokens: 8,
    providerCost: 0,
    listCostUsd: 0.00201268,
    allowance: 0.00120761,
    billingSource: options.billingSource ?? 'subscription', // 合成值（真实值未持久化）
    ...(has5m ? { cacheWrite5mTokens: options.cacheWrite5mTokens ?? 320 } : {}), // 合成值
    ...(has1h ? { cacheWrite1hTokens: options.cacheWrite1hTokens ?? 128 } : {}), // 合成值
    ...(options.cacheWriteTokens !== undefined ? { cacheWriteTokens: options.cacheWriteTokens } : {}),
    subtractCacheReadFromInput: true,
  })
}
