/**
 * Round 24.3 预算计量等级与严格费用保证的适用条件。
 *
 * 目标：不把“本地估算/保守上界”说成“Provider 计费硬保证”。
 *
 * 计量等级：
 * - estimated   ：本地 chars/4 之类的估算，仅用于 dry-run 规划，绝不用于强制执行或硬上界声明；
 * - conservative：本地保守上界。输入上界 = 完整序列化 HTTP 请求体 UTF-8 字节数 + 256 协议开销
 *                 （对字节级 BPE tokenizer 成立：token 数 ≤ UTF-8 字节数）；输出上界 = 请求的
 *                 maxOutputTokens（受剩余预算动态收紧）；请求数由本地计数强制。缺失/异常/中断时按预留上界记账。
 * - verified    ：已用真实 Provider 账单/usage 校准过“计量方法 ↔ 实际计费”的一致性。
 *                 本轮未执行任何真实模型调用，因此没有任何 Provider/模型达到 verified。
 *
 * 适用条件（conservative 输入上界）：
 * 1) 请求体是可序列化的文本 JSON（不含多模态二进制/内联二进制附件等未计入文本的计费内容）；
 * 2) 目标模型使用字节级 BPE 或等价 tokenizer（token 数不超过 UTF-8 字节数）；
 * 3) 协议层不额外注入服务端隐藏消息（如服务端工具执行回灌内容）不经过请求体计费。
 * 不满足以上条件时严格模式直接拒绝，不做隐式降级。
 */
import type { PriceConfig, ProviderKind } from './config'

export type MeasurementLevel = 'estimated' | 'conservative' | 'verified'

/** 费用保证等级：显式声明，不在运行时隐式升降级。 */
export type CostGuaranteeMode = 'none' | 'local-upper-bound' | 'provider-verified'

export interface ProviderMeasurementProfile {
  provider: ProviderKind
  /** Provider usage 字段契约。 */
  usageContract: 'openai-chat-completions-usage-v1' | 'anthropic-messages-usage-v1'
  /**
   * inputTokens 归一化语义：所有适配器统一归一为“包含缓存读取/写入的总输入 Token”，
   * 结算时按 nonCached = inputTokens - cacheRead - cacheWrite 计费，避免与缓存项重复计费。
   */
  inputTokenSemantics: 'includes-cache-tokens'
  /** 计量与计费校准状态：本轮没有任何真实调用，全部未验证。 */
  verified: boolean
  verificationBlockers: string[]
  unknownBillingItems: string[]
  notes: string[]
}

/**
 * Provider 计量档案。禁止编造价格或声称已校准：
 * verified 恒为 false，直到完成真实调用与账单核对后才可录入。
 */
export const PROVIDER_MEASUREMENT_PROFILES: Record<ProviderKind, ProviderMeasurementProfile> = {
  'openai-compatible': {
    provider: 'openai-compatible',
    usageContract: 'openai-chat-completions-usage-v1',
    inputTokenSemantics: 'includes-cache-tokens',
    verified: false,
    verificationBlockers: [
      '本轮未执行真实模型调用（realModelCalls=0），未核对 Provider 返回 usage 与实际账单',
      '不同兼容实现的 prompt_tokens 是否包含 cached_tokens 存在差异，需按实际 Provider 校准',
    ],
    unknownBillingItems: [
      'prompt_tokens / cached_tokens 之外的服务商特定计费项（如服务端工具、最低消费）未验证',
      'completion_tokens_details.reasoning_tokens 是否单独计价未验证',
    ],
    notes: [
      '缓存读取 tokens 归一为 prompt_tokens 的子集：nonCached = prompt_tokens - cached_tokens，避免重复计费',
    ],
  },
  'anthropic-messages': {
    provider: 'anthropic-messages',
    usageContract: 'anthropic-messages-usage-v1',
    inputTokenSemantics: 'includes-cache-tokens',
    verified: false,
    verificationBlockers: [
      '本轮未执行真实模型调用（realModelCalls=0），未核对 Provider 返回 usage 与实际账单',
      '缓存写入的分层价格/有效期策略未验证',
    ],
    unknownBillingItems: [
      'cache_creation_input_tokens 不同有效期档位的差异化单价未验证',
      'batch/折扣/税等账单口径未验证',
    ],
    notes: [
      'Anthropic input_tokens 不含缓存，适配器归一为 totalInput = input_tokens + cache_read_input_tokens + cache_creation_input_tokens',
      '结算时 nonCached = totalInput - cacheRead - cacheWrite = input_tokens，不重复计费',
    ],
  },
}

export interface BudgetGuaranteeAssessment {
  /** 本地请求数/输入/输出/总 Token 硬限制等级（始终由本地强制）。 */
  localTokenHardLimits: Extract<MeasurementLevel, 'conservative'>
  /** 费用保证等级（显式声明结果）。 */
  costGuarantee: CostGuaranteeMode
  /** Provider 计量/计费是否已验证（本轮恒为 false）。 */
  providerUsageVerified: boolean
  inputBoundMethod: 'utf8-bytes-json-body-v1'
  inputBoundConditions: string[]
  /** 缺失的价格项（input/output/cacheRead/cacheWrite）。 */
  missingPrices: string[]
  /** 未验证的计费项目。 */
  unknownBillingItems: string[]
  /** 未验证的阻断原因。 */
  verificationBlockers: string[]
  notes: string[]
  /** 面向报告/日志的明确声明。 */
  claim: string
}

export interface AssessGuaranteeInput {
  provider: ProviderKind
  model: string
  price: PriceConfig | null
  maxCost: number | null
  strict: boolean
  costGuarantee: CostGuaranteeMode
}

export class BudgetGuaranteeError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BudgetGuaranteeError'
    this.code = code
  }
}

export const INPUT_BOUND_CONDITIONS = [
  '请求体为可序列化的文本 JSON（不含未计入文本的多模态/二进制计费内容）',
  '目标模型使用字节级 BPE 或等价 tokenizer（token 数不超过 UTF-8 字节数）',
  '协议层不注入不经过请求体的隐藏计费消息',
]

export function describeMissingPrices(price: PriceConfig | null): string[] {
  if (price === null) return ['input', 'output', 'cacheRead', 'cacheWrite']
  const missing: string[] = []
  if (price.cacheReadPerMillionTokens === null) missing.push('cacheRead')
  if (price.cacheWritePerMillionTokens === null) missing.push('cacheWrite')
  return missing
}

/**
 * 评估当前配置实际适用的预算保护等级（不抛错，纯函数）。
 * 只有 verified 才可能给出 provider-verified；本轮没有 Provider 达到 verified。
 */
export function assessBudgetGuarantee(input: AssessGuaranteeInput): BudgetGuaranteeAssessment {
  const profile = PROVIDER_MEASUREMENT_PROFILES[input.provider]
  const providerUsageVerified = profile.verified === true
  const missingPrices = describeMissingPrices(input.price)
  const unknownBillingItems = [...profile.unknownBillingItems]
  const notes: string[] = [...profile.notes]

  let costGuarantee: CostGuaranteeMode
  if (input.maxCost === null) {
    costGuarantee = 'none'
    notes.push('未设置费用上限：仅靠请求数/Token 本地硬限制约束，不声称费用保证')
  } else if (input.costGuarantee === 'provider-verified') {
    // 请求声明 provider-verified 但实际未验证：评估结果不得伪造，降级为实际成立等级。
    costGuarantee = providerUsageVerified ? 'provider-verified' : 'none'
  } else if (input.costGuarantee === 'local-upper-bound') {
    costGuarantee = 'local-upper-bound'
  } else {
    costGuarantee = 'none'
  }
  if (!providerUsageVerified && costGuarantee === 'local-upper-bound') {
    notes.push('费用上限为本地 token 上界折算（local-upper-bound），不是 Provider 账单硬保证')
  }
  const claimParts = [
    `本地请求数/Token 硬限制：conservative（UTF-8 字节上界 + ${INPUT_BOUND_CONDITIONS.length} 条适用条件）`,
    costGuarantee === 'none'
      ? '费用保证：none（不声称费用上界与计费硬保证）'
      : costGuarantee === 'local-upper-bound'
        ? '费用保证：local-upper-bound（本地保守上界折算，最终以 Provider 账单为准）'
        : '费用保证：provider-verified',
  ]
  return {
    localTokenHardLimits: 'conservative',
    costGuarantee,
    providerUsageVerified,
    inputBoundMethod: 'utf8-bytes-json-body-v1',
    inputBoundConditions: [...INPUT_BOUND_CONDITIONS],
    missingPrices,
    unknownBillingItems,
    verificationBlockers: [...profile.verificationBlockers],
    notes,
    claim: claimParts.join('；'),
  }
}

/**
 * 严格模式的配置校验：
 * - 严格模式 + 费用上限时，必须显式声明可接受 local-upper-bound，或 Provider 已 verified；
 *   默认（costGuarantee = none）直接拒绝，不隐式降级；
 * - 价格缺失/缓存单价缺失/存在未知计费项时给出明确提示；
 * - 非严格模式也要求显式 costGuarantee 语义（由调用方传入），不静默改变含义。
 */
export function assertBudgetGuaranteeConfig(input: AssessGuaranteeInput): BudgetGuaranteeAssessment {
  const assessment = assessBudgetGuarantee(input)
  if (input.maxCost !== null && input.strict) {
    if (input.costGuarantee === 'provider-verified' && !assessment.providerUsageVerified) {
      throw new BudgetGuaranteeError(
        'strict_cost_unverifiable',
        [
          `严格模式拒绝费用硬保证：Provider=${input.provider} / 模型=${input.model || '(未指定)'} 的计量与计费尚未用真实账单校准，`,
          `无法确定费用硬上界（阻断项：${assessment.verificationBlockers.join('；')}）。`,
          '可选处理：(1) 去掉 --max-cost，仅保留请求数/Token 本地硬限制；',
          '(2) 补齐真实输入/输出与缓存单价后显式传入 --cost-guarantee local-upper-bound，报告将标注为本地保守上界而非 Provider 账单硬保证。',
        ].join(''),
      )
    }
    if (input.costGuarantee === 'none') {
      const priceHint =
        assessment.missingPrices.length > 0
          ? `缺少价格项：${assessment.missingPrices.join('/')}；`
          : ''
      throw new BudgetGuaranteeError(
        'strict_cost_guarantee_required',
        [
          `严格模式拒绝设置 --max-cost 但未声明费用保证等级（${priceHint}，`,
          `未验证计费项：${assessment.unknownBillingItems.join('；')}）。`,
          '不会静默降级：请去掉 --max-cost，或显式传入 --cost-guarantee local-upper-bound 以接受“本地保守上界（非 Provider 账单硬保证）”。',
        ].join(''),
      )
    }
    if (assessment.missingPrices.length > 0) {
      throw new BudgetGuaranteeError(
        'strict_cost_unknown_billing',
        [
          `严格模式拒绝费用上界：存在未知计费项目的价格缺失（${assessment.missingPrices.join('/')}），无法确定上界。`,
          '请补充 --price-input-per-mtok / --price-output-per-mtok / --price-cache-read-per-mtok / --price-cache-write-per-mtok',
          '（若确认目标模型不产生缓存计费，可显式传 0 声明该项为 0）。',
        ].join(''),
      )
    }
  }
  return assessment
}
