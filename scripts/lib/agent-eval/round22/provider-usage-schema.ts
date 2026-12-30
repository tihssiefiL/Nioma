/**
 * Provider usage 协议字段分类与版本兼容机制（Round 22.2 第七阶段）。
 *
 * 背景：
 * - 第四阶段真实 A1 响应出现 `usage.opencode.{list_cost,allowance,tokens.*}`；
 * - 第六阶段真实 A1 响应又出现 `usage.opencode.billing_source`（字符串元数据）。
 * 逐字段追加白名单会让每次未知新增字段都阻断真实任务，因此这里把 Provider 扩展
 * usage 协议拆成显式分类与版本表：
 *
 * 1. 标准 Token 计量字段（standard-token-metering）
 * 2. 费用金额字段（cost-amount）
 * 3. 订阅额度字段（subscription-allowance）
 * 4. 缓存计量字段（cache-metering）
 * 5. 推理 Token 字段（reasoning-token）
 * 6. 已确认的非计费元数据（confirmed-non-billing-metadata）
 * 7. 未知且可能影响计费的字段（unknown-potentially-billing）
 *
 * 安全约束：
 * - 绝不整体忽略 Provider 命名空间（例如 `usage.opencode`）；
 * - 绝不只凭值的类型（字符串/数字）判断是否计费；计费性只由注册表分类决定；
 * - 未注册字段一律归入 unknown-potentially-billing 并保留脱敏诊断
 *   （字段路径、数据类型、拦截依据）；
 * - 版本表只用于说明字段来源与兼容范围，新版本中出现未注册字段仍然严格拦截。
 */
import type { CostConfidence, UnknownBillingDiagnostic } from './types'

export type { UnknownBillingDiagnostic }

export type ProviderUsageFieldCategory =
  | 'standard-token-metering'
  | 'cost-amount'
  | 'subscription-allowance'
  | 'cache-metering'
  | 'reasoning-token'
  | 'confirmed-non-billing-metadata'
  | 'unknown-potentially-billing'

export const PROVIDER_USAGE_FIELD_CATEGORIES: readonly ProviderUsageFieldCategory[] = [
  'standard-token-metering',
  'cost-amount',
  'subscription-allowance',
  'cache-metering',
  'reasoning-token',
  'confirmed-non-billing-metadata',
  'unknown-potentially-billing',
]

/** 已确认的分类中，哪些直接决定计费/预算（必须按严格口径解析）。 */
export const BILLING_RELEVANT_CATEGORIES: readonly ProviderUsageFieldCategory[] = [
  'standard-token-metering',
  'cost-amount',
  'subscription-allowance',
  'cache-metering',
  'reasoning-token',
  'unknown-potentially-billing',
]

export type ProviderUsageValueKind = 'number' | 'non-empty-string' | 'object' | 'any'

export interface ProviderUsageFieldSpec {
  /** 完整字段路径（例如 `usage.opencode.billing_source`）。 */
  field: string
  category: ProviderUsageFieldCategory
  /** 期望值形态；用于给出清晰诊断，而不是据此决定是否收费。 */
  valueKind: ProviderUsageValueKind
  /** 字段在协议中的语义角色（兼容既有元数据字段）。 */
  role: string
  unit: string
  source: string
  confidence: CostConfidence
  channelScope: string
  /** 该字段对预算的影响（none 表示已确认非计费元数据）。 */
  billingImpact: 'tokens' | 'cost' | 'allowance' | 'none'
  /** 字段首次在可核实证据中出现的位置/版本。 */
  introducedIn: string
  note?: string
}

export interface ProviderUsageSchemaRevision {
  /** 协议修订版本号（只增不改语义）。 */
  revision: number
  /** 版本说明/核实依据。 */
  label: string
  verifiedFrom: string
  /** 该版本已知字段（包含之前版本继承字段）。 */
  fields: readonly ProviderUsageFieldSpec[]
}

export interface ProviderUsageSchema {
  providerScope: string
  namespace: string
  /** 当前默认解析的最新已核实协议版本。 */
  currentRevision: number
  revisions: readonly ProviderUsageSchemaRevision[]
  /**
   * 未知字段策略：`strict-per-field` 表示命名空间内每个未注册字段单独拦截，
   * 永远不会整体忽略命名空间。
   */
  unknownNamespacePolicy: 'strict-per-field'
}

const OPENCODE_V1_FIELDS: readonly ProviderUsageFieldSpec[] = [
  {
    field: 'usage.opencode.list_cost',
    category: 'cost-amount',
    valueKind: 'number',
    role: 'provider-list-price',
    unit: 'USD/request（按模型列表价计算的请求标价成本，非实际扣费）',
    source: 'observed-provider-extension（Round 22.2 第四阶段 A1 真实响应字段结构，原始数值未持久化）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    billingImpact: 'cost',
    introducedIn: 'round22.2-stage4-a1',
    note: '用于标价成本信息与保守对照，不作为 Provider 实际扣费金额。',
  },
  {
    field: 'usage.opencode.allowance',
    category: 'subscription-allowance',
    valueKind: 'number',
    role: 'subscription-allowance',
    unit: 'UNKNOWN（Go 订阅额度消耗/剩余量，公开文档未定义字段单位）',
    source: 'observed-provider-extension（Round 22.2 第四阶段 A1 真实响应字段结构，原始数值未持久化）',
    confidence: 'unverified',
    channelScope: 'opencode-go',
    billingImpact: 'allowance',
    introducedIn: 'round22.2-stage4-a1',
    note: '存在非零额度消耗时必须按已确认的保守等价成本落实预算限制，不得按 cost=0 放行。',
  },
  {
    field: 'usage.opencode.tokens.input',
    category: 'standard-token-metering',
    valueKind: 'number',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准输入 Token 对照，允许等于 input_tokens 或去缓存后的明文输入）',
    source: 'observed-provider-extension（Round 22.2 第四阶段 A1 真实响应字段结构）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    billingImpact: 'tokens',
    introducedIn: 'round22.2-stage4-a1',
  },
  {
    field: 'usage.opencode.tokens.output',
    category: 'standard-token-metering',
    valueKind: 'number',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准输出 Token 对照，允许等于 completion_tokens 或去推理后的可见输出）',
    source: 'observed-provider-extension（Round 22.2 第四阶段 A1 真实响应字段结构）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    billingImpact: 'tokens',
    introducedIn: 'round22.2-stage4-a1',
  },
  {
    field: 'usage.opencode.tokens.reasoning',
    category: 'reasoning-token',
    valueKind: 'number',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准推理 Token 对照，不得重复累计）',
    source: 'observed-provider-extension（Round 22.2 第四阶段 A1 真实响应字段结构）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    billingImpact: 'tokens',
    introducedIn: 'round22.2-stage4-a1',
  },
  {
    field: 'usage.opencode.tokens.cache_read',
    category: 'cache-metering',
    valueKind: 'number',
    role: 'duplicate-token-count',
    unit: 'tokens（与标准缓存读 Token 对照，不得重复累计）',
    source: 'observed-provider-extension（Round 22.2 第四阶段 A1 真实响应字段结构）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    billingImpact: 'tokens',
    introducedIn: 'round22.2-stage4-a1',
  },
  {
    field: 'usage.opencode.tokens.cache_write',
    category: 'cache-metering',
    valueKind: 'number',
    role: 'duplicate-token-count',
    unit: 'tokens（对称推断字段，未在真实 A1 响应中出现；若出现须与标准缓存写对照）',
    source: 'inferred-symmetric-field（Round 22.2 第五阶段）',
    confidence: 'inferred',
    channelScope: 'opencode-go',
    billingImpact: 'tokens',
    introducedIn: 'round22.2-stage5-inferred',
    note: '未在真实响应中观测到，按对称字段登记；出现时仍与标准字段交叉校验。',
  },
]

const OPENCODE_V2_FIELDS: readonly ProviderUsageFieldSpec[] = [
  ...OPENCODE_V1_FIELDS,
  {
    field: 'usage.opencode.billing_source',
    category: 'confirmed-non-billing-metadata',
    valueKind: 'non-empty-string',
    role: 'billing-source-metadata',
    unit: 'string（非金额元数据，标识本次请求的计费来源/模式；原始值未持久化）',
    source: 'observed-provider-extension（Round 22.2 第六阶段 A1 真实响应字段名，字段值未持久化）',
    confidence: 'unverified',
    channelScope: 'opencode-go',
    billingImpact: 'none',
    introducedIn: 'round22.2-stage6-a1',
    note: '已确认非计费元数据：仅接受非空字符串并记录字段名/分类，不参与 Token 或金额计算，也不依据其值放宽预算；空字符串、非字符串或对象等异常结构按严格策略标记未知。',
  },
]

/**
 * OpenCode Go usage 协议版本表。
 * - revision 1：第四阶段真实 A1 可核实的字段结构；
 * - revision 2：第六阶段真实 A1 新增 billing_source 元数据字段。
 */
export const OPENCODE_GO_USAGE_SCHEMA: ProviderUsageSchema = {
  providerScope: 'opencode-go',
  namespace: 'opencode',
  currentRevision: 2,
  unknownNamespacePolicy: 'strict-per-field',
  revisions: [
    {
      revision: 1,
      label: 'Round 22.2 第四阶段真实 A1 响应结构',
      verifiedFrom: 'raw/round22.2-stage4-a1-real-run/task-A1.json（字段名与层级，原始数值未持久化）',
      fields: OPENCODE_V1_FIELDS,
    },
    {
      revision: 2,
      label: 'Round 22.2 第六阶段真实 A1 响应结构（新增 billing_source 元数据）',
      verifiedFrom: 'raw/round22.2-stage6-a1-real-run/task-A1.json + request-diagnostics.json',
      fields: OPENCODE_V2_FIELDS,
    },
  ],
}

export const PROVIDER_USAGE_SCHEMAS: readonly ProviderUsageSchema[] = [OPENCODE_GO_USAGE_SCHEMA]

/** 根据 Provider 标识解析 Provider 专属 schema（未知 Provider 返回 null，走通用标准协议）。 */
export function resolveProviderUsageSchema(provider: string | undefined): ProviderUsageSchema | null {
  if (!provider) return null
  const normalized = provider.trim().toLowerCase()
  if (!normalized) return null
  return (
    PROVIDER_USAGE_SCHEMAS.find((schema) => {
      const scope = schema.providerScope.toLowerCase()
      return normalized === scope || normalized.includes(scope) || (scope === 'opencode-go' && normalized.startsWith('opencode'))
    }) ?? null
  )
}

/** 取指定 Provider 的当前（最新）协议字段表。 */
export function currentProviderUsageFields(provider: string | undefined): readonly ProviderUsageFieldSpec[] {
  const schema = resolveProviderUsageSchema(provider)
  if (!schema) return []
  const revision =
    schema.revisions.find((item) => item.revision === schema.currentRevision) ??
    schema.revisions[schema.revisions.length - 1]
  return revision?.fields ?? []
}

/** 某个 Provider 命名空间内字段（不含 `usage.` 前缀的路径，如 `billing_source` / `tokens.input`）的分类。 */
export function classifyProviderUsageField(
  provider: string | undefined,
  fieldPathWithoutUsage: string,
): ProviderUsageFieldSpec | null {
  const schema = resolveProviderUsageSchema(provider)
  if (!schema) return null
  const full = `usage.${fieldPathWithoutUsage}`
  return currentProviderUsageFields(schema.providerScope).find((item) => item.field === full) ?? null
}


export function describeUsageValueType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

export function schemaScopeLabel(provider: string | undefined): string {
  const schema = resolveProviderUsageSchema(provider)
  if (!schema) return 'generic-standard-usage'
  return `${schema.providerScope}@rev${schema.currentRevision}`
}

/** 生成一条结构化脱敏诊断（不写入原始值，只记录类型与路径）。 */
export function buildUnknownBillingDiagnostic(input: {
  path: string
  value: unknown
  marker: string
  category: UnknownBillingDiagnostic['category']
  basis: string
  provider?: string
}): UnknownBillingDiagnostic {
  return {
    path: input.path,
    valueType: describeUsageValueType(input.value),
    marker: input.marker,
    category: input.category,
    basis: input.basis,
    schemaScope: schemaScopeLabel(input.provider),
  }
}

/** 由字段注册表生成兼容既有 ProviderExtensionFieldMetadata 形状的对象。 */
export function fieldSpecToMetadata(spec: ProviderUsageFieldSpec): {
  field: string
  role: string
  unit: string
  source: string
  confidence: CostConfidence
  channelScope: string
  note?: string
  category: ProviderUsageFieldCategory
  valueKind: ProviderUsageValueKind
  billingImpact: ProviderUsageFieldSpec['billingImpact']
  introducedIn: string
} {
  return {
    field: spec.field,
    role: spec.role,
    unit: spec.unit,
    source: spec.source,
    confidence: spec.confidence,
    channelScope: spec.channelScope,
    ...(spec.note ? { note: spec.note } : {}),
    category: spec.category,
    valueKind: spec.valueKind,
    billingImpact: spec.billingImpact,
    introducedIn: spec.introducedIn,
  }
}

/** 测试/诊断导出：当前 OpenCode Go 分类表（按分类汇总字段列表）。 */
export function listOpenCodeUsageFieldCategories(): Record<ProviderUsageFieldCategory, string[]> {
  const grouped: Record<ProviderUsageFieldCategory, string[]> = {
    'standard-token-metering': [],
    'cost-amount': [],
    'subscription-allowance': [],
    'cache-metering': [],
    'reasoning-token': [],
    'confirmed-non-billing-metadata': [],
    'unknown-potentially-billing': [],
  }
  for (const spec of currentProviderUsageFields('opencode-go')) {
    grouped[spec.category].push(spec.field)
  }
  return grouped
}
