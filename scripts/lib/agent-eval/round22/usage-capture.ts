/**
 * 第二十二轮：从 Provider 响应（SSE 流式 / 普通 JSON / Anthropic 兼容）中提取 usage。
 *
 * Round 22.2 第五阶段：
 * - 区分标准 usage 字段与 Provider 扩展 usage（OpenCode Go `usage.opencode.*`）；
 * - 扩展字段按显式注册表解析并与标准字段交叉校验，绝不重复累计 Token；
 * - 费用字段保留「金额 + 货币 + 来源类型 + 单位 + 可信度 + 适用渠道」，
 *   未确认货币的费用不得直接当作人民币使用；
 * - 未注册的计费字段继续进入 unknownBillingItems（严格预算模式拒绝继续调用）；
 * - 未知费用、字段冲突、计量缺失均保持严格保护，不按 0 费用放行。
 */
import type {
  BillingMode,
  CostConfidence,
  CostCurrency,
  CostSourceType,
  UsageAllowanceInfo,
  UsageCostInfo,
  UsageCostReport,
} from './types'

export interface ProviderExtensionFieldMetadata {
  field: string
  role: string
  unit: string
  source: string
  confidence: CostConfidence
  channelScope: string
  note?: string
}

export interface CapturedProviderUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  /** 仅在费用货币明确（CNY 或带明确汇率的 USD）时提供；0 不代表零成本，预算按结构化 costInfo 结算。 */
  providerCostCny?: number
  providerRequestId?: string
  /** Provider 返回了无法归类的费用项标记（例如只给 total_tokens 无拆分、未知货币、字段冲突）。 */
  unknownBillingItems?: string[]
  /** 结构化费用来源信息（Round 22.2 第五阶段）。 */
  costInfo?: UsageCostInfo
  /** 流式响应中断时仅捕获到部分 usage（严格模式按未知保守处理）。 */
  partialUsage?: boolean
  /** 命中的 Provider 扩展字段元数据（来源/单位/可信度/适用渠道）。 */
  providerExtensionMetadata?: ProviderExtensionFieldMetadata[]
}

export interface UsageParseContext {
  provider?: string
  billingMode?: BillingMode
  /** 仅在调用方明确配置了汇率时提供（非默认隐式换算）。 */
  fxUsdToCny?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function numberAt(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

function nested(record: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = record[key]
  return isRecord(value) ? value : null
}

const KNOWN_USAGE_NUMERIC_KEYS = new Set([
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'input_tokens',
  'output_tokens',
  'promptTokens',
  'completionTokens',
  'totalTokens',
  'inputTokens',
  'outputTokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'cached_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoning_tokens',
  'reasoningTokens',
  'prompt_cache_hit_tokens',
  'prompt_cache_miss_tokens',
  'cost',
  'total_cost',
  'provider_cost',
  'cost_cny',
  'total_cost_cny',
  'provider_cost_cny',
  'cost_usd',
  'total_cost_usd',
  'provider_cost_usd',
])

/** 标准 usage 中已确认的计费字段（用于未知字段扫描白名单，不包含 Provider 扩展字段）。 */
export const STANDARD_USAGE_NUMERIC_KEYS = KNOWN_USAGE_NUMERIC_KEYS

/**
 * OpenCode Go 扩展 usage 字段注册表（显式逐字段，不忽略整个 opencode 命名空间）。
 *
 * 字段来源：Round 22.2 第四阶段真实 A1 响应中观察到的字段结构（原始响应 body 未持久化，
 * 仅字段名与层级可确认）；单位/语义结合 OpenCode 公开文档（USD 定价与 Go 订阅额度）推断，
 * 均未在公开协议文档中逐字段正式定义，因此可信度明确标注为 inferred/unverified。
 */
export const OPENCODE_GO_USAGE_FIELD_REGISTRY: readonly ProviderExtensionFieldMetadata[] = [
  {
    field: 'usage.opencode.list_cost',
    role: 'provider-list-price',
    unit: 'USD/request（按模型列表价计算的请求标价成本，非实际扣费）',
    source: 'observed-provider-extension（Round 22.2 A1 真实响应字段结构，原始数值未持久化）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    note: '用于标价成本信息与保守对照，不作为 Provider 实际扣费金额。',
  },
  {
    field: 'usage.opencode.allowance',
    role: 'subscription-allowance',
    unit: 'UNKNOWN（Go 订阅额度消耗/剩余量，公开文档未定义字段单位）',
    source: 'observed-provider-extension（Round 22.2 A1 真实响应字段结构，原始数值未持久化）',
    confidence: 'unverified',
    channelScope: 'opencode-go',
    note: '存在非零额度消耗时必须按已确认的保守等价成本落实预算限制，不得按 cost=0 放行。',
  },
  {
    field: 'usage.opencode.tokens.input',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准输入 Token 对照，允许等于 input_tokens 或去缓存后的明文输入）',
    source: 'observed-provider-extension',
    confidence: 'inferred',
    channelScope: 'opencode-go',
  },
  {
    field: 'usage.opencode.tokens.output',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准输出 Token 对照，允许等于 completion_tokens 或去推理后的可见输出）',
    source: 'observed-provider-extension',
    confidence: 'inferred',
    channelScope: 'opencode-go',
  },
  {
    field: 'usage.opencode.tokens.reasoning',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准推理 Token 对照，不得重复累计）',
    source: 'observed-provider-extension',
    confidence: 'inferred',
    channelScope: 'opencode-go',
  },
  {
    field: 'usage.opencode.tokens.cache_read',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准缓存读 Token 对照，不得重复累计）',
    source: 'observed-provider-extension',
    confidence: 'inferred',
    channelScope: 'opencode-go',
  },
  {
    field: 'usage.opencode.tokens.cache_write',
    role: 'duplicate-token-count',
    unit: 'tokens（对称推断字段，未在真实 A1 响应中出现；若出现须与标准缓存写对照）',
    source: 'inferred-symmetric-field',
    confidence: 'inferred',
    channelScope: 'opencode-go',
  },
]

const OPENCODE_KNOWN_KEYS = new Set(['list_cost', 'allowance', 'tokens'])
const OPENCODE_TOKEN_KNOWN_KEYS = new Set(['input', 'output', 'reasoning', 'cache_read', 'cache_write'])

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function scanUnknownUsageBilling(
  record: Record<string, unknown>,
  unknown: string[],
  prefix = '',
  depth = 0,
): void {
  if (depth > 3) return
  for (const [key, value] of Object.entries(record)) {
    // opencode 命名空间由 parseOpencodeExtension 逐字段处理，不能整体忽略。
    if (prefix === '' && key === 'opencode') continue
    if (isRecord(value)) {
      scanUnknownUsageBilling(value, unknown, `${prefix}${key}.`, depth + 1)
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && !KNOWN_USAGE_NUMERIC_KEYS.has(key)) {
      unknown.push(`unclassified-usage:${prefix}${key}`)
    }
  }
}

interface CostParseResult {
  reports: UsageCostReport[]
  providerCostCny?: number
  providerReportedZero: boolean
  conflicts: string[]
}

function parseProviderCostFields(
  candidate: Record<string, unknown>,
  context: UsageParseContext,
  unknown: string[],
  conflicts: string[],
): CostParseResult {
  const fields: Array<{ key: string; value: number }> = []
  for (const key of [
    'cost',
    'total_cost',
    'provider_cost',
    'cost_cny',
    'total_cost_cny',
    'provider_cost_cny',
    'cost_usd',
    'total_cost_usd',
    'provider_cost_usd',
  ]) {
    const value = candidate[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) fields.push({ key, value })
  }
  const reports: UsageCostReport[] = []
  let providerReportedZero = false
  if (fields.length === 0) return { reports, providerReportedZero, conflicts }

  const cnyFields = fields.filter((item) => item.key.endsWith('_cny'))
  const usdFields = fields.filter((item) => item.key.endsWith('_usd'))
  const genericFields = fields.filter((item) => !item.key.endsWith('_cny') && !item.key.endsWith('_usd'))

  const pushGroup = (
    group: Array<{ key: string; value: number }>,
    currency: CostCurrency,
    unit: string,
    confidence: CostConfidence,
  ): UsageCostReport | null => {
    if (group.length === 0) return null
    const values = group.map((item) => item.value)
    const min = Math.min(...values)
    const max = Math.max(...values)
    if (max - min > 1e-9) {
      const marker = `conflicting-cost-fields:${group.map((item) => item.key).join(',')}`
      conflicts.push(marker)
      unknown.push(marker)
    }
    if (max === 0) providerReportedZero = true
    const report: UsageCostReport = {
      field: `usage.${group[0]!.key}`,
      amount: max,
      currency,
      source: 'provider-reported',
      unit,
      confidence,
      ...(context.provider === 'opencode-go' ? { channelScope: 'opencode-go' } : {}),
      ...(currency === 'UNKNOWN'
        ? { note: '未确认货币单位；非零金额不得直接折算为人民币，严格预算模式按未知计费处理。' }
        : {}),
    }
    reports.push(report)
    return report
  }

  const cny = pushGroup(cnyFields, 'CNY', 'CNY/request（字段名显式声明 CNY）', 'verified')
  const usd = pushGroup(usdFields, 'USD', 'USD/request（字段名显式声明 USD）', 'verified')
  let generic: UsageCostReport | null = null
  if (context.provider === 'opencode-go') {
    generic = pushGroup(
      genericFields,
      'USD',
      'USD/request（OpenCode 定价与内部金额为 USD 推断）',
      'inferred',
    )
  } else {
    generic = pushGroup(genericFields, 'UNKNOWN', 'UNKNOWN（通用 cost 字段未声明货币）', 'unverified')
  }

  if (generic && generic.currency === 'UNKNOWN' && generic.amount > 0) {
    const marker = `unknown-currency:${generic.field.replace(/^usage\./, '')}`
    unknown.push(marker)
  }
  if (cny && usd && cny.amount > 0 && usd.amount > 0) {
    const fx = context.fxUsdToCny
    const mismatch =
      typeof fx === 'number' && Number.isFinite(fx) && fx > 0
        ? Math.abs(usd.amount * fx - cny.amount) > Math.max(1e-6, cny.amount * 0.01)
        : true
    if (mismatch) {
      const marker = 'conflicting-cost-currencies:CNY,USD'
      conflicts.push(marker)
      unknown.push(marker)
    }
  }

  let providerCostCny: number | undefined
  if (cny) {
    providerCostCny = round6(cny.amount)
  } else if (usd) {
    const fx = context.fxUsdToCny
    if (usd.amount === 0) providerCostCny = 0
    else if (typeof fx === 'number' && Number.isFinite(fx) && fx > 0) providerCostCny = round6(usd.amount * fx)
  } else if (generic && generic.currency === 'CNY') {
    providerCostCny = round6(generic.amount)
  } else if (generic && generic.currency === 'USD') {
    const fx = context.fxUsdToCny
    if (generic.amount === 0) providerCostCny = 0
    else if (typeof fx === 'number' && Number.isFinite(fx) && fx > 0) providerCostCny = round6(generic.amount * fx)
  }
  return { reports, providerCostCny, providerReportedZero, conflicts }
}

interface OpencodeParseResult {
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  reports: UsageCostReport[]
  allowance?: UsageAllowanceInfo
  billingModeHint?: BillingMode
  metadata: ProviderExtensionFieldMetadata[]
}

function parseOpencodeExtension(
  raw: unknown,
  standard: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    reasoningTokens: number
    cacheReadExplicit: boolean
    cacheWriteExplicit: boolean
    reasoningExplicit: boolean
  },
  unknown: string[],
  conflicts: string[],
): OpencodeParseResult {
  const result: OpencodeParseResult = { reports: [], metadata: [] }
  if (raw === undefined) return result
  if (!isRecord(raw)) {
    unknown.push('unclassified-usage:opencode（非对象扩展字段）')
    return result
  }
  const metaByField = new Map(OPENCODE_GO_USAGE_FIELD_REGISTRY.map((item) => [item.field, item]))

  const conflict = (path: string, detail: string): void => {
    const marker = `conflicting-usage:${path}（${detail}）`
    conflicts.push(marker)
    unknown.push(marker)
    result.metadata.push({
      field: `usage.${path}`,
      role: 'conflict',
      unit: 'tokens',
      source: 'comparison-with-standard-usage',
      confidence: 'unverified',
      channelScope: 'opencode-go',
      note: detail,
    })
  }

  let cacheRead = standard.cacheReadTokens
  let cacheWrite = standard.cacheWriteTokens
  let reasoning = standard.reasoningTokens

  const tokens = raw.tokens
  if (tokens !== undefined) {
    if (!isRecord(tokens)) {
      unknown.push('unclassified-usage:opencode.tokens（非对象）')
    } else {
      // 先处理 cache/reasoning，便于对 input/output 的「去缓存/去推理」口径做校验。
      const knownTokenMeta = (key: string): ProviderExtensionFieldMetadata => {
        const found = metaByField.get(`usage.opencode.tokens.${key}`)
        if (found) return found
        return {
          field: `usage.opencode.tokens.${key}`,
          role: 'inferred',
          unit: 'tokens',
          source: 'inferred',
          confidence: 'unverified',
          channelScope: 'opencode-go',
        }
      }
      const cacheReadValue = tokens.cache_read
      if (typeof cacheReadValue === 'number' && Number.isFinite(cacheReadValue) && cacheReadValue >= 0) {
        if (standard.cacheReadExplicit && cacheReadValue !== standard.cacheReadTokens) {
          conflict('opencode.tokens.cache_read', `标准=${standard.cacheReadTokens},扩展=${cacheReadValue}`)
        } else if (!standard.cacheReadExplicit && cacheReadValue <= standard.inputTokens) {
          cacheRead = cacheReadValue
        }
        result.metadata.push(knownTokenMeta('cache_read'))
      } else if (cacheReadValue !== undefined) {
        unknown.push('unclassified-usage:opencode.tokens.cache_read（非数值）')
      }
      const cacheWriteValue = tokens.cache_write
      if (typeof cacheWriteValue === 'number' && Number.isFinite(cacheWriteValue) && cacheWriteValue >= 0) {
        if (standard.cacheWriteExplicit && cacheWriteValue !== standard.cacheWriteTokens) {
          conflict('opencode.tokens.cache_write', `标准=${standard.cacheWriteTokens},扩展=${cacheWriteValue}`)
        } else if (!standard.cacheWriteExplicit && cacheWriteValue <= standard.inputTokens) {
          cacheWrite = cacheWriteValue
        }
        result.metadata.push(knownTokenMeta('cache_write'))
      } else if (cacheWriteValue !== undefined) {
        unknown.push('unclassified-usage:opencode.tokens.cache_write（非数值）')
      }
      const reasoningValue = tokens.reasoning
      if (typeof reasoningValue === 'number' && Number.isFinite(reasoningValue) && reasoningValue >= 0) {
        if (standard.reasoningExplicit && reasoningValue !== standard.reasoningTokens) {
          conflict('opencode.tokens.reasoning', `标准=${standard.reasoningTokens},扩展=${reasoningValue}`)
        } else if (!standard.reasoningExplicit && reasoningValue <= standard.outputTokens) {
          reasoning = reasoningValue
        } else if (!standard.reasoningExplicit && reasoningValue > standard.outputTokens) {
          conflict('opencode.tokens.reasoning', `扩展=${reasoningValue} 超过标准输出=${standard.outputTokens}`)
        }
        result.metadata.push(knownTokenMeta('reasoning'))
      } else if (reasoningValue !== undefined) {
        unknown.push('unclassified-usage:opencode.tokens.reasoning（非数值）')
      }

      const inputValue = tokens.input
      if (typeof inputValue === 'number' && Number.isFinite(inputValue) && inputValue >= 0) {
        const expected = [standard.inputTokens, Math.max(0, standard.inputTokens - cacheRead - cacheWrite)]
        if (!expected.includes(inputValue)) {
          conflict(
            'opencode.tokens.input',
            `标准=${standard.inputTokens}（去缓存=${expected[1]}）,扩展=${inputValue}`,
          )
        }
        result.metadata.push(knownTokenMeta('input'))
      } else if (inputValue !== undefined) {
        unknown.push('unclassified-usage:opencode.tokens.input（非数值）')
      }
      const outputValue = tokens.output
      if (typeof outputValue === 'number' && Number.isFinite(outputValue) && outputValue >= 0) {
        const expected = [standard.outputTokens, Math.max(0, standard.outputTokens - reasoning)]
        if (!expected.includes(outputValue)) {
          conflict(
            'opencode.tokens.output',
            `标准=${standard.outputTokens}（去推理=${expected[1]}）,扩展=${outputValue}`,
          )
        }
        result.metadata.push(knownTokenMeta('output'))
      } else if (outputValue !== undefined) {
        unknown.push('unclassified-usage:opencode.tokens.output（非数值）')
      }

      for (const [key, value] of Object.entries(tokens)) {
        if (OPENCODE_TOKEN_KNOWN_KEYS.has(key)) continue
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
          unknown.push(`unclassified-usage:opencode.tokens.${key}`)
        } else if (isRecord(value)) {
          scanUnknownUsageBilling(value, unknown, `opencode.tokens.${key}.`)
        }
      }
    }
  }

  for (const [key, value] of Object.entries(raw)) {
    if (key === 'tokens') continue
    if (key === 'list_cost') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        result.reports.push({
          field: 'usage.opencode.list_cost',
          amount: value,
          currency: 'USD',
          source: 'provider-list-price',
          unit: 'USD/request（按模型列表价计算的请求标价成本，非实际扣费）',
          confidence: 'inferred',
          channelScope: 'opencode-go',
          note: '标价成本（list price），不是 Provider 实际扣费；实际扣费与订阅额度消耗分别记录。',
        })
        const meta = metaByField.get('usage.opencode.list_cost')
        if (meta) result.metadata.push(meta)
      } else if (value !== undefined && value !== null) {
        unknown.push('unclassified-usage:opencode.list_cost（非数值）')
      }
      continue
    }
    if (key === 'allowance') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        result.allowance = {
          field: 'usage.opencode.allowance',
          amount: value,
          consumed: value > 0,
          unit: 'UNKNOWN',
          confidence: 'unverified',
          channelScope: 'opencode-go',
          note: 'OpenCode Go 订阅额度扩展字段：公开协议未定义单位，按已确认的保守等价成本落实预算限制。',
        }
        result.billingModeHint = 'subscription'
        const meta = metaByField.get('usage.opencode.allowance')
        if (meta) result.metadata.push(meta)
      } else if (value !== undefined && value !== null) {
        unknown.push('unclassified-usage:opencode.allowance（非数值）')
      }
      continue
    }
    if (!OPENCODE_KNOWN_KEYS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        unknown.push(`unclassified-usage:opencode.${key}`)
      } else if (isRecord(value)) {
        scanUnknownUsageBilling(value, unknown, `opencode.${key}.`)
      } else if (typeof value === 'string' && value.trim() !== '') {
        unknown.push(`unclassified-usage:opencode.${key}`)
      }
    }
  }

  if (cacheRead !== standard.cacheReadTokens) result.cacheRead = cacheRead
  if (cacheWrite !== standard.cacheWriteTokens) result.cacheWrite = cacheWrite
  if (reasoning !== standard.reasoningTokens) result.reasoning = reasoning
  return result
}

interface CandidateParseResult {
  usage: CapturedProviderUsage | null
  partial: Partial<CapturedProviderUsage> | null
}

function extractFromCandidate(
  candidate: Record<string, unknown>,
  context: UsageParseContext,
): CandidateParseResult {
  const prompt = numberAt(candidate, ['prompt_tokens', 'input_tokens', 'promptTokens', 'inputTokens'])
  const completion = numberAt(candidate, ['completion_tokens', 'output_tokens', 'completionTokens', 'outputTokens'])
  const total = numberAt(candidate, ['total_tokens', 'totalTokens'])
  if (prompt === undefined && completion === undefined && total === undefined) {
    // 流式部分 usage：可能只到达了 prompt_tokens 或 output 尚未到达。
    const hasAny = numberAt(candidate, ['prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens']) !== undefined ||
      isRecord(candidate.opencode)
    if (!hasAny) return { usage: null, partial: null }
    return {
      usage: null,
      partial: {
        inputTokens: prompt ?? 0,
        outputTokens: completion ?? 0,
        partialUsage: true,
      },
    }
  }
  const promptDetails =
    nested(candidate, 'prompt_tokens_details') ?? nested(candidate, 'input_tokens_details')
  const completionDetails =
    nested(candidate, 'completion_tokens_details') ?? nested(candidate, 'output_tokens_details')
  const explicitCacheRead = numberAt(candidate, ['cache_read_input_tokens', 'cacheReadTokens', 'cached_tokens']) ??
    (promptDetails ? numberAt(promptDetails, ['cached_tokens', 'cache_read_tokens']) : undefined)
  const explicitCacheWrite =
    numberAt(candidate, ['cache_creation_input_tokens', 'cacheWriteTokens', 'cache_write_tokens']) ??
    (promptDetails ? numberAt(promptDetails, ['cache_write_tokens']) : undefined)
  const explicitReasoning = numberAt(candidate, ['reasoning_tokens', 'reasoningTokens']) ??
    (completionDetails ? numberAt(completionDetails, ['reasoning_tokens']) : undefined)
  const cacheRead = explicitCacheRead ?? 0
  const cacheWrite = explicitCacheWrite ?? 0
  const reasoning = explicitReasoning ?? 0

  let inputTokens = prompt
  let outputTokens = completion
  const unknown: string[] = []
  const conflicts: string[] = []
  if (inputTokens === undefined && total !== undefined) {
    // 只返回 total_tokens 无法区分输入/输出与缓存；按整单输入上界保守计入并标记未知计费项。
    inputTokens = total
    outputTokens = 0
    unknown.push('usage-total-tokens-only')
  }
  if (inputTokens === undefined || outputTokens === undefined) {
    return {
      usage: null,
      partial: {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        partialUsage: true,
      },
    }
  }
  if (inputTokens < 0 || outputTokens < 0) return { usage: null, partial: null }

  let effectiveCacheRead = cacheRead
  let effectiveCacheWrite = cacheWrite
  let effectiveReasoning = reasoning
  const extensionMetadata: ProviderExtensionFieldMetadata[] = []
  const extensionReports: UsageCostReport[] = []
  let allowance: UsageAllowanceInfo | undefined
  let billingModeHint: BillingMode | undefined

  if (candidate.opencode !== undefined) {
    const ext = parseOpencodeExtension(
      candidate.opencode,
      {
        inputTokens,
        outputTokens,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        cacheReadExplicit: explicitCacheRead !== undefined,
        cacheWriteExplicit: explicitCacheWrite !== undefined,
        reasoningExplicit: explicitReasoning !== undefined,
      },
      unknown,
      conflicts,
    )
    if (ext.cacheRead !== undefined) effectiveCacheRead = ext.cacheRead
    if (ext.cacheWrite !== undefined) effectiveCacheWrite = ext.cacheWrite
    if (ext.reasoning !== undefined) effectiveReasoning = ext.reasoning
    extensionReports.push(...ext.reports)
    if (ext.allowance) allowance = ext.allowance
    if (ext.billingModeHint) billingModeHint = ext.billingModeHint
    extensionMetadata.push(...ext.metadata)
  }

  if (effectiveCacheRead > inputTokens) {
    unknown.push('cache-read-exceeds-input')
    effectiveCacheRead = inputTokens
  }
  if (effectiveCacheWrite > Math.max(0, inputTokens - effectiveCacheRead)) {
    effectiveCacheWrite = Math.max(0, inputTokens - effectiveCacheRead)
  }
  if (effectiveReasoning > outputTokens) {
    // 推理 Token 大于 completion/output 总量：无法确认是否已包含在总量内，保守按相加计入并标记未知口径。
    unknown.push('reasoning-tokens-exceed-output')
    outputTokens = outputTokens + effectiveReasoning
  }

  scanUnknownUsageBilling(candidate, unknown)

  const costParsed = parseProviderCostFields(candidate, context, unknown, conflicts)
  const reports = [...costParsed.reports, ...extensionReports]
  const costInfo: UsageCostInfo = {
    reports,
    ...(allowance ? { allowance } : {}),
    ...(billingModeHint || context.billingMode
      ? { billingModeHint: billingModeHint ?? (context.billingMode === 'auto' ? undefined : context.billingMode) }
      : {}),
    ...(costParsed.providerReportedZero ? { providerReportedZero: true } : {}),
    ...(conflicts.length > 0 ? { conflicts: [...new Set(conflicts)] } : {}),
  }

  const usage: CapturedProviderUsage = {
    inputTokens,
    outputTokens,
    cacheReadTokens: effectiveCacheRead,
    cacheWriteTokens: effectiveCacheWrite,
    reasoningTokens: Math.min(effectiveReasoning, outputTokens),
    ...(costParsed.providerCostCny !== undefined ? { providerCostCny: costParsed.providerCostCny } : {}),
    ...(unknown.length > 0 ? { unknownBillingItems: [...new Set(unknown)] } : {}),
    costInfo,
    ...(extensionMetadata.length > 0
      ? { providerExtensionMetadata: [...extensionMetadata] }
      : {}),
  }
  return { usage, partial: null }
}

/** 从任意 Provider JSON 对象中提取 usage；兼容 OpenAI / Anthropic / Responses 结构。 */
export function extractUsageFromObject(
  input: unknown,
  depth = 0,
  context: UsageParseContext = {},
): CapturedProviderUsage | null {
  if (!isRecord(input) || depth > 5) return null
  const candidates: Array<Record<string, unknown>> = []
  const usage = nested(input, 'usage')
  if (usage) candidates.push(usage)
  const message = nested(input, 'message')
  if (message) {
    const messageUsage = nested(message, 'usage')
    if (messageUsage) candidates.push(messageUsage)
  }
  const response = nested(input, 'response')
  if (response) {
    const responseUsage = nested(response, 'usage')
    if (responseUsage) candidates.push(responseUsage)
  }
  const data = nested(input, 'data')
  if (data) {
    const dataUsage = nested(data, 'usage')
    if (dataUsage) candidates.push(dataUsage)
  }
  // 某些兼容渠道直接把 prompt_tokens/completion_tokens 放在顶层。
  if (numberAt(input, ['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'total_tokens']) !== undefined) {
    candidates.push(input)
  }

  let merged: CapturedProviderUsage | null = null
  for (const candidate of candidates) {
    const parsed = extractFromCandidate(candidate, context)
    if (!parsed.usage) continue
    merged = merged ? mergeUsage(merged, parsed.usage) : parsed.usage
  }
  return merged
}

/** 提取流式响应中不完整的部分 usage（用于中断诊断，仍标记未知由严格预算处理）。 */
export function extractPartialUsageFromObject(
  input: unknown,
  context: UsageParseContext = {},
): CapturedProviderUsage | null {
  if (!isRecord(input)) return null
  const candidates: Array<Record<string, unknown>> = []
  for (const key of ['usage', 'message', 'response', 'data']) {
    const value = nested(input, key)
    if (!value) continue
    if (key === 'usage') candidates.push(value)
    else {
      const inner = nested(value, 'usage')
      if (inner) candidates.push(inner)
    }
  }
  if (numberAt(input, ['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'total_tokens']) !== undefined) {
    candidates.push(input)
  }
  let partial: CapturedProviderUsage | null = null
  for (const candidate of candidates) {
    const parsed = extractFromCandidate(candidate, context)
    const usage = parsed.usage ?? (parsed.partial ? partialToUsage(parsed.partial, context) : null)
    if (!usage) continue
    partial = partial ? mergeUsage(partial, usage) : usage
  }
  return partial
}

function partialToUsage(
  partial: Partial<CapturedProviderUsage>,
  _context: UsageParseContext,
): CapturedProviderUsage {
  const unknown = ['partial-usage']
  return {
    inputTokens: Math.max(0, Math.floor(partial.inputTokens ?? 0)),
    outputTokens: Math.max(0, Math.floor(partial.outputTokens ?? 0)),
    cacheReadTokens: Math.max(0, Math.floor(partial.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, Math.floor(partial.cacheWriteTokens ?? 0)),
    reasoningTokens: Math.max(0, Math.floor(partial.reasoningTokens ?? 0)),
    unknownBillingItems: unknown,
    partialUsage: true,
    costInfo: { reports: [] },
  }
}

/** 从响应中提取 request id（用于日志/审计，不参与去重主键）。 */
export function extractProviderRequestId(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined
  for (const key of ['id', 'request_id', 'requestId']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  const response = nested(input, 'response')
  if (response) {
    for (const key of ['id', 'request_id', 'requestId']) {
      const value = response[key]
      if (typeof value === 'string' && value.trim()) return value
    }
  }
  return undefined
}

function extractFinishReason(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined
  const choices = parsed.choices
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (isRecord(choice) && typeof choice.finish_reason === 'string' && choice.finish_reason) {
        return choice.finish_reason
      }
    }
  }
  if (typeof parsed.finish_reason === 'string' && parsed.finish_reason) return parsed.finish_reason
  if (isRecord(parsed.response) && typeof parsed.response.status === 'string') return parsed.response.status
  return undefined
}

function extractToolCallNames(parsed: unknown): string[] {
  const names: string[] = []
  if (!isRecord(parsed)) return names
  const choices = parsed.choices
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isRecord(choice)) continue
      const delta = isRecord(choice.delta) ? choice.delta : null
      const message = isRecord(choice.message) ? choice.message : null
      const toolCalls = delta?.tool_calls ?? message?.tool_calls
      if (Array.isArray(toolCalls)) {
        for (const call of toolCalls) {
          if (!isRecord(call)) continue
          const fn = isRecord(call.function) ? call.function : null
          const name = typeof fn?.name === 'string' ? fn.name : typeof call.name === 'string' ? call.name : ''
          if (name) names.push(name)
        }
      }
    }
  }
  const output = Array.isArray(parsed.output) ? parsed.output : []
  for (const item of output) {
    if (isRecord(item) && typeof item.name === 'string' && item.type === 'function_call') names.push(item.name)
  }
  return names
}

function hasTokenDelta(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false
  const choices = parsed.choices
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isRecord(choice)) continue
      const delta = isRecord(choice.delta) ? choice.delta : null
      if (delta) {
        if (typeof delta.content === 'string' && delta.content.length > 0) return true
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) return true
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true
      }
      if (isRecord(choice.message)) {
        const content = choice.message.content
        if (typeof content === 'string' && content.length > 0) return true
        if (Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length > 0) return true
      }
    }
  }
  if (Array.isArray(parsed.output) && parsed.output.length > 0) return true
  return false
}

/** 流式 SSE / 普通 JSON 响应收集器。 */
export class ResponseUsageCollector {
  private readonly decoder = new TextDecoder()
  private lineBuffer = ''
  private rawAccumulated = ''
  private usage: CapturedProviderUsage | null = null
  private partialUsage: CapturedProviderUsage | null = null
  private requestId: string | undefined
  private sawSseData = false
  private firstTokenAt: number | undefined
  private finishReason: string | undefined
  private readonly toolCallNames: string[] = []
  private readonly maxRawChars: number
  private readonly context: UsageParseContext

  constructor(options: { maxRawChars?: number; usageContext?: UsageParseContext } = {}) {
    this.maxRawChars = options.maxRawChars ?? 2_000_000
    this.context = options.usageContext ?? {}
  }

  feed(chunk: Uint8Array | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    if (!text) return
    if (
      this.sawSseData ||
      this.lineBuffer.length > 0 ||
      text.startsWith('data:') ||
      text.includes('\ndata:') ||
      text.trimStart().startsWith('{')
    ) {
      this.lineBuffer += text
      this.processLines()
    }
    if (this.rawAccumulated.length < this.maxRawChars) {
      this.rawAccumulated += text
    }
  }

  private processLines(): void {
    let index = this.lineBuffer.indexOf('\n')
    while (index >= 0) {
      const line = this.lineBuffer.slice(0, index).replace(/\r$/, '')
      this.lineBuffer = this.lineBuffer.slice(index + 1)
      this.handleLine(line)
      index = this.lineBuffer.indexOf('\n')
    }
  }

  private handleParsed(parsed: unknown): void {
    if (!this.firstTokenAt && hasTokenDelta(parsed)) this.firstTokenAt = Date.now()
    const finish = extractFinishReason(parsed)
    if (finish) this.finishReason = finish
    for (const name of extractToolCallNames(parsed)) {
      if (!this.toolCallNames.includes(name)) this.toolCallNames.push(name)
    }
    const usage = extractUsageFromObject(parsed, 0, this.context)
    if (usage) {
      this.usage = this.usage ? mergeUsage(this.usage, usage) : usage
    } else {
      const partial = extractPartialUsageFromObject(parsed, this.context)
      if (partial) {
        this.partialUsage = this.partialUsage ? mergeUsage(this.partialUsage, partial) : partial
      }
    }
    const id = extractProviderRequestId(parsed)
    if (id) this.requestId = id
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let payload = ''
    if (trimmed.startsWith('data:')) {
      this.sawSseData = true
      payload = trimmed.slice(5).trim()
    } else if (trimmed.startsWith('event:')) {
      this.sawSseData = true
      return
    } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      payload = trimmed
    } else {
      return
    }
    if (!payload || payload === '[DONE]') return
    try {
      const parsed: unknown = JSON.parse(payload)
      this.handleParsed(parsed)
    } catch {
      // 非 JSON 行（注释 / 心跳）忽略。
    }
  }

  finish(): {
    usage: CapturedProviderUsage | null
    providerRequestId?: string
    firstTokenAt?: number
    finishReason?: string
    toolCallNames: string[]
  } {
    const trailing = this.decoder.decode()
    if (trailing) {
      this.lineBuffer += trailing
      this.processLines()
    }
    if (this.lineBuffer.trim()) {
      this.handleLine(this.lineBuffer)
      this.lineBuffer = ''
    }
    if (!this.usage && this.rawAccumulated.trim()) {
      try {
        const parsed: unknown = JSON.parse(this.rawAccumulated)
        this.handleParsed(parsed)
      } catch {
        // 非完整 JSON（流式未命中 usage 或截断）→ 使用部分 usage 或保持 null，由预算按缺失保守结算。
      }
    }
    let finalUsage = this.usage
    if (!finalUsage && this.partialUsage) {
      const partial = partialToUsage(this.partialUsage, this.context)
      finalUsage = partial
    }
    return {
      usage: finalUsage,
      ...(this.requestId ? { providerRequestId: this.requestId } : {}),
      ...(this.firstTokenAt ? { firstTokenAt: this.firstTokenAt } : {}),
      ...(this.finishReason ? { finishReason: this.finishReason } : {}),
      toolCallNames: [...this.toolCallNames],
    }
  }
}

function mergeCostReports(
  a: UsageCostReport[] | undefined,
  b: UsageCostReport[] | undefined,
): UsageCostReport[] {
  const map = new Map<string, UsageCostReport>()
  for (const report of [...(a ?? []), ...(b ?? [])]) {
    const existing = map.get(report.field)
    if (!existing) {
      map.set(report.field, report)
      continue
    }
    // 流式累计：同字段取最大值，避免中间增量覆盖最终累计值。
    if (report.amount > existing.amount) map.set(report.field, report)
  }
  return [...map.values()]
}

function mergeUsage(
  a: CapturedProviderUsage,
  b: CapturedProviderUsage,
): CapturedProviderUsage {
  const unknown = [...new Set([...(a.unknownBillingItems ?? []), ...(b.unknownBillingItems ?? [])])]
  const conflicts = [
    ...new Set([...(a.costInfo?.conflicts ?? []), ...(b.costInfo?.conflicts ?? [])]),
  ]
  const reports = mergeCostReports(a.costInfo?.reports, b.costInfo?.reports)
  const allowanceCandidates = [a.costInfo?.allowance, b.costInfo?.allowance].filter(
    (item): item is UsageAllowanceInfo => Boolean(item),
  )
  const allowance =
    allowanceCandidates.length > 0
      ? allowanceCandidates.reduce((best, current) =>
          (current.amount ?? -1) > (best.amount ?? -1) ? current : best,
        )
      : undefined
  const billingModeHint =
    a.costInfo?.billingModeHint === 'subscription' || b.costInfo?.billingModeHint === 'subscription'
      ? 'subscription'
      : b.costInfo?.billingModeHint ?? a.costInfo?.billingModeHint
  const metadata = [...(a.providerExtensionMetadata ?? []), ...(b.providerExtensionMetadata ?? [])]
  const metadataByField = new Map(metadata.map((item) => [item.field, item]))
  const providerCostCny =
    a.providerCostCny !== undefined || b.providerCostCny !== undefined
      ? Math.max(a.providerCostCny ?? 0, b.providerCostCny ?? 0)
      : undefined
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
    reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    ...(providerCostCny !== undefined ? { providerCostCny } : {}),
    ...(a.providerRequestId || b.providerRequestId
      ? { providerRequestId: b.providerRequestId ?? a.providerRequestId }
      : {}),
    ...(unknown.length > 0 ? { unknownBillingItems: unknown } : {}),
    costInfo: {
      reports,
      ...(allowance ? { allowance } : {}),
      ...(billingModeHint ? { billingModeHint } : {}),
      ...(a.costInfo?.providerReportedZero || b.costInfo?.providerReportedZero
        ? { providerReportedZero: true }
        : {}),
      ...(conflicts.length > 0 ? { conflicts } : {}),
    },
    ...(a.partialUsage || b.partialUsage ? { partialUsage: true } : {}),
    ...(metadataByField.size > 0
      ? { providerExtensionMetadata: [...metadataByField.values()] }
      : {}),
  }
}

/** 把常见 mock step.usage 对象转换为统一结构（缺失返回 null）。 */
export function normalizeMockUsage(
  raw: unknown,
  context: UsageParseContext = {},
): CapturedProviderUsage | null {
  if (!isRecord(raw)) return null
  return extractUsageFromObject({ usage: raw }, 0, context)
}
