/**
 * 第二十二轮：从 Provider 响应（SSE 流式 / 普通 JSON / Anthropic 兼容）中提取 usage。
 *
 * 只做解析与合并，不修改响应内容。未找到 usage 时返回 null，由预算控制器按
 * 「usage 缺失」保守结算，绝不按 0 费用放行。
 */

export interface CapturedProviderUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  providerCostCny?: number
  providerRequestId?: string
  /** Provider 返回了无法归类的费用项标记（例如只给 total_tokens 无拆分）。 */
  unknownBillingItems?: string[]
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
  'prompt_cache_hit_tokens',
  'prompt_cache_miss_tokens',
  'cost',
  'total_cost',
  'provider_cost',
  'cost_cny',
])

function scanUnknownUsageBilling(
  record: Record<string, unknown>,
  unknown: string[],
  prefix = '',
  depth = 0,
): void {
  if (depth > 2) return
  for (const [key, value] of Object.entries(record)) {
    if (isRecord(value)) {
      scanUnknownUsageBilling(value, unknown, `${prefix}${key}.`, depth + 1)
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && !KNOWN_USAGE_NUMERIC_KEYS.has(key)) {
      unknown.push(`unclassified-usage:${prefix}${key}`)
    }
  }
}

/** 从任意 Provider JSON 对象中提取 usage；兼容 OpenAI / Anthropic / Responses 结构。 */
export function extractUsageFromObject(input: unknown, depth = 0): CapturedProviderUsage | null {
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
    const prompt =
      numberAt(candidate, ['prompt_tokens', 'input_tokens', 'promptTokens', 'inputTokens'])
    const completion =
      numberAt(candidate, ['completion_tokens', 'output_tokens', 'completionTokens', 'outputTokens'])
    const total = numberAt(candidate, ['total_tokens', 'totalTokens'])
    if (prompt === undefined && completion === undefined && total === undefined) continue
    const promptDetails =
      nested(candidate, 'prompt_tokens_details') ?? nested(candidate, 'input_tokens_details')
    const completionDetails =
      nested(candidate, 'completion_tokens_details') ?? nested(candidate, 'output_tokens_details')
    const cacheRead =
      numberAt(candidate, ['cache_read_input_tokens', 'cacheReadTokens', 'cached_tokens']) ??
      (promptDetails ? numberAt(promptDetails, ['cached_tokens', 'cache_read_tokens']) : undefined) ??
      0
    const cacheWrite =
      numberAt(candidate, ['cache_creation_input_tokens', 'cacheWriteTokens', 'cache_write_tokens']) ??
      (promptDetails ? numberAt(promptDetails, ['cache_write_tokens']) : undefined) ??
      0
    const reasoning =
      numberAt(candidate, ['reasoning_tokens']) ??
      (completionDetails ? numberAt(completionDetails, ['reasoning_tokens']) : undefined) ??
      0
    const cost =
      numberAt(candidate, ['cost', 'total_cost', 'provider_cost', 'cost_cny'])
    const unknown: string[] = []
    scanUnknownUsageBilling(candidate, unknown)
    let inputTokens = prompt
    let outputTokens = completion
    let effectiveReasoning = reasoning
    if (inputTokens === undefined && total !== undefined) {
      // 只返回 total_tokens 无法区分输入/输出与缓存；按整单输入上界保守计入并标记未知计费项。
      inputTokens = total
      outputTokens = 0
      unknown.push('usage-total-tokens-only')
    }
    if (inputTokens === undefined || outputTokens === undefined) continue
    if (inputTokens < 0 || outputTokens < 0) continue
    if (effectiveReasoning > outputTokens) {
      // 推理 Token 大于 completion/output 总量：无法确认是否已包含在总量内，保守按相加计入并标记未知口径。
      unknown.push('reasoning-tokens-exceed-output')
      outputTokens = outputTokens + effectiveReasoning
    }
    const current: CapturedProviderUsage = {
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: Math.min(effectiveReasoning, outputTokens),
      ...(cost !== undefined ? { providerCostCny: cost } : {}),
      ...(unknown.length > 0 ? { unknownBillingItems: [...new Set(unknown)] } : {}),
    }
    if (!merged) {
      merged = current
    } else {
      // 流式累计：同一字段取最大值，避免中间增量覆盖最终累计值。
      merged = {
        inputTokens: Math.max(merged.inputTokens, current.inputTokens),
        outputTokens: Math.max(merged.outputTokens, current.outputTokens),
        cacheReadTokens: Math.max(merged.cacheReadTokens, current.cacheReadTokens),
        cacheWriteTokens: Math.max(merged.cacheWriteTokens, current.cacheWriteTokens),
        reasoningTokens: Math.max(merged.reasoningTokens, current.reasoningTokens),
        ...(merged.providerCostCny !== undefined || current.providerCostCny !== undefined
          ? { providerCostCny: Math.max(merged.providerCostCny ?? 0, current.providerCostCny ?? 0) }
          : {}),
        ...(merged.unknownBillingItems || current.unknownBillingItems
          ? {
              unknownBillingItems: [
                ...new Set([...(merged.unknownBillingItems ?? []), ...(current.unknownBillingItems ?? [])]),
              ],
            }
          : {}),
      }
    }
  }
  return merged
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

/** 流式 SSE / 普通 JSON 响应收集器。 */
export class ResponseUsageCollector {
  private readonly decoder = new TextDecoder()
  private lineBuffer = ''
  private rawAccumulated = ''
  private usage: CapturedProviderUsage | null = null
  private requestId: string | undefined
  private sawSseData = false
  private readonly maxRawChars: number

  constructor(options: { maxRawChars?: number } = {}) {
    this.maxRawChars = options.maxRawChars ?? 2_000_000
  }

  feed(chunk: Uint8Array | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    if (!text) return
    if (this.sawSseData || text.startsWith('data:') || text.includes('\ndata:')) {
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

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let payload = ''
    if (trimmed.startsWith('data:')) {
      this.sawSseData = true
      payload = trimmed.slice(5).trim()
    } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      payload = trimmed
    } else {
      return
    }
    if (!payload || payload === '[DONE]') return
    try {
      const parsed: unknown = JSON.parse(payload)
      const usage = extractUsageFromObject(parsed)
      if (usage) {
        this.usage = mergeUsage(this.usage, usage)
      }
      const id = extractProviderRequestId(parsed)
      if (id) this.requestId = id
    } catch {
      // 非 JSON 行（注释 / 心跳）忽略。
    }
  }

  finish(): { usage: CapturedProviderUsage | null; providerRequestId?: string } {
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
        const usage = extractUsageFromObject(parsed)
        if (usage) this.usage = mergeUsage(this.usage, usage)
        const id = extractProviderRequestId(parsed)
        if (id) this.requestId = id
      } catch {
        // 非完整 JSON（流式未命中 usage 或截断）→ 保持 null，由预算按缺失保守结算。
      }
    }
    return {
      usage: this.usage,
      ...(this.requestId ? { providerRequestId: this.requestId } : {}),
    }
  }
}

function mergeUsage(
  a: CapturedProviderUsage | null,
  b: CapturedProviderUsage,
): CapturedProviderUsage {
  if (!a) return b
  const unknown = [...new Set([...(a.unknownBillingItems ?? []), ...(b.unknownBillingItems ?? [])])]
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
    reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    ...(a.providerCostCny !== undefined || b.providerCostCny !== undefined
      ? { providerCostCny: Math.max(a.providerCostCny ?? 0, b.providerCostCny ?? 0) }
      : {}),
    ...(a.providerRequestId || b.providerRequestId
      ? { providerRequestId: b.providerRequestId ?? a.providerRequestId }
      : {}),
    ...(unknown.length > 0 ? { unknownBillingItems: unknown } : {}),
  }
}

/** 把常见 mock step.usage 对象转换为统一结构（缺失返回 null）。 */
export function normalizeMockUsage(raw: unknown): CapturedProviderUsage | null {
  if (!isRecord(raw)) return null
  return extractUsageFromObject({ usage: raw })
}
