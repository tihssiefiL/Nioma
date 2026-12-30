/**
 * Round 24：统一的上下文组成观测（轻量、脱敏、可测试）。
 *
 * 从「实际发往 Provider 的请求体」+「Nioma 实际组装输入的 PromptAssemblyBasis」
 * 计算每种来源的字符数、UTF-8 字节数与保守 Token 估算。口径明示：
 * - 字符/字节来自实际请求体（精确拆分）；
 * - Token 为 `ceil(chars/4)` 保守估算（与 Pi estimateTokens 同口径），不是
 *   Provider tokenizer 的精确值；本地精确 tokenizer 不可用，标记 unavailable；
 * - Provider 实际 input/cacheRead 另列，未取得时标记 unavailable，绝不伪造。
 *
 * 数据安全：只输出尺寸、来源标识与重复检测结果；不保存正文、源码、消息内容、
 * 凭据或推理文本。重复检测只在内存中比对内容哈希，输出不含内容。
 *
 * 归属不变量：同一段可见内容只归入一个来源（系统区间按字符位置互斥分配），
 * 协议开销只统计序列化请求体中未被内容归属覆盖的 framing 部分。
 */
import { createHash } from 'node:crypto'
import type { PromptAssemblyBasis } from './execution-timeline-analysis'
import type { PromptSourcePart } from './prompt-context'

export type ContextUsageSource =
  | 'system_prompt'
  | 'dynamic_rules'
  | 'tool_schema'
  | 'project_rules'
  | 'agents_md'
  | 'skill_index'
  | 'active_skill_body'
  | 'long_term_memory'
  | 'session_summary'
  | 'user_history'
  | 'assistant_history'
  | 'tool_calls_results'
  | 'current_user_task'
  | 'multi_agent_context'
  | 'protocol_overhead'
  | 'unknown'

/** 需求列出的 15 类来源 + 无法识别来源；顺序固定用于离线对照。 */
export const CONTEXT_USAGE_SOURCES: readonly ContextUsageSource[] = [
  'system_prompt',
  'dynamic_rules',
  'tool_schema',
  'project_rules',
  'agents_md',
  'skill_index',
  'active_skill_body',
  'long_term_memory',
  'session_summary',
  'user_history',
  'assistant_history',
  'tool_calls_results',
  'current_user_task',
  'multi_agent_context',
  'protocol_overhead',
  'unknown',
]

export const CONTEXT_USAGE_SOURCE_LABELS: Record<ContextUsageSource, string> = {
  system_prompt: '系统固定提示词',
  dynamic_rules: '动态运行规则',
  tool_schema: '工具 Schema',
  project_rules: '项目规则',
  agents_md: 'AGENTS.md',
  skill_index: '技能索引',
  active_skill_body: '已激活技能正文',
  long_term_memory: '长期记忆',
  session_summary: '会话摘要',
  user_history: '用户历史消息',
  assistant_history: 'Assistant 历史消息',
  tool_calls_results: '工具调用及工具结果',
  current_user_task: '当前用户任务',
  multi_agent_context: '多 Agent 协作上下文',
  protocol_overhead: '其他协议开销',
  unknown: '无法识别的来源',
}

export type TokenMeasurement =
  | 'exact-char-count'
  | 'conservative-estimate'
  | 'provider-actual'
  | 'unavailable'

export interface ContextUsageEntry {
  source: ContextUsageSource
  /** 稳定来源标识（例如 `dynamic_rules:safety`、`tool_schema:read`）。 */
  sourceId: string
  label: string
  characters: number
  utf8Bytes: number
  estimatedTokens: number
  characterMeasurement: 'exact-from-request-body'
  tokenMeasurement: 'conservative-estimate'
  /** 同一会话连续请求中是否位于稳定前缀。 */
  stablePrefix: boolean
  /** 是否允许压缩/裁剪评估（安全规则、当前需求、工具发现与错误证据为 false）。 */
  compressible: boolean
  /** 是否属于必须保留（安全、当前需求、工具发现、错误恢复依据）。 */
  mustKeep: boolean
  /** 是否检测到与同段内容完全相同的重复注入。 */
  duplicateInjection: boolean
  duplicateInjectionCount: number
  duplicateInjectionCharacters: number
  /** 首次出现的同内容来源标识（仅在有重复时给出，不含正文）。 */
  duplicateOf?: string
}

export interface ContextUsageProviderUsage {
  input?: number
  cacheRead?: number
  cacheWrite?: number
}

export interface ContextUsageBreakdown {
  schemaVersion: 1
  requestId?: number
  agentRole: 'main' | 'child'
  entries: ContextUsageEntry[]
  totals: {
    characters: number
    utf8Bytes: number
    estimatedTokens: number
  }
  measurements: {
    characters: TokenMeasurement
    utf8Bytes: TokenMeasurement
    estimatedTokens: TokenMeasurement
    providerInputTokens: TokenMeasurement
    localTokenizer: TokenMeasurement
    note: string
  }
  providerUsage: {
    inputTokens: number | null
    cacheReadTokens: number | null
    cacheWriteTokens: number | null
  }
  stablePrefix: {
    characters: number
    estimatedTokens: number
    entryIds: string[]
  }
  duplicates: {
    count: number
    characters: number
    estimatedTokens: number
    items: Array<{ sourceId: string; duplicateOf: string; characters: number; estimatedTokens: number }>
  }
  unclassifiedCharacters: number
  /** 明确未观测内容：本地精确 tokenizer、Provider 缓存写入语义等。 */
  notObserved: string[]
  redaction: { contentStored: false }
}

export interface ContextUsageOptions {
  requestId?: number
  agentRole?: 'main' | 'child'
  providerUsage?: ContextUsageProviderUsage
}

interface EntryMeta {
  source: ContextUsageSource
  sourceId: string
  label: string
  stablePrefix: boolean
  compressible: boolean
  mustKeep: boolean
}

const COMPACTION_SUMMARY_MARKERS = [
  'The conversation history before this point was compacted into the following summary:',
  'The following is a summary of a branch that this conversation came back from:',
]

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

function hashContent(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex').slice(0, 24)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

interface ContentText {
  text: string
  media: number
}

function contentText(value: unknown): ContentText {
  if (typeof value === 'string') return { text: value, media: 0 }
  if (Array.isArray(value)) {
    const parts: string[] = []
    let media = 0
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item)
        continue
      }
      const record = asRecord(item)
      if (!record) continue
      if (
        record.type === 'image' ||
        record.type === 'image_url' ||
        record.type === 'input_image' ||
        record.type === 'input_audio' ||
        record.type === 'audio'
      ) {
        media += 1
        continue
      }
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
      else if (typeof record.thinking === 'string') parts.push(record.thinking)
      else if (typeof record.input === 'string') parts.push(record.input)
    }
    return { text: parts.join('\n'), media }
  }
  const record = asRecord(value)
  if (!record) return { text: '', media: 0 }
  if (typeof record.text === 'string') return { text: record.text, media: 0 }
  if (typeof record.content === 'string') return { text: record.content, media: 0 }
  return { text: '', media: 0 }
}

function rawMessages(body: unknown): unknown[] {
  const record = asRecord(body)
  if (!record) return []
  const messages = record.messages ?? record.input ?? record.contents
  if (Array.isArray(messages)) return messages
  if (typeof messages === 'string') return [{ role: 'user', content: messages }]
  return []
}

function messageRole(message: unknown): string {
  const record = asRecord(message)
  if (!record) return typeof message === 'string' ? 'user' : 'unknown'
  if (typeof record.role === 'string') return record.role
  if (typeof record.type === 'string') return record.type
  return 'unknown'
}

function isSummaryMessage(text: string): boolean {
  return COMPACTION_SUMMARY_MARKERS.some((marker) => text.startsWith(marker) || text.includes(marker))
}

function isToolRole(role: string): boolean {
  return (
    role === 'tool' ||
    role === 'toolResult' ||
    role === 'tool_result' ||
    role === 'function' ||
    role === 'function_call_output'
  )
}

function extractSystemText(body: unknown): string {
  const record = asRecord(body)
  if (!record) return ''
  const system = record.system ?? record.instructions ?? record.systemInstruction
  if (typeof system === 'string') return system
  if (system != null) return contentText(system).text
  return rawMessages(body)
    .filter((message) => messageRole(message) === 'system')
    .map((message) => contentText(asRecord(message)?.content ?? message).text)
    .join('\n\n')
}

function hasTopLevelSystem(body: unknown): boolean {
  const record = asRecord(body)
  if (!record) return false
  return record.system != null || record.instructions != null || record.systemInstruction != null
}

export function preambleSourceOf(part: PromptSourcePart): EntryMeta {
  if (part.category === 'project_rules') {
    return {
      source: 'project_rules',
      sourceId: 'project_rules:nioma_md',
      label: part.label,
      stablePrefix: true,
      compressible: false,
      mustKeep: true,
    }
  }
  if (part.category === 'memory') {
    return {
      source: 'long_term_memory',
      sourceId: 'long_term_memory:system',
      label: part.label,
      stablePrefix: false,
      compressible: true,
      mustKeep: false,
    }
  }
  if (part.category === 'skills') {
    return {
      source: 'skill_index',
      sourceId: 'skill_index:nioma_catalog',
      label: part.label,
      stablePrefix: false,
      compressible: false,
      mustKeep: false,
    }
  }
  if (part.category === 'expert_advice') {
    return {
      source: 'dynamic_rules',
      sourceId: 'dynamic_rules:advisor_advice',
      label: part.label,
      stablePrefix: false,
      compressible: true,
      mustKeep: false,
    }
  }
  if (part.category === 'nioma_base') {
    const fixed = part.label === '身份与边界' || part.label === '能力说明'
    return {
      source: fixed ? 'system_prompt' : 'dynamic_rules',
      sourceId: `${fixed ? 'system_prompt' : 'dynamic_rules'}:${part.label}`,
      label: part.label,
      stablePrefix: fixed || part.label !== 'Windows 命令环境',
      compressible: false,
      mustKeep: true,
    }
  }
  if (part.category === 'project_context') {
    // 项目待办 / 会话步骤计划属于会话状态（有界摘要），不计入规则正文。
    return {
      source: 'session_summary',
      sourceId: `session_summary:${part.label}`,
      label: part.label,
      stablePrefix: false,
      compressible: true,
      mustKeep: false,
    }
  }
  if (part.category === 'plugin') {
    return {
      source: 'dynamic_rules',
      sourceId: 'dynamic_rules:plugin_config',
      label: part.label,
      stablePrefix: true,
      compressible: true,
      mustKeep: false,
    }
  }
  if (part.category === 'user_instructions') {
    return {
      source: 'dynamic_rules',
      sourceId: 'dynamic_rules:role_prompt',
      label: part.label,
      stablePrefix: true,
      compressible: false,
      mustKeep: true,
    }
  }
  return {
    source: 'dynamic_rules',
    sourceId: `dynamic_rules:${part.category}:${part.label}`,
    label: part.label,
    stablePrefix: false,
    compressible: true,
    mustKeep: false,
  }
}

class Accumulator {
  readonly entries = new Map<string, ContextUsageEntry>()
  private readonly seenHashes = new Map<string, string>()
  readonly duplicates: ContextUsageBreakdown['duplicates']['items'] = []

  add(meta: EntryMeta, text: string): void {
    if (!text) return
    const hash = text.trim().length >= 24 ? hashContent(text) : undefined
    this.addMeasured(meta, text.length, utf8Bytes(text), hash)
  }

  addVirtual(meta: EntryMeta, characters: number, bytes: number): void {
    if (characters <= 0) return
    this.addMeasured(meta, characters, bytes, undefined)
  }

  private addMeasured(meta: EntryMeta, characters: number, bytes: number, hash: string | undefined): void {
    let duplicateOf: string | undefined
    if (hash) {
      const first = this.seenHashes.get(hash)
      if (first) duplicateOf = first
      else this.seenHashes.set(hash, meta.sourceId)
    }
    const key = `${meta.sourceId}\u0000${meta.stablePrefix ? 1 : 0}\u0000${meta.compressible ? 1 : 0}\u0000${meta.mustKeep ? 1 : 0}`
    const existing = this.entries.get(key)
    if (!existing) {
      this.entries.set(key, {
        source: meta.source,
        sourceId: meta.sourceId,
        label: meta.label,
        characters,
        utf8Bytes: bytes,
        estimatedTokens: estimateTokens(characters),
        characterMeasurement: 'exact-from-request-body',
        tokenMeasurement: 'conservative-estimate',
        stablePrefix: meta.stablePrefix,
        compressible: meta.compressible,
        mustKeep: meta.mustKeep,
        duplicateInjection: Boolean(duplicateOf),
        duplicateInjectionCount: duplicateOf ? 1 : 0,
        duplicateInjectionCharacters: duplicateOf ? characters : 0,
        ...(duplicateOf ? { duplicateOf } : {}),
      })
    } else {
      existing.characters += characters
      existing.utf8Bytes += bytes
      existing.estimatedTokens = estimateTokens(existing.characters)
      if (duplicateOf) {
        if (!existing.duplicateOf) existing.duplicateOf = duplicateOf
        existing.duplicateInjection = true
        existing.duplicateInjectionCount += 1
        existing.duplicateInjectionCharacters += characters
      }
    }
    if (duplicateOf) {
      this.duplicates.push({
        sourceId: meta.sourceId,
        duplicateOf,
        characters,
        estimatedTokens: estimateTokens(characters),
      })
    }
  }
}

function allocateUniqueRange(
  text: string,
  needle: string,
  used: Uint8Array,
  from: number,
): { index: number; end: number; characters: number; uncoveredStart: number; uncoveredEnd: number } | null {
  if (!needle) return null
  let index = text.indexOf(needle, from)
  while (index >= 0) {
    let characters = 0
    let uncoveredStart = -1
    let uncoveredEnd = -1
    for (let i = index; i < index + needle.length && i < used.length; i += 1) {
      if (!used[i]) {
        characters += 1
        if (uncoveredStart < 0) uncoveredStart = i
        uncoveredEnd = i + 1
      }
    }
    if (characters > 0) {
      return { index, end: index + needle.length, characters, uncoveredStart, uncoveredEnd }
    }
    index = text.indexOf(needle, index + 1)
  }
  return null
}

/** 标记区间内未占用的字符并只返回这些未占用字符本身，保证同一段文本不被重复归因。 */
function markAndCollect(
  text: string,
  used: Uint8Array,
  start: number,
  end: number,
  usedOffset = 0,
): { characters: number; text: string } {
  let characters = 0
  let out = ''
  for (let i = start; i < end && i < text.length; i += 1) {
    const usedIndex = usedOffset + i
    if (usedIndex >= 0 && usedIndex < used.length && !used[usedIndex]) {
      used[usedIndex] = 1
      characters += 1
      out += text[i]
    }
  }
  return { characters, text: out }
}

function sliceRanges(text: string, used: Uint8Array): string[] {
  const parts: string[] = []
  let start = -1
  for (let i = 0; i <= used.length; i += 1) {
    const unmarked = i < used.length && used[i] === 0
    if (unmarked && start < 0) start = i
    if (!unmarked && start >= 0) {
      parts.push(text.slice(start, i))
      start = -1
    }
  }
  return parts
}

function allocateSystem(
  text: string,
  basis: PromptAssemblyBasis,
  acc: Accumulator,
): void {
  if (!text) return
  const used = new Uint8Array(text.length)

  let cursor = 0
  for (const part of basis.preambleParts) {
    const found = allocateUniqueRange(text, part.text, used, cursor)
    if (!found) continue
    if (found.characters > 0) {
      const collected = markAndCollect(text, used, found.index, found.end)
      if (collected.characters > 0) acc.add(preambleSourceOf(part), collected.text)
    }
    cursor = found.end
  }

  for (const file of basis.contextFiles ?? []) {
    if (!file.content) continue
    const found = allocateUniqueRange(text, file.content, used, 0)
    if (!found) continue
    const collected = markAndCollect(text, used, found.index, found.end)
    if (collected.characters === 0) continue
    const isAgents = /(?:^|[\\/])(?:AGENTS(?:\.[^/]*)?\.md|CLAUDE(?:\.[^/]*)?\.md)$/i.test(file.path)
    const source: ContextUsageSource = isAgents ? 'agents_md' : 'project_rules'
    acc.add(
      {
        source,
        sourceId: `${source}:${file.path || (isAgents ? 'AGENTS.md' : 'context_file')}`,
        label: isAgents
          ? `AGENTS.md · ${file.path || 'AGENTS.md'}`
          : `项目规则 · ${file.path || 'context_file'}`,
        stablePrefix: true,
        compressible: false,
        mustKeep: true,
      },
      collected.text,
    )
  }

  if ((basis.skillNames?.length ?? 0) > 0) {
    const start = text.indexOf('<available_skills>')
    const end = start >= 0 ? text.indexOf('</available_skills>', start) : -1
    if (start >= 0 && end > start) {
      const endIndex = end + '</available_skills>'.length
      const collected = markAndCollect(text, used, start, endIndex)
      if (collected.characters > 0) {
        acc.add(
          {
            source: 'skill_index',
            sourceId: 'skill_index:pi_discovery',
            label: 'Pi 技能目录',
            stablePrefix: false,
            compressible: false,
            mustKeep: false,
          },
          collected.text,
        )
      }
    }
  }

  for (const [name, content] of Object.entries(basis.customSections ?? {})) {
    if (typeof content !== 'string' || !content) continue
    const found = allocateUniqueRange(text, content, used, 0)
    if (!found) continue
    const collected = markAndCollect(text, used, found.index, found.end)
    if (collected.characters === 0) continue
    acc.add(
      {
        source: name === 'project_context' ? 'project_rules' : 'dynamic_rules',
        sourceId: `dynamic_rules:extension:${name}`,
        label: `扩展段 · ${name}`,
        stablePrefix: false,
        compressible: true,
        mustKeep: false,
      },
      collected.text,
    )
  }

  const sectionKinds: Record<string, [ContextUsageSource, string, boolean]> = {
    tools: ['dynamic_rules', 'Pi 工具说明', true],
    rules: ['dynamic_rules', 'Pi 规则说明', true],
    docs: ['system_prompt', 'Pi 文档路径说明', true],
    addendum: ['system_prompt', 'Nioma 系统追加段', true],
    project_context: ['agents_md', 'Pi 项目规则上下文', true],
    skills: ['skill_index', 'Pi 技能目录', false],
    model: ['system_prompt', 'Pi 模型标识', true],
    cwd: ['system_prompt', 'Pi 工作目录', true],
  }
  let earliestSection = -1
  for (const name of Object.keys(sectionKinds)) {
    const open = `<${name}>\n`
    const start = text.indexOf(open)
    if (start < 0) continue
    if (earliestSection < 0 || start < earliestSection) earliestSection = start
    const close = `\n</${name}>`
    const closeIndex = text.indexOf(close, start + open.length)
    const end = closeIndex >= 0 ? closeIndex + close.length : text.length
    const mapped = sectionKinds[name]!
    const collected = markAndCollect(text, used, start, end)
    if (collected.characters > 0) {
      acc.add(
        {
          source: mapped[0],
          sourceId: `${mapped[0]}:pi_${name}`,
          label: mapped[1],
          stablePrefix: mapped[2],
          compressible: false,
          mustKeep: true,
        },
        collected.text,
      )
    }
  }

  if (basis.piSystemKnown) {
    const prefixEnd = earliestSection >= 0 ? earliestSection : text.length
    if (prefixEnd > 0) {
      const collected = markAndCollect(text, used, 0, prefixEnd)
      if (collected.characters > 0) {
        acc.add(
          {
            source: 'system_prompt',
            sourceId: 'system_prompt:pi_base',
            label: 'Pi 系统基础前缀',
            stablePrefix: true,
            compressible: false,
            mustKeep: true,
          },
          collected.text,
        )
      }
    }
  }

  const unknownChunks = sliceRanges(text, used)
  if (unknownChunks.length > 0) {
    acc.add(
      {
        source: 'unknown',
        sourceId: 'unknown:system_unattributed',
        label: '系统提示词未归因部分',
        stablePrefix: false,
        compressible: true,
        mustKeep: false,
      },
      unknownChunks.join(''),
    )
  }
}

interface ToolCallInfo {
  id?: string
  name: string
  text: string
}

interface ParsedMessage {
  role: string
  text: string
  toolName?: string
  calls: ToolCallInfo[]
  media: number
}

function extractToolCalls(record: Record<string, unknown>): ToolCallInfo[] {
  const calls: ToolCallInfo[] = []
  const contentParts = Array.isArray(record.content) ? (record.content as unknown[]) : []
  const list = Array.isArray(record.tool_calls)
    ? record.tool_calls
    : Array.isArray(record.toolCalls)
      ? record.toolCalls
      : contentParts.filter((part) => {
          const type = asRecord(part)?.type
          return type === 'toolCall' || type === 'tool_use'
        })
  for (const raw of list) {
    const call = asRecord(raw)
    if (!call) continue
    const fn = asRecord(call.function) ?? call
    const nameRaw = fn.name ?? call.name ?? call.toolName
    const name = typeof nameRaw === 'string' && nameRaw ? nameRaw : 'unknown'
    let args = ''
    try {
      args = JSON.stringify(fn.arguments ?? fn.input ?? call.arguments ?? call.input ?? {})
    } catch {
      args = ''
    }
    calls.push({
      ...(typeof call.id === 'string' ? { id: call.id } : {}),
      name,
      text: `${name}${args}`,
    })
  }
  return calls
}

function parseMessage(message: unknown, pendingCalls: Map<string, string>): ParsedMessage {
  const record = asRecord(message)
  if (!record) {
    return {
      role: typeof message === 'string' ? 'user' : 'unknown',
      text: typeof message === 'string' ? message : '',
      calls: [],
      media: 0,
    }
  }
  const role = messageRole(message)
  const content = contentText(record.content ?? record.parts ?? record.text)
  const calls = role === 'assistant' ? extractToolCalls(record) : []
  const reasoning =
    typeof record.reasoning_content === 'string'
      ? record.reasoning_content
      : typeof record.reasoning === 'string'
        ? record.reasoning
        : ''
  const text = [content.text, reasoning].filter(Boolean).join('\n')
  let toolName = typeof record.name === 'string' && record.name ? record.name : undefined
  if (!toolName && typeof record.tool_call_id === 'string') toolName = pendingCalls.get(record.tool_call_id)
  if (!toolName && typeof record.toolName === 'string' && record.toolName) toolName = record.toolName
  for (const call of calls) {
    if (call.id) pendingCalls.set(call.id, call.name)
  }
  return {
    role,
    text,
    ...(toolName ? { toolName } : {}),
    calls,
    media: content.media,
  }
}

function allocateTurnPrompt(
  messageText: string,
  basis: PromptAssemblyBasis,
  acc: Accumulator,
  used: Uint8Array,
  offset: number,
): number {
  if (!messageText) return 0
  let cursor = 0
  let allocated = 0
  for (const part of basis.turnParts.context) {
    const index = messageText.indexOf(part.text, cursor)
    if (index < 0) continue
    const collected = markAndCollect(messageText, used, index, index + part.text.length, offset)
    if (collected.characters > 0) {
      const partSource: ContextUsageSource =
        part.category === 'expert_advice' ? 'dynamic_rules' : 'current_user_task'
      acc.add(
        {
          source: partSource,
          sourceId: `${partSource}:turn:${part.label}`,
          label: part.label,
          stablePrefix: false,
          compressible: partSource === 'dynamic_rules',
          mustKeep: partSource !== 'dynamic_rules',
        },
        collected.text,
      )
      allocated += collected.characters
    }
    cursor = index + part.text.length
  }
  const separatorIndex = basis.turnParts.separator
    ? messageText.indexOf(basis.turnParts.separator, cursor)
    : -1
  if (separatorIndex >= 0) {
    const collected = markAndCollect(
      messageText,
      used,
      separatorIndex,
      separatorIndex + basis.turnParts.separator.length,
      offset,
    )
    if (collected.characters > 0) {
      acc.add(
        {
          source: 'protocol_overhead',
          sourceId: 'protocol_overhead:turn_separator',
          label: '本轮上下文分隔符',
          stablePrefix: false,
          compressible: false,
          mustKeep: false,
        },
        collected.text,
      )
      allocated += collected.characters
    }
    cursor = separatorIndex + basis.turnParts.separator.length
  }
  const inputIndex = messageText.indexOf(basis.turnParts.userInputBlock, Math.max(0, cursor - 1))
  if (inputIndex >= 0) {
    const collected = markAndCollect(
      messageText,
      used,
      inputIndex,
      inputIndex + basis.turnParts.userInputBlock.length,
      offset,
    )
    if (collected.characters > 0) {
      acc.add(
        {
          source: 'current_user_task',
          sourceId: 'current_user_task:user_input',
          label: '当前用户输入',
          stablePrefix: false,
          compressible: false,
          mustKeep: true,
        },
        collected.text,
      )
      allocated += collected.characters
    }
  }
  return allocated
}

function measureMessageText(message: unknown): { chars: number; bytes: number } {
  const record = asRecord(message)
  if (!record) {
    const text = typeof message === 'string' ? message : ''
    return { chars: text.length, bytes: utf8Bytes(text) }
  }
  const content = contentText(record.content ?? record.parts ?? record.text)
  let chars = content.text.length
  let bytes = utf8Bytes(content.text)
  const reasoning =
    typeof record.reasoning_content === 'string'
      ? record.reasoning_content
      : typeof record.reasoning === 'string'
        ? record.reasoning
        : ''
  if (reasoning) {
    chars += 1 + reasoning.length
    bytes += 1 + utf8Bytes(reasoning)
  }
  if (messageRole(message) === 'assistant') {
    for (const call of extractToolCalls(record)) {
      chars += call.text.length
      bytes += utf8Bytes(call.text)
    }
  }
  return { chars, bytes }
}

/**
 * 计算一次实际请求的上下文组成。
 * @param payload 实际发往 Provider 的请求体（仅在内存读取，不落盘）
 * @param basis 与请求对应的 Nioma 组装输入（preambleParts / turnParts / contextFiles 等）
 */
export function computeContextUsage(
  payload: unknown,
  basis: PromptAssemblyBasis,
  options: ContextUsageOptions = {},
): ContextUsageBreakdown {
  const childRole = options.agentRole === 'child'
  const acc = new Accumulator()

  const systemText = extractSystemText(payload)
  if (systemText) allocateSystem(systemText, basis, acc)

  const topLevelSystem = hasTopLevelSystem(payload)
  let contentChars = systemText.length
  let contentBytes = utf8Bytes(systemText)

  const tools = Array.isArray(asRecord(payload)?.tools) ? (asRecord(payload)!.tools as unknown[]) : []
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
    contentChars += serialized.length
    contentBytes += utf8Bytes(serialized)
    acc.add(
      {
        source: 'tool_schema',
        sourceId: `tool_schema:${name}`,
        label: `工具定义 · ${name}`,
        stablePrefix: true,
        compressible: false,
        mustKeep: true,
      },
      serialized,
    )
  }

  const conversation = rawMessages(payload).filter(
    (message) => topLevelSystem || messageRole(message) !== 'system',
  )
  const pendingCalls = new Map<string, string>()
  const parsed = conversation.map((message) => parseMessage(message, pendingCalls))
  const currentIndex = (() => {
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const item = parsed[i]!
      if (item.role !== 'user') continue
      if (isSummaryMessage(item.text)) continue
      if (item.text.includes(basis.turnParts.userInputBlock)) return i
    }
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const item = parsed[i]!
      if (item.role === 'user' && !isSummaryMessage(item.text)) return i
    }
    return -1
  })()

  for (const message of conversation) {
    const measured = measureMessageText(message)
    contentChars += measured.chars
    contentBytes += measured.bytes
  }
  const messageUsed = new Uint8Array(parsed.reduce((sum, item) => sum + item.text.length, 0))
  let offset = 0
  let unclassified = 0
  for (let index = 0; index < parsed.length; index += 1) {
    const item = parsed[index]!
    if (item.role === 'system') {
      acc.add(
        {
          source: childRole ? 'multi_agent_context' : 'system_prompt',
          sourceId: 'system_prompt:message_array_system',
          label: '消息数组内系统消息',
          stablePrefix: true,
          compressible: false,
          mustKeep: true,
        },
        item.text,
      )
    } else if (index === currentIndex && !isSummaryMessage(item.text)) {
      if (childRole) {
        acc.add(
          {
            source: 'multi_agent_context',
            sourceId: 'multi_agent_context:delegated_task',
            label: '子 Agent 委派任务',
            stablePrefix: false,
            compressible: false,
            mustKeep: true,
          },
          item.text,
        )
      } else {
        const matched = allocateTurnPrompt(item.text, basis, acc, messageUsed, offset)
        const residual = item.text.length - matched
        if (residual > 0) {
          unclassified += residual
          const slices: string[] = []
          for (let i = offset; i < offset + item.text.length; i += 1) {
            if (!messageUsed[i]) slices.push(item.text[i - offset]!)
          }
          acc.add(
            {
              source: 'unknown',
              sourceId: 'unknown:current_user_message',
              label: '当前用户消息未归因部分',
              stablePrefix: false,
              compressible: true,
              mustKeep: false,
            },
            slices.join(''),
          )
        }
      }
    } else if (isToolRole(item.role)) {
      const text = item.text
      const isSkill = item.toolName === 'skill' && /^# 技能[：:]/.test(text)
      const isDelegate = item.toolName === 'delegate_agent' || item.toolName === 'delegate_agents'
      if (isSkill) {
        acc.add(
          {
            source: 'active_skill_body',
            sourceId: 'active_skill_body:result',
            label: '已激活技能正文（skill 工具结果）',
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          text,
        )
      } else if (isDelegate) {
        acc.add(
          {
            source: 'multi_agent_context',
            sourceId: `multi_agent_context:${item.toolName}:result`,
            label: '子 Agent 返回结果',
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          text,
        )
      } else {
        acc.add(
          {
            source: 'tool_calls_results',
            sourceId: `tool_calls_results:result:${item.toolName ?? 'tool'}`,
            label: `工具结果 · ${item.toolName ?? 'tool'}`,
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          text,
        )
      }
    } else if (item.role === 'user') {
      if (isSummaryMessage(item.text)) {
        acc.add(
          {
            source: 'session_summary',
            sourceId: 'session_summary:compaction',
            label: '上下文压缩/分支摘要',
            stablePrefix: false,
            compressible: false,
            mustKeep: true,
          },
          item.text,
        )
      } else if (childRole) {
        acc.add(
          {
            source: 'multi_agent_context',
            sourceId: 'multi_agent_context:history_user',
            label: '子 Agent 历史任务消息',
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          item.text,
        )
      } else {
        acc.add(
          {
            source: 'user_history',
            sourceId: 'user_history:user',
            label: '历史用户消息',
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          item.text,
        )
      }
    } else if (item.role === 'assistant') {
      for (const call of item.calls) {
        acc.add(
          {
            source: 'tool_calls_results',
            sourceId: `tool_calls_results:call:${call.name}`,
            label: `工具调用参数 · ${call.name}`,
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          call.text,
        )
      }
      if (item.text) {
        acc.add(
          {
            source: 'assistant_history',
            sourceId: 'assistant_history:assistant',
            label: '历史助手消息',
            stablePrefix: false,
            compressible: true,
            mustKeep: false,
          },
          item.text,
        )
      }
    } else if (item.role === 'developer') {
      acc.add(
        {
          source: 'dynamic_rules',
          sourceId: 'dynamic_rules:developer',
          label: '开发者指令',
          stablePrefix: true,
          compressible: false,
          mustKeep: true,
        },
        item.text,
      )
    } else {
      unclassified += item.text.length
      acc.add(
        {
          source: 'unknown',
          sourceId: `unknown:message_role:${item.role}`,
          label: `未识别消息角色 · ${item.role}`,
          stablePrefix: false,
          compressible: true,
          mustKeep: false,
        },
        item.text,
      )
    }
    offset += item.text.length
  }

  let serializedChars = 0
  let serializedBytes = 0
  try {
    if (payload !== null && payload !== undefined) {
      const serialized = JSON.stringify(payload)
      serializedChars = serialized.length
      serializedBytes = utf8Bytes(serialized)
    }
  } catch {
    serializedChars = 0
    serializedBytes = 0
  }
  const protocolChars = Math.max(0, serializedChars - contentChars)
  const protocolBytes = Math.max(0, serializedBytes - contentBytes)
  acc.addVirtual(
    {
      source: 'protocol_overhead',
      sourceId: 'protocol_overhead:request_framing',
      label: '请求序列化协议开销',
      stablePrefix: false,
      compressible: false,
      mustKeep: false,
    },
    protocolChars,
    protocolBytes,
  )

  const entries = [...acc.entries.values()]
    .map((entry) => ({ ...entry, estimatedTokens: estimateTokens(entry.characters) }))
    .sort(
      (a, b) =>
        CONTEXT_USAGE_SOURCES.indexOf(a.source) - CONTEXT_USAGE_SOURCES.indexOf(b.source) ||
        b.characters - a.characters ||
        a.sourceId.localeCompare(b.sourceId),
    )
  const totals = {
    characters: entries.reduce((sum, entry) => sum + entry.characters, 0),
    utf8Bytes: entries.reduce((sum, entry) => sum + entry.utf8Bytes, 0),
    estimatedTokens: entries.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
  }
  const stableEntries = entries.filter((entry) => entry.stablePrefix)
  const providerInput = options.providerUsage?.input
  const hasProviderInput = typeof providerInput === 'number' && Number.isFinite(providerInput)
  return {
    schemaVersion: 1,
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    agentRole: childRole ? 'child' : 'main',
    entries,
    totals,
    measurements: {
      characters: 'exact-char-count',
      utf8Bytes: 'exact-char-count',
      estimatedTokens: 'conservative-estimate',
      providerInputTokens: hasProviderInput ? 'provider-actual' : 'unavailable',
      localTokenizer: 'unavailable',
      note:
        '字符/字节来自实际请求体精确拆分；Token 为 ceil(chars/4) 保守估算，不是 Provider tokenizer 的精确值；Provider 实际用量来自 usage，未取得时标记 unavailable。',
    },
    providerUsage: {
      inputTokens: hasProviderInput ? providerInput : null,
      cacheReadTokens:
        typeof options.providerUsage?.cacheRead === 'number' ? options.providerUsage.cacheRead : null,
      cacheWriteTokens:
        typeof options.providerUsage?.cacheWrite === 'number' ? options.providerUsage.cacheWrite : null,
    },
    stablePrefix: {
      characters: stableEntries.reduce((sum, entry) => sum + entry.characters, 0),
      estimatedTokens: stableEntries.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
      entryIds: stableEntries.map((entry) => entry.sourceId),
    },
    duplicates: {
      count: acc.duplicates.length,
      characters: acc.duplicates.reduce((sum, item) => sum + item.characters, 0),
      estimatedTokens: acc.duplicates.reduce((sum, item) => sum + item.estimatedTokens, 0),
      items: acc.duplicates.slice(0, 20),
    },
    unclassifiedCharacters: unclassified,
    notObserved: [
      'Provider 端精确 tokenizer 分词结果（本地不可用）',
      'Provider 缓存写入/前缀命中规则的具体边界（只记录 usage 上报值）',
    ],
    redaction: { contentStored: false },
  }
}

export const __contextUsageInternals = {
  isSummaryMessage,
  preambleSourceOf,
}
