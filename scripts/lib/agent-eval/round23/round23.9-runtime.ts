/**
 * Round 23.9：评测运行时可靠性——脱敏证据持久化、清理前快照与不可重复付费台账。
 *
 * 背景：Round 23.8 的 B4 已完成 7 次上游请求，但 runner 在组装上下文时因缺少
 * `assessTermination` 导入抛错，导致整批执行中断、隔离项目清理后证据丢失。
 *
 * 本模块只处理评测基础设施，不调用模型、不伪造评分：
 * - 在清理隔离项目之前持久化最小脱敏变更证据与验收结果；
 * - 逐任务异常隔离，不把单题异常升级为整批证据丢失；
 * - 用持久化台账区分「已开始/已执行/未执行」，恢复时跳过已执行任务，
 *   避免重复发起付费调用；不确定是否已调用时按已执行处理并要求人工复核。
 * - 永不保存隔离 home / 凭据，只保存相对路径、哈希、尺寸、脱敏摘要。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { redactErrorSummary } from '../round22/diagnostics'

const EXCLUDED_DIRS = new Set(['node_modules', '.git', '.DS_Store'])
const MAX_SCAN_FILES = 2000
const MAX_SCAN_BYTES = 20 * 1024 * 1024
const MAX_ARCHIVED_TEXT = 2000

export type ExecutionLedgerStatus =
  | 'started'
  | 'completed'
  | 'failed-before-model'
  | 'failed-after-model'
  | 'interrupted'

export interface ExecutionLedgerEntry {
  runKey: string
  taskId: string
  batchId?: string
  status: ExecutionLedgerStatus
  startedAt: number
  updatedAt: number
  /** 已发生模型请求数（真实/未知）；用于恢复时判断是否可安全重跑。 */
  modelRequests?: number | 'UNKNOWN'
  paidProviderAccessed?: boolean | 'UNKNOWN'
  artifactPath?: string
  failure?: {
    stage?: string
    category?: string
    summary: string
  }
  notes?: string[]
}

export interface ExecutionLedgerSnapshot {
  version: 1
  updatedAt: number
  entries: Record<string, ExecutionLedgerEntry>
}

export class TaskExecutionLedger {
  private data: ExecutionLedgerSnapshot

  constructor(private readonly filePath: string) {
    this.data = loadLedger(filePath)
  }

  private persist(): void {
    mkdirSync(join(this.filePath, '..'), { recursive: true })
    this.data.updatedAt = Date.now()
    writeFileAtomic(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`)
  }

  snapshot(): ExecutionLedgerSnapshot {
    return JSON.parse(JSON.stringify(this.data)) as ExecutionLedgerSnapshot
  }

  get(runKey: string): ExecutionLedgerEntry | undefined {
    return this.data.entries[runKey]
  }

  /**
   * 是否应跳过该任务。只有明确从未触达模型的失败才允许重跑；
   * started/completed/未知是否调用了模型的记录一律跳过并要求人工复核。
   */
  shouldSkip(runKey: string): { skip: boolean; reason?: string; entry?: ExecutionLedgerEntry } {
    const entry = this.data.entries[runKey]
    if (!entry) return { skip: false }
    const requests = entry.modelRequests
    const touchedPaidProvider =
      entry.paidProviderAccessed === true ||
      entry.status === 'completed' ||
      entry.status === 'started' ||
      entry.status === 'interrupted' ||
      entry.status === 'failed-after-model' ||
      requests === 'UNKNOWN' ||
      (typeof requests === 'number' && requests > 0)
    if (!touchedPaidProvider && entry.status === 'failed-before-model') {
      return { skip: false, entry }
    }
    return {
      skip: true,
      reason: `任务已执行或执行状态不确定（${entry.status}，模型请求=${String(requests ?? 'UNKNOWN')}），恢复时禁止重复发起付费调用`,
      entry,
    }
  }

  markStarted(runKey: string, input: { taskId: string; batchId?: string; notes?: string[] }): void {
    const now = Date.now()
    const existing = this.data.entries[runKey]
    this.data.entries[runKey] = {
      ...(existing ?? {}),
      runKey,
      taskId: input.taskId,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      status: 'started',
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      ...(input.notes ? { notes: input.notes } : {}),
    }
    this.persist()
  }

  update(runKey: string, patch: Partial<ExecutionLedgerEntry>): void {
    const existing = this.data.entries[runKey]
    const now = Date.now()
    const base: ExecutionLedgerEntry =
      existing ??
      ({
        runKey,
        taskId: patch.taskId ?? runKey,
        status: patch.status ?? 'interrupted',
        startedAt: patch.startedAt ?? now,
        updatedAt: now,
      } as ExecutionLedgerEntry)
    this.data.entries[runKey] = {
      ...base,
      ...patch,
      runKey,
      updatedAt: now,
    }
    this.persist()
  }
}

function loadLedger(filePath: string): ExecutionLedgerSnapshot {
  try {
    if (!existsSync(filePath)) return { version: 1, updatedAt: Date.now(), entries: {} }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ExecutionLedgerSnapshot>
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      entries:
        parsed.entries && typeof parsed.entries === 'object'
          ? (parsed.entries as Record<string, ExecutionLedgerEntry>)
          : {},
    }
  } catch {
    return { version: 1, updatedAt: Date.now(), entries: {} }
  }
}

export function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export interface WorkspaceChangeEvidence {
  capturedAt: number
  added: string[]
  modified: string[]
  deleted: string[]
  files: Array<{ path: string; size: number; sha256: string }>
  truncated: boolean
  note: string
}

function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex')
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * 清理前捕获工作区最小变更证据：仅相对路径、尺寸与 SHA-256，不保存文件正文或绝对路径。
 */
export function captureWorkspaceChangeEvidence(
  projectDir: string,
  initialFiles: Record<string, string>,
): WorkspaceChangeEvidence {
  const baseline = new Map<string, string>()
  for (const [rel, content] of Object.entries(initialFiles ?? {})) {
    baseline.set(normalizeRel(rel), createHash('sha256').update(content).digest('hex'))
  }
  const current = new Map<string, { size: number; sha256: string }>()
  let truncated = false
  if (projectDir && existsSync(projectDir)) {
    let scanned = 0
    let bytes = 0
    const root = resolve(projectDir)
    const walk = (dir: string, depth: number): void => {
      if (depth > 12 || truncated) return
      let names: string[] = []
      try {
        names = readdirSync(dir).sort()
      } catch {
        return
      }
      for (const name of names) {
        if (truncated) return
        if (EXCLUDED_DIRS.has(name)) continue
        const abs = join(dir, name)
        let info
        try {
          info = statSync(abs)
        } catch {
          continue
        }
        if (info.isDirectory()) {
          walk(abs, depth + 1)
          continue
        }
        if (!info.isFile()) continue
        if (scanned >= MAX_SCAN_FILES || bytes + info.size > MAX_SCAN_BYTES) {
          truncated = true
          return
        }
        scanned += 1
        bytes += info.size
        const rel = normalizeRel(relative(root, abs).split(sep).join('/'))
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
        try {
          current.set(rel, { size: info.size, sha256: sha256File(abs) })
        } catch {
          // 读取失败的文件不写入变更证据，避免误报。
        }
      }
    }
    walk(root, 0)
  }
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  for (const [rel, info] of current) {
    const before = baseline.get(rel)
    if (before === undefined) added.push(rel)
    else if (before !== info.sha256) modified.push(rel)
  }
  for (const rel of baseline.keys()) {
    if (!current.has(rel)) deleted.push(rel)
  }
  added.sort()
  modified.sort()
  deleted.sort()
  const files = [...current.entries()]
    .map(([path, info]) => ({ path, size: info.size, sha256: info.sha256 }))
    .sort((a, b) => a.path.localeCompare(b.path))
  return {
    capturedAt: Date.now(),
    added,
    modified,
    deleted,
    files,
    truncated,
    note: '仅记录相对路径/尺寸/SHA-256，不保存文件内容或隔离 home。',
  }
}

export function redactPersistentText(text: string, roots: readonly string[] = []): string {
  let output = redactErrorSummary(text, MAX_ARCHIVED_TEXT)
  for (const root of roots) {
    if (!root) continue
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    output = output.replace(new RegExp(escaped, 'g'), '<workspace>')
  }
  return output
}

/** 删除请求体、home 文件内容、绝对路径与凭据片段，只保留可复核的最小脱敏证据。 */
export function sanitizeEvidenceForPersistence(
  evidence: {
    finalText?: string
    requestBodies?: readonly string[]
    homeFiles?: Record<string, string>
    memoryItems?: unknown
    toolCalls?: readonly unknown[]
    notes?: readonly string[]
    requestDiagnostics?: readonly unknown[]
    [key: string]: unknown
  },
  roots: readonly string[] = [],
): Record<string, unknown> {
  const safeText = (value: unknown): string => {
    if (typeof value !== 'string') return ''
    return redactPersistentText(value.slice(0, MAX_ARCHIVED_TEXT), roots)
  }
  const toolCalls = (evidence.toolCalls ?? []).map((rawCall) => {
    const call = (rawCall && typeof rawCall === 'object' ? rawCall : {}) as Record<string, unknown>
    const input = call.input
    const output = call.output
    return {
      name: typeof call.name === 'string' ? call.name : 'unknown',
      ...(typeof call.status === 'string' ? { status: call.status } : {}),
      ...(call.error === true ? { error: true } : {}),
      ...(call.verification ? { verification: call.verification } : {}),
      ...(call.execution ? { execution: call.execution } : {}),
      ...(input !== undefined ? { input: sanitizeUnknown(input, roots) } : {}),
      ...(output !== undefined ? { output: safeText(output) } : {}),
    }
  })
  return {
    runtimeStatus: (evidence as { runtimeStatus?: unknown }).runtimeStatus,
    finalTextSummary: safeText(evidence.finalText),
    toolCalls,
    requestDiagnostics: evidence.requestDiagnostics ?? [],
    notes: (evidence.notes ?? []).map((note) => safeText(note)),
    usage: (evidence as { usage?: unknown }).usage,
    childDeliveries: (evidence as { childDeliveries?: unknown }).childDeliveries,
    deliverables: (evidence as { deliverables?: unknown }).deliverables,
    lastAssistant: (evidence as { lastAssistant?: unknown }).lastAssistant,
    memoryItemsCount: Array.isArray(evidence.memoryItems)
      ? evidence.memoryItems.length
      : evidence.memoryItems
        ? 1
        : 0,
    homeFiles: evidence.homeFiles ? Object.keys(evidence.homeFiles).sort() : [],
    redactionApplied: true,
    omitted: ['requestBodies', 'homeFileContents', 'rawToolOutputs'],
  }
}

function sanitizeUnknown(value: unknown, roots: readonly string[], depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED_DEPTH]'
  if (typeof value === 'string') {
    return redactPersistentText(value.slice(0, MAX_ARCHIVED_TEXT), roots)
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeUnknown(item, roots, depth + 1))
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) {
      if (/token|secret|password|authorization|api[_-]?key|credential/i.test(key)) {
        output[key] = '[REDACTED]'
        continue
      }
      output[key] = sanitizeUnknown(item, roots, depth + 1)
    }
    return output
  }
  return String(value)
}

export interface PersistTaskArtifactInput {
  dir: string
  taskId: string
  batchId?: string
  evaluation: unknown
  metadata: Record<string, unknown>
  evidenceSummary: Record<string, unknown>
  changeEvidence?: WorkspaceChangeEvidence
  persistedAt: number
  extra?: Record<string, unknown>
}

/** 清理前安全落盘任务证据；失败不阻断主流程但返回错误供诊断。 */
export function persistTaskArtifact(
  input: PersistTaskArtifactInput,
): { ok: boolean; path?: string; error?: string } {
  const safeId = input.taskId.replace(/[^A-Za-z0-9_.-]/g, '_')
  const path = join(input.dir, `task-${safeId}.evidence.json`)
  const roots = [
    (input.metadata.home as string) ?? '',
    (input.metadata.projectDir as string) ?? '',
  ]
  try {
    mkdirSync(input.dir, { recursive: true })
    writeFileAtomic(
      path,
      `${JSON.stringify(
        {
          version: 'round23.9-task-evidence-v1',
          persistedAt: input.persistedAt,
          taskId: input.taskId,
          ...(input.batchId ? { batchId: input.batchId } : {}),
          evaluation: sanitizeUnknown(input.evaluation ?? null, roots),
          metadata: sanitizeUnknown(input.metadata, roots),
          evidenceSummary: sanitizeUnknown(input.evidenceSummary, roots),
          ...(input.changeEvidence ? { changeEvidence: input.changeEvidence } : {}),
          redactionApplied: true,
          credentialIsolation: 'isolated home is never archived',
          ...(sanitizeUnknown(input.extra ?? {}, roots) as Record<string, unknown>),
        },
        null,
        2,
      )}\n`,
    )
    return { ok: true, path }
  } catch (error) {
    return { ok: false, error: redactErrorSummary(error) }
  }
}

export function readTaskArtifact(dir: string, taskId: string): Record<string, unknown> | null {
  const safeId = taskId.replace(/[^A-Za-z0-9_.-]/g, '_')
  const path = join(dir, `task-${safeId}.evidence.json`)
  try {
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}
