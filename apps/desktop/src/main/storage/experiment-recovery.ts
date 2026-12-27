import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BackupError, createEncryptedArchive, readEncryptedArchive } from './prototype/backup.ts'
import type { FileKeyProvider } from './prototype/key-provider.ts'
import { KeyError } from './prototype/key-provider.ts'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { fsyncDirectory } from './prototype/durable-fs.ts'
import { createInitialStorageState, readStorageState } from './prototype/storage-state.ts'
import {
  createEncryptedExperimentStorage,
  type EncryptedExperimentStorageBundle,
} from './encrypted-experiment.ts'
import type { ProtectedFileStorage } from './protected-file-storage.ts'
import { EncryptedPiTranscriptStore } from './pi-session-encryption.ts'
import {
  RESTORE_JOURNAL_FORMAT,
  RESTORE_JOURNAL_VERSION,
  cleanupOrphanStagingDirs,
  hasIncompleteRestore,
  listStagingDirs,
  readRestoreJournal,
  restoreJournalPath,
  restoreLockPath,
  stagingDirFor,
  writeRestoreJournal,
  type RestoreJournalRecord,
  type RestoreJournalStatus,
} from './experiment-restore-journal.ts'

/**
 * 加密实验目录的跨安装备份/恢复（第二十三轮）。
 *
 * - 归档复用 `prototype/backup` 的口令加密归档（scrypt + AES-256-GCM + 清单摘要），
 *   不引入新的密码算法；
 * - 版本化备份 manifest 位于归档内部并受归档完整性保护，包含数据分类、必需文件
 *   清单（大小 + SHA-256）、会话清单、附件引用关系、数据依赖与排除的临时数据；
 * - 导出严格校验源数据完整性（悬空附件引用 / 损坏附件 / 损坏事件日志一律拒绝），
 *   并在导出后重新打开归档验证；
 * - 恢复先在同文件系统独立 staging 目录完成初始化、写入与全量回读校验，再原子
 *   rename 提交；事务日志记录阶段，未完成恢复不会被当作健康安装；
 * - 不打包 keys/、state/（运行状态）、runtime-event-spool、remote-uploads 等临时/
 *   环境数据，也不打包任何凭据（API Key / OAuth / Remote 配对 / 设备身份）。
 */

export const EXPERIMENT_RECOVERY_FORMAT = 'nioma-experiment-recovery'
export const EXPERIMENT_RECOVERY_VERSION = 2
export const EXPERIMENT_RECOVERY_SCHEMA_VERSION = 1
export const RECOVERY_DEFAULT_MAX_FILES = 200_000
export const RECOVERY_DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
export const RECOVERY_DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const SAFE_ATTACHMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

const STORE_AREAS = [
  'references',
  'library',
  'ui',
  'git-drafts',
  'skills',
  'logs-terminal',
  'audit',
] as const
type StoreArea = (typeof STORE_AREAS)[number]

const CONTROL_FILES = new Set(['manifest.json', 'format.json'])

/** 数据分类策略（写入 manifest，恢复时用于校验清单完整性与排除项）。 */
export const RECOVERY_DATA_CATEGORIES = {
  /** A：必须完整恢复的权威业务数据。 */
  authoritative: [
    'project-meta',
    'memory',
    'session-tasks',
    'session-analysis',
    'shell-history',
    'session-events',
    'session-thinking',
    'todos',
    'schedules',
    'attachments-meta',
    'attachments-blob',
    'references',
    'library',
    'ui-prefs',
    'git-drafts',
    'user-skills',
    'terminal-logs',
    'audit-logs',
    'pi-transcripts',
    'change-backups',
  ],
  /** B：可从权威数据重新生成的派生数据（不进入归档）。 */
  derived: ['search-index', 'attachment-preview-cache', 'session-derived-stats'],
  /** C：不应跨安装恢复的临时运行数据（明确排除）。 */
  temporaryExcluded: [
    'keys-directory',
    'storage-state',
    'restore-journal',
    'restore-lock',
    'runtime-event-spool',
    'remote-uploads-incomplete',
    'temporary-files',
    'locks-pid-boot-id',
  ],
  /** D：依赖机器环境 / 用户重新授权的数据（不隐式打包）。 */
  environmentDependent: [
    'workspace-references-require-regrant',
    'credentials-api-key-oauth-remote-pairing-device-identity',
    'system-keyring-master-key',
  ],
} as const

export interface RecoveryManifestFileEntry {
  path: string
  bytes: number
  sha256: string
}

export interface RecoveryManifestAttachment {
  sessionId: string
  attachmentId: string
  bytes: number
  sha256: string
  metadataSize: number
  kind: string
  source: string
}

export interface RecoveryManifestPiTranscript {
  sessionId: string
  entries: number
  chain: string
  bytes: number
}

export interface RecoveryManifestChangeBackup {
  path: string
  bytes: number
  sha256: string
}

export interface RecoveryManifest {
  format: typeof EXPERIMENT_RECOVERY_FORMAT
  version: number
  storageSchemaVersion: number
  createdAt: number
  sourceInstanceId: string
  dataCategories: {
    authoritative: string[]
    derived: string[]
    temporaryExcluded: string[]
    environmentDependent: string[]
  }
  requiredFiles: RecoveryManifestFileEntry[]
  fileCount: number
  totalBytes: number
  sessions: string[]
  attachments: RecoveryManifestAttachment[]
  piTranscripts: RecoveryManifestPiTranscript[]
  changeBackups: RecoveryManifestChangeBackup[]
  dependencies: Array<{ kind: string; from?: string; to?: string; note: string }>
}

export interface ExperimentRecoveryExportOptions {
  rootDir: string
  provider: FileKeyProvider
  outputFile: string
  passphrase: string
  now?: () => number
  limits?: { maxFiles?: number; maxTotalBytes?: number; maxFileBytes?: number }
}

export interface ExperimentRecoveryExportResult {
  bytes: number
  fileCount: number
  sessions: string[]
  formatVersion: number
  manifest: RecoveryManifest
}

export type RestoreHookStep =
  | 'lock-acquired'
  | 'staging-created'
  | 'initialized'
  | 'meta-written'
  | 'sessions-written'
  | 'attachments-written'
  | 'stores-written'
  | 'pi-transcripts-written'
  | 'change-backups-written'
  | 'verifying'
  | 'verified'
  | 'before-commit'
  | 'committed'
  | 'after-commit-before-cleanup'

export interface ExperimentRecoveryRestoreOptions {
  archiveFile: string
  passphrase: string
  rootDir: string
  provider: FileKeyProvider
  now?: () => number
  /** 仅供故障注入测试使用；正常调用不传。回调抛错/退出即模拟中断。 */
  hooks?: { onStep?: (step: RestoreHookStep) => void }
}

export interface RecoveryVerifiedCounts {
  requiredFiles: number
  sessions: number
  tasks: number
  analysis: number
  shellHistory: number
  events: number
  thinkingSessions: number
  attachmentsMetadata: number
  attachmentsBlobs: number
  storeFiles: number
  piTranscripts: number
  changeBackups: number
  projects: number
  memory: boolean
  todos: boolean
  schedules: boolean
}

export interface ExperimentRecoveryRestoreResult {
  restoredFiles: number
  sessions: string[]
  rootDir: string
  formatVersion: number
  verified: RecoveryVerifiedCounts
}

export interface ExperimentRestoreInspection {
  target: 'absent' | 'empty' | 'healthy' | 'committed-pending-cleanup' | 'incomplete' | 'corrupt-journal' | 'occupied'
  journal?: { status: RestoreJournalStatus; step?: string; restoreId: string }
  stagingDirs: string[]
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8')
}

function mapKeyError(error: unknown, action: string): never {
  if (error instanceof BackupError) throw error
  if (error instanceof KeyError) {
    throw new BackupError('KEY_UNAVAILABLE', `${action}：${error.code}`)
  }
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
    throw new BackupError('RESTORE_IO_FAILED', `${action}失败：IO 错误（${code}）`)
  }
  throw new BackupError(
    'INTEGRITY_FAILED',
    `${action}失败：${error instanceof Error ? error.message : String(error)}`,
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeRelativePath(path: string, label: string): string {
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    /^[A-Za-z]:/.test(path) ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new BackupError('PATH_INVALID', `${label}包含非法路径`)
  }
  return path
}

function validateStoreRel(rel: string): string {
  if (
    !rel ||
    rel.startsWith('/') ||
    rel.includes('\\') ||
    rel.includes('\0') ||
    /^[A-Za-z]:/.test(rel) ||
    rel.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new BackupError('PATH_INVALID', '业务存储路径非法')
  }
  return rel
}

function storeOf(bundle: EncryptedExperimentStorageBundle): Record<StoreArea, ProtectedFileStorage> {
  return {
    references: bundle.referenceStorage,
    library: bundle.libraryStorage,
    ui: bundle.uiPrefsStorage,
    'git-drafts': bundle.gitDraftsStorage,
    skills: bundle.skillStorage,
    'logs-terminal': bundle.terminalLogStorage,
    audit: bundle.auditLogStorage,
  }
}

function isDocPath(area: StoreArea, rel: string): boolean {
  switch (area) {
    case 'library':
      return !rel.startsWith('assets/')
    case 'skills':
      if (rel === 'skills-index.json' || rel === 'skill-usage.jsonl') return true
      return rel.startsWith('users/') && rel.endsWith('/SKILL.md')
    default:
      return true
  }
}

/* ------------------------------------------------------------------ */
/* 附件元数据与正文严格校验                                             */
/* ------------------------------------------------------------------ */

interface ValidatedAttachmentItem {
  id: string
  size: number
  kind: string
  source: string
}

interface ValidatedAttachmentMeta {
  items: ValidatedAttachmentItem[]
  raw: Record<string, unknown>
}

/**
 * 严格校验附件元数据结构：非法 ID、结构异常或缺失 items 一律显式失败，
 * 不静默跳过。附件是内容拷贝（真实附件），不是外部路径引用；references 区域
 * 才是仅保存路径的外部引用语义。
 */
function validateAttachmentMeta(sessionId: string, value: unknown): ValidatedAttachmentMeta {
  if (!isPlainObject(value)) {
    throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件索引结构异常`)
  }
  if (value.version !== 1) {
    throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件索引版本不支持`)
  }
  const itemsRaw = value.items
  if (!Array.isArray(itemsRaw)) {
    throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件索引缺少条目列表`)
  }
  const items: ValidatedAttachmentItem[] = []
  const seen = new Set<string>()
  for (const item of itemsRaw) {
    if (!isPlainObject(item)) {
      throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件条目结构异常`)
    }
    if (typeof item.id !== 'string' || !SAFE_ATTACHMENT_ID.test(item.id)) {
      throw new BackupError('ATTACHMENT_ID_INVALID', `会话 ${sessionId} 的附件 ID 非法`)
    }
    if (seen.has(item.id)) {
      throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件条目重复`)
    }
    seen.add(item.id)
    if (
      typeof item.size !== 'number' ||
      !Number.isInteger(item.size) ||
      item.size < 0 ||
      typeof item.kind !== 'string' ||
      typeof item.source !== 'string'
    ) {
      throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件条目字段无效`)
    }
    if (item.kind !== 'file' && item.kind !== 'image') {
      throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件类型无效`)
    }
    if (item.source !== 'upload' && item.source !== 'paste') {
      throw new BackupError('ATTACHMENT_META_INVALID', `会话 ${sessionId} 的附件来源无效`)
    }
    items.push({ id: item.id, size: item.size, kind: item.kind, source: item.source })
  }
  return { items, raw: value }
}

function readAttachmentMetaStrict(
  bundle: EncryptedExperimentStorageBundle,
  sessionId: string,
): ValidatedAttachmentMeta | null {
  const metaResult = bundle.attachmentsPersistence.readMetadata(sessionId)
  if (metaResult.kind === 'missing') return null
  if (metaResult.kind === 'error') {
    throw new BackupError(
      'INTEGRITY_FAILED',
      `附件索引不可读（会话 ${sessionId}）：${metaResult.error.code}`,
    )
  }
  return validateAttachmentMeta(sessionId, metaResult.value)
}

/* ------------------------------------------------------------------ */
/* 导出                                                                 */
/* ------------------------------------------------------------------ */

interface CollectedSnapshot {
  files: Record<string, Buffer>
  sessions: string[]
  attachments: RecoveryManifestAttachment[]
  piTranscripts: RecoveryManifestPiTranscript[]
  changeBackups: RecoveryManifestChangeBackup[]
  consistency: {
    metaText: string
    attachmentMeta: Map<string, string>
    events: Map<string, string>
  }
}

function collectPiTranscripts(
  rootDir: string,
  provider: FileKeyProvider,
  now: () => number,
  sessions: string[],
  files: Record<string, Buffer>,
): RecoveryManifestPiTranscript[] {
  const store = new EncryptedPiTranscriptStore({ rootDir, provider, now })
  const ids = new Set(sessions)
  const transcriptRoot = join(rootDir, 'pi-transcripts')
  if (existsSync(transcriptRoot)) {
    for (const name of readdirSync(transcriptRoot, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      if (!SAFE_SESSION_ID.test(name.name)) {
        throw new BackupError('PATH_INVALID', 'Pi 会话记录目录名非法')
      }
      ids.add(name.name)
    }
  }
  const result: RecoveryManifestPiTranscript[] = []
  for (const sessionId of [...ids].sort()) {
    let loaded
    try {
      loaded = store.readTranscript(sessionId)
    } catch (error) {
      if (error instanceof KeyError) throw new BackupError('KEY_UNAVAILABLE', `读取 Pi 会话记录失败：${error.code}`)
      throw new BackupError(
        'DATA_INVALID',
        `Pi 会话记录不可读（会话 ${sessionId}）：${error instanceof Error ? error.name : 'unknown'}`,
      )
    }
    if (loaded === null) continue
    if (!SAFE_SESSION_ID.test(sessionId)) {
      throw new BackupError('PATH_INVALID', 'Pi 会话记录会话 ID 非法')
    }
    const payload = {
      sessionId,
      header: loaded.header,
      entries: loaded.entries,
      chain: loaded.chain,
      recordCount: loaded.recordCount,
      marker: {
        state: loaded.marker.state,
        committedEntries: loaded.marker.committedEntries ?? loaded.entries.length,
        committedChain: loaded.marker.committedChain ?? loaded.chain,
      },
    }
    const data = json(payload)
    files[`pi-transcripts/${sessionId}.json`] = data
    result.push({ sessionId, entries: loaded.entries.length, chain: loaded.chain, bytes: data.length })
  }
  return result
}

function collectChangeBackups(
  rootDir: string,
  provider: FileKeyProvider,
  files: Record<string, Buffer>,
): RecoveryManifestChangeBackup[] {
  const base = join(rootDir, 'change-backups')
  if (!existsSync(base)) return []
  const result: RecoveryManifestChangeBackup[] = []
  const storeCache = new Map<string, EncryptedStore>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.tmp') || entry.name.startsWith('.')) continue
      const rel = relative(base, full).split(sep).join('/')
      validateStoreRel(rel)
      let store = storeCache.get(dir)
      if (!store) {
        store = new EncryptedStore({ dir, provider, purpose: 'change-backups' })
        storeCache.set(dir, store)
      }
      let data: Buffer | null
      try {
        data = store.readFileOrNull(entry.name)
      } catch (error) {
        if (error instanceof KeyError) {
          throw new BackupError('KEY_UNAVAILABLE', `读取变更备份失败：${error.code}`)
        }
        throw new BackupError(
          'DATA_INVALID',
          `变更备份密文不可读：${error instanceof Error ? error.name : 'unknown'}`,
        )
      }
      if (data === null) {
        throw new BackupError('DATA_INVALID', '变更备份密文缺失')
      }
      files[`change-backups/${rel}`] = data
      result.push({ path: `change-backups/${rel}`, bytes: data.length, sha256: sha256(data) })
    }
  }
  walk(base)
  return result
}

/**
 * 会话日志首行是存储格式头部（formatVersion/createdAt）；它由目标存储在首次
 * 写入事件时按当前格式重建，不属于业务事件。归档只保存业务事件，其余位置出现
 * 头部记录视为异常。
 */
function stripSessionHeader(
  sessionId: string,
  events: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = []
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!
    if (event.type === 'session/header') {
      if (i === 0 && typeof event.formatVersion === 'number') continue
      throw new BackupError('DATA_INVALID', `会话 ${sessionId} 事件日志包含意外的头部记录`)
    }
    result.push(event)
  }
  return result
}

function collectSnapshot(
  rootDir: string,
  provider: FileKeyProvider,
  bundle: EncryptedExperimentStorageBundle,
  now: () => number,
  limits: { maxFiles: number; maxTotalBytes: number; maxFileBytes: number },
): CollectedSnapshot {
  const files: Record<string, Buffer> = {}
  const sessions: string[] = []
  const attachments: RecoveryManifestAttachment[] = []
  const attachmentMetaHashes = new Map<string, string>()
  const eventHashes = new Map<string, string>()

  const addFile = (path: string, data: Buffer): void => {
    if (files[path]) throw new BackupError('INTEGRITY_FAILED', '导出内容出现重复路径')
    if (Object.keys(files).length + 1 > limits.maxFiles) {
      throw new BackupError('LIMITS_EXCEEDED', '备份文件数量超过限制')
    }
    if (data.length > limits.maxFileBytes) {
      throw new BackupError('LIMITS_EXCEEDED', '单个备份文件超过大小限制')
    }
    files[path] = data
  }

  // 项目/会话元数据
  const metaState = bundle.metaPersistence.readState?.()
  if (metaState && metaState.kind !== 'ok') {
    throw new BackupError('INTEGRITY_FAILED', `项目元数据不可读：${metaState.kind}`)
  }
  const meta = bundle.metaPersistence.read()
  if (meta === null) throw new BackupError('INTEGRITY_FAILED', '源安装缺少项目元数据')
  let parsedMeta: unknown
  try {
    parsedMeta = JSON.parse(meta)
  } catch {
    throw new BackupError('DATA_INVALID', '项目元数据格式无效')
  }
  if (!isPlainObject(parsedMeta)) throw new BackupError('DATA_INVALID', '项目元数据格式无效')
  addFile('meta/projects.json', Buffer.from(meta, 'utf8'))

  const projectStore = bundle.projectStoreFactory('/nioma-recovery-export')
  for (const session of projectStore.listAllSessions()) {
    if (!SAFE_SESSION_ID.test(session.id)) {
      throw new BackupError('PATH_INVALID', '会话 ID 非法')
    }
    sessions.push(session.id)
  }
  sessions.sort()

  // 长期记忆
  const memoryState = bundle.memoryPersistence.readState()
  if (memoryState.kind === 'ok') {
    try {
      JSON.parse(memoryState.text)
    } catch {
      throw new BackupError('DATA_INVALID', '长期记忆内容格式无效')
    }
    addFile('memory/memory.json', Buffer.from(memoryState.text, 'utf8'))
  } else if (memoryState.kind !== 'fresh' && memoryState.kind !== 'missing') {
    throw new BackupError('INTEGRITY_FAILED', `长期记忆不可读：${memoryState.kind}`)
  }

  for (const sessionId of sessions) {
    const task = bundle.taskPersistence.read(sessionId)
    if (task.kind === 'ok') addFile(`tasks/${sessionId}.json`, json(task.value))
    else if (task.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `任务计划不可读：${task.code}`)
    }

    const analysis = bundle.analysisPersistence.read(sessionId)
    if (analysis.kind === 'ok') addFile(`analysis/${sessionId}.json`, json(analysis.state))
    else if (analysis.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `需求分析不可读：${analysis.code}`)
    }

    const shell = bundle.shellHistoryPersistence.read(sessionId)
    if (shell.kind === 'ok') addFile(`shell/${sessionId}.json`, json(shell.value))
    else if (shell.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `执行记录不可读：${shell.code}`)
    }

    const events = bundle.sessionLog.readRawEventsStrict(sessionId)
    if (events.kind === 'ok') {
      const businessEvents = stripSessionHeader(sessionId, events.events)
      addFile(`events/${sessionId}.json`, json(businessEvents))
      eventHashes.set(sessionId, sha256(json(events.events)))
    } else if (events.kind === 'damaged') {
      throw new BackupError(
        'DATA_INVALID',
        `会话事件日志存在损坏行（会话 ${sessionId}，损坏行数 ${events.damagedLines.length}）`,
      )
    }

    const thinkingIds = bundle.sessionLog.listThinkingTurnIds(sessionId)
    if (thinkingIds.length > 0) {
      const entries: Array<{ turnId: string; text: string }> = []
      for (const turnId of thinkingIds) {
        const thinking = bundle.sessionLog.readThinking(sessionId, turnId)
        if (thinking === null) {
          throw new BackupError('INTEGRITY_FAILED', `会话思考旁路缺失（会话 ${sessionId}）`)
        }
        entries.push({ turnId, text: thinking.text })
      }
      addFile(`thinking/${sessionId}.json`, json(entries))
    }
  }

  // 待办与定时任务
  const todos = bundle.todoPersistence.read()
  if (todos.kind === 'ok') addFile('todos/todos.json', json(todos.value))
  else if (todos.kind === 'error') {
    throw new BackupError('INTEGRITY_FAILED', `项目待办不可读：${todos.error.code}`)
  }

  const schedules = bundle.schedulePersistence.read()
  if (schedules.kind === 'ok') addFile('schedules/schedules.json', json(schedules.value))
  else if (schedules.kind === 'error') {
    throw new BackupError('INTEGRITY_FAILED', `定时任务不可读：${schedules.error.code}`)
  }

  // 附件（严格校验：元数据结构、必需正文存在、长度一致；不允许悬空引用）
  for (const sessionId of sessions) {
    const metaResult = bundle.attachmentsPersistence.readMetadata(sessionId)
    if (metaResult.kind === 'missing') continue
    if (metaResult.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `附件索引不可读：${metaResult.error.code}`)
    }
    const validated = validateAttachmentMeta(sessionId, metaResult.value)
    const metaBytes = json(validated.raw)
    addFile(`attachments/meta/${sessionId}.json`, metaBytes)
    attachmentMetaHashes.set(sessionId, sha256(metaBytes))
    for (const item of validated.items) {
      let exists: boolean
      try {
        exists = bundle.attachmentsPersistence.blobExists(sessionId, item.id)
      } catch (error) {
        mapKeyError(error, '检查附件正文')
      }
      if (!exists) {
        throw new BackupError(
          'ATTACHMENT_BLOB_MISSING',
          `必需附件正文缺失（会话 ${sessionId}，附件 ${item.id}），拒绝导出不完整备份`,
        )
      }
      let data: Buffer
      try {
        data = bundle.attachmentsPersistence.readBlob(sessionId, item.id)
      } catch (error) {
        mapKeyError(error, '读取附件正文')
      }
      if (data.length !== item.size) {
        throw new BackupError(
          'ATTACHMENT_CONTENT_MISMATCH',
          `附件正文长度与登记不一致（会话 ${sessionId}，附件 ${item.id}）`,
        )
      }
      const digest = sha256(data)
      files[`attachments/blob/${sessionId}/${item.id}.bin`] = data
      attachments.push({
        sessionId,
        attachmentId: item.id,
        bytes: data.length,
        sha256: digest,
        metadataSize: item.size,
        kind: item.kind,
        source: item.source,
      })
    }
  }

  // 统一加密业务存储
  const stores = storeOf(bundle)
  for (const area of STORE_AREAS) {
    const storage = stores[area]
    let entries: string[]
    try {
      entries = storage.list()
    } catch (error) {
      mapKeyError(error, `列出 ${area} 存储`)
    }
    for (const relRaw of [...entries].sort()) {
      const rel = validateStoreRel(relRaw)
      if (rel.endsWith('.tmp')) continue
      const kind = isDocPath(area, rel) ? 'doc' : 'blob'
      try {
        const data = kind === 'doc' ? storage.read(rel) : storage.readBlob(rel)
        addFile(`stores/${area}/${kind}/${rel}`, data)
      } catch (error) {
        mapKeyError(error, `导出 ${area}/${rel}`)
      }
    }
  }

  // Pi transcript 与文件撤销备份
  const piTranscripts = collectPiTranscripts(rootDir, provider, now, sessions, files)
  const changeBackups = collectChangeBackups(rootDir, provider, files)

  // 汇总大小上限
  let totalBytes = 0
  for (const data of Object.values(files)) {
    totalBytes += data.length
    if (totalBytes > limits.maxTotalBytes) {
      throw new BackupError('LIMITS_EXCEEDED', '备份总大小超过限制')
    }
  }

  return {
    files,
    sessions,
    attachments,
    piTranscripts,
    changeBackups,
    consistency: { metaText: meta, attachmentMeta: attachmentMetaHashes, events: eventHashes },
  }
}

/**
 * 导出一致性快照复核：确认读取期间项目元数据、附件索引与会话事件未发生变化。
 * 发生变化时拒绝生成归档（避免元数据与正文来自不同写入时刻）。
 */
function assertSnapshotUnchanged(
  bundle: EncryptedExperimentStorageBundle,
  snapshot: CollectedSnapshot,
): void {
  const meta = bundle.metaPersistence.read()
  if (meta !== snapshot.consistency.metaText) {
    throw new BackupError('SOURCE_CHANGED', '导出期间项目元数据发生变化，请稍后重试')
  }
  for (const sessionId of snapshot.sessions) {
    const expected = snapshot.consistency.attachmentMeta.get(sessionId)
    if (expected) {
      const current = bundle.attachmentsPersistence.readMetadata(sessionId)
      if (current.kind !== 'ok') {
        throw new BackupError('SOURCE_CHANGED', '导出期间附件索引发生变化，请稍后重试')
      }
      if (sha256(json(current.value)) !== expected) {
        throw new BackupError('SOURCE_CHANGED', '导出期间附件索引发生变化，请稍后重试')
      }
    }
    const expectedEvents = snapshot.consistency.events.get(sessionId)
    if (expectedEvents) {
      const current = bundle.sessionLog.readRawEventsStrict(sessionId)
      if (current.kind !== 'ok' || sha256(json(current.events)) !== expectedEvents) {
        throw new BackupError('SOURCE_CHANGED', '导出期间会话事件日志发生变化，请稍后重试')
      }
    }
  }
}

export function exportExperimentRecoveryArchive(
  options: ExperimentRecoveryExportOptions,
): ExperimentRecoveryExportResult {
  const rootDir = resolve(options.rootDir)
  const limits = {
    maxFiles: options.limits?.maxFiles ?? RECOVERY_DEFAULT_MAX_FILES,
    maxTotalBytes: options.limits?.maxTotalBytes ?? RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
    maxFileBytes: options.limits?.maxFileBytes ?? RECOVERY_DEFAULT_MAX_FILE_BYTES,
  }
  const state = readStorageState(rootDir)
  if (state.kind !== 'ok') {
    throw new BackupError('TARGET_INVALID', '源安装缺少有效初始化状态，无法导出恢复材料')
  }
  if (state.state.installationId !== options.provider.instanceId) {
    throw new BackupError('KEY_UNAVAILABLE', '源安装密钥提供器与存储初始化状态不匹配')
  }
  try {
    options.provider.assertKeyringAvailable()
  } catch (error) {
    mapKeyError(error, '源安装密钥不可用')
  }
  const now = options.now ?? Date.now
  let bundle: EncryptedExperimentStorageBundle
  try {
    bundle = createEncryptedExperimentStorage({ rootDir, provider: options.provider, now })
  } catch (error) {
    mapKeyError(error, '打开源加密存储')
  }

  let snapshot: CollectedSnapshot
  try {
    snapshot = collectSnapshot(rootDir, options.provider, bundle, now, limits)
    assertSnapshotUnchanged(bundle, snapshot)
  } catch (error) {
    try {
      bundle.storage.close?.()
    } catch {
      /* 释放失败不掩盖原始导出错误 */
    }
    mapKeyError(error, '导出恢复材料')
  }

  const createdAt = now()
  const requiredFiles: RecoveryManifestFileEntry[] = Object.keys(snapshot.files)
    .sort()
    .map((path) => ({
      path,
      bytes: snapshot.files[path]!.length,
      sha256: sha256(snapshot.files[path]!),
    }))
  const manifest: RecoveryManifest = {
    format: EXPERIMENT_RECOVERY_FORMAT,
    version: EXPERIMENT_RECOVERY_VERSION,
    storageSchemaVersion: state.state.schemaVersion ?? EXPERIMENT_RECOVERY_SCHEMA_VERSION,
    createdAt,
    sourceInstanceId: state.state.installationId,
    dataCategories: {
      authoritative: [...RECOVERY_DATA_CATEGORIES.authoritative],
      derived: [...RECOVERY_DATA_CATEGORIES.derived],
      temporaryExcluded: [...RECOVERY_DATA_CATEGORIES.temporaryExcluded],
      environmentDependent: [...RECOVERY_DATA_CATEGORIES.environmentDependent],
    },
    requiredFiles,
    fileCount: requiredFiles.length,
    totalBytes: requiredFiles.reduce((sum, entry) => sum + entry.bytes, 0),
    sessions: snapshot.sessions,
    attachments: snapshot.attachments.sort((a, b) =>
      `${a.sessionId}/${a.attachmentId}`.localeCompare(`${b.sessionId}/${b.attachmentId}`),
    ),
    piTranscripts: snapshot.piTranscripts,
    changeBackups: snapshot.changeBackups,
    dependencies: [
      {
        kind: 'projects-sessions',
        note: '会话、任务计划、分析、执行记录、附件索引、事件日志与思考旁路按会话 ID 关联',
      },
      {
        kind: 'attachments',
        from: 'attachments/meta/<sessionId>.json',
        to: 'attachments/blob/<sessionId>/<attachmentId>.bin',
        note: '附件索引中的每个条目必须存在对应正文；否则拒绝导出/恢复',
      },
      {
        kind: 'pi-transcripts',
        from: 'pi-transcripts/<sessionId>.json',
        to: 'meta/projects.json',
        note: 'Pi 会话记录按会话 ID 关联，恢复后在新安装密钥下重新保护',
      },
      {
        kind: 'external-workspace-references',
        note: 'references 仅保存工作区文件路径引用，不含外部文件内容；恢复后仍需 WorkspaceGrant 重新授权',
      },
    ],
  }
  const manifestBytes = json(manifest)
  const manifestDigest = sha256(manifestBytes)
  const archiveFiles: Record<string, Buffer> = {
    ...snapshot.files,
    'manifest.json': manifestBytes,
    'format.json': json({
      format: EXPERIMENT_RECOVERY_FORMAT,
      v: EXPERIMENT_RECOVERY_VERSION,
      schemaVersion: manifest.storageSchemaVersion,
      createdAt,
      sessions: snapshot.sessions,
      manifestSha256: manifestDigest,
    }),
  }

  try {
    bundle.storage.close?.()
  } catch {
    /* 导出内容已读取，句柄释放失败不影响后续校验 */
  }

  const outputFile = resolve(options.outputFile)
  mkdirSync(dirname(outputFile), { recursive: true, mode: 0o700 })
  const partialFile = `${outputFile}.partial-${randomUUID()}`
  let bytes: number
  try {
    const archive = createEncryptedArchive({
      files: archiveFiles,
      outputFile: partialFile,
      passphrase: options.passphrase,
      sourceInstanceId: options.provider.instanceId,
      now,
    })
    bytes = archive.bytes
    // 导出后重新打开归档校验完整性、文件数量、清单引用与必要内容。
    const reopened = readEncryptedArchive(partialFile, options.passphrase)
    validateArchiveFiles(reopened.files, { requireContentParsers: true })
    if (Object.keys(reopened.files).length !== Object.keys(archiveFiles).length) {
      throw new BackupError('INTEGRITY_FAILED', '导出归档文件数量与预期不一致')
    }
    renameSync(partialFile, outputFile)
    try {
      fsyncDirectory(dirname(outputFile))
    } catch {
      /* 平台不支持目录 fsync 时不阻断已完成的原子替换 */
    }
  } catch (error) {
    try {
      if (existsSync(partialFile)) unlinkSync(partialFile)
    } catch {
      /* 临时归档清理失败不掩盖原始错误 */
    }
    mapKeyError(error, '写入恢复归档')
  }
  return {
    bytes,
    fileCount: Object.keys(archiveFiles).length,
    sessions: snapshot.sessions,
    formatVersion: EXPERIMENT_RECOVERY_VERSION,
    manifest,
  }
}

/* ------------------------------------------------------------------ */
/* 归档校验                                                             */
/* ------------------------------------------------------------------ */

interface ValidatedArchive {
  files: Record<string, Buffer>
  manifest: RecoveryManifest
  sessions: string[]
  metaText: string
  memoryText?: string
  taskFiles: Map<string, unknown>
  analysisFiles: Map<string, unknown>
  shellFiles: Map<string, unknown>
  eventFiles: Map<string, Array<Record<string, unknown>>>
  thinkingFiles: Map<string, Array<{ turnId: string; text: string }>>
  attachmentMeta: Map<string, ValidatedAttachmentMeta>
  attachmentBlobs: Map<string, Buffer>
  storeFiles: Map<string, Buffer>
  piTranscripts: Map<
    string,
    { header: Record<string, unknown>; entries: Array<Record<string, unknown>>; chain: string }
  >
  changeBackups: Map<string, Buffer>
  todos?: unknown
  schedules?: unknown
}

function assertSafeArchivePath(path: string): void {
  safeRelativePath(path, '归档')
  if (path.startsWith('keys/') || path.startsWith('state/')) {
    throw new BackupError('INTEGRITY_FAILED', '恢复材料不得包含源安装密钥或状态文件')
  }
}

function parseJsonFile(files: Record<string, Buffer>, path: string): unknown {
  const data = files[path]
  if (!data) throw new BackupError('DATA_INVALID', `归档缺少必需内容：${path}`)
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    throw new BackupError('DATA_INVALID', `归档 JSON 内容无效：${path}`)
  }
}

function validateManifestStructure(raw: unknown): RecoveryManifest {
  if (!isPlainObject(raw)) throw new BackupError('MANIFEST_INVALID', '备份 manifest 结构无效')
  if (raw.format !== EXPERIMENT_RECOVERY_FORMAT || raw.version !== EXPERIMENT_RECOVERY_VERSION) {
    throw new BackupError('VERSION_UNSUPPORTED', '备份 manifest 格式或版本不支持')
  }
  if (
    typeof raw.storageSchemaVersion !== 'number' ||
    typeof raw.createdAt !== 'number' ||
    typeof raw.sourceInstanceId !== 'string' ||
    !isPlainObject(raw.dataCategories) ||
    !Array.isArray(raw.requiredFiles) ||
    !Array.isArray(raw.sessions) ||
    !Array.isArray(raw.attachments) ||
    !Array.isArray(raw.piTranscripts) ||
    !Array.isArray(raw.changeBackups) ||
    !Array.isArray(raw.dependencies) ||
    typeof raw.fileCount !== 'number' ||
    typeof raw.totalBytes !== 'number'
  ) {
    throw new BackupError('MANIFEST_INVALID', '备份 manifest 字段不完整')
  }
  const categories = raw.dataCategories
  for (const key of ['authoritative', 'derived', 'temporaryExcluded', 'environmentDependent']) {
    const list = categories[key]
    if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 数据分类无效')
    }
  }
  const files = raw.requiredFiles
  if (files.length !== raw.fileCount) {
    throw new BackupError('MANIFEST_INVALID', '备份 manifest 文件数量不一致')
  }
  const seenPaths = new Set<string>()
  let total = 0
  for (const entry of files) {
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_HEX.test(entry.sha256)
    ) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 文件条目无效')
    }
    assertSafeArchivePath(entry.path)
    if (CONTROL_FILES.has(entry.path)) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 不得把控制文件列为业务文件')
    }
    if (seenPaths.has(entry.path)) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 文件条目重复')
    }
    seenPaths.add(entry.path)
    total += entry.bytes
  }
  if (total !== raw.totalBytes) {
    throw new BackupError('MANIFEST_INVALID', '备份 manifest 总大小不一致')
  }
  const sessions: string[] = []
  const seenSessions = new Set<string>()
  for (const id of raw.sessions) {
    if (typeof id !== 'string' || !SAFE_SESSION_ID.test(id) || seenSessions.has(id)) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 会话清单无效')
    }
    seenSessions.add(id)
    sessions.push(id)
  }
  for (const entry of raw.attachments) {
    if (
      !isPlainObject(entry) ||
      typeof entry.sessionId !== 'string' ||
      typeof entry.attachmentId !== 'string' ||
      !SAFE_SESSION_ID.test(entry.sessionId) ||
      !SAFE_ATTACHMENT_ID.test(entry.attachmentId) ||
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_HEX.test(entry.sha256) ||
      typeof entry.metadataSize !== 'number' ||
      typeof entry.kind !== 'string' ||
      typeof entry.source !== 'string'
    ) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 附件引用无效')
    }
    const blobPath = `attachments/blob/${entry.sessionId}/${entry.attachmentId}.bin`
    if (!seenPaths.has(blobPath)) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 附件引用缺少对应正文条目')
    }
  }
  for (const entry of raw.piTranscripts) {
    if (
      !isPlainObject(entry) ||
      typeof entry.sessionId !== 'string' ||
      !SAFE_SESSION_ID.test(entry.sessionId) ||
      typeof entry.entries !== 'number' ||
      !Number.isInteger(entry.entries) ||
      entry.entries < 0 ||
      typeof entry.chain !== 'string' ||
      !SHA256_HEX.test(entry.chain) ||
      !seenPaths.has(`pi-transcripts/${entry.sessionId}.json`)
    ) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest Pi 会话记录条目无效')
    }
  }
  for (const entry of raw.changeBackups) {
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== 'string' ||
      !entry.path.startsWith('change-backups/') ||
      typeof entry.bytes !== 'number' ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_HEX.test(entry.sha256)
    ) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 变更备份条目无效')
    }
    assertSafeArchivePath(entry.path)
    if (!seenPaths.has(entry.path)) {
      throw new BackupError('MANIFEST_INVALID', '备份 manifest 变更备份条目缺少文件')
    }
  }
  return raw as unknown as RecoveryManifest
}

function validateArchiveFiles(
  files: Record<string, Buffer>,
  options: { requireContentParsers: boolean },
): ValidatedArchive {
  for (const path of Object.keys(files)) {
    assertSafeArchivePath(path)
  }
  const formatRaw = files['format.json']
  if (!formatRaw) throw new BackupError('FORMAT_UNSUPPORTED', '不是 Nioma 加密实验恢复材料')
  let format: Record<string, unknown>
  try {
    const parsed = JSON.parse(formatRaw.toString('utf8')) as unknown
    if (!isPlainObject(parsed)) throw new Error('invalid')
    format = parsed
  } catch {
    throw new BackupError('INTEGRITY_FAILED', '恢复材料清单格式无效')
  }
  if (format.format !== EXPERIMENT_RECOVERY_FORMAT) {
    throw new BackupError('FORMAT_UNSUPPORTED', '不是 Nioma 加密实验恢复材料')
  }
  if (format.v !== EXPERIMENT_RECOVERY_VERSION) {
    throw new BackupError('VERSION_UNSUPPORTED', `恢复材料版本不支持：${String(format.v)}`)
  }
  const manifestRaw = files['manifest.json']
  if (!manifestRaw) throw new BackupError('MANIFEST_INVALID', '恢复材料缺少备份 manifest')
  if (
    typeof format.manifestSha256 !== 'string' ||
    sha256(manifestRaw) !== format.manifestSha256
  ) {
    throw new BackupError('MANIFEST_INVALID', '备份 manifest 摘要校验失败')
  }
  let manifestParsed: unknown
  try {
    manifestParsed = JSON.parse(manifestRaw.toString('utf8'))
  } catch {
    throw new BackupError('MANIFEST_INVALID', '备份 manifest 格式无效')
  }
  const manifest = validateManifestStructure(manifestParsed)
  if (
    !Array.isArray(format.sessions) ||
    format.sessions.length !== manifest.sessions.length ||
    format.sessions.some((id, index) => id !== manifest.sessions[index])
  ) {
    throw new BackupError('MANIFEST_INVALID', '归档会话清单与 manifest 不一致')
  }

  const expected = new Set<string>([...CONTROL_FILES, ...manifest.requiredFiles.map((f) => f.path)])
  for (const path of Object.keys(files)) {
    if (!expected.has(path)) {
      throw new BackupError('INTEGRITY_FAILED', `归档包含清单外文件：${path}`)
    }
  }
  for (const entry of manifest.requiredFiles) {
    const data = files[entry.path]
    if (!data) throw new BackupError('INTEGRITY_FAILED', `归档缺少必需文件：${entry.path}`)
    if (data.length !== entry.bytes || sha256(data) !== entry.sha256) {
      throw new BackupError('INTEGRITY_FAILED', `归档文件完整性校验失败：${entry.path}`)
    }
  }

  const archive: ValidatedArchive = {
    files,
    manifest,
    sessions: manifest.sessions,
    metaText: '',
    taskFiles: new Map(),
    analysisFiles: new Map(),
    shellFiles: new Map(),
    eventFiles: new Map(),
    thinkingFiles: new Map(),
    attachmentMeta: new Map(),
    attachmentBlobs: new Map(),
    storeFiles: new Map(),
    piTranscripts: new Map(),
    changeBackups: new Map(),
  }

  const meta = parseJsonFile(files, 'meta/projects.json')
  if (!isPlainObject(meta)) throw new BackupError('DATA_INVALID', '项目元数据格式无效')
  archive.metaText = files['meta/projects.json']!.toString('utf8')

  if (files['memory/memory.json']) {
    const text = files['memory/memory.json']!.toString('utf8')
    try {
      JSON.parse(text)
    } catch {
      throw new BackupError('DATA_INVALID', '长期记忆内容格式无效')
    }
    archive.memoryText = text
  }

  // 按已知路径模式校验每个业务文件，并拒绝未识别路径与悬空引用。
  const referencedAttachmentBlobs = new Set<string>()
  for (const path of Object.keys(files)) {
    if (CONTROL_FILES.has(path)) continue
    if (path === 'meta/projects.json' || path === 'memory/memory.json') continue
    if (path === 'todos/todos.json') {
      archive.todos = parseJsonFile(files, path)
      continue
    }
    if (path === 'schedules/schedules.json') {
      archive.schedules = parseJsonFile(files, path)
      continue
    }
    let match: RegExpMatchArray | null
    if ((match = path.match(/^tasks\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      archive.taskFiles.set(match[1]!, parseJsonFile(files, path))
      continue
    }
    if ((match = path.match(/^analysis\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      archive.analysisFiles.set(match[1]!, parseJsonFile(files, path))
      continue
    }
    if ((match = path.match(/^shell\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      archive.shellFiles.set(match[1]!, parseJsonFile(files, path))
      continue
    }
    if ((match = path.match(/^events\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      const parsed = parseJsonFile(files, path)
      if (!Array.isArray(parsed) || !parsed.every((e) => isPlainObject(e))) {
        throw new BackupError('DATA_INVALID', '会话事件日志格式无效')
      }
      if (parsed.some((e) => (e as Record<string, unknown>).type === 'session/header')) {
        throw new BackupError('DATA_INVALID', '归档事件日志不应包含存储格式头部记录')
      }
      archive.eventFiles.set(match[1]!, parsed as Array<Record<string, unknown>>)
      continue
    }
    if ((match = path.match(/^thinking\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      const parsed = parseJsonFile(files, path)
      if (
        !Array.isArray(parsed) ||
        !parsed.every(
          (entry) =>
            isPlainObject(entry) && typeof entry.turnId === 'string' && typeof entry.text === 'string',
        )
      ) {
        throw new BackupError('DATA_INVALID', '会话思考旁路格式无效')
      }
      archive.thinkingFiles.set(
        match[1]!,
        parsed as Array<{ turnId: string; text: string }>,
      )
      continue
    }
    if ((match = path.match(/^attachments\/meta\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      const validated = validateAttachmentMeta(match[1]!, parseJsonFile(files, path))
      archive.attachmentMeta.set(match[1]!, validated)
      continue
    }
    if ((match = path.match(/^attachments\/blob\/([^/]+)\/([^/]+)\.bin$/))) {
      const sessionId = match[1]!
      const attachmentId = match[2]!
      if (!SAFE_SESSION_ID.test(sessionId) || !SAFE_ATTACHMENT_ID.test(attachmentId)) {
        throw new BackupError('PATH_INVALID', '附件正文路径非法')
      }
      archive.attachmentBlobs.set(`${sessionId}/${attachmentId}`, files[path]!)
      referencedAttachmentBlobs.add(`${sessionId}/${attachmentId}`)
      continue
    }
    if ((match = path.match(/^stores\/([^/]+)\/(doc|blob)\/(.+)$/))) {
      const area = match[1] as StoreArea
      if (!STORE_AREAS.includes(area)) {
        throw new BackupError('DATA_INVALID', '未知业务存储区域')
      }
      const rel = validateStoreRel(match[3]!)
      const doc = match[2] === 'doc'
      if (doc !== isDocPath(area, rel)) {
        throw new BackupError('DATA_INVALID', '业务存储文件类型与区域不一致')
      }
      archive.storeFiles.set(path, files[path]!)
      continue
    }
    if ((match = path.match(/^pi-transcripts\/([^/]+)\.json$/))) {
      const sessionId = match[1]!
      if (!SAFE_SESSION_ID.test(sessionId)) {
        throw new BackupError('PATH_INVALID', 'Pi 会话记录路径非法')
      }
      const parsed = parseJsonFile(files, path)
      if (
        !isPlainObject(parsed) ||
        parsed.sessionId !== sessionId ||
        !isPlainObject(parsed.header) ||
        parsed.header.type !== 'session' ||
        !Array.isArray(parsed.entries) ||
        !parsed.entries.every((e) => isPlainObject(e) && typeof e.id === 'string') ||
        typeof parsed.chain !== 'string' ||
        !SHA256_HEX.test(parsed.chain)
      ) {
        throw new BackupError('DATA_INVALID', 'Pi 会话记录格式无效')
      }
      archive.piTranscripts.set(sessionId, {
        header: parsed.header,
        entries: parsed.entries as Array<Record<string, unknown>>,
        chain: parsed.chain,
      })
      continue
    }
    if (path.startsWith('change-backups/')) {
      archive.changeBackups.set(path, files[path]!)
      continue
    }
    throw new BackupError('DATA_INVALID', `归档包含未识别的业务文件路径：${path}`)
  }

  if (!files['meta/projects.json']) {
    throw new BackupError('INTEGRITY_FAILED', '恢复材料缺少项目元数据')
  }

  // 附件引用双向一致性：manifest ↔ 元数据 ↔ 正文。
  const manifestAttachmentKeys = new Set<string>()
  for (const entry of manifest.attachments) {
    const key = `${entry.sessionId}/${entry.attachmentId}`
    manifestAttachmentKeys.add(key)
    const meta = archive.attachmentMeta.get(entry.sessionId)
    if (!meta) {
      throw new BackupError('ATTACHMENT_META_INVALID', '备份 manifest 引用了缺失的附件索引')
    }
    const item = meta.items.find((candidate) => candidate.id === entry.attachmentId)
    if (!item) {
      throw new BackupError('ATTACHMENT_META_INVALID', '备份 manifest 引用了附件索引中不存在的附件')
    }
    if (item.size !== entry.metadataSize || item.kind !== entry.kind || item.source !== entry.source) {
      throw new BackupError('ATTACHMENT_META_INVALID', '备份 manifest 与附件索引不一致')
    }
    if (item.size !== entry.bytes) {
      throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '附件正文长度与登记不一致')
    }
    const blob = archive.attachmentBlobs.get(key)
    if (!blob) {
      throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文，拒绝恢复')
    }
    if (blob.length !== item.size) {
      throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '附件正文长度与登记不一致')
    }
    if (sha256(blob) !== entry.sha256) {
      throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '附件正文完整性校验失败')
    }
  }
  for (const [key] of archive.attachmentBlobs) {
    if (!manifestAttachmentKeys.has(key)) {
      throw new BackupError('ATTACHMENT_META_INVALID', '归档包含未被附件索引引用的悬空正文')
    }
  }
  for (const [sessionId, meta] of archive.attachmentMeta) {
    for (const item of meta.items) {
      const key = `${sessionId}/${item.id}`
      if (!archive.attachmentBlobs.has(key)) {
        throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文，拒绝恢复')
      }
    }
  }

  // Pi transcript 清单一致性
  const manifestTranscriptIds = new Set(manifest.piTranscripts.map((t) => t.sessionId))
  for (const [sessionId, transcript] of archive.piTranscripts) {
    if (!manifestTranscriptIds.has(sessionId)) {
      throw new BackupError('MANIFEST_INVALID', '归档包含未在 manifest 声明的 Pi 会话记录')
    }
    const declared = manifest.piTranscripts.find((t) => t.sessionId === sessionId)!
    if (declared.entries !== transcript.entries.length) {
      throw new BackupError('DATA_INVALID', 'Pi 会话记录条目数与 manifest 不一致')
    }
  }
  for (const declared of manifest.piTranscripts) {
    if (!archive.piTranscripts.has(declared.sessionId)) {
      throw new BackupError('INTEGRITY_FAILED', '归档缺少 manifest 声明的 Pi 会话记录')
    }
  }

  // 变更备份清单一致性
  const changeBackupPaths = new Set(archive.changeBackups.keys())
  for (const entry of manifest.changeBackups) {
    if (!changeBackupPaths.has(entry.path)) {
      throw new BackupError('INTEGRITY_FAILED', '归档缺少 manifest 声明的变更备份')
    }
    const data = archive.changeBackups.get(entry.path)!
    if (data.length !== entry.bytes || sha256(data) !== entry.sha256) {
      throw new BackupError('INTEGRITY_FAILED', '变更备份内容校验失败')
    }
  }
  if (changeBackupPaths.size !== manifest.changeBackups.length) {
    throw new BackupError('MANIFEST_INVALID', '变更备份条目数量与 manifest 不一致')
  }
  if (options.requireContentParsers) {
    // 导出后校验与恢复前校验使用同一套内容解析。
  }
  return archive
}

function requireSession(manifest: RecoveryManifest, sessionId: string, path: string): void {
  if (!SAFE_SESSION_ID.test(sessionId) || !manifest.sessions.includes(sessionId)) {
    throw new BackupError('MANIFEST_INVALID', `归档文件引用了未声明的会话：${path}`)
  }
}

/* ------------------------------------------------------------------ */
/* 恢复：staging 事务                                                   */
/* ------------------------------------------------------------------ */

function writeJournal(
  dir: string,
  base: Omit<RestoreJournalRecord, 'updatedAt' | 'step'> & { step?: string },
  now: () => number,
): void {
  writeRestoreJournal(dir, { ...base, updatedAt: now() })
}

function assertEmptyTarget(rootDir: string): boolean {
  if (!existsSync(rootDir)) return false
  const st = statSync(rootDir)
  if (!st.isDirectory()) {
    throw new BackupError('RESTORE_CONFLICT', '恢复目标不是目录，拒绝覆盖')
  }
  if (readdirSync(rootDir).length > 0) {
    throw new BackupError('RESTORE_CONFLICT', '恢复目标已有数据，拒绝覆盖；请恢复到新的安装目录')
  }
  return true
}

function acquireRestoreLock(rootDir: string, restoreId: string): () => void {
  const lockPath = restoreLockPath(rootDir)
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, restoreId, startedAt: Date.now() }))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      return () => {
        try {
          const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { restoreId?: string }
          if (raw.restoreId === restoreId) unlinkSync(lockPath)
        } catch {
          /* 锁已不存在或内容变化时不误删 */
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') {
        throw new BackupError('RESTORE_IO_FAILED', `无法创建恢复锁（${code ?? 'unknown'}）`)
      }
      let stale = false
      try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown }
        const pid = typeof raw.pid === 'number' ? raw.pid : -1
        if (pid > 0) {
          try {
            process.kill(pid, 0)
          } catch (killError) {
            const killCode = (killError as NodeJS.ErrnoException).code
            if (killCode === 'ESRCH') stale = true
          }
        } else {
          stale = Date.now() - statSync(lockPath).mtimeMs > 5_000
        }
      } catch {
        stale = true
      }
      if (!stale) {
        throw new BackupError('RESTORE_IN_PROGRESS', '目标目录正由其他进程执行恢复')
      }
      try {
        unlinkSync(lockPath)
      } catch {
        /* 竞争中被清理则继续重试 */
      }
    }
  }
  throw new BackupError('RESTORE_IN_PROGRESS', '无法获取恢复锁，目标目录可能正被占用')
}

function verifyRestoredInstallation(
  rootDir: string,
  provider: FileKeyProvider,
  now: () => number,
  archive: ValidatedArchive,
): RecoveryVerifiedCounts {
  const bundle = createEncryptedExperimentStorage({ rootDir, provider, now })
  try {
    const counts: RecoveryVerifiedCounts = {
      requiredFiles: 0,
      sessions: 0,
      tasks: 0,
      analysis: 0,
      shellHistory: 0,
      events: 0,
      thinkingSessions: 0,
      attachmentsMetadata: 0,
      attachmentsBlobs: 0,
      storeFiles: 0,
      piTranscripts: 0,
      changeBackups: 0,
      projects: 0,
      memory: false,
      todos: false,
      schedules: false,
    }

    const metaState = bundle.metaPersistence.readState?.()
    if (!metaState || metaState.kind !== 'ok') {
      throw new BackupError('INTEGRITY_FAILED', '恢复后元数据不可读')
    }
    if (metaState.text !== archive.metaText) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后项目元数据内容不一致')
    }
    counts.requiredFiles += 1
    const projectStore = bundle.projectStoreFactory('/nioma-recovery-verify')
    const actualSessions = projectStore
      .listAllSessions()
      .map((s) => s.id)
      .sort()
    if (!isDeepStrictEqual(actualSessions, archive.sessions)) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后会话清单与归档不一致')
    }
    counts.sessions = actualSessions.length
    const projectApi = projectStore as unknown as { listProjects?: () => unknown[] }
    counts.projects = projectApi.listProjects?.().length ?? 0

    if (archive.memoryText !== undefined) {
      const state = bundle.memoryPersistence.readState()
      if (state.kind !== 'ok' || state.text !== archive.memoryText) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后长期记忆内容不一致')
      }
      counts.memory = true
      counts.requiredFiles += 1
    } else {
      const state = bundle.memoryPersistence.readState()
      if (state.kind === 'ok') {
        throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的长期记忆')
      }
    }

    for (const [sessionId, value] of archive.taskFiles) {
      const result = bundle.taskPersistence.read(sessionId)
      if (result.kind !== 'ok' || !isDeepStrictEqual(result.value, value)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后任务计划内容不一致')
      }
      counts.tasks += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of archive.sessions) {
      if (!archive.taskFiles.has(sessionId)) {
        const result = bundle.taskPersistence.read(sessionId)
        if (result.kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的任务计划')
        }
      }
    }
    for (const [sessionId, value] of archive.analysisFiles) {
      const result = bundle.analysisPersistence.read(sessionId)
      if (result.kind !== 'ok' || !isDeepStrictEqual(result.state, value)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后分析状态内容不一致')
      }
      counts.analysis += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of archive.sessions) {
      if (!archive.analysisFiles.has(sessionId)) {
        const result = bundle.analysisPersistence.read(sessionId)
        if (result.kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的分析状态')
        }
      }
    }
    for (const [sessionId, value] of archive.shellFiles) {
      const result = bundle.shellHistoryPersistence.read(sessionId)
      if (result.kind !== 'ok' || !isDeepStrictEqual(result.value, value)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后执行记录内容不一致')
      }
      counts.shellHistory += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of archive.sessions) {
      if (!archive.shellFiles.has(sessionId)) {
        const result = bundle.shellHistoryPersistence.read(sessionId)
        if (result.kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的执行记录')
        }
      }
    }
    for (const [sessionId, events] of archive.eventFiles) {
      const result = bundle.sessionLog.readRawEventsStrict(sessionId)
      if (result.kind !== 'ok') {
        throw new BackupError(
          'INTEGRITY_FAILED',
          `恢复后会话事件日志不可读（${result.kind === 'damaged' ? '存在损坏行' : result.kind}）`,
        )
      }
      // 存储头部由目标存储按当前格式重建，比较业务事件正文。
      const actualEvents = stripSessionHeader(sessionId, result.events)
      if (!isDeepStrictEqual(actualEvents, events)) {
        throw new BackupError(
          'INTEGRITY_FAILED',
          `恢复后会话事件日志内容不一致（期望 ${events.length} 条 / 实际 ${actualEvents.length} 条）`,
        )
      }
      counts.events += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of archive.sessions) {
      if (!archive.eventFiles.has(sessionId)) {
        const result = bundle.sessionLog.readRawEventsStrict(sessionId)
        if (result.kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的会话事件日志')
        }
      }
    }
    for (const [sessionId, entries] of archive.thinkingFiles) {
      const actualIds = bundle.sessionLog.listThinkingTurnIds(sessionId)
      if (!isDeepStrictEqual(actualIds, entries.map((e) => e.turnId).sort())) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后思考旁路清单不一致')
      }
      for (const entry of entries) {
        const thinking = bundle.sessionLog.readThinking(sessionId, entry.turnId)
        if (thinking === null || thinking.text !== entry.text) {
          throw new BackupError('INTEGRITY_FAILED', '恢复后思考旁路内容不一致')
        }
      }
      counts.thinkingSessions += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of archive.sessions) {
      if (!archive.thinkingFiles.has(sessionId)) {
        if (bundle.sessionLog.listThinkingTurnIds(sessionId).length > 0) {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的思考旁路')
        }
      }
    }

    if (archive.todos !== undefined) {
      const result = bundle.todoPersistence.read()
      if (result.kind !== 'ok' || !isDeepStrictEqual(result.value, archive.todos)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后项目待办内容不一致')
      }
      counts.todos = true
      counts.requiredFiles += 1
    } else if (bundle.todoPersistence.read().kind === 'ok') {
      throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的项目待办')
    }
    if (archive.schedules !== undefined) {
      const result = bundle.schedulePersistence.read()
      if (result.kind !== 'ok' || !isDeepStrictEqual(result.value, archive.schedules)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后定时任务内容不一致')
      }
      counts.schedules = true
      counts.requiredFiles += 1
    } else if (bundle.schedulePersistence.read().kind === 'ok') {
      throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的定时任务')
    }

    // 附件：逐项回读索引与正文，校验长度与内容一致。
    for (const sessionId of archive.sessions) {
      const expected = archive.attachmentMeta.get(sessionId)
      if (!expected) {
        const result = bundle.attachmentsPersistence.readMetadata(sessionId)
        if (result.kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的附件索引')
        }
        continue
      }
      const result = bundle.attachmentsPersistence.readMetadata(sessionId)
      if (result.kind !== 'ok' || !isDeepStrictEqual(result.value, expected.raw)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后附件索引内容不一致')
      }
      counts.attachmentsMetadata += 1
      counts.requiredFiles += 1
      for (const item of expected.items) {
        const blob = archive.attachmentBlobs.get(`${sessionId}/${item.id}`)
        if (!blob) {
          throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文')
        }
        let restored: Buffer
        try {
          restored = bundle.attachmentsPersistence.readBlob(sessionId, item.id)
        } catch {
          throw new BackupError('ATTACHMENT_BLOB_MISSING', '恢复后附件正文不可读取')
        }
        if (restored.length !== item.size || !restored.equals(blob)) {
          throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '恢复后附件正文内容不一致')
        }
        counts.attachmentsBlobs += 1
        counts.requiredFiles += 1
      }
    }

    // 业务存储逐文件回读比对
    const stores = storeOf(bundle)
    const expectedByArea = new Map<StoreArea, Set<string>>()
    for (const [path, data] of archive.storeFiles) {
      const match = path.match(/^stores\/([^/]+)\/(doc|blob)\/(.+)$/)!
      const area = match[1] as StoreArea
      const doc = match[2] === 'doc'
      const rel = match[3]!
      let actual: Buffer
      try {
        actual = doc ? stores[area].read(rel) : stores[area].readBlob(rel)
      } catch {
        throw new BackupError('INTEGRITY_FAILED', '恢复后业务存储内容不可读')
      }
      if (!actual.equals(data)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后业务存储内容不一致')
      }
      let set = expectedByArea.get(area)
      if (!set) {
        set = new Set()
        expectedByArea.set(area, set)
      }
      set.add(rel)
      counts.storeFiles += 1
      counts.requiredFiles += 1
    }
    for (const area of STORE_AREAS) {
      const actual = new Set(stores[area].list().filter((rel) => !rel.endsWith('.tmp')))
      const expected = expectedByArea.get(area) ?? new Set<string>()
      if (!isDeepStrictEqual([...actual].sort(), [...expected].sort())) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后业务存储文件集合与归档不一致')
      }
    }

    // Pi transcript：逐项回读 header / entries / chain
    const transcriptStore = new EncryptedPiTranscriptStore({ rootDir, provider, now })
    for (const [sessionId, expected] of archive.piTranscripts) {
      const loaded = transcriptStore.readTranscript(sessionId)
      if (loaded === null) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后缺少 Pi 会话记录')
      }
      if (
        !isDeepStrictEqual(loaded.header, expected.header) ||
        !isDeepStrictEqual(loaded.entries, expected.entries) ||
        loaded.chain !== expected.chain
      ) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后 Pi 会话记录内容不一致')
      }
      counts.piTranscripts += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of archive.sessions) {
      if (!archive.piTranscripts.has(sessionId)) {
        if (transcriptStore.readTranscript(sessionId) !== null) {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的 Pi 会话记录')
        }
      }
    }

    // 文件撤销备份：逐项解密回读比对
    const actualChangeBackups: string[] = []
    const changeRoot = join(rootDir, 'change-backups')
    if (existsSync(changeRoot)) {
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            walk(full)
            continue
          }
          if (!entry.isFile()) continue
          if (entry.name.endsWith('.tmp') || entry.name.startsWith('.')) continue
          actualChangeBackups.push(relative(changeRoot, full).split(sep).join('/'))
        }
      }
      walk(changeRoot)
    }
    for (const [path, data] of archive.changeBackups) {
      const rel = path.slice('change-backups/'.length)
      const full = join(changeRoot, ...rel.split('/'))
      if (!existsSync(full)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后缺少文件撤销备份')
      }
      const store = new EncryptedStore({ dir: dirname(full), provider, purpose: 'change-backups' })
      const actual = store.readFileOrNull(basename(full))
      if (actual === null || !actual.equals(data)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后文件撤销备份内容不一致')
      }
      counts.changeBackups += 1
      counts.requiredFiles += 1
    }
    if (actualChangeBackups.length !== archive.changeBackups.size) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后文件撤销备份数量与归档不一致')
    }

    if (counts.requiredFiles !== archive.manifest.requiredFiles.length) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后校验对象数量与备份清单不一致')
    }
    return counts
  } finally {
    try {
      bundle.storage.close?.()
    } catch {
      /* 关闭失败不覆盖验证结果 */
    }
  }
}

export function restoreExperimentRecoveryArchive(
  options: ExperimentRecoveryRestoreOptions,
): ExperimentRecoveryRestoreResult {
  const rootDir = resolve(options.rootDir)
  const hook = (step: RestoreHookStep): void => {
    options.hooks?.onStep?.(step)
  }

  // 1) 先在内存中读取并完整校验归档/口令/manifest，失败时不触碰任何目录。
  const { files } = readEncryptedArchive(options.archiveFile, options.passphrase)
  const archive = validateArchiveFiles(files, { requireContentParsers: true })
  const manifest = archive.manifest
  const sessions = archive.sessions

  // 2) 目标必须为空/不存在；获取独占恢复锁（含陈旧锁处理）。
  assertEmptyTarget(rootDir)
  const now = options.now ?? Date.now
  const restoreId = randomUUID()
  const releaseLock = acquireRestoreLock(rootDir, restoreId)
  let journalBase: Omit<RestoreJournalRecord, 'updatedAt' | 'step'> | null = null

  let stagingDir: string | null = null
  let committed = false
  try {
    hook('lock-acquired')
    // 锁内再次检查目标并清理本目标的孤儿 staging（上次崩溃遗留）。
    assertEmptyTarget(rootDir)
    cleanupOrphanStagingDirs(rootDir)
    if (resolve(options.provider.dataDirPath) !== join(rootDir, 'keys')) {
      throw new BackupError('TARGET_INVALID', '恢复目标密钥提供器必须指向目标目录的 keys 子目录')
    }
    if (options.provider.peekInstanceId() !== null) {
      throw new BackupError('RESTORE_CONFLICT', '目标安装已存在密钥身份，拒绝覆盖')
    }
    try {
      options.provider.assertKeyringAvailable()
    } catch (error) {
      mapKeyError(error, '目标安装密钥不可用')
    }

    stagingDir = stagingDirFor(rootDir, restoreId)
    mkdirSync(stagingDir, { recursive: false, mode: 0o700 })
    // 在 staging 目录的 keys/ 下创建全新安装身份；提交后随 rename 一起成为
    // 目标安装的密钥状态，目标目录在提交前不被创建或修改。
    const stagingProvider = options.provider.relocate(join(stagingDir, 'keys'))
    const installationId = stagingProvider.instanceId
    journalBase = {
      format: RESTORE_JOURNAL_FORMAT,
      version: RESTORE_JOURNAL_VERSION,
      restoreId,
      status: 'preparing',
      targetRoot: rootDir,
      targetInstallationId: installationId,
      archiveVersion: EXPERIMENT_RECOVERY_VERSION,
      createdAt: now(),
    }
    writeJournal(stagingDir, journalBase, now)
    hook('staging-created')

    createInitialStorageState({
      rootDir: stagingDir,
      installationId,
      now,
    })
    hook('initialized')

    const bundle = createEncryptedExperimentStorage({
      rootDir: stagingDir,
      provider: stagingProvider,
      now,
    })
    writeJournal(stagingDir, { ...journalBase, status: 'writing', step: 'writing-data' }, now)

    // 元数据
    bundle.metaPersistence.write(archive.metaText)
    if (archive.memoryText !== undefined) bundle.memoryPersistence.write(archive.memoryText)
    hook('meta-written')

    // 会话相关数据
    for (const sessionId of sessions) {
      const task = archive.taskFiles.get(sessionId)
      if (task !== undefined) bundle.taskPersistence.write(sessionId, task as never)
      const analysis = archive.analysisFiles.get(sessionId)
      if (analysis !== undefined) bundle.analysisPersistence.write(analysis as never)
      const shell = archive.shellFiles.get(sessionId)
      if (shell !== undefined) bundle.shellHistoryPersistence.write(sessionId, shell as never)
      const events = archive.eventFiles.get(sessionId)
      if (events !== undefined) bundle.sessionLog.appendRawEvents(sessionId, events)
      const thinking = archive.thinkingFiles.get(sessionId)
      if (thinking !== undefined) {
        for (const entry of thinking) {
          bundle.sessionLog.appendThinkingForRecovery(sessionId, entry.turnId, entry.text)
        }
      }
    }
    if (archive.todos !== undefined) bundle.todoPersistence.write(archive.todos as never)
    if (archive.schedules !== undefined) bundle.schedulePersistence.write(archive.schedules as never)
    hook('sessions-written')

    // 附件（索引 + 正文逐项写入）
    for (const sessionId of sessions) {
      const meta = archive.attachmentMeta.get(sessionId)
      if (!meta) continue
      bundle.attachmentsPersistence.writeMetadata(sessionId, meta.raw as never)
      for (const item of meta.items) {
        const blob = archive.attachmentBlobs.get(`${sessionId}/${item.id}`)
        if (!blob) {
          throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文，拒绝恢复')
        }
        bundle.attachmentsPersistence.writeBlob(sessionId, item.id, blob)
      }
    }
    hook('attachments-written')

    // 业务存储文件
    const stores = storeOf(bundle)
    for (const [path, data] of archive.storeFiles) {
      const match = path.match(/^stores\/([^/]+)\/(doc|blob)\/(.+)$/)!
      const area = match[1] as StoreArea
      const doc = match[2] === 'doc'
      const rel = match[3]!
      if (doc) stores[area].write(rel, data)
      else stores[area].writeBlob(rel, data)
    }
    hook('stores-written')

    // Pi transcript：在新安装身份/密钥下重新加密写入
    if (archive.piTranscripts.size > 0) {
      const transcriptStore = new EncryptedPiTranscriptStore({
        rootDir: stagingDir,
        provider: stagingProvider,
        now,
      })
      for (const [sessionId, transcript] of archive.piTranscripts) {
        const written = transcriptStore.writeNewTranscript(
          sessionId,
          transcript.header as never,
          transcript.entries as never,
        )
        if (written.chain !== transcript.chain) {
          throw new BackupError('INTEGRITY_FAILED', 'Pi 会话记录重建链摘要不一致')
        }
      }
    }
    hook('pi-transcripts-written')

    // 文件撤销备份：在新安装密钥下重新加密写入
    if (archive.changeBackups.size > 0) {
      stagingProvider.getOrCreateKey('change-backups', { create: true })
    }
    for (const [path, data] of archive.changeBackups) {
      const rel = path.slice('change-backups/'.length)
      const full = join(stagingDir, 'change-backups', ...rel.split('/'))
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 })
      const store = new EncryptedStore({
        dir: dirname(full),
        provider: stagingProvider,
        purpose: 'change-backups',
      })
      store.writeFile(basename(full), data)
    }
    hook('change-backups-written')

    // 关闭写句柄后重新打开实际写入结果做全量校验
    try {
      bundle.storage.close?.()
    } catch {
      /* 已写入内容将在下面重新打开校验 */
    }
    writeJournal(stagingDir, { ...journalBase, status: 'verifying', step: 'verifying' }, now)
    hook('verifying')
    const verified = verifyRestoredInstallation(stagingDir, stagingProvider, now, archive)
    writeJournal(stagingDir, { ...journalBase, status: 'verified', step: 'verified' }, now)
    hook('verified')

    // 原子提交：目标必须仍为空/不存在，不允许覆盖并发出现的用户数据。
    hook('before-commit')
    const existedEmpty = assertEmptyTarget(rootDir)
    if (existedEmpty) rmdirSync(rootDir)
    renameSync(stagingDir, rootDir)
    committed = true
    stagingDir = null
    try {
      fsyncDirectory(dirname(rootDir))
    } catch {
      /* 平台不支持目录 fsync 时依赖 rename 原子性 */
    }
    hook('committed')

    writeJournal(rootDir, { ...journalBase, status: 'committed', step: 'committed' }, now)
    hook('after-commit-before-cleanup')

    // 提交后重新打开目标存储做最终校验；任何失败都标记为未完成恢复。
    if (options.provider.instanceId !== installationId) {
      throw new BackupError('INTEGRITY_FAILED', '提交后目标安装身份与恢复事务不一致')
    }
    verifyRestoredInstallation(rootDir, options.provider, now, archive)
    finalizeCommittedRestore(rootDir, journalBase, now)
    return {
      restoredFiles: verified.requiredFiles,
      sessions,
      rootDir,
      formatVersion: EXPERIMENT_RECOVERY_VERSION,
      verified,
    }
  } catch (error) {
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {
        /* 清理失败保留 staging 供下次启动/重试清理，不掩盖原始错误 */
      }
    }
    if (committed && journalBase) {
      // 提交后校验失败：目标是我们刚创建的，清理为不可用状态并写入失败标记。
      try {
        writeJournal(rootDir, { ...journalBase, status: 'failed', step: 'post-commit-verify' }, now)
      } catch {
        /* 失败标记写入失败时目录内仍保留未完成事务证据（或整体被清理） */
      }
      try {
        rmSync(rootDir, { recursive: true, force: true })
      } catch {
        /* 保持失败状态，后续启动视为未完成恢复 */
      }
      if (error instanceof BackupError) throw error
      throw new BackupError('RESTORE_INCOMPLETE', '恢复提交后校验失败，目标目录未被标记为健康安装')
    }
    mapKeyError(error, '恢复到新安装')
  } finally {
    releaseLock()
  }
}

function finalizeCommittedRestore(
  rootDir: string,
  base: Omit<RestoreJournalRecord, 'updatedAt' | 'step'>,
  now: () => number,
): void {
  // 提交完成：写入最后一次恢复记录并移除事务日志。
  try {
    writeFileSync(
      join(rootDir, 'state', 'last-restore.json'),
      `${JSON.stringify({
        format: 'nioma-experiment-last-restore',
        version: 1,
        restoreId: base.restoreId,
        archiveVersion: base.archiveVersion,
        completedAt: now(),
      })}\n`,
      { mode: 0o600 },
    )
    unlinkSync(restoreJournalPath(rootDir))
    if (existsSync(dirname(restoreJournalPath(rootDir)))) fsyncDirectory(dirname(restoreJournalPath(rootDir)))
  } catch {
    /* 清理事务标记失败不影响已校验成功的恢复；下次启动按 committed 记录收尾 */
  }
}

/** 启动时收尾：committed 事务日志视为已完成恢复，清理剩余标记。 */
export function finalizeCommittedRestoreJournal(rootDir: string, now: () => number = Date.now): boolean {
  const journal = readRestoreJournal(rootDir)
  if (journal.kind !== 'ok') return false
  if (journal.record.status !== 'committed') return false
  finalizeCommittedRestore(
    resolve(rootDir),
    {
      format: RESTORE_JOURNAL_FORMAT,
      version: RESTORE_JOURNAL_VERSION,
      restoreId: journal.record.restoreId,
      status: 'committed',
      targetRoot: rootDir,
      targetInstallationId: journal.record.targetInstallationId,
      archiveVersion: journal.record.archiveVersion,
      createdAt: journal.record.createdAt,
    },
    now,
  )
  return true
}

/** 诊断：查看目标目录的恢复事务状态与孤儿 staging 目录。 */
export function inspectExperimentRestoreState(rootDir: string): ExperimentRestoreInspection {
  const target = resolve(rootDir)
  const journal = readRestoreJournal(target)
  const stagingDirs = listStagingDirs(target)
  let targetState: ExperimentRestoreInspection['target']
  if (!existsSync(target)) targetState = 'absent'
  else {
    const st = statSync(target)
    if (!st.isDirectory()) targetState = 'occupied'
    else if (readdirSync(target).length === 0) targetState = 'empty'
    else if (journal.kind === 'corrupt') targetState = 'corrupt-journal'
    else if (journal.kind === 'ok' && journal.record.status !== 'committed') targetState = 'incomplete'
    else if (journal.kind === 'ok' && journal.record.status === 'committed') {
      targetState = 'committed-pending-cleanup'
    } else targetState = 'healthy'
  }
  return {
    target: targetState,
    ...(journal.kind === 'ok'
      ? {
          journal: {
            status: journal.record.status,
            restoreId: journal.record.restoreId,
            ...(journal.record.step ? { step: journal.record.step } : {}),
          },
        }
      : {}),
    stagingDirs,
  }
}

export { hasIncompleteRestore }
