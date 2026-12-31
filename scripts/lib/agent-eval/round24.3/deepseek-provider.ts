/**
 * Round 24.3.1：DeepSeek 协议适配（Provider 隔离、可测试）。
 *
 * 只影响 `provider === 'openai-compatible'` 且模型属于 DeepSeek 家族的请求；
 * 其他 OpenAI 兼容模型与 Anthropic Messages 的请求体与 usage 解析保持原样。
 *
 * 适配内容（来自 Round 24.3 临时补丁 ad-ds-01.patch 的规范化版本）：
 * 1. 显式思考模式：DeepSeek Flash 的多轮工具调用需要关闭思考模式；通过
 *    `thinking: { type: 'disabled' | 'enabled' }` 显式声明，避免依赖服务端默认值。
 * 2. 缓存 usage 归一：`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
 *    与 `prompt_tokens_details.cached_tokens` 三种字段交叉校验后归一到
 *    `cacheReadTokens`，并保证 `inputTokens`（prompt_tokens）已包含缓存项，
 *    避免缓存 Token 重复计费或漏计。
 * 3. 字段缺失/非法/冲突时标记异常并丢弃缓存拆分（保守记账：全部输入按
 *    未命中价或预留上界计费），绝不产生低于真实成本的估算。
 */

export type ThinkingMode = 'disabled' | 'enabled' | 'auto'

/** DeepSeek 家族模型识别（大小写不敏感，支持 deepseek/xxx 形式）。 */
export function isDeepSeekModel(model: string | undefined | null): boolean {
  if (typeof model !== 'string') return false
  return /(^|\/)deepseek[-._/]/i.test(model.trim())
}

export interface DeepSeekProtocolOptions {
  /** 显式思考模式；缺省按评测策略对 DeepSeek 家族使用 disabled。 */
  thinkingMode?: ThinkingMode
}

/**
 * 返回应合并进 OpenAI Chat Completions 请求体的协议扩展字段。
 * 非 DeepSeek 模型或非 OpenAI 兼容协议一律返回空对象（Provider 隔离）。
 */
export function resolveOpenAiCompatExtras(
  provider: string,
  model: string | undefined | null,
  options: DeepSeekProtocolOptions = {},
): Record<string, unknown> {
  if (provider !== 'openai-compatible') return {}
  if (!isDeepSeekModel(model)) return {}
  const mode = options.thinkingMode ?? 'disabled'
  if (mode === 'auto') return {}
  return { thinking: { type: mode } }
}

export interface DeepSeekCacheFieldAnalysis {
  /** 是否检测到任意 DeepSeek 专属缓存字段。 */
  detected: boolean
  /** 归一后的缓存命中 Token；冲突/异常时为 null（保守：全部按未命中输入计费）。 */
  cacheReadTokens: number | null
  /** 异常原因（用于诊断与测试）；无异常为空数组。 */
  anomalies: string[]
  /** 已消费的字段名（用于未知计费字段检查排除，避免误报）。 */
  consumedKeys: string[]
}

const DEEPSEEK_CACHE_KEYS = ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * 分析并归一 DeepSeek 缓存字段。
 * `inputTokens` 是 provider 返回的 prompt_tokens（OpenAI 语义：已包含缓存命中项）。
 */
export function analyzeDeepSeekCacheFields(
  rawUsage: Record<string, unknown>,
  inputTokens: number | null,
): DeepSeekCacheFieldAnalysis {
  const anomalies: string[] = []
  const consumedKeys: string[] = []
  let detected = false

  const hasHit = rawUsage.prompt_cache_hit_tokens !== undefined
  const hasMiss = rawUsage.prompt_cache_miss_tokens !== undefined
  if (hasHit) consumedKeys.push('prompt_cache_hit_tokens')
  if (hasMiss) consumedKeys.push('prompt_cache_miss_tokens')
  const details = isPlainRecord(rawUsage.prompt_tokens_details)
    ? rawUsage.prompt_tokens_details
    : null
  const hasDetailsCached = details !== null && details.cached_tokens !== undefined
  if (hasHit || hasMiss) detected = true

  let hit: number | null = null
  if (hasHit) {
    hit = finiteNonNegative(rawUsage.prompt_cache_hit_tokens)
    if (hit === null) anomalies.push('deepseek_cache_hit_invalid')
  }
  let miss: number | null = null
  if (hasMiss) {
    miss = finiteNonNegative(rawUsage.prompt_cache_miss_tokens)
    if (miss === null) anomalies.push('deepseek_cache_miss_invalid')
  }
  let detailsCached: number | null = null
  if (hasDetailsCached) {
    detailsCached = finiteNonNegative(details!.cached_tokens)
    if (detailsCached === null) anomalies.push('deepseek_cache_details_invalid')
  }

  // 字段自身非法：丢弃缓存拆分（保守按未命中价计费），不重复累加。
  if (anomalies.length > 0) {
    return { detected, cacheReadTokens: null, anomalies, consumedKeys }
  }

  if (detected && inputTokens === null) {
    anomalies.push('deepseek_cache_without_prompt_tokens')
    return { detected, cacheReadTokens: null, anomalies, consumedKeys }
  }
  if (detected && inputTokens !== null) {
    // prompt_cache_hit_tokens + prompt_cache_miss_tokens 必须等于 prompt_tokens。
    if (hit !== null && miss !== null && hit + miss !== inputTokens) {
      anomalies.push('deepseek_cache_sum_mismatch')
    }
    if (hit !== null && hit > inputTokens) {
      anomalies.push('deepseek_cache_hit_exceeds_prompt')
    }
    if (miss !== null && miss > inputTokens) {
      anomalies.push('deepseek_cache_miss_exceeds_prompt')
    }
    // prompt_tokens_details.cached_tokens 与 prompt_cache_hit_tokens 必须一致。
    if (hit !== null && detailsCached !== null && hit !== detailsCached) {
      anomalies.push('deepseek_cache_details_conflict')
    }
    if (anomalies.length > 0) {
      return { detected, cacheReadTokens: null, anomalies, consumedKeys }
    }

    let resolved: number | null = null
    if (hit !== null) resolved = hit
    else if (miss !== null) resolved = Math.max(0, inputTokens - miss)
    else if (detailsCached !== null && detailsCached <= inputTokens) resolved = detailsCached
    else if (detailsCached !== null) {
      anomalies.push('deepseek_cache_details_exceeds_prompt')
      return { detected, cacheReadTokens: null, anomalies, consumedKeys }
    }
    return { detected, cacheReadTokens: resolved, anomalies, consumedKeys }
  }

  // 只出现 prompt_tokens_details.cached_tokens：走标准 OpenAI 路径校验。
  if (detailsCached !== null && inputTokens !== null && detailsCached > inputTokens) {
    anomalies.push('cached_tokens_exceeds_prompt')
    return { detected, cacheReadTokens: null, anomalies, consumedKeys }
  }
  return { detected, cacheReadTokens: detailsCached, anomalies, consumedKeys }
}

export const DEEPSEEK_CONSUMED_USAGE_KEYS: readonly string[] = DEEPSEEK_CACHE_KEYS
