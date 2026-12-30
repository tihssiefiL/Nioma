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
  UnknownBillingDiagnostic,
  UsageAllowanceInfo,
  UsageCostInfo,
  UsageCostReport,
} from './types'
import {
  buildUnknownBillingDiagnostic,
  classifyProviderUsageField,
  currentProviderUsageFields,
  describeUsageValueType,
  fieldSpecToMetadata,
} from './provider-usage-schema'

export interface ProviderExtensionFieldMetadata {
  field: string
  role: string
  unit: string
  includedIn?: string | null
  affectsCost?: boolean
  pricingBasis?: string
  conflictPolicy?: string
  source: string
  confidence: CostConfidence
  channelScope: string
  note?: string
  category?: string
  valueKind?: string
  dataType?: string
  billingImpact?: string
  introducedIn?: string
}

export interface CapturedProviderUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 缓存写 TTL 分项（5m/1h）；与 cacheWriteTokens 不重复计费。 */
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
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
  /** 未知/异常计费字段脱敏诊断（路径/类型/拦截依据/安全数值）。 */
  unknownBillingDiagnostics?: UnknownBillingDiagnostic[]
  /** 安全数值计量字段的脱敏观测值（路径 → 有限数值），支持离线复现。 */
  meteringValues?: Record<string, number>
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
 * 现在由 Provider 专属 schema/版本表派生（见 provider-usage-schema.ts）：
 * 字段分类（标准 Token/费用/订阅额度/缓存/推理/已确认非计费元数据）与协议版本分离，
 * 新版本新增未注册字段仍严格拦截，不因 Revision 提升而整体放行命名空间。
 */
export const OPENCODE_GO_USAGE_FIELD_REGISTRY: readonly ProviderExtensionFieldMetadata[] =
  currentProviderUsageFields('opencode-go').map((spec) => fieldSpecToMetadata(spec))

// 解析完全由 provider-usage-schema 的规则表驱动（category / pricingBasis / conflictPolicy），
// 不再为单个字段维护散落的硬编码集合。

function dedupeDiagnostics(
  diagnostics: readonly UnknownBillingDiagnostic[],
): UnknownBillingDiagnostic[] {
  const map = new Map<string, UnknownBillingDiagnostic>()
  for (const item of diagnostics) {
    const key = `${item.path}|${item.marker}|${item.valueType}|${item.basis}`
    if (!map.has(key)) map.set(key, item)
  }
  return [...map.values()]
}

function pushDiagnostic(
  unknown: string[],
  diagnostics: UnknownBillingDiagnostic[],
  input: {
    marker: string
    path: string
    value: unknown
    category: UnknownBillingDiagnostic['category']
    basis: string
    provider?: string
  },
): void {
  unknown.push(input.marker)
  diagnostics.push(
    buildUnknownBillingDiagnostic({
      path: input.path,
      value: input.value,
      marker: input.marker,
      category: input.category,
      basis: input.basis,
      ...(input.provider ? { provider: input.provider } : {}),
    }),
  )
}

function recordUnknownProviderFieldTree(
  unknown: string[],
  diagnostics: UnknownBillingDiagnostic[],
  basePath: string,
  value: unknown,
  provider: string,
  depth = 0,
  meteringValues?: Record<string, number>,
): void {
  const normalizedPath = basePath.replace(/^usage\./, '')
  if (meteringValues && typeof value === 'number' && Number.isFinite(value)) {
    meteringValues[`usage.${normalizedPath}`] = value
  }
  const marker = `unclassified-usage:${normalizedPath}`
  pushDiagnostic(unknown, diagnostics, {
    marker,
    path: `usage.${normalizedPath}`,
    value,
    category: 'unknown-potentially-billing',
    basis: `未在 ${provider} usage 协议字段分类注册表登记（未知潜在计费字段），严格预算模式按未知计费拦截`,
    provider,
  })
  if (depth >= 3 || !isRecord(value)) return
  for (const [key, nested] of Object.entries(value)) {
    const nestedPath = `${normalizedPath}.${key}`
    if (meteringValues && typeof nested === 'number' && Number.isFinite(nested)) {
      meteringValues[`usage.${nestedPath}`] = nested
    }
    const nestedMarker = `unclassified-usage:${nestedPath}`
    pushDiagnostic(unknown, diagnostics, {
      marker: nestedMarker,
      path: `usage.${nestedPath}`,
      value: nested,
      category: 'unknown-potentially-billing',
      basis: `未知潜在计费字段的嵌套属性（父字段 ${basePath}），严格预算模式按未知计费拦截`,
      provider,
    })
    if (isRecord(nested)) {
      recordUnknownProviderFieldTree(unknown, diagnostics, nestedPath, nested, provider, depth + 1, meteringValues)
    }
  }
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function maxOfPair(a: number, b: number): number {
  return a > b ? a : b
}

/** 已知扩展元数据字段（已确认非计费）的值策略。 */
function evaluateMetadataValue(input: {
  provider: string
  path: string
  key: string
  value: unknown
  spec: { category?: string; field: string } | null
}): { status: 'accepted' | 'absent' | 'malformed'; basis?: string } {
  const { value, key } = input
  // 空值：undefined/null 视为字段缺失（不参与计费、不产生金额）。
  if (value === undefined || value === null) return { status: 'absent' }
  if (input.spec?.category === 'confirmed-non-billing-metadata') {
    if (typeof value === 'string' && value.trim() !== '') return { status: 'accepted' }
    return {
      status: 'malformed',
      basis: `已确认非计费元数据字段 ${key} 的值不是非空字符串（实际类型 ${describeUsageValueType(value)}），违背已核实协议形态；严格预算模式保守按未知计费项拦截`,
    }
  }
  return { status: 'malformed', basis: `字段 ${key} 的值类型不符合协议（实际类型 ${describeUsageValueType(value)}）` }
}

function scanUnknownUsageBilling(
  record: Record<string, unknown>,
  unknown: string[],
  diagnostics: UnknownBillingDiagnostic[],
  prefix = '',
  depth = 0,
  provider?: string,
): void {
  if (depth > 3) return
  for (const [key, value] of Object.entries(record)) {
    // opencode 命名空间由 parseOpencodeExtension 逐字段处理，不能整体忽略。
    if (prefix === '' && key === 'opencode') continue
    if (isRecord(value)) {
      scanUnknownUsageBilling(value, unknown, diagnostics, `${prefix}${key}.`, depth + 1, provider)
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && !KNOWN_USAGE_NUMERIC_KEYS.has(key)) {
      const marker = `unclassified-usage:${prefix}${key}`
      pushDiagnostic(unknown, diagnostics, {
        marker,
        path: `usage.${prefix}${key}`,
        value,
        category: 'unknown-potentially-billing',
        basis: '未在标准 usage 字段表登记的正数值字段（可能代表额外计费项），严格预算模式按未知计费拦截',
        ...(provider ? { provider } : {}),
      })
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
  diagnostics: UnknownBillingDiagnostic[],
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
      pushDiagnostic(unknown, diagnostics, {
        marker,
        path: `usage.${group.map((item) => item.key).join('|')}`,
        value: max,
        category: 'field-conflict',
        basis: '同一请求的多个费用字段金额不一致，无法确认实际扣费口径，严格预算模式拦截',
        ...(context.provider ? { provider: context.provider } : {}),
      })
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
    pushDiagnostic(unknown, diagnostics, {
      marker,
      path: generic.field,
      value: generic.amount,
      category: 'unknown-currency',
      basis: '费用字段未声明货币单位且无明确汇率配置，非零金额不得折算为人民币，严格预算模式拦截',
      ...(context.provider ? { provider: context.provider } : {}),
    })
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
      pushDiagnostic(unknown, diagnostics, {
        marker,
        path: 'usage.cost_cny|usage.cost_usd',
        value: maxOfPair(cny.amount, usd.amount),
        category: 'field-conflict',
        basis: '同时返回 CNY 与 USD 费用且与配置汇率不一致，无法确认实际扣费口径，严格预算模式拦截',
        ...(context.provider ? { provider: context.provider } : {}),
      })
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
  cacheWrite5m?: number
  cacheWrite1h?: number
  reasoning?: number
  reports: UsageCostReport[]
  allowance?: UsageAllowanceInfo
  billingModeHint?: BillingMode
  metadata: ProviderExtensionFieldMetadata[]
  meteringValues: Record<string, number>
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
  diagnostics: UnknownBillingDiagnostic[],
): OpencodeParseResult {
  const result: OpencodeParseResult = { reports: [], metadata: [], meteringValues: {} }
  const providerScope = 'opencode-go'
  if (raw === undefined) return result
  if (!isRecord(raw)) {
    pushDiagnostic(unknown, diagnostics, {
      marker: 'unclassified-usage:opencode（非对象扩展字段）',
      path: 'usage.opencode',
      value: raw,
      category: 'unknown-potentially-billing',
      basis: 'Provider 扩展 usage 命名空间不是对象结构，无法逐字段分类，严格预算模式拦截',
      provider: providerScope,
    })
    if (typeof raw === 'number' && Number.isFinite(raw)) result.meteringValues['usage.opencode'] = raw
    return result
  }
  const metaByField = new Map(OPENCODE_GO_USAGE_FIELD_REGISTRY.map((item) => [item.field, item]))
  const recordObservedNumber = (path: string, value: number): void => {
    result.meteringValues[`usage.${path}`] = value
  }
  const recordMalformed = (
    path: string,
    value: unknown,
    category: UnknownBillingDiagnostic['category'],
    basis: string,
  ): void => {
    const marker = `unclassified-usage:${path}`
    pushDiagnostic(unknown, diagnostics, {
      marker,
      path: `usage.${path}`,
      value,
      category,
      basis,
      provider: providerScope,
    })
  }

  const conflict = (path: string, detail: string): void => {
    const marker = `conflicting-usage:${path}（${detail}）`
    conflicts.push(marker)
    unknown.push(marker)
    diagnostics.push(
      buildUnknownBillingDiagnostic({
        path: `usage.${path}`,
        value: detail,
        marker,
        category: 'field-conflict',
        basis: `标准 usage 与 Provider 扩展 usage 冲突：${detail}；严格预算模式拦截`,
        provider: providerScope,
      }),
    )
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

  const describeNumericProblem = (value: unknown): string => {
    if (typeof value !== 'number') return `实际类型 ${describeUsageValueType(value)}`
    if (!Number.isFinite(value)) return `非有限数值 ${String(value)}`
    if (value < 0) return `非法负数 ${value}`
    return `非法数值 ${value}`
  }

  /** 通用已知数值计量字段读取：规则驱动校验，未知/异常值严格拦截，不按字段名硬编码。 */
  const readKnownNumeric = (
    path: string,
    key: string,
    value: unknown,
  ): { present: boolean; value?: number; spec?: ReturnType<typeof classifyProviderUsageField> } => {
    const spec = classifyProviderUsageField(providerScope, path)
    if (!spec) return { present: false }
    if (value === undefined || value === null) return { present: false, spec }
    if (spec.dataType !== 'number' || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      recordMalformed(
        path,
        value,
        spec.category,
        `已知 ${spec.role} 字段 ${key} 期望非负有限数值（${describeNumericProblem(value)}）；严格预算模式拦截`,
      )
      return { present: false, spec }
    }
    recordObservedNumber(path, value)
    const meta = metaByField.get(spec.field)
    if (meta) result.metadata.push(meta)
    return { present: true, value, spec }
  }

  let cacheRead = standard.cacheReadTokens
  let cacheWrite = standard.cacheWriteTokens
  let cacheWrite5m: number | undefined
  let cacheWrite1h: number | undefined
  let reasoning = standard.reasoningTokens

  const tokens = raw.tokens
  if (tokens !== undefined && tokens !== null) {
    if (!isRecord(tokens)) {
      recordMalformed(
        'opencode.tokens',
        tokens,
        'field-conflict',
        'opencode.tokens 期望对象结构（含 input/output/reasoning/cache_*），实际类型异常；严格预算模式拦截',
      )
    } else {
      // 按规则表解析全部已知 tokens 字段：未知字段逐路径严格拦截（任何类型）。
      const numericByBasis = new Map<string, number[]>()
      const numericByRole = new Map<string, number[]>()
      for (const [key, value] of Object.entries(tokens)) {
        const path = `opencode.tokens.${key}`
        const spec = classifyProviderUsageField(providerScope, path)
        if (!spec) {
          if (value === undefined) continue
          recordUnknownProviderFieldTree(
            unknown,
            diagnostics,
            path,
            value,
            providerScope,
            0,
            result.meteringValues,
          )
          continue
        }
        const parsed = readKnownNumeric(path, key, value)
        if (!parsed.present || parsed.value === undefined || !spec) continue
        const basis = spec.pricingBasis
        const list = numericByBasis.get(basis) ?? []
        list.push(parsed.value)
        numericByBasis.set(basis, list)
        const roleList = numericByRole.get(spec.role) ?? []
        roleList.push(parsed.value)
        numericByRole.set(spec.role, roleList)
      }
      const sumBasis = (basis: string): { present: boolean; value: number } => {
        const list = numericByBasis.get(basis)
        if (!list || list.length === 0) return { present: false, value: 0 }
        return { present: true, value: list.reduce((total, item) => total + item, 0) }
      }

      // 1) 缓存读 / 推理：与标准字段交叉校验，缺失时采用扩展值。
      const cacheReadExt = sumBasis('cache-read')
      if (cacheReadExt.present) {
        if (standard.cacheReadExplicit && cacheReadExt.value !== standard.cacheReadTokens) {
          conflict('opencode.tokens.cache_read', `标准=${standard.cacheReadTokens},扩展=${cacheReadExt.value}`)
        } else if (!standard.cacheReadExplicit) {
          if (cacheReadExt.value <= standard.inputTokens) cacheRead = cacheReadExt.value
          else {
            conflict(
              'opencode.tokens.cache_read',
              `扩展=${cacheReadExt.value} 超过标准输入=${standard.inputTokens}`,
            )
          }
        }
      }

      const reasoningExt = sumBasis('reasoning-token')
      if (reasoningExt.present) {
        if (standard.reasoningExplicit && reasoningExt.value !== standard.reasoningTokens) {
          conflict('opencode.tokens.reasoning', `标准=${standard.reasoningTokens},扩展=${reasoningExt.value}`)
        } else if (!standard.reasoningExplicit) {
          if (reasoningExt.value <= standard.outputTokens) reasoning = reasoningExt.value
          else
            conflict(
              'opencode.tokens.reasoning',
              `扩展=${reasoningExt.value} 超过标准输出=${standard.outputTokens}`,
            )
        }
      }

      // 2) 缓存写：聚合字段与 TTL 分项共存时交叉校验，禁止重复累计。
      const aggregate = sumBasis('cache-write-aggregate')
      const write5m = sumBasis('cache-write-5m')
      const write1h = sumBasis('cache-write-1h')
      const hasBreakdown = write5m.present || write1h.present
      const breakdownSum = write5m.value + write1h.value
      let effectiveExtensionWrite: number | undefined
      if (aggregate.present && hasBreakdown) {
        if (aggregate.value !== breakdownSum) {
          conflict(
            'opencode.tokens.cache_write',
            `聚合=${aggregate.value},分项之和=${breakdownSum}（5m=${write5m.value},1h=${write1h.value}）`,
          )
        } else {
          effectiveExtensionWrite = aggregate.value
          if (write5m.present) cacheWrite5m = write5m.value
          if (write1h.present) cacheWrite1h = write1h.value
        }
      } else if (aggregate.present) {
        effectiveExtensionWrite = aggregate.value
      } else if (hasBreakdown) {
        effectiveExtensionWrite = breakdownSum
        if (write5m.present) cacheWrite5m = write5m.value
        if (write1h.present) cacheWrite1h = write1h.value
      }
      if (effectiveExtensionWrite !== undefined) {
        if (standard.cacheWriteExplicit && effectiveExtensionWrite !== standard.cacheWriteTokens) {
          conflict(
            'opencode.tokens.cache_write',
            `标准=${standard.cacheWriteTokens},扩展=${effectiveExtensionWrite}`,
          )
        } else if (!standard.cacheWriteExplicit) {
          cacheWrite = effectiveExtensionWrite
        }
      }

      // 3) 输入/输出：与标准字段及去缓存/去推理后的口径交叉校验。
      const inputExt = sumBasis('input-token')
      if (inputExt.present) {
        const expected = [
          standard.inputTokens,
          Math.max(0, standard.inputTokens - cacheRead - cacheWrite),
        ]
        if (!expected.includes(inputExt.value)) {
          conflict(
            'opencode.tokens.input',
            `标准=${standard.inputTokens}（去缓存=${expected[1]}）,扩展=${inputExt.value}`,
          )
        }
      }
      const outputExt = sumBasis('output-token')
      if (outputExt.present) {
        const expected = [standard.outputTokens, Math.max(0, standard.outputTokens - reasoning)]
        if (!expected.includes(outputExt.value)) {
          conflict(
            'opencode.tokens.output',
            `标准=${standard.outputTokens}（去推理=${expected[1]}）,扩展=${outputExt.value}`,
          )
        }
      }
    }
  }

  for (const [key, value] of Object.entries(raw)) {
    if (key === 'tokens') continue
    const path = `opencode.${key}`
    const spec = classifyProviderUsageField(providerScope, path)
    if (!spec) {
      if (value === undefined) continue
      // 未注册字段：任何类型都严格拦截并保留路径/类型/安全数值，不整体忽略 opencode 命名空间。
      recordUnknownProviderFieldTree(
        unknown,
        diagnostics,
        path,
        value,
        providerScope,
        0,
        result.meteringValues,
      )
      continue
    }
    if (value === undefined) continue
    if (spec.category === 'cost-amount') {
      if (value === null) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        recordMalformed(
          path,
          value,
          'cost-amount',
          `已知标价成本字段期望非负有限数值（${describeNumericProblem(value)}）；无法确认费用口径，严格预算模式拦截`,
        )
        continue
      }
      recordObservedNumber(path, value)
      result.reports.push({
        field: spec.field,
        amount: value,
        currency: 'USD',
        source: 'provider-list-price',
        unit: spec.unit,
        confidence: spec.confidence,
        channelScope: spec.channelScope,
        note: '标价成本（list price），不是 Provider 实际扣费；实际扣费与订阅额度消耗分别记录。',
      })
      const meta = metaByField.get(spec.field)
      if (meta) result.metadata.push(meta)
      continue
    }
    if (spec.category === 'subscription-allowance') {
      if (value === null) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        recordMalformed(
          path,
          value,
          'subscription-allowance',
          `已知订阅额度字段期望非负有限数值（${describeNumericProblem(value)}）；无法确认额度消耗口径，严格预算模式拦截`,
        )
        continue
      }
      recordObservedNumber(path, value)
      result.allowance = {
        field: spec.field,
        amount: value,
        consumed: value > 0,
        unit: 'UNKNOWN',
        confidence: spec.confidence,
        channelScope: spec.channelScope,
        note: 'OpenCode Go 订阅额度扩展字段：公开协议未定义单位，按已确认的保守等价成本落实预算限制。',
      }
      result.billingModeHint = 'subscription'
      const meta = metaByField.get(spec.field)
      if (meta) result.metadata.push(meta)
      continue
    }
    if (spec.category === 'confirmed-non-billing-metadata') {
      const verdict = evaluateMetadataValue({
        provider: providerScope,
        path: `usage.${path}`,
        key,
        value,
        spec,
      })
      if (verdict.status === 'accepted') {
        const meta = metaByField.get(spec.field)
        if (meta) result.metadata.push(meta)
      } else if (verdict.status === 'malformed') {
        recordMalformed(
          path,
          value,
          spec.category ?? 'unknown-potentially-billing',
          verdict.basis ?? '已确认非计费元数据字段结构异常；严格预算模式保守拦截',
        )
      }
      // null/undefined：字段缺失，不作为计费项也不产生元数据（显式策略）。
      continue
    }
    // 已注册但不在上述顶层处理分支的字段：按数值计量严格校验，避免静默忽略。
    const parsedTop = readKnownNumeric(path, key, value)
    if (parsedTop.present && parsedTop.spec?.pricingBasis === 'input-token') {
      if (parsedTop.value !== standard.inputTokens) {
        conflict(path, `标准=${standard.inputTokens},扩展=${parsedTop.value}`)
      }
    }
  }

  if (cacheRead !== standard.cacheReadTokens) result.cacheRead = cacheRead
  if (cacheWrite !== standard.cacheWriteTokens) result.cacheWrite = cacheWrite
  if (cacheWrite5m !== undefined) result.cacheWrite5m = cacheWrite5m
  if (cacheWrite1h !== undefined) result.cacheWrite1h = cacheWrite1h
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
  const unknownDiagnostics: UnknownBillingDiagnostic[] = []
  const meteringValues: Record<string, number> = {}
  for (const key of KNOWN_USAGE_NUMERIC_KEYS) {
    const value = candidate[key]
    if (typeof value === 'number' && Number.isFinite(value)) meteringValues[`usage.${key}`] = value
  }
  if (promptDetails) {
    for (const key of ['cached_tokens', 'cache_read_tokens', 'cache_write_tokens']) {
      const value = promptDetails[key]
      if (typeof value === 'number' && Number.isFinite(value)) {
        meteringValues[`usage.prompt_tokens_details.${key}`] = value
      }
    }
  }
  if (completionDetails) {
    const value = completionDetails.reasoning_tokens
    if (typeof value === 'number' && Number.isFinite(value)) {
      meteringValues['usage.completion_tokens_details.reasoning_tokens'] = value
    }
  }
  if (inputTokens === undefined && total !== undefined) {
    // 只返回 total_tokens 无法区分输入/输出与缓存；按整单输入上界保守计入并标记未知计费项。
    inputTokens = total
    outputTokens = 0
    pushDiagnostic(unknown, unknownDiagnostics, {
      marker: 'usage-total-tokens-only',
      path: 'usage.total_tokens',
      value: total,
      category: 'metering',
      basis: '仅返回 total_tokens，无法区分输入/输出/缓存/推理，无法确认计费口径，严格预算模式拦截',
      ...(context.provider ? { provider: context.provider } : {}),
    })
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
  let effectiveCacheWrite5m: number | undefined
  let effectiveCacheWrite1h: number | undefined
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
      unknownDiagnostics,
    )
    if (ext.cacheRead !== undefined) effectiveCacheRead = ext.cacheRead
    if (ext.cacheWrite !== undefined) effectiveCacheWrite = ext.cacheWrite
    if (ext.cacheWrite5m !== undefined) effectiveCacheWrite5m = ext.cacheWrite5m
    if (ext.cacheWrite1h !== undefined) effectiveCacheWrite1h = ext.cacheWrite1h
    if (ext.reasoning !== undefined) effectiveReasoning = ext.reasoning
    Object.assign(meteringValues, ext.meteringValues)
    extensionReports.push(...ext.reports)
    if (ext.allowance) allowance = ext.allowance
    if (ext.billingModeHint) billingModeHint = ext.billingModeHint
    extensionMetadata.push(...ext.metadata)
  }

  if (effectiveCacheRead > inputTokens) {
    pushDiagnostic(unknown, unknownDiagnostics, {
      marker: 'cache-read-exceeds-input',
      path: 'usage.cache_read_input_tokens',
      value: effectiveCacheRead,
      category: 'cache-metering',
      basis: '缓存读取 Token 大于输入 Token 总量，计量口径矛盾，严格预算模式拦截',
      ...(context.provider ? { provider: context.provider } : {}),
    })
    effectiveCacheRead = inputTokens
  }
  // 缓存写不做静默截断：截断会低估高费率缓存写入；费用估算按完整缓存写 Token 计费。
  // 若缓存写 + 缓存读已超过标准输入总量，也保留原始计费 Token（可能来自独立计费口径）。
  if (effectiveCacheWrite > Math.max(0, inputTokens - effectiveCacheRead)) {
    const diagnosticsEntry: UnknownBillingDiagnostic = {
      path: 'usage.cache_write_tokens',
      valueType: 'number',
      numericValue: effectiveCacheWrite,
      marker: 'cache-write-exceeds-input-capacity',
      category: 'cache-metering',
      basis:
        '缓存写 Token 大于输入 Token 扣除缓存读后的余额；不静默截断（避免低估高费率缓存写入），按完整缓存写 Token 保留并计入费用估算',
      schemaScope: 'generic-standard-usage',
    }
    // 这是计量口径提示，不直接按未知费用拦截；费用上界仍按完整 Token 计算。
    if (!unknownDiagnostics.some((item) => item.path === diagnosticsEntry.path && item.marker === diagnosticsEntry.marker)) {
      unknownDiagnostics.push(diagnosticsEntry)
    }
  }
  if (effectiveReasoning > outputTokens) {
    // 推理 Token 大于 completion/output 总量：无法确认是否已包含在总量内，保守按相加计入并标记未知口径。
    pushDiagnostic(unknown, unknownDiagnostics, {
      marker: 'reasoning-tokens-exceed-output',
      path: 'usage.reasoning_tokens',
      value: effectiveReasoning,
      category: 'reasoning-token',
      basis: '推理 Token 大于输出 Token 总量，无法确认是否重复/包含，按保守相加计入并拦截',
      ...(context.provider ? { provider: context.provider } : {}),
    })
    outputTokens = outputTokens + effectiveReasoning
  }

  scanUnknownUsageBilling(candidate, unknown, unknownDiagnostics, '', 0, context.provider)

  const costParsed = parseProviderCostFields(candidate, context, unknown, conflicts, unknownDiagnostics)
  const reports = [...costParsed.reports, ...extensionReports]
  const uniqueDiagnostics = dedupeDiagnostics(unknownDiagnostics)
  const costInfo: UsageCostInfo = {
    reports,
    ...(allowance ? { allowance } : {}),
    ...(billingModeHint || context.billingMode
      ? { billingModeHint: billingModeHint ?? (context.billingMode === 'auto' ? undefined : context.billingMode) }
      : {}),
    ...(costParsed.providerReportedZero ? { providerReportedZero: true } : {}),
    ...(conflicts.length > 0 ? { conflicts: [...new Set(conflicts)] } : {}),
    ...(uniqueDiagnostics.length > 0 ? { unknownBillingDiagnostics: uniqueDiagnostics } : {}),
  }

  const usage: CapturedProviderUsage = {
    inputTokens,
    outputTokens,
    cacheReadTokens: effectiveCacheRead,
    cacheWriteTokens: effectiveCacheWrite,
    reasoningTokens: Math.min(effectiveReasoning, outputTokens),
    ...(effectiveCacheWrite5m !== undefined ? { cacheWrite5mTokens: effectiveCacheWrite5m } : {}),
    ...(effectiveCacheWrite1h !== undefined ? { cacheWrite1hTokens: effectiveCacheWrite1h } : {}),
    ...(Object.keys(meteringValues).length > 0 ? { meteringValues } : {}),
    ...(costParsed.providerCostCny !== undefined ? { providerCostCny: costParsed.providerCostCny } : {}),
    ...(unknown.length > 0 ? { unknownBillingItems: [...new Set(unknown)] } : {}),
    ...(uniqueDiagnostics.length > 0 ? { unknownBillingDiagnostics: uniqueDiagnostics } : {}),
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
  context: UsageParseContext,
): CapturedProviderUsage {
  const unknown = ['partial-usage']
  const diagnostics: UnknownBillingDiagnostic[] = [
    buildUnknownBillingDiagnostic({
      path: 'usage',
      value: partial,
      marker: 'partial-usage',
      category: 'metering',
      basis: '流式响应中断仅捕获到部分 usage，缺失计量字段无法确认，严格预算模式按未知计费保守处理',
      ...(context.provider ? { provider: context.provider } : {}),
    }),
  ]
  return {
    inputTokens: Math.max(0, Math.floor(partial.inputTokens ?? 0)),
    outputTokens: Math.max(0, Math.floor(partial.outputTokens ?? 0)),
    cacheReadTokens: Math.max(0, Math.floor(partial.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, Math.floor(partial.cacheWriteTokens ?? 0)),
    reasoningTokens: Math.max(0, Math.floor(partial.reasoningTokens ?? 0)),
    unknownBillingItems: unknown,
    unknownBillingDiagnostics: diagnostics,
    partialUsage: true,
    costInfo: { reports: [], unknownBillingDiagnostics: diagnostics },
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

interface ExtractedToolCallEntry {
  key: string
  name: string
}

function extractToolCallEntries(parsed: unknown): ExtractedToolCallEntry[] {
  const entries: ExtractedToolCallEntry[] = []
  if (!isRecord(parsed)) return entries
  const choices = parsed.choices
  if (Array.isArray(choices)) {
    for (let choiceIndex = 0; choiceIndex < choices.length; choiceIndex += 1) {
      const choice = choices[choiceIndex]
      if (!isRecord(choice)) continue
      const delta = isRecord(choice.delta) ? choice.delta : null
      const message = isRecord(choice.message) ? choice.message : null
      const toolCalls = delta?.tool_calls ?? message?.tool_calls
      if (Array.isArray(toolCalls)) {
        for (let callPosition = 0; callPosition < toolCalls.length; callPosition += 1) {
          const call = toolCalls[callPosition]
          if (!isRecord(call)) continue
          const fn = isRecord(call.function) ? call.function : null
          const name = typeof fn?.name === 'string' ? fn.name : typeof call.name === 'string' ? call.name : ''
          const callIndex =
            typeof call.index === 'number' && Number.isFinite(call.index)
              ? String(call.index)
              : undefined
          const callId = typeof call.id === 'string' && call.id ? call.id : undefined
          // 用 index/id 区分同一条回复里的并行工具调用（同名也不能被去重掉）；
          // 缺少 index/id 的流式分片按位置兜底，仅当有 name 时登记。
          const key = callIndex !== undefined
            ? `${choiceIndex}:${callIndex}`
            : callId !== undefined
              ? `${choiceIndex}:id:${callId}`
              : name
                ? `${choiceIndex}:pos:${callPosition}:${name}`
                : ''
          entries.push({ key, name })
        }
      }
    }
  }
  const output = Array.isArray(parsed.output) ? parsed.output : []
  for (let index = 0; index < output.length; index += 1) {
    const item = output[index]
    if (isRecord(item) && typeof item.name === 'string' && item.type === 'function_call') {
      const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : undefined
      entries.push({ key: `output:${callId ?? index}`, name: item.name })
    }
  }
  return entries
}
function hasVisibleTextDelta(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false
  const choices = parsed.choices
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isRecord(choice)) continue
      const delta = isRecord(choice.delta) ? choice.delta : null
      if (delta && typeof delta.content === 'string' && delta.content.length > 0) return true
      if (isRecord(choice.message) && typeof choice.message.content === 'string' && choice.message.content.length > 0) {
        return true
      }
    }
  }
  if (typeof parsed.output_text === 'string' && parsed.output_text.length > 0) return true
  if (Array.isArray(parsed.output)) {
    for (const item of parsed.output) {
      if (isRecord(item) && item.type === 'message' && isRecord(item.content)) {
        const content = item.content
        if (typeof content.text === 'string' && content.text.length > 0) return true
      }
    }
  }
  return false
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
  private sawDoneMarker = false
  private sawTerminalPayload = false
  private sawTextContent = false
  private sawToolCallContent = false
  private firstTokenAt: number | undefined
  private finishReason: string | undefined
  private readonly toolCallEntries: Array<{ key: string; name: string }> = []
  private toolCallAnonSeq = 0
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
    if (hasVisibleTextDelta(parsed)) this.sawTextContent = true
    const finish = extractFinishReason(parsed)
    if (finish) {
      this.finishReason = finish
      this.sawTerminalPayload = true
    }
    if (isRecord(parsed)) {
      const choices = parsed.choices
      if (Array.isArray(choices) && choices.length > 0) this.sawTerminalPayload = this.sawTerminalPayload || !this.sawSseData
      if (this.sawSseData) {
        for (const choice of choices ?? []) {
          if (!isRecord(choice)) continue
          const delta = isRecord(choice.delta) ? choice.delta : null
          const message = isRecord(choice.message) ? choice.message : null
          if (
            (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) ||
            (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)
          ) {
            this.sawToolCallContent = true
          }
        }
      }
    }
    for (const entry of extractToolCallEntries(parsed)) {
      if (!entry.key) {
        if (entry.name) {
          this.toolCallEntries.push({ key: `anon:${this.toolCallAnonSeq++}`, name: entry.name })
        }
        continue
      }
      const existing = this.toolCallEntries.find((item) => item.key === entry.key)
      if (existing) {
        if (!existing.name && entry.name) existing.name = entry.name
        continue
      }
      this.toolCallEntries.push({ key: entry.key, name: entry.name })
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
    if (!payload) return
    if (payload === '[DONE]') {
      this.sawDoneMarker = true
      this.sawTerminalPayload = true
      return
    }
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
    sawDoneMarker: boolean
    sawTerminalEvent: boolean
    sawTextContent: boolean
    sawToolCallContent: boolean
    hasUsage: boolean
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
      toolCallNames: this.toolCallEntries.map((item) => item.name).filter((name) => name.length > 0),
      sawDoneMarker: this.sawDoneMarker,
      sawTerminalEvent: this.sawTerminalPayload || Boolean(this.finishReason),
      sawTextContent: this.sawTextContent,
      sawToolCallContent: this.sawToolCallContent || this.toolCallEntries.length > 0,
      hasUsage: Boolean(finalUsage),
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
  const mergedDiagnostics = dedupeDiagnostics([
    ...(a.unknownBillingDiagnostics ?? []),
    ...(b.unknownBillingDiagnostics ?? []),
    ...(a.costInfo?.unknownBillingDiagnostics ?? []),
    ...(b.costInfo?.unknownBillingDiagnostics ?? []),
  ])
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
  const mergedMeteringValues: Record<string, number> = {}
  for (const source of [a.meteringValues, b.meteringValues]) {
    for (const [path, value] of Object.entries(source ?? {})) {
      if (!Number.isFinite(value)) continue
      mergedMeteringValues[path] = Math.max(mergedMeteringValues[path] ?? value, value)
    }
  }
  const cacheWrite5m =
    a.cacheWrite5mTokens !== undefined || b.cacheWrite5mTokens !== undefined
      ? Math.max(a.cacheWrite5mTokens ?? 0, b.cacheWrite5mTokens ?? 0)
      : undefined
  const cacheWrite1h =
    a.cacheWrite1hTokens !== undefined || b.cacheWrite1hTokens !== undefined
      ? Math.max(a.cacheWrite1hTokens ?? 0, b.cacheWrite1hTokens ?? 0)
      : undefined
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
    ...(cacheWrite5m !== undefined ? { cacheWrite5mTokens: cacheWrite5m } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1hTokens: cacheWrite1h } : {}),
    reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    ...(Object.keys(mergedMeteringValues).length > 0 ? { meteringValues: mergedMeteringValues } : {}),
    ...(providerCostCny !== undefined ? { providerCostCny } : {}),
    ...(a.providerRequestId || b.providerRequestId
      ? { providerRequestId: b.providerRequestId ?? a.providerRequestId }
      : {}),
    ...(unknown.length > 0 ? { unknownBillingItems: unknown } : {}),
    ...(mergedDiagnostics.length > 0 ? { unknownBillingDiagnostics: mergedDiagnostics } : {}),
    costInfo: {
      reports,
      ...(allowance ? { allowance } : {}),
      ...(billingModeHint ? { billingModeHint } : {}),
      ...(a.costInfo?.providerReportedZero || b.costInfo?.providerReportedZero
        ? { providerReportedZero: true }
        : {}),
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(mergedDiagnostics.length > 0 ? { unknownBillingDiagnostics: mergedDiagnostics } : {}),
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
