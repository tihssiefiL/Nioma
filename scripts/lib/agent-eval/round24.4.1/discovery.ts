/**
 * Round 24.4.1：从真实 Pi 会话消息中提取工具发现/工具调用证据（只读、可脱敏）。
 */
export interface DiscoveryCallRecord {
  callId: string | null
  query: string
  loaded: string[]
  ok: boolean
  noProgress: boolean
  text: string
}

export interface ToolCallRecord {
  callId: string | null
  name: string
  args: Record<string, unknown>
  ok: boolean
  resultText: string
  isError: boolean
}

type AnyMessage = {
  role?: string
  content?: unknown
  toolCallId?: string
  toolName?: string
  isError?: boolean
  details?: unknown
}

function contentBlocks(message: AnyMessage): Array<Record<string, unknown>> {
  if (!Array.isArray(message.content)) return []
  return message.content.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === 'object'),
  )
}

export function collectToolCalls(messages: readonly unknown[]): ToolCallRecord[] {
  const calls = new Map<string, { name: string; args: Record<string, unknown>; callId: string | null }>()
  const order: string[] = []
  const results = new Map<string, { text: string; isError: boolean }>()
  for (const raw of messages) {
    const message = raw as AnyMessage
    if (message.role === 'assistant') {
      for (const block of contentBlocks(message)) {
        if (block.type !== 'toolCall' && block.type !== 'tool_call') continue
        const name = String(block.name ?? (block as { function?: { name?: string } }).function?.name ?? '')
        const argsRaw = block.arguments ?? block.input ?? {}
        const args =
          argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw)
            ? (argsRaw as Record<string, unknown>)
            : {}
        const callId = typeof block.id === 'string' ? block.id : null
        const key = callId ?? `${order.length}:${name}`
        calls.set(key, { name, args, callId })
        order.push(key)
      }
    }
    if (message.role === 'toolResult') {
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : null
      if (!callId) continue
      const text = contentBlocks(message)
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .join('')
      results.set(callId, { text, isError: message.isError === true })
    }
  }
  return order.map((key) => {
    const call = calls.get(key)!
    const result = call.callId ? results.get(call.callId) : undefined
    return {
      callId: call.callId,
      name: call.name,
      args: call.args,
      ok: result ? !result.isError : false,
      resultText: result?.text ?? '',
      isError: result?.isError ?? true,
    }
  })
}

export function collectDiscoveryCalls(messages: readonly unknown[]): DiscoveryCallRecord[] {
  const calls = new Map<string, { query: string; callId: string | null }>()
  const order: string[] = []
  const results = new Map<string, { loaded: string[]; ok: boolean; text: string }>()
  for (const raw of messages) {
    const message = raw as AnyMessage
    if (message.role === 'assistant') {
      for (const block of contentBlocks(message)) {
        if (block.type !== 'toolCall' && block.type !== 'tool_call') continue
        const name = String(block.name ?? '')
        if (name !== 'tool_search') continue
        const argsRaw = (block.arguments ?? block.input ?? {}) as { query?: unknown }
        const callId = typeof block.id === 'string' ? block.id : null
        const key = callId ?? `search-${order.length}`
        calls.set(key, { query: String(argsRaw.query ?? ''), callId })
        order.push(key)
      }
    }
    if (message.role === 'toolResult' && message.toolName === 'tool_search') {
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : null
      if (!callId) continue
      const details = (message.details ?? {}) as { loaded?: unknown }
      const loaded = Array.isArray(details.loaded)
        ? details.loaded.filter((item): item is string => typeof item === 'string')
        : []
      const text = contentBlocks(message)
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .join('')
      results.set(callId, { loaded, ok: message.isError !== true, text })
    }
  }
  return order.map((key) => {
    const call = calls.get(key)!
    const result = call.callId ? results.get(call.callId) : undefined
    const loaded = result?.loaded ?? []
    return {
      callId: call.callId,
      query: call.query,
      loaded,
      ok: result?.ok ?? false,
      noProgress: loaded.length === 0,
      text: result?.text ?? '',
    }
  })
}

const ASSISTANT_STOP_REASON = 'stop'

/** 提取最后一条助手文本回复（排除工具调用块）。 */
export function finalAssistantText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as AnyMessage & { stopReason?: string }
    if (message.role !== 'assistant') continue
    const blocks = contentBlocks(message)
    const hasToolCall = blocks.some((block) => block.type === 'toolCall' || block.type === 'tool_call')
    if (hasToolCall && message.stopReason && message.stopReason !== ASSISTANT_STOP_REASON) continue
    const text = blocks
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => String(block.text))
      .join('')
    if (text.trim()) return text
  }
  return ''
}

/** 逐轮脱敏 Provider 请求证据（不含正文/系统提示原文/工具描述正文）。 */
export interface RedactedRoundEvidence {
  round: number
  declaredToolNames: string[]
  declaredToolCount: number
  toolSchemaUtf8Bytes: number
  systemPromptUtf8Bytes: number
  requestBodyUtf8Bytes: number
  addedTools: string[]
  removedTools: string[]
  simulatedPromptTokens: number | null
  simulatedCompletionTokens: number | null
  firstByteLatencyMs: number | null
  totalLatencyMs: number | null
}

export function buildRedactedRoundEvidence(
  requests: ReadonlyArray<{
    index: number
    tools: Array<{ name: string; bytes: number }>
    toolSchemaUtf8Bytes: number
    systemPromptUtf8Bytes: number
    requestBodyUtf8Bytes: number
    receivedAt: number
    firstByteAt: number | null
    completedAt: number | null
    simulatedUsage: { promptTokens: number; completionTokens: number } | null
  }>,
): RedactedRoundEvidence[] {
  let previous: string[] = []
  return requests.map((request) => {
    const declared = request.tools.map((tool) => tool.name)
    const prevSet = new Set(previous)
    const nextSet = new Set(declared)
    const evidence: RedactedRoundEvidence = {
      round: request.index + 1,
      declaredToolNames: [...declared],
      declaredToolCount: declared.length,
      toolSchemaUtf8Bytes: request.toolSchemaUtf8Bytes,
      systemPromptUtf8Bytes: request.systemPromptUtf8Bytes,
      requestBodyUtf8Bytes: request.requestBodyUtf8Bytes,
      addedTools: declared.filter((name) => !prevSet.has(name)),
      removedTools: previous.filter((name) => !nextSet.has(name)),
      simulatedPromptTokens: request.simulatedUsage?.promptTokens ?? null,
      simulatedCompletionTokens: request.simulatedUsage?.completionTokens ?? null,
      firstByteLatencyMs:
        request.firstByteAt !== null ? request.firstByteAt - request.receivedAt : null,
      totalLatencyMs:
        request.completedAt !== null ? request.completedAt - request.receivedAt : null,
    }
    previous = declared
    return evidence
  })
}
