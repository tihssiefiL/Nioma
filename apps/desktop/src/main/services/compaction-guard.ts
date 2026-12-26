/**
 * 上下文压缩安全保护（第八轮）。
 *
 * Pi SDK 的默认压缩路径会把摘要模型返回的文本直接写入 compaction entry：
 * 当模型返回空字符串 / 纯空白 / 仅模板脚手架 / 仅文件操作列表时，SDK 仍会
 * 提交压缩记录，旧消息从活动投影中移除，会话就只剩下一个没有语义的摘要。
 *
 * 这里在“摘要模型请求”这一层做结构性拦截，不改 node_modules：
 * - 只识别 Pi 的摘要系统提示词，普通对话请求原样透传；
 * - 在 SDK `compact()` 收到摘要响应之前校验文本；
 * - 无效时把响应编码为不可重试的 error stopReason，SDK 的
 *   `getSummarizationFailure()` 会在 appendCompaction 之前抛出，原始会话
 *   JSONL 与活动分支保持不变；
 * - 连续无效达到上限后短路后续自动摘要请求，避免自动压缩循环/重复付费。
 *
 * 结构校验只能证明摘要具备基本语义承载，不声称证明摘要语义完全正确。
 */
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Api,
  Model,
  TranscriptContext,
  Usage,
} from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'

export type CompactionSummaryIssue =
  | 'empty'
  | 'whitespace'
  | 'separator-only'
  | 'file-operations-only'
  | 'scaffold-only'
  | 'placeholder-only'
  | 'no-semantic-content'

export interface CompactionSummaryValidation {
  valid: boolean
  issue?: CompactionSummaryIssue
  /** 清理脚手架后的有效语义字符数（仅供诊断，不作为唯一判定依据）。 */
  semanticCharacters: number
}

const SUMMARY_SYSTEM_MARKER = 'You are a context summarization assistant.'

const TEMPLATE_HEADINGS = new Set([
  'goal',
  'constraints & preferences',
  'constraints and preferences',
  'progress',
  'done',
  'in progress',
  'blocked',
  'key decisions',
  'next steps',
  'critical context',
  'original request',
  'progress so far',
  'context needed to continue',
])

const SCAFFOLD_LINES = new Set([
  'turn context (split turn):',
  'turn context (split turn)',
  'no prior history',
  'no prior history.',
])

function stripKnownBlocks(text: string): { text: string; removedFileOps: boolean } {
  let removedFileOps = false
  const textWithoutFileOps = text
    .replace(/<(read-files|modified-files)>[\s\S]*?<\/\1>/gi, () => {
      removedFileOps = true
      return ''
    })
  return { text: textWithoutFileOps, removedFileOps }
}

/** 只看路径形态的行不是语义摘要（文件操作列表由 SDK 另附）。 */
function isPathOnlyLine(line: string): boolean {
  if (!line || /\s/.test(line) && !/^[A-Za-z]:\\.*$/.test(line)) return false
  if (/^(?:[A-Za-z]:)?[./~\\]/.test(line) && /[\\/]/.test(line)) return true
  return /^[^\s]+\.(?:[A-Za-z0-9]{1,10})$/.test(line)
}

function isSeparatorLine(line: string): boolean {
  return /^[-*_=~]{3,}$/.test(line.replace(/\s+/g, ''))
}

function isXmlOnlyLine(line: string): boolean {
  return /^<\/?[A-Za-z][^>]*>$/.test(line)
}

function cleanupLine(rawLine: string): { content: string; placeholder: boolean } {
  let line = rawLine.trim()
  if (!line) return { content: '', placeholder: false }

  const boldMatch = /^\*\*(.*?)\*\*:?$/.exec(line)
  if (boldMatch) line = boldMatch[1]!.trim()

  const headingMatch = /^#{1,6}\s*(.*)$/.exec(line)
  if (headingMatch) {
    const heading = headingMatch[1]!.trim().replace(/[*：:]$/g, '').trim()
    if (!heading || TEMPLATE_HEADINGS.has(heading.toLowerCase())) {
      return { content: '', placeholder: true }
    }
    line = heading
  }

  const lower = line.toLowerCase().replace(/[：:]$/, '').trim()
  if (SCAFFOLD_LINES.has(lower)) return { content: '', placeholder: true }

  // 列表 / 复选框标记只作为结构，不是语义内容。
  line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s*/, '').trim()
  if (!line) return { content: '', placeholder: true }

  if (/^\[.*\]$/.test(line)) return { content: '', placeholder: true }
  if (/^\(none\)$/i.test(line) || /^（无）$/.test(line)) {
    return { content: '', placeholder: true }
  }
  if (isSeparatorLine(line) || isXmlOnlyLine(line) || isPathOnlyLine(line)) {
    return { content: '', placeholder: true }
  }
  return { content: line, placeholder: false }
}

/**
 * 校验摘要文本是否具备最低限度的语义内容。
 *
 * 明确拒绝：空串、纯空白、仅分隔符、仅 SDK 包装/模板标题、仅文件操作列表、
 * 仅占位符（(none) / [说明] / 空复选框）。简短但含实际语义的摘要仍视为有效。
 */
export function validateCompactionSummary(text: string): CompactionSummaryValidation {
  const raw = typeof text === 'string' ? text : ''
  if (raw.length === 0) return { valid: false, issue: 'empty', semanticCharacters: 0 }
  if (raw.trim().length === 0) return { valid: false, issue: 'whitespace', semanticCharacters: 0 }

  const { text: withoutFileOps, removedFileOps } = stripKnownBlocks(raw)
  const lines = withoutFileOps.split(/\r?\n/)
  let semantic = ''
  let sawSeparator = false
  let sawScaffold = false
  let sawPlaceholder = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (isSeparatorLine(trimmed)) {
      sawSeparator = true
      continue
    }
    const { content, placeholder } = cleanupLine(rawLine)
    if (placeholder) {
      sawScaffold = true
      const stripped = trimmed
        .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/^\[[ xX]\]\s*/, '')
        .trim()
      if (/^\(none\)$/i.test(stripped) || /^（无）$/.test(stripped) || /^\[.*\]$/.test(stripped)) {
        sawPlaceholder = true
      }
      continue
    }
    if (content) semantic += content
  }

  const meaningful = semantic.replace(/[\p{P}\p{S}\s]/gu, '')
  if (meaningful.length > 0) {
    return { valid: true, semanticCharacters: meaningful.length }
  }

  if (removedFileOps) return { valid: false, issue: 'file-operations-only', semanticCharacters: 0 }
  if (sawSeparator && !sawScaffold && !sawPlaceholder) {
    return { valid: false, issue: 'separator-only', semanticCharacters: 0 }
  }
  if (sawPlaceholder) return { valid: false, issue: 'placeholder-only', semanticCharacters: 0 }
  return { valid: false, issue: 'scaffold-only', semanticCharacters: 0 }
}

export function isValidCompactionSummary(text: string): boolean {
  return validateCompactionSummary(text).valid
}

export function invalidSummaryErrorMessage(issue: CompactionSummaryIssue): string {
  return `Compaction summary rejected: ${issue}`
}

/** 判断一个错误文本是否由摘要保护触发（用于映射协议错误码）。 */
export function isInvalidCompactionSummaryError(message: string): boolean {
  return /Compaction summary (?:rejected|blocked|invalid)/i.test(message)
}

function contentTextOf(message: AssistantMessage): string {
  return message.content
    .filter((block): block is Extract<AssistantMessage['content'][number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return ''
        const record = part as { type?: unknown; text?: unknown }
        return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
      })
      .join('')
  }
  return ''
}

/** 摘要请求由 Pi 的完整摘要系统提示词标识，普通请求不会命中。 */
export function isSummarizationContext(context: TranscriptContext): boolean {
  const messages = (context as { messages?: unknown }).messages
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const record = message as { role?: unknown; content?: unknown }
    if (record.role !== 'system') continue
    if (messageText(record.content).includes(SUMMARY_SYSTEM_MARKER)) return true
  }
  return false
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function errorMessageFor(model: Model<Api>, errorMessage: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason: 'error',
    errorMessage,
    timestamp: Date.now(),
  }
}

async function newEventStream(): Promise<AssistantMessageEventStream> {
  // 动态导入避免把 ESM-only 的 pi-ai 静态 require 进 CJS 运行时产物。
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai')
  return createAssistantMessageEventStream()
}

async function replay(events: AssistantMessageEvent[]): Promise<AssistantMessageEventStream> {
  const out = await newEventStream()
  for (const event of events) out.push(event)
  return out
}

export interface CompactionStreamGuardOptions {
  /** 同一会话内连续无效摘要上限；达到后短路后续自动摘要请求。默认 2。 */
  maxConsecutiveInvalid?: number
  onRejected?: (info: { issue: CompactionSummaryIssue; errorMessage: string }) => void
  onCircuitOpen?: (info: { skippedCalls: number; errorMessage: string }) => void
}

/**
 * 包装 Pi AgentSession 的 streamFunction，仅拦截摘要请求。
 * 普通对话 / 工具调用请求直接透传原 stream（保持流式行为）。
 */
export function wrapCompactionStream(original: StreamFn, options: CompactionStreamGuardOptions = {}): StreamFn {
  const maxConsecutiveInvalid = Math.max(1, options.maxConsecutiveInvalid ?? 2)
  let consecutiveInvalid = 0
  let circuitOpen = false
  let skippedCalls = 0

  const wrapped: StreamFn = async (model, context, streamOptions) => {
    if (!isSummarizationContext(context)) {
      return original(model, context, streamOptions) as Promise<AssistantMessageEventStream>
    }

    if (circuitOpen) {
      skippedCalls += 1
      const errorMessage = `Compaction summary blocked: circuit open after repeated invalid results`
      options.onCircuitOpen?.({ skippedCalls, errorMessage })
      const out = await newEventStream()
      out.push({ type: 'error', reason: 'error', error: errorMessageFor(model, errorMessage) })
      return out
    }

    const stream = await original(model, context, streamOptions)
    const events: AssistantMessageEvent[] = []
    for await (const event of stream) events.push(event)
    const final = await stream.result()

    if (final.stopReason !== 'stop') {
      // 取消 / 模型错误 / 截断由 Pi 自身处理，不在这里改写。
      return await replay(events)
    }

    const text = contentTextOf(final)
    const validation = validateCompactionSummary(text)
    if (validation.valid) {
      consecutiveInvalid = 0
      return await replay(events)
    }

    consecutiveInvalid += 1
    if (consecutiveInvalid >= maxConsecutiveInvalid) circuitOpen = true
    const issue = validation.issue ?? 'no-semantic-content'
    const errorMessage = invalidSummaryErrorMessage(issue)
    options.onRejected?.({ issue, errorMessage })
    const rejected: AssistantMessage = {
      ...final,
      content: [],
      stopReason: 'error',
      errorMessage,
    }
    const out = await newEventStream()
    out.push({ type: 'error', reason: 'error', error: rejected })
    return out
  }

  return wrapped
}
