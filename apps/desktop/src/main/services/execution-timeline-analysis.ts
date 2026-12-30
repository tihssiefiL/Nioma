/**
 * 执行时间线的纯分析函数：提示词来源归因、请求参数提取、工具 Token 估算与
 * 相邻请求差异。全部函数不读写文件、不依赖 Pi 运行时，便于单元测试。
 *
 * 来源归因只使用实际组装输入（buildSystemPreambleSections / buildTurnPromptParts
 * 的原文、Pi 返回的 project context 文件与系统分段）做精确子串/分段匹配；
 * 对不上的字符统一归入「未知来源」，不从文本语义猜测归属。
 */

import { createTwoFilesPatch, diffLines } from 'diff'
import {
  PROMPT_SOURCE_LABELS,
  type PromptSourceBreakdown,
  type PromptSourceCategory,
  type PromptSourceEntry,
  type TimelineDiffMessage,
  type TimelinePromptBlock,
  type TimelineRequestDiff,
} from '@nioma/protocol'
import type { PromptSourcePart, TurnPromptParts } from './prompt-context'

export interface PromptAssemblyBasis {
  /** buildSystemPreambleSections 的原文分段。 */
  preambleParts: PromptSourcePart[]
  /** buildTurnPromptParts 的上下文分段、分隔符与当前用户输入。 */
  turnParts: TurnPromptParts
  /** Pi resourceLoader 实际加载的项目上下文文件。 */
  contextFiles?: Array<{ path: string; content: string }>
  /** systemPromptOptions.skills 中实际存在的技能名（用于识别 Pi 技能段）。 */
  skillNames?: string[]
  /** Pi 是否真的按 systemPromptOptions 渲染了结构化系统提示。 */
  piSystemKnown?: boolean
  /** 来自 extension 的自定义系统段名称→内容。 */
  customSections?: Record<string, string>
  /** 当前运行是主会话还是子 Agent 会话（用于多 Agent 协作上下文归因）。 */
  agentRole?: 'main' | 'child'
}

const SENSITIVE_KEYS = new Set([
  'messages',
  'system',
  'instructions',
  'systemInstruction',
  'tools',
  'input',
  'contents',
  'prompt',
])

const CREDENTIAL_PARAM_KEYS =
  /^(authorization|proxy-authorization|x-api-key|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|cookie|set-cookie|password|passwd|secret|client[-_]?secret|x-auth-token|auth[-_]?token)$/i

const TOOL_JSON_SECTION_LIMIT = 128 * 1024
const DIFF_TEXT_LIMIT = 200 * 1024
const DIFF_SECTION_LIMIT = 64 * 1024
const DIFF_LINE_LIMIT = 4000

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

/** 提取消息/内容数组中的可统计文本，媒体占位单独计数。 */
function contentText(value: unknown): { text: string; media: number } {
  if (typeof value === 'string') return { text: value, media: 0 }
  if (value == null) return { text: '', media: 0 }
  if (Array.isArray(value)) {
    const parts: string[] = []
    let media = 0
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item)
        continue
      }
      const record = asRecord(item)
      if (!record) {
        try {
          parts.push(JSON.stringify(item))
        } catch {
          // 不可序列化项忽略
        }
        continue
      }
      if (typeof record.text === 'string') {
        parts.push(record.text)
        continue
      }
      if (typeof record.thinking === 'string') {
        parts.push(record.thinking)
        continue
      }
      if (record.type === 'image' || record.type === 'image_url' || record.type === 'input_image' || record.type === 'audio') {
        media += 1
        continue
      }
      if (record.type === 'toolCall' || record.type === 'tool_use') {
        parts.push(JSON.stringify(record.arguments ?? record.input ?? {}))
        continue
      }
      if (typeof record.input_text === 'string') {
        parts.push(record.input_text)
        continue
      }
      if (typeof record.image_url === 'string') {
        media += 1
        continue
      }
      parts.push(JSON.stringify(record))
    }
    return { text: parts.join('\n\n'), media }
  }
  const record = asRecord(value)
  if (!record) return { text: String(value), media: 0 }
  if (Array.isArray(record.parts)) return contentText(record.parts)
  if (Array.isArray(record.content)) return contentText(record.content)
  if (typeof record.content === 'string') return { text: record.content, media: 0 }
  if (typeof record.text === 'string') return { text: record.text, media: 0 }
  return { text: JSON.stringify(record), media: 0 }
}

function rawMessages(body: unknown): unknown[] {
  const record = asRecord(body)
  if (!record) return []
  const messages = record.messages ?? record.input ?? record.contents
  if (Array.isArray(messages)) return messages
  if (typeof messages === 'string') return [{ role: 'user', content: messages }]
  return []
}

/**
 * 系统提示词：优先顶层字段（Anthropic/Responses 形状），否则取消息数组里的
 * system 消息（OpenAI chat completions 形状）。两者都来自实际请求体。
 */
export function extractSystemText(body: unknown): string {
  const record = asRecord(body)
  if (!record) return ''
  const system = record.system ?? record.instructions ?? record.systemInstruction
  if (typeof system === 'string') return system
  if (system != null) return contentText(system).text
  const systemMessages = rawMessages(body).filter((message) => {
    const role = messageRole(message)
    return role === 'system'
  })
  if (systemMessages.length === 0) return ''
  return systemMessages
    .map((message) => {
      const recordMessage = asRecord(message)
      if (!recordMessage) return typeof message === 'string' ? message : ''
      return contentText(recordMessage.content ?? recordMessage.parts ?? recordMessage.text).text
    })
    .join('\n\n')
}

/** 参与对话的普通消息（system 消息已归入系统提示词单元，避免重复计数）。 */
export function extractConversationMessages(body: unknown): unknown[] {
  return rawMessages(body).filter((message) => messageRole(message) !== 'system')
}

export function extractMessages(body: unknown): unknown[] {
  return rawMessages(body)
}

function messageRole(message: unknown): string {
  const record = asRecord(message)
  if (!record) return 'unknown'
  if (typeof record.role === 'string') return record.role
  if (typeof record.type === 'string') return record.type
  return 'unknown'
}

interface ExtractedMessage {
  role: string
  label: string
  text: string
  media: number
  raw: Record<string, unknown> | null
}

function extractMessage(message: unknown): ExtractedMessage {
  const record = asRecord(message)
  if (!record) {
    const text = typeof message === 'string' ? message : JSON.stringify(message)
    return { role: 'unknown', label: '未知消息', text, media: 0, raw: null }
  }
  const role = messageRole(message)
  const rawContent = record.content ?? record.parts ?? record.text
  const base = rawContent !== undefined ? contentText(rawContent) : { text: '', media: 0 }
  const extras: string[] = []
  if (Array.isArray(record.tool_calls)) extras.push(JSON.stringify(record.tool_calls))
  if (typeof record.reasoning_content === 'string') extras.push(record.reasoning_content)
  const text = [base.text, ...extras].filter(Boolean).join('\n')
  const toolName = typeof record.name === 'string' && record.name
    ? record.name
    : typeof record.toolName === 'string'
      ? record.toolName
      : typeof record.tool_call_id === 'string'
        ? record.tool_call_id
        : ''
  return { role, label: toolName ? `${role} · ${toolName}` : role, text, media: base.media, raw: record }
}

function isToolRole(role: string): boolean {
  return role === 'tool' || role === 'toolResult' || role === 'tool_result' || role === 'function'
}

interface SourceAccumulator {
  entries: Map<string, { category: PromptSourceCategory; label: string; chars: number }>
}

function addSource(acc: SourceAccumulator, category: PromptSourceCategory, label: string, chars: number): void {
  if (chars <= 0) return
  const key = `${category}\u0000${label}`
  const existing = acc.entries.get(key)
  if (existing) existing.chars += chars
  else acc.entries.set(key, { category, label, chars })
}

function toBreakdown(
  acc: SourceAccumulator,
  totalChars: number,
  omittedMedia: number,
  piSystemKnown: boolean,
): PromptSourceBreakdown {
  const entries: PromptSourceEntry[] = []
  for (const entry of acc.entries.values()) {
    entries.push({
      category: entry.category,
      label: entry.label,
      chars: entry.chars,
      estimatedTokens: estimateTokens(entry.chars),
      share: totalChars > 0 ? entry.chars / totalChars : 0,
      exactChars: true,
    })
  }
  entries.sort((a, b) => b.chars - a.chars || a.label.localeCompare(b.label))
  const unknownChars = entries
    .filter((entry) => entry.category === 'unknown')
    .reduce((sum, entry) => sum + entry.chars, 0)
  return {
    totalChars,
    totalEstimatedTokens: entries.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
    entries,
    unknownChars,
    omittedMedia,
    note:
      '字符数按实际请求体精确统计（系统提示 + 工具定义 JSON + 消息正文）；' +
      'Token 为 ceil(字符/4) 估算，不是渠道 tokenizer 的精确值。' +
      (omittedMedia > 0 ? ` 已忽略 ${omittedMedia} 处图片/音频媒体内容。` : '') +
      (piSystemKnown ? '' : ' 未取得 Pi 系统提示组装信息，无法归因的段落标记为未知来源。'),
  }
}

/**
 * 把系统提示拆到最小可归因单元，并保证区间互不重复计数。
 * used 数组按字符位置打标，后续段落匹配跳过已占用区间。
 */
function allocateSystem(text: string, basis: PromptAssemblyBasis, acc: SourceAccumulator, omitted: { count: number }): void {
  if (!text) return
  const used = new Uint8Array(text.length)
  const allocate = (start: number, end: number, category: PromptSourceCategory, label: string) => {
    if (start < 0 || end <= start) return
    let added = 0
    for (let i = start; i < end && i < used.length; i += 1) {
      if (!used[i]) {
        used[i] = 1
        added += 1
      }
    }
    addSource(acc, category, label, added)
  }
  const findAndAllocate = (
    needle: string,
    category: PromptSourceCategory,
    label: string,
    from = 0,
  ): number => {
    if (!needle) return -1
    const index = text.indexOf(needle, from)
    if (index < 0) return -1
    allocate(index, index + needle.length, category, label)
    return index + needle.length
  }

  // 1. Nioma 自己组装的系统提示分段（原文精确匹配）。
  let cursor = 0
  for (const part of basis.preambleParts) {
    const next = findAndAllocate(part.text, part.category, part.label, cursor)
    if (next >= 0) cursor = next
  }

  // 2. Pi resourceLoader 加载的项目规则文件（AGENTS.md/CLAUDE.md 内容原文）。
  for (const file of basis.contextFiles ?? []) {
    if (!file.content) continue
    findAndAllocate(file.content, 'project_rules', `项目规则 · ${file.path || 'AGENTS.md'}`)
  }

  // 3. Pi 技能段：按 Pi 固定渲染的 <available_skills> 块定位（仅当确有技能时）。
  if ((basis.skillNames?.length ?? 0) > 0) {
    const start = text.indexOf('<available_skills>')
    const end = start >= 0 ? text.indexOf('</available_skills>', start) : -1
    if (start >= 0 && end > start) {
      allocate(start, end + '</available_skills>'.length, 'skills', '技能指令（Pi 发现）')
    }
  }

  // 4. extension 自定义系统段原文。
  for (const [name, content] of Object.entries(basis.customSections ?? {})) {
    if (typeof content === 'string' && content) {
      findAndAllocate(content, 'plugin', `插件 / 扩展段 · ${name}`)
    }
  }

  // 5. Pi 结构化系统段外壳（<tools>/<rules>/<docs>/<addendum>…）：按实际存在
  //    的标签取区间，只给尚未归因的字符计数（内部已归因的 preamble 不会被重复算）。
  const sectionKinds: Record<string, [PromptSourceCategory, string]> = {
    tools: ['nioma_base', 'Pi 系统 · 工具说明'],
    rules: ['nioma_base', 'Pi 系统 · 规则说明'],
    docs: ['nioma_base', 'Pi 系统 · 文档路径说明'],
    addendum: ['nioma_base', 'Nioma 系统追加段'],
    project_context: ['project_rules', 'Pi 项目规则上下文'],
    skills: ['skills', 'Pi 技能目录'],
    model: ['nioma_base', 'Pi 系统 · 模型标识'],
    cwd: ['nioma_base', 'Pi 系统 · 工作目录'],
  }
  const names = [...Object.keys(sectionKinds), ...Object.keys(basis.customSections ?? {})]
  let earliestSection = -1
  for (const name of names) {
    const open = `<${name}>\n`
    const start = text.indexOf(open)
    if (start < 0) continue
    if (earliestSection < 0 || start < earliestSection) earliestSection = start
    const close = `\n</${name}>`
    const closeIndex = text.indexOf(close, start + open.length)
    const end = closeIndex >= 0 ? closeIndex + close.length : text.length
    const mapped = sectionKinds[name] ?? ['plugin', `插件 / 扩展段 · ${name}`]
    allocate(start, end, mapped[0] as PromptSourceCategory, mapped[1] as string)
  }

  // Pi 的前缀段（preamble）不包标签，位于第一个结构化分段之前。
  if (basis.piSystemKnown) {
    const prefixEnd = earliestSection >= 0 ? earliestSection : text.length
    if (prefixEnd > 0) allocate(0, prefixEnd, 'nioma_base', 'Pi 系统 · 基础前缀')
  }

  // 6. 仍未被任何已知来源占用的字符：未知来源（绝不按文本语义猜测）。
  let unknown = 0
  for (let i = 0; i < used.length; i += 1) {
    if (!used[i]) unknown += 1
  }
  addSource(acc, 'unknown', '系统提示词未归因部分', unknown)
  void omitted
}

function allocateTurnPrompt(
  messageText: string,
  basis: PromptAssemblyBasis,
  acc: SourceAccumulator,
  used: Uint8Array,
  offset: number,
): number {
  if (!messageText) return 0
  const allocateRange = (start: number, end: number, category: PromptSourceCategory, label: string): number => {
    if (start < 0 || end <= start) return 0
    let added = 0
    for (let i = start; i < end; i += 1) {
      if (!used[offset + i]) {
        used[offset + i] = 1
        added += 1
      }
    }
    addSource(acc, category, label, added)
    return added
  }
  let cursor = 0
  let allocated = 0
  for (const part of basis.turnParts.context) {
    const index = messageText.indexOf(part.text, cursor)
    if (index < 0) continue
    allocated += allocateRange(index, index + part.text.length, part.category, part.label)
    cursor = index + part.text.length
  }
  const separatorIndex = basis.turnParts.separator
    ? messageText.indexOf(basis.turnParts.separator, cursor)
    : -1
  if (separatorIndex >= 0) {
    allocated += allocateRange(
      separatorIndex,
      separatorIndex + basis.turnParts.separator.length,
      'user_input',
      '用户输入模板分隔',
    )
    cursor = separatorIndex + basis.turnParts.separator.length
  }
  const inputIndex = messageText.indexOf(basis.turnParts.userInputBlock, Math.max(0, cursor - 1))
  if (inputIndex >= 0) {
    allocated += allocateRange(
      inputIndex,
      inputIndex + basis.turnParts.userInputBlock.length,
      'user_input',
      '当前用户输入',
    )
  }
  return allocated
}

/** 从实际请求体 + 实际组装输入计算提示词来源分布。 */
export function computePromptSources(body: unknown, basis: PromptAssemblyBasis): PromptSourceBreakdown {
  const acc: SourceAccumulator = { entries: new Map() }
  let totalChars = 0
  let omittedMedia = 0

  const system = extractSystemText(body)
  totalChars += system.length
  allocateSystem(system, basis, acc, { count: omittedMedia })

  const record = asRecord(body)
  const tools = Array.isArray(record?.tools) ? (record?.tools as unknown[]) : []
  for (const tool of tools) {
    const toolRecord = asRecord(tool)
    const fn = toolRecord && asRecord(toolRecord.function)
    const name =
      (typeof toolRecord?.name === 'string' && toolRecord.name) ||
      (typeof fn?.name === 'string' && fn.name) ||
      (typeof toolRecord?.type === 'string' && toolRecord.type) ||
      'unnamed'
    let serialized = ''
    try {
      serialized = JSON.stringify(tool) ?? ''
    } catch {
      serialized = ''
    }
    totalChars += serialized.length
    addSource(
      acc,
      'mcp_tools',
      name.startsWith('mcp__') ? `MCP 工具 · ${name}` : `工具定义 · ${name}`,
      serialized.length,
    )
  }

  const messages = extractConversationMessages(body).map(extractMessage)
  const currentIndex = (() => {
    // 当前用户消息：最后一个包含本轮组装后用户提示的 user 消息；找不到则取最后一条 user。
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role !== 'user') continue
      if (messages[i]!.text.includes(basis.turnParts.userInputBlock)) return i
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === 'user') return i
    }
    return -1
  })()

  const messageUsed = new Uint8Array(messages.reduce((sum, item) => sum + item.text.length, 0))
  let offset = 0
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    const chars = message.text.length
    omittedMedia += message.media
    totalChars += chars
    if (chars > 0) {
      if (index === currentIndex) {
        const matched = allocateTurnPrompt(message.text, basis, acc, messageUsed, offset)
        const residual = chars - matched
        if (residual > 0) {
          addSource(acc, 'unknown', '当前用户消息未归因部分', residual)
        }
      } else if (isToolRole(message.role)) {
        addSource(acc, 'tool_results', `工具返回 · ${message.label}`, chars)
      } else if (message.role === 'user') {
        addSource(acc, 'history', '历史用户消息', chars)
      } else if (message.role === 'assistant') {
        addSource(acc, 'history', '历史助手消息', chars)
      } else if (message.role === 'system') {
        addSource(acc, 'nioma_base', '系统消息（消息数组内）', chars)
      } else if (message.role === 'developer') {
        addSource(acc, 'user_instructions', '开发者指令', chars)
      } else {
        addSource(acc, 'unknown', `未识别消息角色 · ${message.role}`, chars)
      }
    }
    offset += chars
  }

  return toBreakdown(acc, totalChars, omittedMedia, Boolean(basis.piSystemKnown))
}

/** 仅从实际请求体提取请求参数（保留真实存在的字段，不补默认值）。 */
export function extractRequestParams(body: unknown): Record<string, unknown> {
  const record = asRecord(body)
  if (!record) return {}
  const params: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (SENSITIVE_KEYS.has(key) || CREDENTIAL_PARAM_KEYS.test(key)) continue
    params[key] = value
  }
  return params
}

/** 兼容旧 PromptInspector 的通用消息块拆分（实际请求体 → 可读视图）。 */
export function promptBlocks(body: unknown): TimelinePromptBlock[] {
  const record = asRecord(body)
  if (!record) return []
  const labels: Record<string, string> = {
    system: '系统',
    developer: '开发者',
    user: '用户',
    assistant: '助手',
    tool: '工具返回',
    toolResult: '工具返回',
    model: '模型',
  }
  const blocks: TimelinePromptBlock[] = []
  const system = record.system ?? record.instructions ?? record.systemInstruction
  if (system != null && system !== '') {
    blocks.push({ label: '系统', text: contentText(system).text })
  }
  const rawMessages = record.messages ?? record.input ?? record.contents
  if (typeof rawMessages === 'string') {
    blocks.push({ label: '用户', text: rawMessages })
  } else if (Array.isArray(rawMessages)) {
    for (const message of rawMessages) {
      const recordMessage = asRecord(message)
      if (!recordMessage) {
        blocks.push({ label: '输入', text: typeof message === 'string' ? message : JSON.stringify(message, null, 2) })
        continue
      }
      const role = String(recordMessage.role ?? recordMessage.type ?? '输入')
      const extracted = contentText(recordMessage.content ?? recordMessage.parts ?? recordMessage)
      const calls =
        recordMessage.tool_calls && recordMessage.content != null
          ? '\n' + JSON.stringify(recordMessage.tool_calls, null, 2)
          : ''
      blocks.push({
        label: Object.hasOwn(labels, role) ? labels[role]! : role,
        text: extracted.text + calls,
      })
    }
  }
  return blocks
}

/** 请求体内工具调用参数与工具返回内容的 Token 估算。 */
export function estimateToolTokens(body: unknown): { toolCallEstimate: number; toolResultEstimate: number } {
  const messages = extractMessages(body).map(extractMessage)
  let callChars = 0
  let resultChars = 0
  for (const message of messages) {
    if (isToolRole(message.role)) {
      resultChars += message.text.length
    } else if (message.role === 'assistant') {
      const record = message.raw
      if (record) {
        const calls = Array.isArray(record.tool_calls) ? record.tool_calls : []
        for (const call of calls) {
          try {
            callChars += JSON.stringify(call).length
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return {
    toolCallEstimate: estimateTokens(callChars),
    toolResultEstimate: estimateTokens(resultChars),
  }
}

interface ExtractedDiffMessage {
  role: string
  label: string
  preview: string
  fullText: string
  chars: number
  estimatedTokens: number
}

function sideMessages(body: unknown): ExtractedDiffMessage[] {
  return extractConversationMessages(body).map((raw, index) => {
    const message = extractMessage(raw)
    const text = message.text
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 160)
    return {
      role: message.role,
      label: message.label,
      preview: preview || `（空消息 #${index + 1}）`,
      fullText: text,
      chars: text.length,
      estimatedTokens: estimateTokens(text.length),
    }
  })
}

function toDiffMessage(message: ExtractedDiffMessage): TimelineDiffMessage {
  return {
    role: message.role,
    label: message.label,
    preview: message.preview,
    chars: message.chars,
    estimatedTokens: message.estimatedTokens,
  }
}

function sameMessage(a: ExtractedDiffMessage, b: ExtractedDiffMessage): boolean {
  return a.role === b.role && a.fullText === b.fullText
}

interface LineDelta {
  addedChars: number
  removedChars: number
  addedText: string
  removedText: string
}

function lineDelta(before: string, after: string): LineDelta {
  if (before === after) return { addedChars: 0, removedChars: 0, addedText: '', removedText: '' }
  if (before.length + after.length > 400_000) {
    const addedChars = Math.max(0, after.length - before.length)
    return { addedChars, removedChars: Math.max(0, before.length - after.length), addedText: '', removedText: '' }
  }
  const parts = diffLines(before, after, { newlineIsToken: false })
  let addedChars = 0
  let removedChars = 0
  const added: string[] = []
  const removed: string[] = []
  for (const part of parts) {
    if (part.added) {
      addedChars += part.value.length
      added.push(part.value)
    } else if (part.removed) {
      removedChars += part.value.length
      removed.push(part.value)
    }
  }
  return { addedChars, removedChars, addedText: added.join(''), removedText: removed.join('') }
}

function unifiedPatch(name: string, before: string, after: string, from: number, to: number): string {
  if (before === after) return ''
  if (before.length + after.length > 400_000) {
    return `（内容过大，已跳过逐行 diff：请求 #${from} ${before.length} 字符 → 请求 #${to} ${after.length} 字符）`
  }
  const patch = createTwoFilesPatch(
    `${name}@request-${from}`,
    `${name}@request-${to}`,
    before,
    after,
    '',
    '',
    { context: 3 },
  )
  return patch.length > DIFF_SECTION_LIMIT
    ? `${patch.slice(0, DIFF_SECTION_LIMIT)}\n…（diff 已截断）`
    : patch
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function toolMap(body: unknown): Map<string, { definition: string; chars: number }> {
  const map = new Map<string, { definition: string; chars: number }>()
  const record = asRecord(body)
  const tools = Array.isArray(record?.tools) ? (record?.tools as unknown[]) : []
  tools.forEach((tool, index) => {
    const toolRecord = asRecord(tool)
    const fn = toolRecord && asRecord(toolRecord.function)
    const name =
      (typeof toolRecord?.name === 'string' && toolRecord.name) ||
      (typeof fn?.name === 'string' && fn.name) ||
      `tool-${index + 1}`
    let definition = ''
    try {
      definition = JSON.stringify(tool, null, 2) ?? ''
    } catch {
      definition = ''
    }
    map.set(name, { definition, chars: JSON.stringify(tool)?.length ?? 0 })
  })
  return map
}

export interface RequestDiffSideMeta {
  contextTokens: number | null
  cacheHitRate: number | null
}

/** 对比两次请求体（已脱敏 JSON 解析后的对象）。 */
export function buildRequestDiff(
  from: number,
  to: number,
  beforeBody: unknown,
  afterBody: unknown,
  beforeMeta: RequestDiffSideMeta,
  afterMeta: RequestDiffSideMeta,
): TimelineRequestDiff {
  const beforeMessages = sideMessages(beforeBody)
  const afterMessages = sideMessages(afterBody)
  let prefix = 0
  while (
    prefix < beforeMessages.length &&
    prefix < afterMessages.length &&
    sameMessage(beforeMessages[prefix]!, afterMessages[prefix]!)
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < beforeMessages.length - prefix &&
    suffix < afterMessages.length - prefix &&
    sameMessage(
      beforeMessages[beforeMessages.length - 1 - suffix]!,
      afterMessages[afterMessages.length - 1 - suffix]!,
    )
  ) {
    suffix += 1
  }
  const beforeMiddle = beforeMessages.slice(prefix, beforeMessages.length - suffix)
  const afterMiddle = afterMessages.slice(prefix, afterMessages.length - suffix)
  const changedPairs = Math.min(beforeMiddle.length, afterMiddle.length)
  const changed = []
  for (let i = 0; i < changedPairs; i += 1) {
    const b = beforeMiddle[i]!
    const a = afterMiddle[i]!
    const delta = lineDelta(b.fullText, a.fullText)
    changed.push({
      label: `${a.role} 消息 #${prefix + i + 1}`,
      before: toDiffMessage(b),
      after: toDiffMessage(a),
      addedChars: delta.addedChars,
      removedChars: delta.removedChars,
    })
  }
  const removed = beforeMiddle.slice(changedPairs).map(toDiffMessage)
  const added = afterMiddle.slice(changedPairs).map(toDiffMessage)

  const beforeSystem = extractSystemText(beforeBody)
  const afterSystem = extractSystemText(afterBody)
  const systemDelta = lineDelta(beforeSystem, afterSystem)
  const systemChanged = beforeSystem !== afterSystem

  const beforeTools = toolMap(beforeBody)
  const afterTools = toolMap(afterBody)
  const toolsAdded: TimelineRequestDiff['tools']['added'] = []
  const toolsRemoved: TimelineRequestDiff['tools']['removed'] = []
  const toolsChanged: TimelineRequestDiff['tools']['changed'] = []
  for (const [name, value] of afterTools) {
    const prev = beforeTools.get(name)
    if (!prev) {
      toolsAdded.push({ name, chars: value.chars, estimatedTokens: estimateTokens(value.chars) })
    } else if (prev.definition !== value.definition) {
      const delta = lineDelta(prev.definition, value.definition)
      toolsChanged.push({
        key: name,
        beforeChars: prev.chars,
        afterChars: value.chars,
        addedChars: delta.addedChars,
        removedChars: delta.removedChars,
        diff: unifiedPatch(`tool:${name}`, prev.definition, value.definition, from, to),
      })
    }
  }
  for (const [name, value] of beforeTools) {
    if (!afterTools.has(name)) {
      toolsRemoved.push({ name, chars: value.chars, estimatedTokens: estimateTokens(value.chars) })
    }
  }

  const beforeParams = extractRequestParams(beforeBody)
  const afterParams = extractRequestParams(afterBody)
  const paramsAdded: TimelineRequestDiff['params']['added'] = []
  const paramsRemoved: TimelineRequestDiff['params']['removed'] = []
  const paramsChanged: TimelineRequestDiff['params']['changed'] = []
  for (const key of Object.keys(afterParams)) {
    if (!(key in beforeParams)) {
      paramsAdded.push({ key, value: stringifyValue(afterParams[key]) })
    } else if (stringifyValue(beforeParams[key]) !== stringifyValue(afterParams[key])) {
      paramsChanged.push({
        key,
        before: stringifyValue(beforeParams[key]),
        after: stringifyValue(afterParams[key]),
      })
    }
  }
  for (const key of Object.keys(beforeParams)) {
    if (!(key in afterParams)) {
      paramsRemoved.push({ key, value: stringifyValue(beforeParams[key]) })
    }
  }

  const newContent: TimelineDiffMessage[] = []
  for (const item of added) {
    newContent.push({
      role: item.role,
      label: item.label ?? item.role,
      preview: item.preview,
      chars: item.chars,
      estimatedTokens: item.estimatedTokens,
    })
  }
  for (const item of changed) {
    if (item.addedChars > 0) {
      newContent.push({
        role: item.after.role,
        label: `${item.label}（变化）`,
        preview: item.after.preview,
        chars: item.addedChars,
        estimatedTokens: estimateTokens(item.addedChars),
      })
    }
  }
  if (systemDelta.addedChars > 0) {
    newContent.push({
      role: 'system',
      label: '系统提示词新增部分',
      preview: systemDelta.addedText.replace(/\s+/g, ' ').trim().slice(0, 160),
      chars: systemDelta.addedChars,
      estimatedTokens: estimateTokens(systemDelta.addedChars),
    })
  }
  for (const tool of toolsAdded) {
    newContent.push({
      role: 'tools',
      label: `工具定义 · ${tool.name}`,
      preview: tool.name,
      chars: tool.chars,
      estimatedTokens: tool.estimatedTokens,
    })
  }
  for (const tool of toolsChanged) {
    if (tool.addedChars > 0) {
      newContent.push({
        role: 'tools',
        label: `工具定义变化 · ${tool.key}`,
        preview: tool.key,
        chars: tool.addedChars,
        estimatedTokens: estimateTokens(tool.addedChars),
      })
    }
  }
  for (const param of paramsAdded) {
    const chars = param.value.length
    newContent.push({
      role: 'params',
      label: `请求参数 · ${param.key}`,
      preview: param.value.slice(0, 160),
      chars,
      estimatedTokens: estimateTokens(chars),
    })
  }
  for (const param of paramsChanged) {
    const addedChars = Math.max(0, param.after.length - param.before.length)
    if (addedChars > 0) {
      newContent.push({
        role: 'params',
        label: `请求参数变化 · ${param.key}`,
        preview: param.after.slice(0, 160),
        chars: addedChars,
        estimatedTokens: estimateTokens(addedChars),
      })
    }
  }

  const contextTokens = {
    before: beforeMeta.contextTokens,
    after: afterMeta.contextTokens,
    delta:
      beforeMeta.contextTokens != null && afterMeta.contextTokens != null
        ? afterMeta.contextTokens - beforeMeta.contextTokens
        : null,
  }
  const cacheHitRate = {
    before: beforeMeta.cacheHitRate,
    after: afterMeta.cacheHitRate,
    delta:
      beforeMeta.cacheHitRate != null && afterMeta.cacheHitRate != null
        ? afterMeta.cacheHitRate - beforeMeta.cacheHitRate
        : null,
  }

  const lines: string[] = [`# 请求 #${from} → #${to}`]
  lines.push('', '## 系统提示词', systemChanged ? '' : '无变化')
  if (systemChanged) lines.push(unifiedPatch('system-prompt', beforeSystem, afterSystem, from, to))
  lines.push('', `## 新增消息（${added.length}）`)
  for (const item of added) lines.push(`+ [${item.label ?? item.role}] ${item.preview}（${item.chars} 字符 ≈ ${item.estimatedTokens} Token）`)
  lines.push('', `## 删除消息（${removed.length}）`)
  for (const item of removed) lines.push(`- [${item.label ?? item.role}] ${item.preview}（${item.chars} 字符）`)
  lines.push('', `## 变化消息（${changed.length}）`)
  for (const item of changed) {
    lines.push(`~ [${item.label}] ${item.before.preview} → ${item.after.preview}（+${item.addedChars} / -${item.removedChars} 字符）`)
  }
  lines.push('', '## 工具定义变化')
  for (const item of toolsAdded) lines.push(`+ ${item.name}（${item.chars} 字符 ≈ ${item.estimatedTokens} Token）`)
  for (const item of toolsRemoved) lines.push(`- ${item.name}（${item.chars} 字符）`)
  for (const item of toolsChanged) lines.push(`~ ${item.key}（+${item.addedChars} / -${item.removedChars} 字符）`, item.diff)
  lines.push('', '## 请求参数变化')
  for (const item of paramsAdded) lines.push(`+ ${item.key} = ${item.value}`)
  for (const item of paramsRemoved) lines.push(`- ${item.key} = ${item.value}`)
  for (const item of paramsChanged) lines.push(`~ ${item.key}: ${item.before} → ${item.after}`)
  lines.push(
    '',
    '## 上下文与缓存',
    `上下文 Token：${contextTokens.before ?? '—'} → ${contextTokens.after ?? '—'}${contextTokens.delta != null ? `（${contextTokens.delta >= 0 ? '+' : ''}${contextTokens.delta}）` : ''}`,
    `缓存命中率：${cacheHitRate.before != null ? `${(cacheHitRate.before * 100).toFixed(1)}%` : '—'} → ${cacheHitRate.after != null ? `${(cacheHitRate.after * 100).toFixed(1)}%` : '—'}${cacheHitRate.delta != null ? `（${(cacheHitRate.delta * 100).toFixed(1)} 个百分点）` : ''}`,
    '',
    '## 本次新增内容与 Token 估算',
  )
  for (const item of newContent) {
    lines.push(`+ [${item.label ?? item.role}] ${item.preview}（${item.chars} 字符 ≈ ${item.estimatedTokens} Token）`)
  }
  const rawText = lines.join('\n')
  const truncated = rawText.length > DIFF_TEXT_LIMIT
  const diffText = truncated ? `${rawText.slice(0, DIFF_TEXT_LIMIT)}\n…（差异文本已截断）` : rawText
  return {
    from,
    to,
    messages: { added, removed, changed },
    systemPrompt: {
      changed: systemChanged,
      beforeChars: beforeSystem.length,
      afterChars: afterSystem.length,
      addedChars: systemDelta.addedChars,
      removedChars: systemDelta.removedChars,
      diff: unifiedPatch('system-prompt', beforeSystem, afterSystem, from, to),
    },
    tools: { added: toolsAdded, removed: toolsRemoved, changed: toolsChanged },
    params: { added: paramsAdded, removed: paramsRemoved, changed: paramsChanged },
    contextTokens,
    cacheHitRate,
    newContent,
    diffText,
    ...(truncated ? { truncated: true } : {}),
  }
}

export { PROMPT_SOURCE_LABELS }
