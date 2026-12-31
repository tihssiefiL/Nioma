import { loadAi } from './pi-loader'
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
  | 'invisible-only'
  | 'separator-only'
  | 'file-operations-only'
  | 'scaffold-only'
  | 'placeholder-only'
  | 'aborted'
  | 'truncated'
  | 'tool-use'
  | 'no-semantic-content'

export interface CompactionSummaryValidation {
  valid: boolean
  issue?: CompactionSummaryIssue
  /** 清理脚手架后的有效语义字符数（仅供诊断，不作为唯一判定依据）。 */
  semanticCharacters: number
}

const SUMMARY_SYSTEM_MARKER = 'You are a context summarization assistant.'

const TEMPLATE_HEADINGS = new Set(
  [
    // 英文模板标题（Pi 摘要提示词与常见摘要模板）
    'goal',
    'goals',
    'objective',
    'objectives',
    'current goal',
    'constraints',
    'constraints & preferences',
    'constraints and preferences',
    'preferences',
    'progress',
    'progress so far',
    'done',
    'completed',
    'in progress',
    'blocked',
    'key decisions',
    'decisions',
    'next steps',
    'next step',
    'next',
    'critical context',
    'important context',
    'original request',
    'user request',
    'context needed to continue',
    'summary',
    'overview',
    'status',
    'current status',
    'remaining work',
    'todo',
    'todos',
    'notes',
    'files changed',
    // 中文模板标题
    '目标',
    '目标列表',
    '当前目标',
    '任务目标',
    '任务',
    '约束',
    '约束与偏好',
    '约束和偏好',
    '偏好',
    '进度',
    '当前进度',
    '进展',
    '已完成',
    '完成',
    '进行中',
    '阻塞',
    '阻塞项',
    '关键决策',
    '决策',
    '下一步',
    '下一步计划',
    '后续步骤',
    '关键上下文',
    '重要上下文',
    '原始请求',
    '用户请求',
    '上下文',
    '摘要',
    '总结',
    '概述',
    '状态',
    '当前状态',
    '剩余工作',
    '待办',
    '备注',
    '说明',
  ].map(normalizeHeadingKey),
)

const SCAFFOLD_LINES = new Set([
  'turn context (split turn):',
  'turn context (split turn)',
  'no prior history',
  'no prior history.',
])

const PLACEHOLDER_LINES = new Set([
  'none',
  'null',
  'nil',
  'undefined',
  'n/a',
  'n.a.',
  'na',
  'tbd',
  'todo',
  'pending',
  'no',
  'nothing',
  '-',
  '--',
  '—',
  '–',
  '...',
  '…',
  '无',
  '暂无',
  '没有',
  '待补充',
  '待定',
  '待确认',
  '未填写',
  '未知',
  '空',
  '略',
  '同上',
  '不适用',
  '未提供',
])

/** 不可见格式字符：零宽、BOM、双向控制、软连字符、变体选择符等。 */
const INVISIBLE_CHARS =
  /[\p{Cf}\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]/gu

export function stripInvisibleChars(text: string): string {
  return text.replace(INVISIBLE_CHARS, '')
}

function normalizeHeadingKey(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/[：:。.;；,，*_`\-–—]+$/g, '')
    .replace(/^[-–—*_`]+/g, '')
    .trim()
}

/** 按行剥离整行包裹的 Markdown 强调标记（**bold** / __bold__ / *italic* / _italic_ / `code`），允许尾部冒号。 */
function stripEmphasisWrappers(input: string): string {
  let line = input.trim()
  for (let i = 0; i < 4; i += 1) {
    const match = /^(\*\*|__|\*|_|`)(.+?)\1(?:[:：])?$/.exec(line)
    if (!match) break
    line = match[2]!.trim()
  }
  return line
}

function stripWrappingBrackets(input: string): string {
  let value = input.trim()
  for (let i = 0; i < 3; i += 1) {
    const next = value
      .replace(/^[（(\[【<《「『"']+/, '')
      .replace(/[）)\]】>》」』"']+$/, '')
      .trim()
    if (next === value) break
    value = next
  }
  return value
}

function isPlaceholderText(text: string): boolean {
  const direct = text.trim()
  if (!direct) return false
  const candidate = normalizeHeadingKey(stripWrappingBrackets(direct))
  if (!candidate) return true
  return PLACEHOLDER_LINES.has(candidate) || PLACEHOLDER_LINES.has(candidate.toLowerCase())
}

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
  const trimmed = line.trim()
  if (!trimmed || /\s/.test(trimmed)) return false
  if (/^(?:[A-Za-z]:)?[./~\\]/.test(trimmed) && /[\\/]/.test(trimmed)) return true
  return /^[^\s]+\.(?:[A-Za-z0-9]{1,10})$/.test(trimmed)
}

function isSeparatorLine(line: string): boolean {
  const compact = line.replace(/\s+/g, '')
  if (compact.length < 3) return false
  return /^[-*_=~—–·•]{3,}$/.test(compact)
}

function isXmlOnlyLine(line: string): boolean {
  return /^<\/?[A-Za-z][^>]*>$/.test(line.trim())
}

interface CleanedLine {
  content: string
  scaffold: boolean
  placeholder: boolean
}

function cleanupLine(rawLine: string): CleanedLine {
  let line = stripInvisibleChars(rawLine).trim()
  if (!line) return { content: '', scaffold: false, placeholder: false }

  if (isSeparatorLine(line)) return { content: '', scaffold: false, placeholder: false }

  // 列表 / 复选框标记只作为结构，不是语义内容。
  const listMatch = /^(?:[-*+]|\d+[.)])\s+/.exec(line)
  if (listMatch) {
    line = line.slice(listMatch[0].length).trim()
    if (!line) return { content: '', scaffold: false, placeholder: true }
  }
  const checkboxMatch = /^\[[ xX]\]\s*/.exec(line)
  if (checkboxMatch) {
    line = line.slice(checkboxMatch[0].length).trim()
    if (!line) return { content: '', scaffold: false, placeholder: true }
  }

  let sawHeading = false
  const headingMatch = /^#{1,6}\s*(.*)$/.exec(line)
  if (headingMatch) {
    sawHeading = true
    line = headingMatch[1]!.trim()
  }

  line = stripEmphasisWrappers(line)
  const hadWrapper = line !== stripEmphasisWrappers(line)

  if (!line) return { content: '', scaffold: sawHeading || hadWrapper, placeholder: true }

  if (isSeparatorLine(line)) return { content: '', scaffold: false, placeholder: false }
  if (isXmlOnlyLine(line)) return { content: '', scaffold: true, placeholder: false }
  if (isPathOnlyLine(line)) return { content: '', scaffold: true, placeholder: false }

  const scaffoldKey = normalizeHeadingKey(line)
  if (SCAFFOLD_LINES.has(scaffoldKey)) return { content: '', scaffold: true, placeholder: false }
  if (TEMPLATE_HEADINGS.has(scaffoldKey)) return { content: '', scaffold: true, placeholder: false }
  if (isPlaceholderText(line)) return { content: '', scaffold: sawHeading, placeholder: true }
  if (/^\[.*\]$/.test(line)) return { content: '', scaffold: sawHeading, placeholder: true }

  return { content: line, scaffold: false, placeholder: false }
}

/**
 * 校验摘要文本是否具备最低限度的语义内容。
 *
 * 明确拒绝：空串、纯空白、纯不可见格式字符、仅分隔符、仅 SDK 包装/模板标题
 * （含中英文与加粗/斜体变体）、仅文件操作列表、仅占位符（None / N/A / 暂无 /
 * 无 / 未填写 / 空复选框）。简短但含实际语义的摘要（如「使用 Bun」）仍视为有效。
 * 结构校验只证明摘要具备基本语义承载，不声称证明摘要语义完全正确。
 */
export function validateCompactionSummary(text: string): CompactionSummaryValidation {
  const raw = typeof text === 'string' ? text : ''
  if (raw.length === 0) return { valid: false, issue: 'empty', semanticCharacters: 0 }
  const visible = stripInvisibleChars(raw)
  if (raw.trim().length === 0) return { valid: false, issue: 'whitespace', semanticCharacters: 0 }
  if (visible.trim().length === 0) {
    return { valid: false, issue: 'invisible-only', semanticCharacters: 0 }
  }

  const { text: withoutFileOps, removedFileOps } = stripKnownBlocks(raw)
  const lines = stripInvisibleChars(withoutFileOps).split(/\r?\n/)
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
    const { content, scaffold, placeholder } = cleanupLine(rawLine)
    if (placeholder) sawPlaceholder = true
    if (scaffold) sawScaffold = true
    if (content) semantic += content
  }

  const meaningful = semantic.replace(/[\p{P}\p{S}\s]/gu, '')
  if (meaningful.length > 0) {
    return { valid: true, semanticCharacters: meaningful.length }
  }

  if (removedFileOps) return { valid: false, issue: 'file-operations-only', semanticCharacters: 0 }
  if (sawPlaceholder) return { valid: false, issue: 'placeholder-only', semanticCharacters: 0 }
  if (sawSeparator && !sawScaffold) {
    return { valid: false, issue: 'separator-only', semanticCharacters: 0 }
  }
  if (sawScaffold) return { valid: false, issue: 'scaffold-only', semanticCharacters: 0 }
  if (sawSeparator) return { valid: false, issue: 'separator-only', semanticCharacters: 0 }
  return { valid: false, issue: 'no-semantic-content', semanticCharacters: 0 }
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
  const { createAssistantMessageEventStream } = await loadAi()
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

export type CompactionResponseClassification =
  | { kind: 'passthrough' }
  | { kind: 'accept' }
  | { kind: 'reject'; issue: CompactionSummaryIssue }

/**
 * 对一次摘要响应做统一判定（第九轮）：所有 SDK 终止类型都经过这里，
 * 只有 `stopReason === 'error'`（provider 错误）原样交给 Pi 处理；
 * `length` / `aborted` / `toolUse` 都按失败拒绝，避免分支绕过校验。
 */
export function classifyCompactionResponse(message: AssistantMessage): CompactionResponseClassification {
  if (message.stopReason === 'error') return { kind: 'passthrough' }
  if (message.stopReason === 'aborted') return { kind: 'reject', issue: 'aborted' }
  if (message.stopReason === 'length') return { kind: 'reject', issue: 'truncated' }
  if (message.stopReason === 'toolUse') return { kind: 'reject', issue: 'tool-use' }
  const validation = validateCompactionSummary(contentTextOf(message))
  if (validation.valid) return { kind: 'accept' }
  return { kind: 'reject', issue: validation.issue ?? 'no-semantic-content' }
}

/** 构造表示“摘要被拒绝/被短路”的错误事件流（不可重试）。 */
export async function rejectedCompactionStream(
  model: Model<Api>,
  errorMessage: string,
): Promise<AssistantMessageEventStream> {
  const out = await newEventStream()
  out.push({ type: 'error', reason: 'error', error: errorMessageFor(model, errorMessage) })
  return out
}

export const CIRCUIT_OPEN_ERROR_MESSAGE =
  'Compaction summary blocked: circuit open after repeated invalid results'

/** 把已被消费的事件重新推入一个新的流，供上层 SDK 正常消费。 */
export async function replayCompactionEvents(
  events: AssistantMessageEvent[],
): Promise<AssistantMessageEventStream> {
  return replay(events)
}

/**
 * 包装 Pi AgentSession 的 streamFunction，仅拦截摘要请求。
 * 普通对话 / 工具调用请求直接透传原 stream（保持流式行为）。
 *
 * 注意：这是单次流闭包内的简单版本，只用于测试/独立脚本；产品运行时使用
 * CompactionGovernor 以跨 AgentSession 保留失败状态。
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
      options.onCircuitOpen?.({ skippedCalls, errorMessage: CIRCUIT_OPEN_ERROR_MESSAGE })
      return await rejectedCompactionStream(model, CIRCUIT_OPEN_ERROR_MESSAGE)
    }

    const stream = await original(model, context, streamOptions)
    const events: AssistantMessageEvent[] = []
    for await (const event of stream) events.push(event)
    const final = await stream.result()
    const classification = classifyCompactionResponse(final)

    if (classification.kind === 'passthrough') return await replay(events)
    if (classification.kind === 'accept') {
      consecutiveInvalid = 0
      return await replay(events)
    }

    consecutiveInvalid += 1
    if (consecutiveInvalid >= maxConsecutiveInvalid) circuitOpen = true
    const errorMessage = invalidSummaryErrorMessage(classification.issue)
    options.onRejected?.({ issue: classification.issue, errorMessage })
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
