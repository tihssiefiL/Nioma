/**
 * Round 22.2 第五阶段：首次请求上下文组成轻量分析（只做诊断，不裁剪提示词/工具/行为）。
 *
 * 区分 Provider 实际返回的输入 Token 与本地估算分项；请求体中可可靠拆分的分项给出
 * 本地估算值，无法从请求体可靠区分的分项（项目规则 / AGENTS.md / 技能说明 /
 * 长期记忆）明确标记 UNKNOWN，绝不编造。
 */
import {
  MESSAGE_OVERHEAD_TOKENS,
  REQUEST_FRAMING_TOKENS,
  TOOL_OVERHEAD_TOKENS,
  estimateRequestInputTokens,
  estimateTextTokens,
} from './token-estimate'
import type { ContextCompositionAnalysis, ContextCompositionBreakdown } from './types'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      if (typeof item === 'string') parts.push(item)
      else if (isRecord(item)) {
        if (typeof item.text === 'string') parts.push(item.text)
        else if (typeof item.content === 'string') parts.push(item.content)
        else parts.push(JSON.stringify(item))
      } else if (item !== undefined && item !== null) parts.push(String(item))
    }
    return parts.join('\n')
  }
  if (content === undefined || content === null) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

function messageEstimate(message: Record<string, unknown>): number {
  const content = contentToText(message.content)
  const toolCalls = message.tool_calls !== undefined ? JSON.stringify(message.tool_calls) : ''
  return estimateTextTokens(content) + estimateTextTokens(toolCalls) + MESSAGE_OVERHEAD_TOKENS
}

export function analyzeContextComposition(
  bodyText: string,
  options: { requestIndex?: number; providerReportedInputTokens?: number | null; source?: string } = {},
): ContextCompositionAnalysis {
  const notes: string[] = []
  const unknown = 'UNKNOWN' as const
  const baseBreakdown: ContextCompositionBreakdown = {
    systemPrompt: unknown,
    toolDefinitions: unknown,
    projectRules: unknown,
    agentsMd: unknown,
    skillInstructions: unknown,
    longTermMemory: unknown,
    historyMessages: unknown,
    userOriginalTask: unknown,
    otherFramework: unknown,
  }
  let body: unknown
  try {
    body = JSON.parse(bodyText)
  } catch {
    notes.push('首个请求体不是完整 JSON，无法本地拆分；仅保留 Provider 报告的总输入 Token。')
    return {
      source: options.source ?? 'recording-proxy-request-body',
      requestIndex: options.requestIndex ?? 1,
      protocol: 'unknown',
      providerReportedInputTokens:
        typeof options.providerReportedInputTokens === 'number' ? options.providerReportedInputTokens : unknown,
      localEstimatedInputTokens: unknown,
      localBreakdown: baseBreakdown,
      differenceProviderMinusLocal: unknown,
      method: 'unparseable-request-body',
      notes,
    }
  }
  if (!isRecord(body)) {
    notes.push('首个请求体不是 JSON 对象，无法本地拆分。')
    return {
      source: options.source ?? 'recording-proxy-request-body',
      requestIndex: options.requestIndex ?? 1,
      protocol: 'unknown',
      providerReportedInputTokens:
        typeof options.providerReportedInputTokens === 'number' ? options.providerReportedInputTokens : unknown,
      localEstimatedInputTokens: unknown,
      localBreakdown: baseBreakdown,
      differenceProviderMinusLocal: unknown,
      method: 'unparseable-request-body',
      notes,
    }
  }

  const local = estimateRequestInputTokens(body, bodyText)
  let protocol = 'openai-chat-completions'
  let systemText = ''
  let toolDefs: unknown = body.tools
  const historyParts: string[] = []
  const userParts: string[] = []

  if (typeof body.system === 'string' || Array.isArray(body.system)) {
    protocol = 'anthropic-messages'
    systemText = contentToText(body.system)
  } else if (typeof body.instructions === 'string' || Array.isArray(body.input)) {
    protocol = 'openai-responses'
    systemText = typeof body.instructions === 'string' ? body.instructions : contentToText(body.instructions)
    toolDefs = body.tools
  }
  const messages = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : Array.isArray(body.prompt)
        ? body.prompt.map((item) => ({ role: 'user', content: item }))
        : []

  const nonSystemMessages: Array<Record<string, unknown>> = []
  for (const item of messages) {
    if (!isRecord(item)) continue
    const role = typeof item.role === 'string' ? item.role : 'unknown'
    if (role === 'system' || role === 'developer') {
      systemText += `${systemText ? '\n' : ''}${contentToText(item.content)}`
    } else {
      nonSystemMessages.push(item)
    }
  }
  const lastUserIndex = [...nonSystemMessages]
    .map((item, index) => ({ item, index }))
    .reverse()
    .find(({ item }) => item.role === 'user')?.index
  for (let index = 0; index < nonSystemMessages.length; index += 1) {
    const item = nonSystemMessages[index]!
    const est = messageEstimate(item)
    if (index === lastUserIndex) userParts.push(String(est))
    else historyParts.push(String(est))
  }

  const systemPromptEstimate = systemText ? estimateTextTokens(systemText) + MESSAGE_OVERHEAD_TOKENS : 0
  const toolsEstimate =
    toolDefs !== undefined && toolDefs !== null && Array.isArray(toolDefs) && toolDefs.length > 0
      ? estimateTextTokens(JSON.stringify(toolDefs)) + toolDefs.length * TOOL_OVERHEAD_TOKENS
      : toolDefs !== undefined && toolDefs !== null && Array.isArray(toolDefs)
        ? 0
        : 0
  const historyEstimate = historyParts.reduce((sum, item) => sum + Number(item), 0)
  const userEstimate = userParts.reduce((sum, item) => sum + Number(item), 0)
  const otherEstimate = Math.max(
    0,
    local.tokens -
      REQUEST_FRAMING_TOKENS -
      systemPromptEstimate -
      toolsEstimate -
      historyEstimate -
      userEstimate,
  )

  notes.push(
    '本地估算使用保守上界口径（UTF-8 字节数/3 + 固定消息/工具/框架开销），与 Provider 实际 Tokenizer 存在差异。',
  )
  notes.push(
    '请求体中项目规则、AGENTS.md、技能说明与长期记忆与系统提示/上下文消息合并，无法可靠按来源拆分，标记为 UNKNOWN。',
  )
  if (!local.reliable) {
    notes.push(`本地估算标记为不可靠：${local.reason ?? '未知原因'}。`)
  }

  const localBreakdown: ContextCompositionBreakdown = {
    systemPrompt: systemPromptEstimate,
    toolDefinitions: toolsEstimate,
    projectRules: unknown,
    agentsMd: unknown,
    skillInstructions: unknown,
    longTermMemory: unknown,
    historyMessages: historyEstimate,
    userOriginalTask: userEstimate,
    otherFramework: otherEstimate,
  }

  return {
    source: options.source ?? 'recording-proxy-request-body',
    requestIndex: options.requestIndex ?? 1,
    protocol,
    providerReportedInputTokens:
      typeof options.providerReportedInputTokens === 'number' ? options.providerReportedInputTokens : unknown,
    localEstimatedInputTokens: local.tokens,
    localBreakdown,
    differenceProviderMinusLocal:
      typeof options.providerReportedInputTokens === 'number'
        ? options.providerReportedInputTokens - local.tokens
        : unknown,
    method: 'local-estimate-request-body-breakdown',
    notes,
  }
}
