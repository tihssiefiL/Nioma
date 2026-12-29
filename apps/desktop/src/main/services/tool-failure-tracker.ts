/**
 * 未解决工具失败追踪（第二十轮 P0；第二十二轮 P0 修复）。
 *
 * 第十九轮按工具名追踪：同名工具后续成功即清除失败记录。第二十轮改为按
 * 「工具名 + 调用目标」键控，但目标字符串被 slice(0,120) 后直接参与身份判定，
 * 且同文件的 edit/write 只按路径区分，导致：
 * - 路径前 120 字符相同的两个文件互相清除失败证据；
 * - 同文件不同编辑意图（oldText/newText）或不同写入内容被后续成功误清除。
 *
 * 第二十二轮修复原则：
 * - 记录身份与展示摘要分离：身份基于完整路径 / 完整规范化命令 / 工作目录 /
 *   编辑或写入意图的 sha256 摘要，展示文本才做有界截断；
 * - 恢复判定复用 completion-outcome 的恢复证据语义（同工具、同目标、同 cwd、
 *   同编辑意图、写入内容精确匹配、不可恢复错误不清除）；
 * - 无法判断恢复（无结构化证据、非同类工具）时保守保留；
 * - 有界内存：最多 8 条失败、每条最多 32 个后续观察步骤、长度上限截断。
 */

import { createHash } from 'node:crypto'
import { hasRecoveryEvidence, normalizeCommandText, type OutcomeStepLike } from './completion-outcome'

export interface TrackedToolFailure {
  toolName: string
  target?: string
  message: string
}

interface StoredFailure {
  failure: TrackedToolFailure
  failedStep: OutcomeStepLike
  later: OutcomeStepLike[]
}

interface FailureIdentity {
  key: string
  display?: string
}

const MAX_DISPLAY_CHARS = 120
const MAX_MESSAGE_CHARS = 500
const MAX_LATER_STEPS = 32
const MAX_EVIDENCE_STRING = 16_000

const PATH_KEYS = ['path', 'filePath', 'file_path', 'file', 'filename'] as const
const COMMAND_KEYS = ['command', 'cmd', 'script'] as const
const GENERIC_KEYS = ['url', 'sessionId', 'id'] as const
const QUERY_KEYS = ['query'] as const
const EVIDENCE_TOOLS = new Set(['read', 'edit', 'write', 'bash', 'shell_run', '自动验收'])

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function recordOf(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input as Record<string, unknown>
}

function firstString(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): { key: string; value: string } | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return { key, value: value.trim() }
    }
  }
  return undefined
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/')
}

/** 展示用路径：有界，超长时保留头尾以便区分仅在尾部不同的路径（身份判定不使用它）。 */
function clipPath(value: string): string {
  const normalized = normalizePath(value).replace(/\s+/g, ' ')
  if (normalized.length <= MAX_DISPLAY_CHARS) return normalized
  return `${normalized.slice(0, 64)}…${normalized.slice(-40)}`
}

/** 展示用命令：有界，超长时只保留前缀（避免在上下文提醒里泄露完整命令/参数）。 */
function clipCommand(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (normalized.length <= MAX_DISPLAY_CHARS) return normalized
  return `${normalized.slice(0, 96)}…`
}

function clipGeneric(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (normalized.length <= MAX_DISPLAY_CHARS) return normalized
  return `${normalized.slice(0, 64)}…${normalized.slice(-40)}`
}

function clipMessage(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim() || '工具返回错误'
  if (normalized.length <= MAX_MESSAGE_CHARS) return normalized
  return `${normalized.slice(0, MAX_MESSAGE_CHARS - 1)}…`
}

function cwdOf(record: Record<string, unknown> | null): string {
  const raw = record?.cwd
  return typeof raw === 'string' && raw.trim() ? normalizePath(raw) : ''
}

function cwdDisplay(cwd: string): string {
  return cwd ? `；cwd=${clipPath(cwd)}` : ''
}

function editIntentOf(input: unknown): string {
  const record = recordOf(input)
  const edits = record?.edits
  if (!Array.isArray(edits) || edits.length === 0) return 'none'
  const pairs: Array<{ oldText: string; newText: string }> = []
  for (const edit of edits) {
    const item = recordOf(edit)
    if (!item) return 'invalid'
    const oldText = item.oldText
    const newText = item.newText
    if (typeof oldText !== 'string' || typeof newText !== 'string') return 'invalid'
    pairs.push({ oldText, newText })
  }
  return sha256(JSON.stringify(pairs))
}

function hasStructuredEditIntent(input: unknown): boolean {
  const record = recordOf(input)
  const edits = record?.edits
  if (!Array.isArray(edits) || edits.length === 0) return false
  for (const edit of edits) {
    const item = recordOf(edit)
    if (!item || typeof item.oldText !== 'string' || typeof item.newText !== 'string') return false
  }
  return true
}

function writeContentOf(input: unknown): string | undefined {
  const record = recordOf(input)
  return typeof record?.content === 'string' ? record.content : undefined
}

function writeIntentOf(input: unknown): string {
  const content = writeContentOf(input)
  if (content === undefined) return 'none'
  return sha256(content)
}

/** 提取展示用目标（有界，不含文件正文 / 编辑文本 / 写内容）。 */
export function toolFailureTarget(input: unknown): string | undefined {
  const record = recordOf(input)
  const pathEntry = firstString(record, PATH_KEYS)
  if (pathEntry) {
    return `${pathEntry.key}=${clipPath(pathEntry.value)}${cwdDisplay(cwdOf(record))}`
  }
  const generic = firstString(record, [...GENERIC_KEYS, ...QUERY_KEYS])
  if (generic) return `${generic.key}=${clipGeneric(generic.value)}`
  const cmdEntry = firstString(record, COMMAND_KEYS)
  if (cmdEntry) {
    const normalized = normalizeCommandText(cmdEntry.value) || cmdEntry.value
    return `${cmdEntry.key}=${clipCommand(normalized)}${cwdDisplay(cwdOf(record))}`
  }
  return undefined
}

/**
 * 内部身份：完整路径/命令/工作目录/编辑或写入意图摘要，不做截断。
 * 身份 key 本身是 sha256，避免在内存中重复保存超长路径或正文。
 */
function failureIdentity(toolName: string, input: unknown): FailureIdentity {
  const record = recordOf(input)
  const pathEntry = firstString(record, PATH_KEYS)
  if (pathEntry) {
    const fullPath = normalizePath(pathEntry.value)
    const cwd = cwdOf(record)
    let detail = `path\u0000${fullPath}\u0000cwd=${cwd}`
    if (toolName === 'edit') detail += `\u0000edit=${editIntentOf(input)}`
    if (toolName === 'write') detail += `\u0000write=${writeIntentOf(input)}`
    return {
      key: sha256(`${toolName}\u0000${detail}`),
      display: `${pathEntry.key}=${clipPath(fullPath)}${cwdDisplay(cwd)}`,
    }
  }
  const generic = firstString(record, [...GENERIC_KEYS, ...QUERY_KEYS])
  if (generic) {
    const cwd = cwdOf(record)
    return {
      key: sha256(`${toolName}\u0000${generic.key}=${generic.value}\u0000cwd=${cwd}`),
      display: `${generic.key}=${clipGeneric(generic.value)}${cwdDisplay(cwd)}`,
    }
  }
  const cmdEntry = firstString(record, COMMAND_KEYS)
  if (cmdEntry) {
    const normalized = normalizeCommandText(cmdEntry.value) || cmdEntry.value
    const cwd = cwdOf(record)
    return {
      key: sha256(`${toolName}\u0000command=${normalized}\u0000cwd=${cwd}`),
      display: `${cmdEntry.key}=${clipCommand(normalized)}${cwdDisplay(cwd)}`,
    }
  }
  return { key: sha256(`${toolName}\u0000`) }
}

export function toolFailureKey(toolName: string, target: string | undefined): string {
  return `${toolName}\u0000${target ?? ''}`
}

function boundedEvidenceString(value: string): string {
  if (value.length <= MAX_EVIDENCE_STRING) return value
  return `\u0000oversized:${sha256(value)}`
}

/** 仅保留恢复判定需要的字段，并限制字段长度，避免把整段正文长期留在内存。 */
function evidenceInput(toolName: string, input: unknown): unknown {
  if (!EVIDENCE_TOOLS.has(toolName)) return {}
  const record = recordOf(input)
  if (!record) return {}
  const out: Record<string, unknown> = {}
  for (const key of ['path', 'file_path', 'cwd', 'command', 'cmd', 'script']) {
    const value = record[key]
    if (typeof value === 'string') out[key] = boundedEvidenceString(value)
  }
  if (typeof record.content === 'string') {
    out.content = boundedEvidenceString(record.content)
  }
  if (Array.isArray(record.edits)) {
    out.edits = record.edits.map((entry) => {
      const item = recordOf(entry)
      if (!item) return entry
      const pair: Record<string, unknown> = {}
      if (typeof item.oldText === 'string') pair.oldText = boundedEvidenceString(item.oldText)
      if (typeof item.newText === 'string') pair.newText = boundedEvidenceString(item.newText)
      return pair
    })
  }
  return out
}

function evidenceStep(toolName: string, status: 'error' | 'ok', input: unknown, output: string): OutcomeStepLike {
  return { name: toolName, status, input: evidenceInput(toolName, input), output: clipMessage(output) }
}

function samePathInput(a: unknown, b: unknown): boolean {
  const left = firstString(recordOf(a), PATH_KEYS)
  const right = firstString(recordOf(b), PATH_KEYS)
  if (!left || !right) return false
  return normalizePath(left.value) === normalizePath(right.value) && cwdOf(recordOf(a)) === cwdOf(recordOf(b))
}

export class ToolFailureTracker {
  private readonly failures = new Map<string, StoredFailure>()

  constructor(private readonly maxEntries = 8) {}

  record(failure: TrackedToolFailure): void {
    const key = toolFailureKey(failure.toolName, failure.target)
    const existing = this.failures.get(key)
    this.failures.delete(key)
    this.failures.set(key, {
      failure,
      failedStep:
        existing?.failedStep ?? { name: failure.toolName, status: 'error', output: failure.message },
      later: [],
    })
    while (this.failures.size > Math.max(1, this.maxEntries)) {
      const oldest = this.failures.keys().next().value
      if (oldest === undefined) break
      this.failures.delete(oldest)
    }
  }

  /** 记录一次工具结果：错误写入失败证据，成功只清除「有恢复证据」的同目标失败。 */
  apply(result: { toolName: string; input: unknown; isError: boolean; message: string }): void {
    const identity = failureIdentity(result.toolName, result.input)
    const message = clipMessage(result.message || '工具返回错误')
    if (result.isError) {
      const failure: TrackedToolFailure = {
        toolName: result.toolName,
        ...(identity.display ? { target: identity.display } : {}),
        message,
      }
      this.failures.delete(identity.key)
      this.failures.set(identity.key, {
        failure,
        failedStep: evidenceStep(result.toolName, 'error', result.input, message),
        later: [],
      })
      while (this.failures.size > Math.max(1, this.maxEntries)) {
        const oldest = this.failures.keys().next().value
        if (oldest === undefined) break
        this.failures.delete(oldest)
      }
      return
    }

    const successStep = evidenceStep(result.toolName, 'ok', result.input, result.message)
    for (const [key, stored] of [...this.failures]) {
      if (EVIDENCE_TOOLS.has(result.toolName)) {
        stored.later.push(successStep)
        if (stored.later.length > MAX_LATER_STEPS) stored.later.shift()
      }
      if (this.isRecovered(stored, result)) {
        this.failures.delete(key)
      }
    }
  }

  private isRecovered(
    stored: StoredFailure,
    result: { toolName: string; input: unknown; isError: boolean; message: string },
  ): boolean {
    if (result.toolName !== stored.failure.toolName) return false
    // 无目标工具（taskList 等）：同工具后续成功视为该次调用恢复（保持原有有界语义）。
    if (!stored.failure.target) return true
    // 参数本身缺少结构化编辑意图的旧记录：仅在同路径成功时兼容清除。
    if (
      result.toolName === 'edit' &&
      !hasStructuredEditIntent(stored.failedStep.input) &&
      samePathInput(stored.failedStep.input, result.input)
    ) {
      return true
    }
    return hasRecoveryEvidence(stored.failedStep, stored.later, undefined, '.')
  }

  entries(): TrackedToolFailure[] {
    return [...this.failures.values()].map((item) => item.failure)
  }

  clear(): void {
    this.failures.clear()
  }

  get size(): number {
    return this.failures.size
  }
}
