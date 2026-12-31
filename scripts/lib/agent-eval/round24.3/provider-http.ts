/**
 * Round 24.3 Provider HTTP 协议层（OpenAI Chat Completions / Anthropic Messages）。
 *
 * 设计目标：
 * - 真实 HTTP 序列化：system、messages、动态 tools、max_tokens、协议头；
 * - Anthropic 正确转换 tool_use / tool_result 与 tool_use_id 关联；
 * - 多工具调用、tool_call_id 回传、空响应、非法 JSON 参数、finish_reason 异常、
 *   usage 缺失/异常/缓存统计都在解析层显式暴露，不静默吞掉；
 * - 429/5xx 携带 retryable 与 Retry-After 信息；超时/取消区分；
 * - 网络重试由 runner 统一放在同一预算管理器下（本客户端不自行重试）。
 */
import type { ProviderKind } from './config'
import {
  analyzeDeepSeekCacheFields,
  isDeepSeekModel,
  resolveOpenAiCompatExtras,
  type ThinkingMode,
} from './deepseek-provider'

export interface ProviderUsage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  providerUsagePresent: boolean
  usageAnomaly?: boolean
  rawInputTokens?: number | null
  providerReportedTotalTokens?: number | null
  reasoningTokens?: number | null
  /**
   * inputTokens 语义（防止缓存与输入重复计费）：
   * - includes-cache-tokens：inputTokens 已包含 cacheRead/cacheWrite（本适配器统一归一口径）；
   * - excludes-cache-tokens：inputTokens 不含缓存项（未归一，仅出现在未知实现中，预算层按异常处理）。
   */
  inputTokenSemantics?: 'includes-cache-tokens' | 'excludes-cache-tokens'
}

export interface ProviderToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  invalidArguments?: boolean
}

export interface ProviderResponse {
  content: string
  toolCalls: ProviderToolCall[]
  usage: ProviderUsage
  latencyMs: number
  finishReason?: string | null
  emptyResponse?: boolean
  protocolAnomalies?: string[]
}

export interface ProviderRequest {
  provider: ProviderKind
  model: string
  system: string
  tools: unknown[]
  messages: Array<Record<string, unknown>>
  maxOutputTokens: number
  timeoutMs: number
  signal?: AbortSignal
  baseUrl: string
  apiKey: string
  /** 显式协议选项（Provider 隔离）；缺省按模型家族决定（DeepSeek 家族关闭思考模式）。 */
  thinkingMode?: ThinkingMode
  /**
   * 最终回复阶段限制工具调用的 Provider 兼容方式（Round 24.3.3）：
   * - 'none'：OpenAI Chat Completions `tool_choice:"none"` / Anthropic `tool_choice:{type:"none"}`；
   *   保留 tools 声明可维持前缀缓存；Provider 不支持时由调用方降级为不下发 tools。
   */
  toolChoice?: 'auto' | 'none'
}

export interface ProviderClient {
  complete(request: ProviderRequest): Promise<ProviderResponse>
}

export type ProviderHttpErrorCode =
  | `provider_http_${number}`
  | 'provider_timeout'
  | 'provider_cancelled'
  | 'provider_network_error'
  | 'provider_invalid_json'
  | 'provider_invalid_response'

export class ProviderHttpError extends Error {
  readonly code: ProviderHttpErrorCode
  readonly status?: number
  readonly retryable: boolean
  readonly retryAfterMs?: number
  constructor(
    code: ProviderHttpErrorCode,
    options: { status?: number; retryable?: boolean; retryAfterMs?: number; message?: string } = {},
  ) {
    super(options.message ?? code)
    this.name = 'ProviderHttpError'
    this.code = code
    this.status = options.status
    this.retryable = options.retryable ?? false
    this.retryAfterMs = options.retryAfterMs
  }
}

export function isRetryableProviderError(error: unknown): boolean {
  return error instanceof ProviderHttpError && error.retryable
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function hasPositiveNumeric(value: unknown): boolean {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return true
  if (Array.isArray(value)) return value.some((item) => hasPositiveNumeric(item))
  if (isPlainObject(value)) return Object.values(value).some((item) => hasPositiveNumeric(item))
  return false
}

function unknownBillingFields(obj: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.entries(obj)
    .filter(([key, value]) => !allowed.includes(key) && hasPositiveNumeric(value))
    .map(([key]) => key)
}

function normalizeOpenAiTool(raw: unknown): Record<string, unknown> | null {
  const obj = asObject(raw)
  if (!obj) return null
  const fn = asObject(obj.function) ?? obj
  const name = typeof fn.name === 'string' ? fn.name : ''
  if (!name) return null
  return {
    type: 'function',
    function: {
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: isPlainObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
    },
  }
}

function normalizeAnthropicTool(raw: unknown): Record<string, unknown> | null {
  const obj = asObject(raw)
  if (!obj) return null
  const fn = asObject(obj.function) ?? obj
  const name = typeof fn.name === 'string' ? fn.name : ''
  if (!name) return null
  return {
    name,
    description: typeof fn.description === 'string' ? fn.description : '',
    input_schema: isPlainObject(fn.parameters)
      ? fn.parameters
      : isPlainObject(fn.input_schema)
        ? fn.input_schema
        : { type: 'object', properties: {} },
  }
}

function contentToString(content: unknown): string {
  if (typeof content === 'string') return content
  if (content === null || content === undefined) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

function normalizeOpenAiMessages(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const raw of messages) {
    const role = typeof raw.role === 'string' ? raw.role : 'user'
    if (role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: typeof raw.tool_call_id === 'string' ? raw.tool_call_id : '',
        content: contentToString(raw.content),
      })
      continue
    }
    if (role === 'assistant') {
      const toolCalls = Array.isArray(raw.tool_calls)
        ? raw.tool_calls
            .map((item) => {
              const call = asObject(item)
              if (!call) return null
              const fn = asObject(call.function)
              if (!fn) return null
              return {
                id: typeof call.id === 'string' ? call.id : '',
                type: 'function',
                function: {
                  name: typeof fn.name === 'string' ? fn.name : '',
                  arguments:
                    typeof fn.arguments === 'string'
                      ? fn.arguments
                      : JSON.stringify(fn.arguments ?? {}),
                },
              }
            })
            .filter((item): item is NonNullable<typeof item> => item !== null)
        : []
      const message: Record<string, unknown> = {
        role: 'assistant',
        content: raw.content === null || raw.content === undefined ? null : contentToString(raw.content),
      }
      if (toolCalls.length > 0) message.tool_calls = toolCalls
      out.push(message)
      continue
    }
    const roleName = role === 'system' || role === 'developer' ? role : 'user'
    out.push({ role: roleName, content: contentToString(raw.content) })
  }
  return out
}

type AnthropicBlock = Record<string, unknown>
interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicBlock[]
}

function appendAnthropicMessage(
  list: AnthropicMessage[],
  role: 'user' | 'assistant',
  blocks: AnthropicBlock[],
): void {
  const previous = list[list.length - 1]
  if (previous && previous.role === role) {
    const prevBlocks =
      typeof previous.content === 'string'
        ? previous.content.length > 0
          ? [{ type: 'text', text: previous.content }]
          : []
        : previous.content
    previous.content = [...prevBlocks, ...blocks]
    return
  }
  list.push({ role, content: blocks })
}

function normalizeAnthropicMessages(
  messages: Array<Record<string, unknown>>,
): Array<{ role: 'user' | 'assistant'; content: string | AnthropicBlock[] }> {
  const out: AnthropicMessage[] = []
  for (const raw of messages) {
    const role = typeof raw.role === 'string' ? raw.role : 'user'
    if (role === 'system' || role === 'developer') continue
    if (role === 'tool') {
      const toolUseId =
        typeof raw.tool_call_id === 'string' && raw.tool_call_id.length > 0
          ? raw.tool_call_id
          : 'unknown_tool_call'
      appendAnthropicMessage(out, 'user', [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: contentToString(raw.content),
        },
      ])
      continue
    }
    if (role === 'assistant') {
      const blocks: AnthropicBlock[] = []
      const text = contentToString(raw.content)
      if (text.length > 0) blocks.push({ type: 'text', text })
      if (Array.isArray(raw.tool_calls)) {
        for (const item of raw.tool_calls) {
          const call = asObject(item)
          if (!call) continue
          const fn = asObject(call.function)
          if (!fn) continue
          const name = typeof fn.name === 'string' ? fn.name : ''
          if (!name) continue
          let input: Record<string, unknown> = {}
          if (typeof fn.arguments === 'string') {
            try {
              const parsed = JSON.parse(fn.arguments) as unknown
              if (isPlainObject(parsed)) input = parsed
            } catch {
              input = {}
            }
          } else if (isPlainObject(fn.arguments)) {
            input = fn.arguments
          }
          blocks.push({
            type: 'tool_use',
            id: typeof call.id === 'string' && call.id.length > 0 ? call.id : 'unknown_tool_call',
            name,
            input,
          })
        }
      }
      if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
      appendAnthropicMessage(out, 'assistant', blocks)
      continue
    }
    const text = contentToString(raw.content)
    appendAnthropicMessage(out, 'user', [{ type: 'text', text }])
  }
  return out
}

/** 生成实际发送的 HTTP 请求体字符串（同时用于预算输入上界计算）。 */
export function serializeProviderRequestBody(request: {
  provider: ProviderKind
  model: string
  system: string
  tools: unknown[]
  messages: Array<Record<string, unknown>>
  maxOutputTokens: number
  thinkingMode?: ThinkingMode
  toolChoice?: 'auto' | 'none'
}): string {
  const maxTokens = Math.max(1, Math.trunc(request.maxOutputTokens))
  if (request.provider === 'openai-compatible') {
    const tools = request.tools
      .map((tool) => normalizeOpenAiTool(tool))
      .filter((tool): tool is Record<string, unknown> => tool !== null)
    const protocolExtras = resolveOpenAiCompatExtras(request.provider, request.model, {
      ...(request.thinkingMode ? { thinkingMode: request.thinkingMode } : {}),
    })
    const body: Record<string, unknown> = {
      model: request.model,
      ...protocolExtras,
      stream: false,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: request.system },
        ...normalizeOpenAiMessages(request.messages),
      ],
    }
    if (tools.length > 0) body.tools = tools
    if (tools.length > 0 && request.toolChoice === 'none') body.tool_choice = 'none'
    return JSON.stringify(body)
  }
  const tools = request.tools
    .map((tool) => normalizeAnthropicTool(tool))
    .filter((tool): tool is Record<string, unknown> => tool !== null)
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: maxTokens,
    system: request.system,
    messages: normalizeAnthropicMessages(request.messages),
  }
  if (tools.length > 0) body.tools = tools
  if (tools.length > 0 && request.toolChoice === 'none') body.tool_choice = { type: 'none' }
  return JSON.stringify(body)
}

export function buildProviderHttpRequest(request: ProviderRequest): {
  url: string
  method: 'POST'
  headers: Record<string, string>
  body: string
} {
  const base = request.baseUrl.replace(/\/+$/, '')
  const body = serializeProviderRequestBody(request)
  if (request.provider === 'openai-compatible') {
    return {
      url: `${base}/chat/completions`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${request.apiKey}`,
      },
      body,
    }
  }
  return {
    url: `${base}/messages`,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': request.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body,
  }
}

function parseOpenAiToolCalls(message: Record<string, unknown>, anomalies: string[]): ProviderToolCall[] {
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  const calls: ProviderToolCall[] = []
  for (let index = 0; index < rawCalls.length; index += 1) {
    const raw = asObject(rawCalls[index])
    if (!raw) {
      anomalies.push(`invalid_tool_call_${index}`)
      continue
    }
    const fn = asObject(raw.function)
    const id =
      typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `call_${index}`
    if (typeof raw.id !== 'string' || raw.id.length === 0) {
      anomalies.push(`missing_tool_call_id_${index}`)
    }
    const name = typeof fn?.name === 'string' ? fn.name : ''
    if (!name) anomalies.push(`missing_tool_name_${index}`)
    const rawArgs = fn?.arguments
    let args: Record<string, unknown> = {}
    let invalidArguments = false
    if (typeof rawArgs === 'string') {
      if (rawArgs.trim().length > 0) {
        try {
          const parsed = JSON.parse(rawArgs) as unknown
          if (isPlainObject(parsed)) args = parsed
          else {
            invalidArguments = true
            anomalies.push(`non_object_tool_arguments_${index}`)
          }
        } catch {
          invalidArguments = true
          anomalies.push(`invalid_tool_arguments_json_${index}`)
        }
      }
    } else if (isPlainObject(rawArgs)) {
      args = rawArgs
    } else if (rawArgs !== undefined && rawArgs !== null) {
      invalidArguments = true
      anomalies.push(`invalid_tool_arguments_type_${index}`)
    }
    calls.push({
      id,
      name,
      arguments: args,
      ...(invalidArguments ? { invalidArguments: true } : {}),
    })
  }
  return calls
}

function isDeepSeek(provider: ProviderKind, model: string | undefined | null): boolean {
  return provider === 'openai-compatible' && isDeepSeekModel(model)
}

function parseOpenAiUsage(rawUsage: unknown, options: { deepseek?: boolean } = {}): ProviderUsage {
  if (rawUsage === undefined || rawUsage === null) {
    return {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      providerUsagePresent: false,
      usageAnomaly: false,
      rawInputTokens: null,
      providerReportedTotalTokens: null,
    }
  }
  const usage = asObject(rawUsage)
  if (!usage) {
    return {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      providerUsagePresent: false,
      usageAnomaly: true,
      rawInputTokens: null,
      providerReportedTotalTokens: null,
    }
  }
  let anomaly = false
  const deepseek = options.deepseek === true
  const prompt = finiteNonNegative(usage.prompt_tokens)
  const completion = finiteNonNegative(usage.completion_tokens)
  if (usage.prompt_tokens !== undefined && prompt === null) anomaly = true
  if (usage.completion_tokens !== undefined && completion === null) anomaly = true
  if (usage.prompt_tokens === undefined || usage.completion_tokens === undefined) anomaly = true
  const details = asObject(usage.prompt_tokens_details)
  let cached: number | null = null
  if (deepseek) {
    // DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens / cached_tokens 交叉校验后归一。
    const analysis = analyzeDeepSeekCacheFields(usage, prompt)
    if (analysis.anomalies.includes('cached_tokens_exceeds_prompt')) anomaly = true
    if (analysis.anomalies.some((item) => item !== 'cached_tokens_exceeds_prompt')) anomaly = true
    cached = analysis.cacheReadTokens
    if (analysis.cacheReadTokens !== null && prompt !== null && analysis.cacheReadTokens > prompt) {
      anomaly = true
      cached = null
    }
    if (details && details.cached_tokens !== undefined) {
      const detailsCached = finiteNonNegative(details.cached_tokens)
      if (detailsCached === null) anomaly = true
    }
    if (details && unknownBillingFields(details, ['cached_tokens']).length > 0) anomaly = true
  } else if (details && details.cached_tokens !== undefined) {
    cached = finiteNonNegative(details.cached_tokens)
    if (cached === null) anomaly = true
    // OpenAI 语义：cached_tokens 是 prompt_tokens 的子集；超过 prompt_tokens 说明该实现口径不一致，
    // 不能安全拆分缓存/非缓存输入（避免重复计费），标记异常走保守记账。
    if (cached !== null && prompt !== null && cached > prompt) anomaly = true
  }
  if (!deepseek && details && unknownBillingFields(details, ['cached_tokens']).length > 0) anomaly = true
  const completionDetails = asObject(usage.completion_tokens_details)
  let reasoning: number | null = null
  if (completionDetails && completionDetails.reasoning_tokens !== undefined) {
    reasoning = finiteNonNegative(completionDetails.reasoning_tokens)
    if (reasoning === null) anomaly = true
  }
  if (
    completionDetails &&
    unknownBillingFields(completionDetails, ['reasoning_tokens']).length > 0
  ) {
    anomaly = true
  }
  const allowedUsageKeys = [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'prompt_tokens_details',
    'completion_tokens_details',
    ...(deepseek ? ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'] : []),
  ]
  if (unknownBillingFields(usage, allowedUsageKeys).length > 0) {
    anomaly = true
  }
  const total = finiteNonNegative(usage.total_tokens)
  if (usage.total_tokens !== undefined && total === null) anomaly = true
  return {
    inputTokens: prompt,
    outputTokens: completion,
    cacheReadTokens: cached,
    cacheWriteTokens: null,
    providerUsagePresent: prompt !== null && completion !== null && !anomaly,
    usageAnomaly: anomaly,
    rawInputTokens: prompt,
    providerReportedTotalTokens: total,
    reasoningTokens: reasoning,
    inputTokenSemantics: 'includes-cache-tokens',
  }
}

function parseAnthropicUsage(rawUsage: unknown): ProviderUsage {
  if (rawUsage === undefined || rawUsage === null) {
    return {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      providerUsagePresent: false,
      usageAnomaly: false,
      rawInputTokens: null,
      providerReportedTotalTokens: null,
    }
  }
  const usage = asObject(rawUsage)
  if (!usage) {
    return {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      providerUsagePresent: false,
      usageAnomaly: true,
      rawInputTokens: null,
      providerReportedTotalTokens: null,
    }
  }
  let anomaly = false
  const rawInput = finiteNonNegative(usage.input_tokens)
  const output = finiteNonNegative(usage.output_tokens)
  if (rawInput === null || output === null) anomaly = true
  let cacheRead: number | null = null
  if (usage.cache_read_input_tokens !== undefined) {
    cacheRead = finiteNonNegative(usage.cache_read_input_tokens)
    if (cacheRead === null) anomaly = true
  }
  let cacheWrite: number | null = null
  if (usage.cache_creation_input_tokens !== undefined) {
    cacheWrite = finiteNonNegative(usage.cache_creation_input_tokens)
    if (cacheWrite === null) anomaly = true
  }
  if (
    unknownBillingFields(usage, [
      'input_tokens',
      'output_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
    ]).length > 0
  ) {
    anomaly = true
  }
  // Anthropic input_tokens 不含缓存读取/写入；适配器归一为“总输入含缓存”，
  // 预算层按 nonCached = inputTokens - cacheRead - cacheWrite 计费，避免缓存项被重复计费。
  const totalInput =
    rawInput !== null && !anomaly
      ? rawInput + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : null
  return {
    inputTokens: totalInput,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    providerUsagePresent: totalInput !== null && output !== null && !anomaly,
    usageAnomaly: anomaly,
    rawInputTokens: rawInput,
    providerReportedTotalTokens: null,
    inputTokenSemantics: 'includes-cache-tokens',
  }
}

export interface ParsedProviderBody {
  content: string
  toolCalls: ProviderToolCall[]
  usage: ProviderUsage
  finishReason: string | null
  emptyResponse: boolean
  protocolAnomalies: string[]
}

export function parseProviderResponseBody(
  provider: ProviderKind,
  data: unknown,
  options: { model?: string } = {},
): ParsedProviderBody {
  const obj = asObject(data)
  if (!obj) {
    throw new ProviderHttpError('provider_invalid_response', {
      retryable: false,
      message: 'Provider 响应不是 JSON 对象',
    })
  }
  if (provider === 'openai-compatible') {
    if (!Array.isArray(obj.choices)) {
      throw new ProviderHttpError('provider_invalid_response', {
        retryable: false,
        message: 'OpenAI 响应缺少 choices 数组',
      })
    }
    const anomalies: string[] = []
    const deepseek = isDeepSeek(provider, options.model)
    const choice = asObject(obj.choices[0])
    if (!choice) {
      return {
        content: '',
        toolCalls: [],
        usage: parseOpenAiUsage(obj.usage, { deepseek }),
        finishReason: null,
        emptyResponse: true,
        protocolAnomalies: ['empty_choices'],
      }
    }
    const message = asObject(choice.message)
    if (!message) {
      throw new ProviderHttpError('provider_invalid_response', {
        retryable: false,
        message: 'OpenAI 响应 choice 缺少 message 对象',
      })
    }
    let content = ''
    if (typeof message.content === 'string') content = message.content
    else if (message.content !== null && message.content !== undefined) {
      anomalies.push('non_string_content')
    }
    const toolCalls = parseOpenAiToolCalls(message, anomalies)
    const finishReason =
      typeof choice.finish_reason === 'string' ? choice.finish_reason : null
    if (choice.finish_reason !== null && choice.finish_reason !== undefined && finishReason === null) {
      anomalies.push('non_string_finish_reason')
    }
    return {
      content,
      toolCalls,
      usage: parseOpenAiUsage(obj.usage, { deepseek }),
      finishReason,
      emptyResponse: content.trim().length === 0 && toolCalls.length === 0,
      protocolAnomalies: anomalies,
    }
  }
  if (!Array.isArray(obj.content)) {
    throw new ProviderHttpError('provider_invalid_response', {
      retryable: false,
      message: 'Anthropic 响应缺少 content 数组',
    })
  }
  const anomalies: string[] = []
  const textParts: string[] = []
  const toolCalls: ProviderToolCall[] = []
  for (let index = 0; index < obj.content.length; index += 1) {
    const item = asObject(obj.content[index])
    if (!item) {
      anomalies.push(`invalid_content_block_${index}`)
      continue
    }
    if (item.type === 'text') {
      if (typeof item.text === 'string') textParts.push(item.text)
      else if (item.text !== undefined) anomalies.push(`non_string_text_block_${index}`)
      continue
    }
    if (item.type === 'tool_use') {
      const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : `call_${index}`
      if (typeof item.id !== 'string' || item.id.length === 0) {
        anomalies.push(`missing_tool_use_id_${index}`)
      }
      const name = typeof item.name === 'string' ? item.name : ''
      if (!name) anomalies.push(`missing_tool_name_${index}`)
      let args: Record<string, unknown> = {}
      let invalidArguments = false
      if (isPlainObject(item.input)) args = item.input
      else if (item.input !== undefined && item.input !== null) {
        invalidArguments = true
        anomalies.push(`non_object_tool_input_${index}`)
      }
      toolCalls.push({
        id,
        name,
        arguments: args,
        ...(invalidArguments ? { invalidArguments: true } : {}),
      })
    }
  }
  const content = textParts.join('')
  const finishReason = typeof obj.stop_reason === 'string' ? obj.stop_reason : null
  if (obj.stop_reason !== null && obj.stop_reason !== undefined && finishReason === null) {
    anomalies.push('non_string_stop_reason')
  }
  return {
    content,
    toolCalls,
    usage: parseAnthropicUsage(obj.usage),
    finishReason,
    emptyResponse: content.trim().length === 0 && toolCalls.length === 0,
    protocolAnomalies: anomalies,
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(trimmed)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return undefined
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599)
}

export interface HttpProviderClientOptions {
  fetchImpl?: typeof fetch
}

export function createHttpProviderClient(options: HttpProviderClientOptions = {}): ProviderClient {
  const fetchImpl = options.fetchImpl ?? fetch
  return {
    async complete(request) {
      const started = Date.now()
      const controller = new AbortController()
      let timedOut = false
      const timeoutMs = Math.max(1, request.timeoutMs)
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const onExternalAbort = (): void => controller.abort()
      if (request.signal) {
        if (request.signal.aborted) controller.abort()
        else request.signal.addEventListener('abort', onExternalAbort, { once: true })
      }
      const classifyThrown = (error: unknown): ProviderHttpError => {
        if (error instanceof ProviderHttpError) return error
        if (request.signal?.aborted) {
          return new ProviderHttpError('provider_cancelled', {
            retryable: false,
            message: 'Provider 请求被取消',
          })
        }
        if (timedOut) {
          return new ProviderHttpError('provider_timeout', {
            retryable: false,
            message: `Provider 请求超时（${timeoutMs}ms）`,
          })
        }
        const message = error instanceof Error ? error.message : String(error)
        return new ProviderHttpError('provider_network_error', {
          retryable: true,
          message: `Provider 网络错误：${message}`,
        })
      }
      try {
        const http = buildProviderHttpRequest(request)
        let response: Response
        try {
          response = await fetchImpl(http.url, {
            method: http.method,
            headers: http.headers,
            body: http.body,
            signal: controller.signal,
          })
        } catch (error) {
          throw classifyThrown(error)
        }
        if (!response.ok) {
          const status = response.status
          const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
          try {
            await response.text()
          } catch {
            // 错误响应体读取失败不影响状态码分类。
          }
          throw new ProviderHttpError(`provider_http_${status}`, {
            status,
            retryable: isRetryableStatus(status),
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            message: `Provider HTTP ${status}`,
          })
        }
        let text: string
        try {
          text = await response.text()
        } catch (error) {
          throw classifyThrown(error)
        }
        let data: unknown
        try {
          data = JSON.parse(text)
        } catch {
          if (request.signal?.aborted) throw classifyThrown(new Error('cancelled'))
          if (timedOut) throw classifyThrown(new Error('timeout'))
          throw new ProviderHttpError('provider_invalid_json', {
            retryable: false,
            message: 'Provider 响应不是合法 JSON',
          })
        }
        const parsed = parseProviderResponseBody(request.provider, data, {
          model: request.model,
        })
        return {
          content: parsed.content,
          toolCalls: parsed.toolCalls,
          usage: parsed.usage,
          finishReason: parsed.finishReason,
          emptyResponse: parsed.emptyResponse,
          protocolAnomalies: parsed.protocolAnomalies,
          latencyMs: Date.now() - started,
        }
      } finally {
        clearTimeout(timer)
        request.signal?.removeEventListener('abort', onExternalAbort)
      }
    },
  }
}
