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

export const OUTPUT_LIMIT_FIELDS = ['max_completion_tokens', 'max_tokens', 'max_output_tokens'] as const
export type OutputLimitField = (typeof OUTPUT_LIMIT_FIELDS)[number]

/** 可能影响单请求生成数量/计费候选数的参数（多候选会放大输出上限与费用）。 */
export const CANDIDATE_COUNT_FIELDS = [
  'n',
  'best_of',
  'bestOf',
  'num_return_sequences',
  'num_choices',
  'num_completions',
  'candidate_count',
  'candidateCount',
] as const

export type RequestProtocol =
  | 'openai-chat-completions'
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'unknown'

export interface RequestProtocolDetection {
  protocol: RequestProtocol
  recognized: boolean
  path?: string
  reason?: string
}

/** 识别请求协议路径/体形状；未知协议在严格费用模式下由预算闸门拒绝。 */
export function detectRequestProtocol(body: unknown, path?: string): RequestProtocolDetection {
  const normalizedPath = path?.split('?')[0]?.replace(/\/+$/, '').toLowerCase() ?? ''
  const record = isRecord(body) ? body : null
  const hasMessages = Array.isArray(record?.messages)
  const hasPrompt = typeof record?.prompt === 'string' || Array.isArray(record?.prompt)
  const hasResponsesInput =
    typeof record?.input === 'string' ||
    Array.isArray(record?.input) ||
    typeof record?.instructions === 'string'
  if (normalizedPath) {
    if (normalizedPath.endsWith('/chat/completions')) {
      return hasMessages
        ? { protocol: 'openai-chat-completions', recognized: true, path: normalizedPath }
        : {
            protocol: 'unknown',
            recognized: false,
            path: normalizedPath,
            reason: 'OpenAI Chat Completions 请求缺少 messages 数组',
          }
    }
    if (normalizedPath.endsWith('/completions')) {
      return hasPrompt
        ? { protocol: 'openai-completions', recognized: true, path: normalizedPath }
        : {
            protocol: 'unknown',
            recognized: false,
            path: normalizedPath,
            reason: 'OpenAI Completions 请求缺少 prompt',
          }
    }
    if (normalizedPath.endsWith('/responses')) {
      return hasResponsesInput
        ? { protocol: 'openai-responses', recognized: true, path: normalizedPath }
        : {
            protocol: 'unknown',
            recognized: false,
            path: normalizedPath,
            reason: 'OpenAI Responses 请求缺少 input/instructions',
          }
    }
    if (normalizedPath.endsWith('/messages')) {
      return hasMessages
        ? { protocol: 'anthropic-messages', recognized: true, path: normalizedPath }
        : {
            protocol: 'unknown',
            recognized: false,
            path: normalizedPath,
            reason: 'Anthropic Messages 请求缺少 messages 数组',
          }
    }
    return {
      protocol: 'unknown',
      recognized: false,
      path: normalizedPath,
      reason: `不支持的请求协议路径：${normalizedPath}`,
    }
  }
  if (hasMessages) {
    if (record && ('system' in record || 'anthropic_version' in record)) {
      return { protocol: 'anthropic-messages', recognized: true }
    }
    return { protocol: 'openai-chat-completions', recognized: true }
  }
  if (hasPrompt) return { protocol: 'openai-completions', recognized: true }
  if (hasResponsesInput) return { protocol: 'openai-responses', recognized: true }
  return {
    protocol: 'unknown',
    recognized: false,
    reason: '无法识别请求协议：缺少 messages/prompt/input/instructions 标准字段',
  }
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
        // 图片实际视觉 Token 取决于分辨率/细节档位，4096 只是保守经验预留，不能证明严格上界；
        // 严格模式据此拒绝图片请求，避免把经验值当作绝对费用上界。
        acc.reliable = false
        acc.reasons.push('图片输入无法从请求体证明严格 Token 上界（仅按经验预留）')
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
  if ('audio' in message && message.audio !== undefined && message.audio !== null) {
    acc.reliable = false
    acc.reasons.push('音频输入无法可靠估算 Token 上界')
  }
  if ('attachments' in message && message.attachments !== undefined && message.attachments !== null) {
    acc.reliable = false
    acc.reasons.push('附件输入无法可靠估算 Token 上界')
  }
}

function bucketForRole(role: string): 'system' | 'messages' {
  return role === 'system' || role === 'developer' ? 'system' : 'messages'
}

/**
 * 估算一次模型请求的输入 Token 保守上界。
 * 支持 OpenAI Chat/Completions、Anthropic Messages 与常见的 system/tools/messages 结构。
 */
export function estimateRequestInputTokens(body: unknown, bodyText?: string, path?: string): RequestTokenEstimate {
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

  const protocol = detectRequestProtocol(body, path)
  if (!protocol.recognized) {
    acc.reliable = false
    acc.reasons.push(protocol.reason ?? '未知请求协议')
  }
  if (body.web_search_options !== undefined && body.web_search_options !== null) {
    acc.reliable = false
    acc.reasons.push('请求启用 web_search_options（可能产生未知计费项）')
  }
  if (Array.isArray(body.modalities)) {
    const nonText = body.modalities.filter((item) => typeof item !== 'string' || item.toLowerCase() !== 'text')
    if (nonText.length > 0) {
      acc.reliable = false
      acc.reasons.push(`请求输出模态包含非文本/未知计费项：${nonText.map(String).join(',')}`)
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
      if (isRecord(tool)) {
        const toolType = typeof tool.type === 'string' ? tool.type.toLowerCase() : ''
        if (
          toolType &&
          /^(?:web_search|file_search|code_interpreter|computer_use|image_generation|mcp)/.test(toolType)
        ) {
          acc.reliable = false
          acc.reasons.push(`请求启用了可能单独计费的内置工具：${toolType}`)
        }
      }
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
  /** 本次请求整体输出 Token 保守上界（单候选上限 × 候选数量）。 */
  tokens: number
  /** 单候选输出上限（也是写回请求体的上限值）。 */
  tokensPerCandidate: number
  /** 请求体原本声明的输出上限；未声明/非法为 null。 */
  requested: number | null
  /** 是否因预算上限被截断或补齐。 */
  capped: boolean
  field: OutputLimitField
  /** 请求要求生成的候选数量（n/best_of 等取最大值，默认 1）。 */
  candidates: number
  /** 字段与候选参数是否合法；false 时预算闸门必须在转发前拒绝。 */
  valid: boolean
  reason?: string
  protocol: RequestProtocol
}

export interface CandidateCountResolution {
  candidates: number
  valid: boolean
  reason?: string
  declared: Array<{ field: string; value: unknown }>
}

function describeValue(value: unknown): string {
  if (typeof value === 'number') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** 解析并校验 n / best_of 等候选数量参数；非法参数返回 valid=false。 */
export function resolveRequestCandidateCount(body: unknown): CandidateCountResolution {
  if (!isRecord(body)) return { candidates: 1, valid: true, declared: [] }
  const declared: Array<{ field: string; value: unknown }> = []
  const reasons: string[] = []
  let candidates = 1
  for (const field of CANDIDATE_COUNT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field) || body[field] === undefined) continue
    const value = body[field]
    declared.push({ field, value })
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      reasons.push(`${field}=${describeValue(value)} 必须为正安全整数`)
      continue
    }
    candidates = Math.max(candidates, value)
  }
  if (reasons.length > 0) {
    return { candidates: 1, valid: false, reason: reasons.join('；'), declared }
  }
  return { candidates, valid: true, declared }
}

function defaultOutputField(protocol: RequestProtocol): OutputLimitField {
  return protocol === 'openai-responses' ? 'max_output_tokens' : 'max_tokens'
}

export function resolveRequestOutputLimit(
  body: unknown,
  maxOutputTokens: number = DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
  path?: string,
): OutputLimitResolution {
  const cap =
    Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? Math.floor(maxOutputTokens)
      : DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST
  const protocol = detectRequestProtocol(body, path).protocol
  const candidateResolution = resolveRequestCandidateCount(body)
  const fallbackField = defaultOutputField(protocol)
  if (!isRecord(body)) {
    return {
      tokens: cap,
      tokensPerCandidate: cap,
      requested: null,
      capped: true,
      field: fallbackField,
      candidates: candidateResolution.candidates,
      valid: false,
      reason: '请求体不是可解析的 JSON 对象',
      protocol,
    }
  }

  const presentFields = OUTPUT_LIMIT_FIELDS.filter(
    (field) => Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined,
  )
  let reason: string | undefined
  let valid = true
  let field: OutputLimitField = presentFields[0] ?? fallbackField
  let requested: number | null = null

  if (presentFields.length > 1) {
    valid = false
    const values = presentFields.filter((candidate) => {
      const value = body[candidate]
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        Number.isInteger(value) &&
        Number.isSafeInteger(value) &&
        value > 0
      )
    })
    if (values.length > 0) {
      requested = Math.max(...values.map((candidate) => body[candidate] as number))
    }
    reason = `请求同时声明多个输出上限字段且语义冲突/歧义：${presentFields
      .map((candidate) => `${candidate}=${describeValue(body[candidate])}`)
      .join('，')}`
  } else if (presentFields.length === 1) {
    const candidateField = presentFields[0]!
    const value = body[candidateField]
    field = candidateField
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      valid = false
      reason = `输出上限字段 ${candidateField} 无效：必须为正安全整数（收到 ${describeValue(value)}）`
    } else {
      requested = value
    }
  }

  if (!candidateResolution.valid) {
    valid = false
    reason = reason ? `${reason}；${candidateResolution.reason}` : candidateResolution.reason
  }

  const tokensPerCandidate = requested === null ? cap : Math.min(requested, cap)
  const capped = requested === null || requested > cap
  const candidates = candidateResolution.valid ? candidateResolution.candidates : 1
  const rawTotal = tokensPerCandidate * candidates
  if (!Number.isSafeInteger(rawTotal) || rawTotal <= 0) {
    valid = false
    reason = reason ? `${reason}；候选输出总量超出安全整数范围` : '候选输出总量超出安全整数范围'
  }
  const tokens = Number.isFinite(rawTotal)
    ? Math.min(Math.max(1, Math.floor(rawTotal)), Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER
  return {
    tokens,
    tokensPerCandidate,
    requested,
    capped,
    field,
    candidates,
    valid,
    ...(reason ? { reason } : {}),
    protocol,
  }
}

/**
 * 把输出上限写回实际发送给 Provider 的请求体（仅在合法 JSON 对象请求上生效）。
 * 返回改写后的原始文本与解析结果；解析失败或输出字段非法时原样返回并标记 applied=false。
 */
export function applyRequestOutputLimit(
  rawBody: string,
  maxOutputTokens: number,
  path?: string,
): { bodyText: string; applied: boolean; resolution: OutputLimitResolution } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return {
      bodyText: rawBody,
      applied: false,
      resolution: resolveRequestOutputLimit(null, maxOutputTokens, path),
    }
  }
  const resolution = resolveRequestOutputLimit(parsed, maxOutputTokens, path)
  if (!isRecord(parsed) || !resolution.valid) {
    return { bodyText: rawBody, applied: false, resolution }
  }
  // 只写回唯一合法/预算截断后的目标字段，保证实际转发上限与预占完全一致。
  parsed[resolution.field] = resolution.tokensPerCandidate
  return { bodyText: JSON.stringify(parsed), applied: true, resolution }
}
