/**
 * 第二十二轮：模型请求 Token 上界估算与输出上限解析。
 *
 * 目标是在请求发给 Provider 之前给出**保守上界**，覆盖 system prompt、历史消息、
 * 工具定义、工具结果、长上下文与多模态内容。估算失败（未知协议形状、未知多模态
 * 类型）不按 0 处理：返回 reliable=false 与统一保守回退值，由严格模式拒绝请求。
 */

export const DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST = 4096
/** 单张图片的保守 Token 上界（高细节视觉输入下预留）。 */
export const IMAGE_TOKEN_ALLOWANCE = 4096
/** 每段消息/工具/多模态分片的固定框架开销。 */
export const MESSAGE_OVERHEAD_TOKENS = 16
export const TOOL_OVERHEAD_TOKENS = 16
export const REQUEST_FRAMING_TOKENS = 64

export interface RequestTokenEstimate {
  /** 保守输入 Token 上界（即使 reliable=false 也给出非零回退）。 */
  tokens: number
  reliable: boolean
  reason?: string
  breakdown: {
    system: number
    messages: number
    tools: number
    images: number
    other: number
    overhead: number
  }
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length
}

/** 文本保守上界：UTF-8 字节数 / 3。英文约 4 字符/token，CJK 约 1 字/token，均不低估。 */
export function estimateTextTokens(value: string): number {
  if (!value) return 0
  return Math.ceil(utf8Bytes(value) / 3)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

interface Accumulator {
  system: number
  messages: number
  tools: number
  images: number
  other: number
  overhead: number
  reliable: boolean
  reasons: string[]
}

function countContent(
  content: unknown,
  acc: Accumulator,
  bucket: 'system' | 'messages',
  depth = 0,
): void {
  if (content === null || content === undefined) return
  if (depth > 8) {
    acc.reliable = false
    acc.reasons.push('content 嵌套过深')
    return
  }
  if (typeof content === 'string') {
    acc[bucket] += estimateTextTokens(content)
    return
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      acc.overhead += MESSAGE_OVERHEAD_TOKENS
      if (typeof part === 'string') {
        acc[bucket] += estimateTextTokens(part)
        continue
      }
      if (!isRecord(part)) {
        acc.reliable = false
        acc.reasons.push('未知多模态内容片段')
        acc.other += 4096
        continue
      }
      const type = typeof part.type === 'string' ? part.type.toLowerCase() : ''
      if (type === 'text' || type === 'input_text' || type === 'output_text') {
        const text = typeof part.text === 'string' ? part.text : typeof part.content === 'string' ? part.content : ''
        if (typeof part.text !== 'string' && typeof part.content !== 'string') {
          acc.reliable = false
          acc.reasons.push('文本片段缺少 text/content')
        }
        acc[bucket] += estimateTextTokens(text)
        continue
      }
      if (type === 'image_url' || type === 'input_image' || type === 'image') {
        acc.images += IMAGE_TOKEN_ALLOWANCE
        // image_url 可能是 base64；不按字符数叠加，避免低估图片实际视觉 Token。
        continue
      }
      if (type === 'tool_use' || type === 'tool_result' || type === 'function_call' || type === 'function_call_output') {
        acc[bucket] += estimateTextTokens(JSON.stringify(part))
        continue
      }
      // 音频/文件/未知类型：严格模式不能可靠估算，直接拒绝。
      acc.reliable = false
      acc.reasons.push(`不支持的请求内容类型：${type || 'unknown'}`)
      acc.other += 8192
    }
    return
  }
  if (isRecord(content)) {
    if (typeof content.text === 'string') {
      acc[bucket] += estimateTextTokens(content.text)
      return
    }
    // 结构化内容按 JSON 文本保守计。
    acc[bucket] += estimateTextTokens(JSON.stringify(content))
    return
  }
  acc[bucket] += estimateTextTokens(String(content))
}

function countMessage(message: unknown, acc: Accumulator): void {
  if (!isRecord(message)) {
    acc.reliable = false
    acc.reasons.push('消息不是对象')
    acc.other += 1024
    return
  }
  acc.overhead += MESSAGE_OVERHEAD_TOKENS
  const role = typeof message.role === 'string' ? message.role : ''
  if (role) acc[bucketForRole(role)] += estimateTextTokens(role)
  if ('content' in message) countContent(message.content, acc, 'messages')
  // 工具调用/工具结果/名称等非 content 字段一起计入，作为额外保守上界。
  const extra: Record<string, unknown> = {}
  for (const key of ['tool_calls', 'function_call', 'tool_call_id', 'name', 'reasoning_content', 'thinking', 'audio', 'attachments']) {
    if (key in message && message[key] !== undefined && message[key] !== null) extra[key] = message[key]
  }
  if (Object.keys(extra).length > 0) {
    acc.messages += estimateTextTokens(JSON.stringify(extra))
  }
}

function bucketForRole(role: string): 'system' | 'messages' {
  return role === 'system' || role === 'developer' ? 'system' : 'messages'
}

/**
 * 估算一次模型请求的输入 Token 保守上界。
 * 支持 OpenAI Chat/Completions、Anthropic Messages 与常见的 system/tools/messages 结构。
 */
export function estimateRequestInputTokens(body: unknown, bodyText?: string): RequestTokenEstimate {
  const acc: Accumulator = {
    system: 0,
    messages: 0,
    tools: 0,
    images: 0,
    other: 0,
    overhead: REQUEST_FRAMING_TOKENS,
    reliable: true,
    reasons: [],
  }

  if (!isRecord(body)) {
    // 非 JSON 请求无法可靠分析协议；给出保守回退值并在严格模式拒绝。
    const fallback = estimateTextTokens(bodyText ?? '')
    return {
      tokens: Math.max(fallback, REQUEST_FRAMING_TOKENS),
      reliable: false,
      reason: '请求体不是可解析的 JSON 对象',
      breakdown: {
        system: 0,
        messages: 0,
        tools: 0,
        images: 0,
        other: fallback,
        overhead: REQUEST_FRAMING_TOKENS,
      },
    }
  }

  let sawContent = false
  if (typeof body.system === 'string') {
    acc.system += estimateTextTokens(body.system)
    sawContent = true
  } else if (Array.isArray(body.system)) {
    countContent(body.system, acc, 'system')
    sawContent = true
  } else if (body.system !== undefined) {
    acc.reliable = false
    acc.reasons.push('system 字段格式未知')
    acc.system += estimateTextTokens(JSON.stringify(body.system))
    sawContent = true
  }
  if (Array.isArray(body.messages)) {
    sawContent = true
    for (const message of body.messages) countMessage(message, acc)
  } else if (body.messages !== undefined) {
    acc.reliable = false
    acc.reasons.push('messages 字段不是数组')
    acc.messages += estimateTextTokens(JSON.stringify(body.messages))
    sawContent = true
  }
  if (typeof body.prompt === 'string') {
    sawContent = true
    acc.messages += estimateTextTokens(body.prompt)
  } else if (Array.isArray(body.prompt)) {
    sawContent = true
    for (const item of body.prompt) {
      if (typeof item === 'string') acc.messages += estimateTextTokens(item)
      else acc.messages += estimateTextTokens(JSON.stringify(item))
    }
  } else if (body.prompt !== undefined) {
    acc.reliable = false
    acc.reasons.push('prompt 字段格式未知')
    acc.messages += estimateTextTokens(JSON.stringify(body.prompt))
  }
  if (typeof body.input === 'string') {
    sawContent = true
    acc.messages += estimateTextTokens(body.input)
  } else if (Array.isArray(body.input)) {
    sawContent = true
    for (const item of body.input) countMessage(item, acc)
  } else if (body.input !== undefined) {
    acc.reliable = false
    acc.reasons.push('input 字段格式未知')
    acc.messages += estimateTextTokens(JSON.stringify(body.input))
  }
  if (typeof body.instructions === 'string') {
    acc.system += estimateTextTokens(body.instructions)
    sawContent = true
  }

  if (body.tools !== undefined) {
    const list = Array.isArray(body.tools) ? body.tools : [body.tools]
    if (!Array.isArray(body.tools)) {
      acc.reliable = false
      acc.reasons.push('tools 字段不是数组')
    }
    for (const tool of list) {
      acc.overhead += TOOL_OVERHEAD_TOKENS
      acc.tools += estimateTextTokens(JSON.stringify(tool))
    }
    sawContent = true
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    acc.tools += estimateTextTokens(JSON.stringify(body.tool_choice))
  }
  if (body.response_format !== undefined && body.response_format !== null) {
    acc.other += estimateTextTokens(JSON.stringify(body.response_format))
  }
  // 其它文本字段（如 metadata/user）保守覆盖少量字段。
  if (typeof body.user === 'string') acc.other += estimateTextTokens(body.user)

  if (!sawContent) {
    // 没有识别到对话内容时仍按整个 body 文本保守估算，但标记不可靠。
    const fallback = estimateTextTokens(JSON.stringify(body))
    acc.other += fallback
    acc.reliable = false
    acc.reasons.push('未识别到标准对话输入字段（messages/system/prompt/input）')
  }

  const tokens =
    acc.system +
    acc.messages +
    acc.tools +
    acc.images +
    acc.other +
    acc.overhead
  return {
    tokens: Math.max(0, Math.ceil(tokens)),
    reliable: acc.reliable,
    ...(acc.reasons.length > 0 ? { reason: acc.reasons.join('；') } : {}),
    breakdown: {
      system: acc.system,
      messages: acc.messages,
      tools: acc.tools,
      images: acc.images,
      other: acc.other,
      overhead: acc.overhead,
    },
  }
}

export interface OutputLimitResolution {
  /** 本次请求实际允许（并将发送给 Provider）的最大输出 Token。 */
  tokens: number
  /** 请求体原本声明的 max_tokens/max_completion_tokens；未声明为 null。 */
  requested: number | null
  /** 是否因预算上限被截断/补齐。 */
  capped: boolean
  field: 'max_completion_tokens' | 'max_tokens' | 'max_output_tokens'
}

export function resolveRequestOutputLimit(
  body: unknown,
  maxOutputTokens: number = DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
): OutputLimitResolution {
  const cap =
    Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? Math.floor(maxOutputTokens)
      : DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST
  let requested: number | null = null
  let field: OutputLimitResolution['field'] = 'max_tokens'
  if (isRecord(body)) {
    for (const candidate of ['max_completion_tokens', 'max_tokens', 'max_output_tokens'] as const) {
      const value = body[candidate]
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        requested = Math.floor(value)
        field = candidate
        break
      }
    }
  }
  const tokens = requested === null ? cap : Math.min(requested, cap)
  return { tokens, requested, capped: requested === null || tokens < requested, field }
}

/**
 * 把输出上限写回实际发送给 Provider 的请求体（仅在 JSON 对象请求上生效）。
 * 返回改写后的原始文本与解析结果；解析失败时原样返回并标记 applied=false。
 */
export function applyRequestOutputLimit(
  rawBody: string,
  maxOutputTokens: number,
): { bodyText: string; applied: boolean; resolution: OutputLimitResolution } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return {
      bodyText: rawBody,
      applied: false,
      resolution: resolveRequestOutputLimit(null, maxOutputTokens),
    }
  }
  const resolution = resolveRequestOutputLimit(parsed, maxOutputTokens)
  if (!isRecord(parsed)) {
    return { bodyText: rawBody, applied: false, resolution }
  }
  const targetField = resolution.field
  // 若请求同时给了多个输出上限字段，统一收敛到 cap。
  for (const candidate of ['max_completion_tokens', 'max_tokens', 'max_output_tokens'] as const) {
    const value = parsed[candidate]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      parsed[candidate] = Math.min(Math.floor(value), resolution.tokens)
    }
  }
  if (typeof parsed[targetField] !== 'number') {
    parsed[targetField] = resolution.tokens
  }
  return { bodyText: JSON.stringify(parsed), applied: true, resolution }
}
