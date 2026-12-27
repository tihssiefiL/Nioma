import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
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
import {
  BackupError,
  createEncryptedArchive,
  readEncryptedArchive,
  createEncryptedArchiveStreamed,
  readEncryptedArchiveStreamed,
} from './prototype/backup.ts'
import type { FileKeyProvider } from './prototype/key-provider.ts'
import { KeyError } from './prototype/key-provider.ts'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { fsyncDirectory, writeFileAtomicDurable } from './prototype/durable-fs.ts'
import { createInitialStorageState, readStorageState } from './prototype/storage-state.ts'
import {
  createEncryptedExperimentStorage,
  type EncryptedExperimentStorageBundle,
} from './encrypted-experiment.ts'
import type { ProtectedFileStorage } from './protected-file-storage.ts'
import {
  markRestoredProjectsMetaForReauthorization,
} from '../services/workspace-authorization.ts'
import { prepareRestoredScheduleFile } from '../services/schedule-restore-protection.ts'
import { EncryptedPiTranscriptStore } from './pi-session-encryption.ts'
import {
  RESTORE_JOURNAL_FORMAT,
  RESTORE_JOURNAL_VERSION,
  cleanupOrphanStagingDirs,
  hasIncompleteRestore,
  listStagingDirs,
  readRestoreJournal,
  removeOwnedStagingDir,
  restoreFailureEvidencePath,
  restoreJournalPath,
  restoreLockPath,
  stagingDirFor,
  writeRestoreJournal,
  type RestoreJournalRecord,
  type RestoreJournalStatus,
} from './experiment-restore-journal.ts'
import {
  captureConsistentStorageSnapshot,
  type ConsistentSnapshotHandle,
} from './prototype/snapshot-coordinator.ts'
import { StorageWriteLockError } from './prototype/write-coordinator.ts'
import { createEncryptedFileStorage } from './protected-file-storage.ts'
import {
  iterateChangeBackupChunksAt,
  readChangeBackupBufferAt,
  writeChangeBackupFileAt,
} from './change-backup.ts'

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

import {
  CONTROL_FILES,
  EXPERIMENT_RECOVERY_FORMAT,
  EXPERIMENT_RECOVERY_SCHEMA_VERSION,
  EXPERIMENT_RECOVERY_VERSION,
  RECOVERY_DATA_CATEGORIES,
  RECOVERY_DEFAULT_MAX_FILE_BYTES,
  RECOVERY_DEFAULT_MAX_FILES,
  RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
  SAFE_ATTACHMENT_ID,
  SAFE_SESSION_ID,
  SHA256_HEX,
  STORE_AREAS,
  type RecoveryManifest,
  type RecoveryManifestAttachment,
  type RecoveryManifestChangeBackup,
  type RecoveryManifestFileEntry,
  type RecoveryManifestPiTranscript,
  type StoreArea,
} from './experiment-recovery-manifest.ts'
export {
  EXPERIMENT_RECOVERY_FORMAT,
  EXPERIMENT_RECOVERY_VERSION,
  EXPERIMENT_RECOVERY_SCHEMA_VERSION,
  RECOVERY_DATA_CATEGORIES,
  RECOVERY_DEFAULT_MAX_FILES,
  RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
  RECOVERY_DEFAULT_MAX_FILE_BYTES,
} from './experiment-recovery-manifest.ts'
export type {
  RecoveryManifest,
  RecoveryManifestAttachment,
  RecoveryManifestChangeBackup,
  RecoveryManifestFileEntry,
  RecoveryManifestPiTranscript,
} from './experiment-recovery-manifest.ts'

import type { RecoveryCancelToken, RecoveryProgress } from './experiment-recovery-progress.ts'
export type { RecoveryCancelToken, RecoveryProgress } from './experiment-recovery-progress.ts'

export interface ExperimentRecoveryExportOptions {
  rootDir: string
  provider: FileKeyProvider
  outputFile: string
  passphrase: string
  now?: () => number
  limits?: { maxFiles?: number; maxTotalBytes?: number; maxFileBytes?: number }
  progress?: (progress: RecoveryProgress) => void
  cancel?: RecoveryCancelToken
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
  | 'before-rename'
  | 'after-rename'
  | 'committed'
  | 'after-commit-before-cleanup'
  | 'final-verifying'
  | 'final-verify-passed'
  | 'final-verified'

export interface ExperimentRecoveryRestoreOptions {
  archiveFile: string
  passphrase: string
  rootDir: string
  provider: FileKeyProvider
  now?: () => number
  /** 仅供故障注入测试使用；正常调用不传。回调抛错/退出即模拟中断。 */
  hooks?: { onStep?: (step: RestoreHookStep) => void }
  progress?: (progress: RecoveryProgress) => void
  cancel?: RecoveryCancelToken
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
  target:
    | 'absent'
    | 'empty'
    | 'healthy'
    | 'committed-pending-cleanup'
    | 'verification-pending'
    | 'failed'
    | 'recovery-required'
    | 'incomplete'
    | 'corrupt-journal'
    | 'occupied'
  journal?: { status: RestoreJournalStatus; step?: string; restoreId: string }
  stagingDirs: string[]
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8')
}

function assertNotCancelled(cancel: RecoveryCancelToken | undefined): void {
  if (cancel?.isCancelled()) {
    throw new BackupError('CANCELLED', '操作已取消')
  }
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

interface CollectedEntry {
  path: string
  bytes: number
  sha256: string
  read?: () => Buffer
  openChunks?: () => Iterable<Buffer>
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

interface CollectedSnapshot {
  entries: CollectedEntry[]
  requiredFiles: RecoveryManifestFileEntry[]
  sessions: string[]
  attachments: RecoveryManifestAttachment[]
  piTranscripts: RecoveryManifestPiTranscript[]
  changeBackups: RecoveryManifestChangeBackup[]
  hasCjkText: boolean
  consistency: {
    metaText: string
    attachmentMeta: Map<string, string>
    events: Map<string, string>
  }
}

const CJK_MESSAGE_MARKER = Buffer.from('中文消息', 'utf8')

function collectPiTranscripts(
  rootDir: string,
  provider: FileKeyProvider,
  now: () => number,
  sessions: string[],
  add: (path: string, read: () => Buffer) => { bytes: number; sha256: string },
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
  const buildData = (sessionId: string): Buffer => {
    let loaded
    try {
      loaded = store.readTranscript(sessionId)
    } catch (error) {
      if (error instanceof KeyError) {
        throw new BackupError('KEY_UNAVAILABLE', `读取 Pi 会话记录失败：${error.code}`)
      }
      throw new BackupError(
        'DATA_INVALID',
        `Pi 会话记录不可读（会话 ${sessionId}）：${error instanceof Error ? error.name : 'unknown'}`,
      )
    }
    if (loaded === null) {
      throw new BackupError('SOURCE_CHANGED', `导出期间 Pi 会话记录缺失（会话 ${sessionId}）`)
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
    return json(payload)
  }
  const result: RecoveryManifestPiTranscript[] = []
  for (const sessionId of [...ids].sort()) {
    // 先检查存在性，避免为不存在的会话创建记录
    let exists: boolean
    try {
      exists = store.readTranscript(sessionId) !== null
    } catch (error) {
      if (error instanceof KeyError) {
        throw new BackupError('KEY_UNAVAILABLE', `读取 Pi 会话记录失败：${error.code}`)
      }
      throw new BackupError(
        'DATA_INVALID',
        `Pi 会话记录不可读（会话 ${sessionId}）：${error instanceof Error ? error.name : 'unknown'}`,
      )
    }
    if (!exists) continue
    if (!SAFE_SESSION_ID.test(sessionId)) {
      throw new BackupError('PATH_INVALID', 'Pi 会话记录会话 ID 非法')
    }
    const loaded = store.readTranscript(sessionId)!
    const path = `pi-transcripts/${sessionId}.json`
    add(path, () => buildData(sessionId))
    result.push({
      sessionId,
      entries: loaded.entries.length,
      chain: loaded.chain,
      bytes: 0,
    })
  }
  return result
}

function collectChangeBackups(
  rootDir: string,
  provider: FileKeyProvider,
  addStream: (
    path: string,
    openChunks: () => Iterable<Buffer>,
  ) => { bytes: number; sha256: string },
): RecoveryManifestChangeBackup[] {
  const base = join(rootDir, 'change-backups')
  if (!existsSync(base)) return []
  const result: RecoveryManifestChangeBackup[] = []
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
      const path = `change-backups/${rel}`
      // 变更备份可能是分块密文（大文件流式）或旧版整信封格式：统一按块迭代读取，
      // 不在导出第一遍把单个超大备份整体读进内存。
      addStream(path, () =>
        (function* () {
          try {
            yield* iterateChangeBackupChunksAt({
              rootDir,
              provider,
              storedPath: full,
            })
          } catch (error) {
            if (error instanceof KeyError) {
              throw new BackupError('KEY_UNAVAILABLE', `读取变更备份失败：${error.code}`)
            }
            if (error instanceof BackupError) throw error
            throw new BackupError(
              'DATA_INVALID',
              `变更备份密文不可读：${error instanceof Error ? error.message : 'unknown'}`,
            )
          }
        })(),
      )
      result.push({ path, bytes: 0, sha256: '' })
    }
  }
  walk(base)
  return result
}

function collectSnapshot(
  rootDir: string,
  provider: FileKeyProvider,
  bundle: EncryptedExperimentStorageBundle,
  now: () => number,
  limits: { maxFiles: number; maxTotalBytes: number; maxFileBytes: number },
  progress?: (progress: RecoveryProgress) => void,
  cancel?: RecoveryCancelToken,
): CollectedSnapshot {
  const entries: CollectedEntry[] = []
  const requiredFiles: RecoveryManifestFileEntry[] = []
  const seen = new Set<string>()
  const sessions: string[] = []
  const attachments: RecoveryManifestAttachment[] = []
  const attachmentMetaHashes = new Map<string, string>()
  const eventHashes = new Map<string, string>()
  let totalBytes = 0
  let hasCjkText = false

  const scanChunkCjk = (
    chunk: Buffer,
    carry: Buffer,
  ): { found: boolean; carry: Buffer } => {
    if (hasCjkText) return { found: true, carry: Buffer.alloc(0) as Buffer }
    const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk
    if (combined.includes(CJK_MESSAGE_MARKER)) return { found: true, carry: Buffer.alloc(0) }
    const keep = Math.max(0, CJK_MESSAGE_MARKER.length - 1)
    return {
      found: false,
      carry: keep > 0 && combined.length > keep ? Buffer.from(combined.subarray(combined.length - keep)) : Buffer.from(combined),
    }
  }
  const addStream = (
    path: string,
    openChunks: () => Iterable<Buffer>,
  ): { bytes: number; sha256: string } => {
    assertNotCancelled(cancel)
    if (seen.has(path)) throw new BackupError('INTEGRITY_FAILED', '导出内容出现重复路径')
    if (entries.length + 1 > limits.maxFiles) {
      throw new BackupError('LIMITS_EXCEEDED', '备份文件数量超过限制')
    }
    const digest = createHash('sha256')
    let bytes = 0
    let cjkCarry: Buffer = Buffer.alloc(0)
    try {
      for (const raw of openChunks()) {
        assertNotCancelled(cancel)
        const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        if (piece.length === 0) continue
        bytes += piece.length
        if (bytes > limits.maxFileBytes) {
          throw new BackupError('LIMITS_EXCEEDED', '单个备份文件超过大小限制')
        }
        if (bytes > limits.maxTotalBytes - totalBytes) {
          throw new BackupError('LIMITS_EXCEEDED', '备份总大小超过限制')
        }
        digest.update(piece)
        if (!hasCjkText) {
          const scanned = scanChunkCjk(piece, cjkCarry)
          cjkCarry = scanned.carry
          if (scanned.found) hasCjkText = true
        }
      }
    } catch (error) {
      if (error instanceof BackupError) throw error
      mapKeyError(error, `读取 ${path}`)
    }
    totalBytes += bytes
    const sha = digest.digest('hex')
    seen.add(path)
    entries.push({ path, bytes, sha256: sha, openChunks })
    requiredFiles.push({ path, bytes, sha256: sha })
    progress?.({
      phase: 'export-collecting',
      processedFiles: entries.length,
      processedBytes: totalBytes,
    })
    return { bytes, sha256: sha }
  }

  const add = (path: string, read: () => Buffer): { bytes: number; sha256: string } => {
    assertNotCancelled(cancel)
    if (seen.has(path)) throw new BackupError('INTEGRITY_FAILED', '导出内容出现重复路径')
    if (entries.length + 1 > limits.maxFiles) {
      throw new BackupError('LIMITS_EXCEEDED', '备份文件数量超过限制')
    }
    let data: Buffer
    try {
      data = read()
    } catch (error) {
      if (error instanceof BackupError) throw error
      mapKeyError(error, `读取 ${path}`)
    }
    if (data.length > limits.maxFileBytes) {
      throw new BackupError('LIMITS_EXCEEDED', '单个备份文件超过大小限制')
    }
    totalBytes += data.length
    if (totalBytes > limits.maxTotalBytes) {
      throw new BackupError('LIMITS_EXCEEDED', '备份总大小超过限制')
    }
    if (!hasCjkText && data.includes(CJK_MESSAGE_MARKER)) hasCjkText = true
    const digest = sha256(data)
    seen.add(path)
    entries.push({ path, bytes: data.length, sha256: digest, read })
    requiredFiles.push({ path, bytes: data.length, sha256: digest })
    progress?.({
      phase: 'export-collecting',
      processedFiles: entries.length,
      processedBytes: totalBytes,
    })
    return { bytes: data.length, sha256: digest }
  }

  // 项目/会话元数据
  const metaState = bundle.metaPersistence.readState?.()
  if (metaState && metaState.kind !== 'ok') {
    if (
      metaState.kind === 'unavailable' &&
      typeof metaState.code === 'string' &&
      metaState.code.startsWith('KEY_')
    ) {
      throw new BackupError('KEY_UNAVAILABLE', `项目元数据因密钥不可用无法读取（${metaState.code}）`)
    }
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
  add('meta/projects.json', () => {
    const current = bundle.metaPersistence.read()
    if (current === null) throw new BackupError('SOURCE_CHANGED', '导出期间项目元数据缺失')
    return Buffer.from(current, 'utf8')
  })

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
    add('memory/memory.json', () => {
      const st = bundle.memoryPersistence.readState()
      if (st.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', '导出期间长期记忆发生变化')
      return Buffer.from(st.text, 'utf8')
    })
  } else if (memoryState.kind !== 'fresh' && memoryState.kind !== 'missing') {
    throw new BackupError('INTEGRITY_FAILED', `长期记忆不可读：${memoryState.kind}`)
  }

  for (const sessionId of sessions) {
    const task = bundle.taskPersistence.read(sessionId)
    if (task.kind === 'ok') {
      add(`tasks/${sessionId}.json`, () => {
        const result = bundle.taskPersistence.read(sessionId)
        if (result.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', `导出期间任务计划变化（${sessionId}）`)
        return json(result.value)
      })
    } else if (task.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `任务计划不可读：${task.code}`)
    }

    const analysis = bundle.analysisPersistence.read(sessionId)
    if (analysis.kind === 'ok') {
      add(`analysis/${sessionId}.json`, () => {
        const result = bundle.analysisPersistence.read(sessionId)
        if (result.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', `导出期间需求分析变化（${sessionId}）`)
        return json(result.state)
      })
    } else if (analysis.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `需求分析不可读：${analysis.code}`)
    }

    const shell = bundle.shellHistoryPersistence.read(sessionId)
    if (shell.kind === 'ok') {
      add(`shell/${sessionId}.json`, () => {
        const result = bundle.shellHistoryPersistence.read(sessionId)
        if (result.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', `导出期间执行记录变化（${sessionId}）`)
        return json(result.value)
      })
    } else if (shell.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `执行记录不可读：${shell.code}`)
    }

    const events = bundle.sessionLog.readRawEventsStrict(sessionId)
    if (events.kind === 'ok') {
      const businessEvents = stripSessionHeader(sessionId, events.events)
      eventHashes.set(sessionId, sha256(json(events.events)))
      add(`events/${sessionId}.json`, () => {
        const current = bundle.sessionLog.readRawEventsStrict(sessionId)
        if (current.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', `导出期间会话事件日志变化（${sessionId}）`)
        return json(stripSessionHeader(sessionId, current.events))
      })
      void businessEvents
    } else if (events.kind === 'damaged') {
      throw new BackupError(
        'DATA_INVALID',
        `会话事件日志存在损坏行（会话 ${sessionId}，损坏行数 ${events.damagedLines.length}）`,
      )
    }

    const thinkingIds = bundle.sessionLog.listThinkingTurnIds(sessionId)
    if (thinkingIds.length > 0) {
      add(`thinking/${sessionId}.json`, () => {
        const ids = bundle.sessionLog.listThinkingTurnIds(sessionId)
        const entries: Array<{ turnId: string; text: string }> = []
        for (const turnId of ids) {
          const thinking = bundle.sessionLog.readThinking(sessionId, turnId)
          if (thinking === null) {
            throw new BackupError('SOURCE_CHANGED', `导出期间思考旁路缺失（${sessionId}/${turnId}）`)
          }
          entries.push({ turnId, text: thinking.text })
        }
        return json(entries)
      })
    }
  }

  // 待办与定时任务
  const todos = bundle.todoPersistence.read()
  if (todos.kind === 'ok') {
    add('todos/todos.json', () => {
      const result = bundle.todoPersistence.read()
      if (result.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', '导出期间项目待办发生变化')
      return json(result.value)
    })
  } else if (todos.kind === 'error') {
    throw new BackupError('INTEGRITY_FAILED', `项目待办不可读：${todos.error.code}`)
  }

  const schedules = bundle.schedulePersistence.read()
  if (schedules.kind === 'ok') {
    add('schedules/schedules.json', () => {
      const result = bundle.schedulePersistence.read()
      if (result.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', '导出期间定时任务发生变化')
      return json(result.value)
    })
  } else if (schedules.kind === 'error') {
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
    const metaAdded = add(`attachments/meta/${sessionId}.json`, () => {
      const result = bundle.attachmentsPersistence.readMetadata(sessionId)
      if (result.kind !== 'ok') throw new BackupError('SOURCE_CHANGED', `导出期间附件索引变化（${sessionId}）`)
      return json(validateAttachmentMeta(sessionId, result.value).raw)
    })
    attachmentMetaHashes.set(sessionId, metaAdded.sha256)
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
      const blobPath = `attachments/blob/${sessionId}/${item.id}.bin`
      let added: { bytes: number; sha256: string }
      if (bundle.attachmentsPersistence.iterateBlobChunks) {
        const iterate = bundle.attachmentsPersistence.iterateBlobChunks
        added = addStream(blobPath, () => iterate.call(bundle.attachmentsPersistence, sessionId, item.id))
        if (added.bytes !== item.size) {
          throw new BackupError(
            'ATTACHMENT_CONTENT_MISMATCH',
            `附件正文长度与登记不一致（会话 ${sessionId}，附件 ${item.id}）`,
          )
        }
      } else {
        const readBlob = (): Buffer => {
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
          return data
        }
        added = add(blobPath, readBlob)
      }
      attachments.push({
        sessionId,
        attachmentId: item.id,
        bytes: added.bytes,
        sha256: added.sha256,
        metadataSize: item.size,
        kind: item.kind,
        source: item.source,
      })
    }
  }

  // 统一加密业务存储（逐文件惰性读取，内存中仅保留一个文件）
  const stores = storeOf(bundle)
  for (const area of STORE_AREAS) {
    const storage = stores[area]
    let fileList: string[]
    try {
      fileList = storage.list()
    } catch (error) {
      mapKeyError(error, `列出 ${area} 存储`)
    }
    for (const relRaw of [...fileList].sort()) {
      const rel = validateStoreRel(relRaw)
      if (rel.endsWith('.tmp')) continue
      const kind = isDocPath(area, rel) ? 'doc' : 'blob'
      if (kind === 'blob') {
        const iterate = storage.iterateBlobChunks
        addStream(`stores/${area}/${kind}/${rel}`, () => iterate.call(storage, rel))
      } else {
        const readStoreFile = (): Buffer => {
          try {
            return storage.read(rel)
          } catch (error) {
            mapKeyError(error, `导出 ${area}/${rel}`)
          }
        }
        add(`stores/${area}/${kind}/${rel}`, readStoreFile)
      }
    }
  }

  // Pi transcript 与文件撤销备份（惰性读取）
  const piTranscripts = collectPiTranscripts(rootDir, provider, now, sessions, add)
  const changeBackups = collectChangeBackups(rootDir, provider, addStream)

  // 回填 Pi transcript / 变更备份的字节数与摘要（由 entries 映射）
  const byPath = new Map(entries.map((e) => [e.path, e]))
  for (const transcript of piTranscripts) {
    const entry = byPath.get(`pi-transcripts/${transcript.sessionId}.json`)!
    transcript.bytes = entry.bytes
  }
  for (const backup of changeBackups) {
    const entry = byPath.get(backup.path)!
    backup.bytes = entry.bytes
    backup.sha256 = entry.sha256
  }

  return {
    entries,
    requiredFiles,
    sessions,
    attachments,
    piTranscripts,
    changeBackups,
    hasCjkText,
    consistency: { metaText: meta, attachmentMeta: attachmentMetaHashes, events: eventHashes },
  }
}

/**
 * 导出一致性快照复核：确认读取期间项目元数据、附件索引与会话事件未发生变化。
 * 其余文件在归档流式写出时逐项重新计算 SHA-256 与第一遍比对，变化即拒绝写出。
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
  let consistentSnapshot: ConsistentSnapshotHandle
  try {
    // 短写锁内建立一致快照目录（只做硬链接/写时复制克隆，不做解密或哈希），
    // 随后整个导出只读取快照：Agent 可继续流式写入，不会捕获跨文件事务中间态。
    consistentSnapshot = captureConsistentStorageSnapshot(rootDir)
  } catch (error) {
    if (error instanceof StorageWriteLockError) {
      throw new BackupError(
        'SOURCE_CHANGED',
        '源存储正在执行写入事务，无法在限定时间内建立一致快照，请稍后重试',
      )
    }
    mapKeyError(error, '建立一致存储快照')
  }
  const exportRootDir = consistentSnapshot!.snapshotRoot
  try {
  let bundle: EncryptedExperimentStorageBundle
  try {
    bundle = createEncryptedExperimentStorage({ rootDir: exportRootDir, provider: options.provider, now })
  } catch (error) {
    mapKeyError(error, '打开源加密存储')
  }

  let snapshot: CollectedSnapshot
  try {
    options.progress?.({ phase: 'export-preparing' })
    assertNotCancelled(options.cancel)
    snapshot = collectSnapshot(
      exportRootDir,
      options.provider,
      bundle,
      now,
      limits,
      options.progress,
      options.cancel,
    )
    assertSnapshotUnchanged(bundle, snapshot)
    assertNotCancelled(options.cancel)
  } catch (error) {
    try {
      bundle.storage.close?.()
    } catch {
      /* 释放失败不掩盖原始导出错误 */
    }
    mapKeyError(error, '导出恢复材料')
  }

  const createdAt = now()
  const requiredFiles: RecoveryManifestFileEntry[] = [...snapshot.requiredFiles].sort((a, b) =>
    a.path.localeCompare(b.path),
  )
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
  const formatBytes = json({
    format: EXPERIMENT_RECOVERY_FORMAT,
    v: EXPERIMENT_RECOVERY_VERSION,
    schemaVersion: manifest.storageSchemaVersion,
    createdAt,
    sessions: snapshot.sessions,
    manifestSha256: manifestDigest,
  })
  let hasCjkText = snapshot.hasCjkText
  if (!hasCjkText && (manifestBytes.includes(CJK_MESSAGE_MARKER) || formatBytes.includes(CJK_MESSAGE_MARKER))) {
    hasCjkText = true
  }
  const businessEntries: CollectedEntry[] = [...snapshot.entries].sort((a, b) =>
    a.path.localeCompare(b.path),
  )
  const totalStreamFiles = businessEntries.length + 2
  let writtenFiles = 0
  let writtenBytes = 0
  const emitWriteProgress = (): void => {
    options.progress?.({
      phase: 'export-writing-archive',
      processedFiles: writtenFiles,
      totalFiles: totalStreamFiles,
      processedBytes: writtenBytes,
      totalBytes: manifest.totalBytes + manifestBytes.length + formatBytes.length,
    })
  }
  const wrapLoader = (entry: { path: string; bytes: number; read: () => Buffer }) => (): Buffer => {
    assertNotCancelled(options.cancel)
    const data = entry.read()
    writtenFiles += 1
    writtenBytes += data.length
    emitWriteProgress()
    return data
  }
  const wrapStreamChunks = (
    path: string,
    openChunks: () => Iterable<Buffer>,
  ): (() => Iterable<Buffer>) => {
    return function* () {
      writtenFiles += 1
      let sinceProgress = 0
      for (const piece of openChunks()) {
        assertNotCancelled(options.cancel)
        writtenBytes += piece.length
        sinceProgress += piece.length
        if (sinceProgress >= 1024 * 1024) {
          sinceProgress = 0
          emitWriteProgress()
        }
        yield piece
      }
      emitWriteProgress()
    }
  }
  const streamEntries = [
    {
      path: 'manifest.json',
      bytes: manifestBytes.length,
      sha256: manifestDigest,
      read: wrapLoader({ path: 'manifest.json', bytes: manifestBytes.length, read: () => manifestBytes }),
    },
    {
      path: 'format.json',
      bytes: formatBytes.length,
      sha256: sha256(formatBytes),
      read: wrapLoader({ path: 'format.json', bytes: formatBytes.length, read: () => formatBytes }),
    },
    ...businessEntries.map((entry) =>
      entry.openChunks
        ? {
            path: entry.path,
            bytes: entry.bytes,
            sha256: entry.sha256,
            openChunks: wrapStreamChunks(entry.path, entry.openChunks),
          }
        : {
            path: entry.path,
            bytes: entry.bytes,
            sha256: entry.sha256,
            read: wrapLoader({ ...entry, read: entry.read! }),
          },
    ),
  ]

  const outputFile = resolve(options.outputFile)
  mkdirSync(dirname(outputFile), { recursive: true, mode: 0o700 })
  const partialFile = `${outputFile}.partial-${randomUUID()}`
  let bytes: number
  let fileCount: number
  try {
    const archive = createEncryptedArchiveStreamed({
      entries: streamEntries,
      outputFile: partialFile,
      passphrase: options.passphrase,
      sourceInstanceId: options.provider.instanceId,
      summary: {
        fileCount: streamEntries.length,
        totalBytes: streamEntries.reduce((sum, entry) => sum + entry.bytes, 0),
        hasCjkText,
      },
      now,
      limits: {
        maxFiles: limits.maxFiles,
        maxTotalBytes: limits.maxTotalBytes,
        maxPathLength: 1024,
      },
    })
    bytes = archive.bytes
    fileCount = archive.fileCount
    // 导出后重新流式打开归档校验完整性、清单引用与必要内容（不将全部内容载入内存）。
    const verifiedPlan = scanRecoveryArchivePlan(
      partialFile,
      options.passphrase,
      { maxFiles: limits.maxFiles, maxTotalBytes: limits.maxTotalBytes },
      (p) => options.progress?.({ ...p, phase: 'export-verifying-archive' }),
      options.cancel,
    )
    if (fileCount !== streamEntries.length) {
      throw new BackupError('INTEGRITY_FAILED', '导出归档文件数量与预期不一致')
    }
    if (verifiedPlan.manifest.requiredFiles.length !== requiredFiles.length) {
      throw new BackupError('INTEGRITY_FAILED', '导出归档业务文件数量与预期不一致')
    }
    assertNotCancelled(options.cancel)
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
  } finally {
    try {
      bundle.storage.close?.()
    } catch {
      /* 句柄释放失败不影响已完成/已报错的导出结果 */
    }
  }
  return {
    bytes,
    fileCount,
    sessions: snapshot.sessions,
    formatVersion: EXPERIMENT_RECOVERY_VERSION,
    manifest,
  }
  } finally {
    consistentSnapshot?.dispose()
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

interface EmptyTargetSnapshot {
  existed: boolean
  dev?: string
  ino?: string
}

function assertEmptyTarget(rootDir: string): EmptyTargetSnapshot {
  let lst
  try {
    lst = lstatSync(rootDir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { existed: false }
    throw new BackupError('RESTORE_IO_FAILED', `无法检查恢复目标（${code ?? 'unknown'}）`)
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new BackupError('RESTORE_CONFLICT', '恢复目标不是普通目录，拒绝覆盖')
  }
  if (readdirSync(rootDir).length > 0) {
    throw new BackupError('RESTORE_CONFLICT', '恢复目标已有数据，拒绝覆盖；请恢复到新的安装目录')
  }
  return { existed: true, dev: String(lst.dev), ino: String(lst.ino) }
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

interface ArchivePlanStoreFile {
  path: string
  area: StoreArea
  rel: string
  doc: boolean
  bytes: number
  sha256: string
}

interface ArchivePlan {
  manifest: RecoveryManifest
  sessions: string[]
  requiredByPath: Map<string, RecoveryManifestFileEntry>
  metaSha: string
  memorySha?: string
  todosSha?: string
  schedulesSha?: string
  taskSessions: Set<string>
  analysisSessions: Set<string>
  shellSessions: Set<string>
  eventSessions: Set<string>
  thinkingSessions: Set<string>
  attachmentMetaSessions: Set<string>
  attachmentsBySession: Map<string, Map<string, RecoveryManifestAttachment>>
  storeFiles: ArchivePlanStoreFile[]
  storeByArea: Map<StoreArea, Map<string, ArchivePlanStoreFile>>
  piTranscripts: Map<string, RecoveryManifestPiTranscript>
  changeBackups: Map<string, RecoveryManifestChangeBackup>
  filePaths: Set<string>
}

function parseJsonData(data: Buffer, path: string): unknown {
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    throw new BackupError('DATA_INVALID', `归档 JSON 内容无效：${path}`)
  }
}

/**
 * 第一遍流式扫描归档：不保留任何业务文件正文，只校验归档加密认证、
 * 外层清单完整性、恢复 manifest/format 以及文件路径分类与引用关系。
 */
function scanRecoveryArchivePlan(
  archiveFile: string,
  passphrase: string,
  limits?: { maxFiles?: number; maxTotalBytes?: number },
  progress?: (progress: RecoveryProgress) => void,
  cancel?: RecoveryCancelToken,
): ArchivePlan {
  let manifestBuf: Buffer | null = null
  let formatBuf: Buffer | null = null
  const controlChunks = new Map<string, Buffer[]>()
  const filePaths = new Set<string>()
  const streamResult = readEncryptedArchiveStreamed(
    archiveFile,
    passphrase,
    {
      onFileStart(path) {
        assertNotCancelled(cancel)
        filePaths.add(path)
        if (CONTROL_FILES.has(path)) controlChunks.set(path, [])
      },
      onFileChunk(path, chunk) {
        if (CONTROL_FILES.has(path)) controlChunks.get(path)!.push(chunk)
      },
      onFileEnd(path) {
        assertNotCancelled(cancel)
        progress?.({ phase: 'restore-scanning', processedFiles: filePaths.size })
        if (path === 'manifest.json') {
          manifestBuf = Buffer.concat(controlChunks.get(path) ?? [])
          controlChunks.delete(path)
        } else if (path === 'format.json') {
          formatBuf = Buffer.concat(controlChunks.get(path) ?? [])
          controlChunks.delete(path)
        }
      },
    },
    {
      maxFiles: limits?.maxFiles ?? RECOVERY_DEFAULT_MAX_FILES,
      maxTotalBytes: limits?.maxTotalBytes ?? RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
      maxPathLength: 1024,
    },
  )
  const formatRaw = formatBuf as Buffer | null
  if (!formatRaw) throw new BackupError('FORMAT_UNSUPPORTED', '不是 Nioma 加密实验恢复材料')
  let format: Record<string, unknown>
  try {
    const parsed = JSON.parse(formatRaw.toString('utf8')) as unknown
    if (!isPlainObject(parsed)) throw new Error('not object')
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
  const manifestRaw = manifestBuf as Buffer | null
  if (!manifestRaw) throw new BackupError('MANIFEST_INVALID', '恢复材料缺少备份 manifest')
  if (typeof format.manifestSha256 !== 'string' || sha256(manifestRaw) !== format.manifestSha256) {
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

  const requiredByPath = new Map<string, RecoveryManifestFileEntry>()
  for (const entry of manifest.requiredFiles) requiredByPath.set(entry.path, entry)
  const expectedPaths = new Set<string>([...CONTROL_FILES, ...requiredByPath.keys()])
  for (const path of filePaths) {
    if (!expectedPaths.has(path)) {
      throw new BackupError('INTEGRITY_FAILED', `归档包含清单外文件：${path}`)
    }
  }
  for (const entry of manifest.requiredFiles) {
    if (!filePaths.has(entry.path)) {
      throw new BackupError('INTEGRITY_FAILED', `归档缺少必需文件：${entry.path}`)
    }
  }
  // 外层归档清单（真实文件哈希）与恢复 manifest 声明必须一致
  const outerFiles = new Map(streamResult.manifest.files.map((f) => [f.path, f]))
  for (const entry of manifest.requiredFiles) {
    const outer = outerFiles.get(entry.path)
    if (!outer || outer.bytes !== entry.bytes || outer.sha256 !== entry.sha256) {
      throw new BackupError('INTEGRITY_FAILED', `归档文件完整性校验失败：${entry.path}`)
    }
  }

  const plan: ArchivePlan = {
    manifest,
    sessions: manifest.sessions,
    requiredByPath,
    metaSha: '',
    taskSessions: new Set(),
    analysisSessions: new Set(),
    shellSessions: new Set(),
    eventSessions: new Set(),
    thinkingSessions: new Set(),
    attachmentMetaSessions: new Set(),
    attachmentsBySession: new Map(),
    storeFiles: [],
    storeByArea: new Map(),
    piTranscripts: new Map(),
    changeBackups: new Map(),
    filePaths,
  }
  const blobPaths = new Map<string, RecoveryManifestFileEntry>()
  for (const entry of manifest.requiredFiles) {
    const path = entry.path
    if (path === 'meta/projects.json') {
      plan.metaSha = entry.sha256
      continue
    }
    if (path === 'memory/memory.json') {
      plan.memorySha = entry.sha256
      continue
    }
    if (path === 'todos/todos.json') {
      plan.todosSha = entry.sha256
      continue
    }
    if (path === 'schedules/schedules.json') {
      plan.schedulesSha = entry.sha256
      continue
    }
    let match: RegExpMatchArray | null
    if ((match = path.match(/^tasks\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      plan.taskSessions.add(match[1]!)
      continue
    }
    if ((match = path.match(/^analysis\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      plan.analysisSessions.add(match[1]!)
      continue
    }
    if ((match = path.match(/^shell\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      plan.shellSessions.add(match[1]!)
      continue
    }
    if ((match = path.match(/^events\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      plan.eventSessions.add(match[1]!)
      continue
    }
    if ((match = path.match(/^thinking\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      plan.thinkingSessions.add(match[1]!)
      continue
    }
    if ((match = path.match(/^attachments\/meta\/([^/]+)\.json$/))) {
      requireSession(manifest, match[1]!, path)
      plan.attachmentMetaSessions.add(match[1]!)
      continue
    }
    if ((match = path.match(/^attachments\/blob\/([^/]+)\/([^/]+)\.bin$/))) {
      const sessionId = match[1]!
      const attachmentId = match[2]!
      if (!SAFE_SESSION_ID.test(sessionId) || !SAFE_ATTACHMENT_ID.test(attachmentId)) {
        throw new BackupError('PATH_INVALID', '附件正文路径非法')
      }
      blobPaths.set(`${sessionId}/${attachmentId}`, entry)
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
      const storeFile: ArchivePlanStoreFile = {
        path,
        area,
        rel,
        doc,
        bytes: entry.bytes,
        sha256: entry.sha256,
      }
      plan.storeFiles.push(storeFile)
      let areaMap = plan.storeByArea.get(area)
      if (!areaMap) {
        areaMap = new Map()
        plan.storeByArea.set(area, areaMap)
      }
      areaMap.set(rel, storeFile)
      continue
    }
    if ((match = path.match(/^pi-transcripts\/([^/]+)\.json$/))) {
      const sessionId = match[1]!
      if (!SAFE_SESSION_ID.test(sessionId)) {
        throw new BackupError('PATH_INVALID', 'Pi 会话记录路径非法')
      }
      const declared = manifest.piTranscripts.find((t) => t.sessionId === sessionId)
      if (!declared) {
        throw new BackupError('MANIFEST_INVALID', '归档包含未在 manifest 声明的 Pi 会话记录')
      }
      plan.piTranscripts.set(sessionId, declared)
      continue
    }
    if (path.startsWith('change-backups/')) {
      plan.changeBackups.set(path, { path, bytes: entry.bytes, sha256: entry.sha256 })
      continue
    }
    throw new BackupError('DATA_INVALID', `归档包含未识别的业务文件路径：${path}`)
  }

  if (!plan.metaSha) {
    throw new BackupError('INTEGRITY_FAILED', '恢复材料缺少项目元数据')
  }

  // 附件引用双向一致性（manifest ↔ 必需文件集合）
  const manifestAttachmentKeys = new Set<string>()
  for (const entry of manifest.attachments) {
    const key = `${entry.sessionId}/${entry.attachmentId}`
    manifestAttachmentKeys.add(key)
    const blobEntry = blobPaths.get(key)
    if (!blobEntry) {
      throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文，拒绝恢复')
    }
    if (blobEntry.bytes !== entry.bytes || blobEntry.sha256 !== entry.sha256) {
      throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '附件正文完整性校验失败')
    }
    if (!plan.requiredByPath.has(`attachments/meta/${entry.sessionId}.json`)) {
      throw new BackupError('ATTACHMENT_META_INVALID', '备份 manifest 引用了缺失的附件索引')
    }
    let map = plan.attachmentsBySession.get(entry.sessionId)
    if (!map) {
      map = new Map()
      plan.attachmentsBySession.set(entry.sessionId, map)
    }
    map.set(entry.attachmentId, entry)
  }
  for (const [key] of blobPaths) {
    if (!manifestAttachmentKeys.has(key)) {
      throw new BackupError('ATTACHMENT_META_INVALID', '归档包含未被附件索引引用的悬空正文')
    }
  }
  for (const declared of manifest.piTranscripts) {
    if (!plan.piTranscripts.has(declared.sessionId)) {
      throw new BackupError('INTEGRITY_FAILED', '归档缺少 manifest 声明的 Pi 会话记录')
    }
  }
  for (const entry of manifest.changeBackups) {
    const required = requiredByPath.get(entry.path)
    if (!required) {
      throw new BackupError('INTEGRITY_FAILED', '归档缺少 manifest 声明的变更备份')
    }
    if (required.bytes !== entry.bytes || required.sha256 !== entry.sha256) {
      throw new BackupError('INTEGRITY_FAILED', '变更备份内容校验失败')
    }
  }
  return plan
}

/**
 * 第二遍流式恢复：逐文件解密、校验、写入 staging；内存中只保留当前文件。
 * 目标目录尚未触碰（写入发生在独立 staging）。
 */
function restoreArchiveEntriesToStaging(
  plan: ArchivePlan,
  archiveFile: string,
  passphrase: string,
  stagingDir: string,
  stagingProvider: FileKeyProvider,
  bundle: EncryptedExperimentStorageBundle,
  now: () => number,
  restoredAt: number,
  progress?: (progress: RecoveryProgress) => void,
  cancel?: RecoveryCancelToken,
): { restoredHashes: Record<string, string> } {
  const hasChangeBackups = plan.changeBackups.size > 0
  if (hasChangeBackups) {
    stagingProvider.getOrCreateKey('change-backups', { create: true })
  }
  const stores = storeOf(bundle)
  const transcriptStore = new EncryptedPiTranscriptStore({
    rootDir: stagingDir,
    provider: stagingProvider,
    now,
  })
  const attachmentMetaParsed = new Map<
    string,
    { items: Array<{ id: string; size: number; kind: string; source: string }> }
  >()
  const blobSizes = new Map<string, number>()
  const restoredHashes: Record<string, string> = {}
  let currentPath = ''
  let chunks: Buffer[] | null = null
  const blobSinkState: {
    current: {
      kind: 'attachment' | 'store'
      sessionId: string
      attachmentId: string
      sink: { write(chunk: Buffer): void; finish(): void; abort(): void }
    } | null
  } = { current: null }
  let seenFiles = 0
  let processedStagingBytes = 0

  const dispatch = (path: string, data: Buffer): void => {
    if (path === 'meta/projects.json') {
      const text = data.toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new BackupError('DATA_INVALID', '项目元数据格式无效')
      }
      if (!isPlainObject(parsed)) throw new BackupError('DATA_INVALID', '项目元数据格式无效')
      // 跨安装恢复：保留历史项目记录与业务数据，但项目根与外部引用全部降级为
      // 待重新绑定/待逐项重新授权（当前安装身份重新保护，不继承旧设备授权）。
      const transformed = markRestoredProjectsMetaForReauthorization(text, {
        targetInstallationId: stagingProvider.instanceId,
        restoredAt,
      })
      const transformedBuf = Buffer.from(transformed, 'utf8')
      bundle.metaPersistence.write(transformed)
      // 验证阶段比较的是恢复后实际写入内容（授权降级后的元数据），而非归档原文。
      plan.metaSha = sha256(transformedBuf)
      restoredHashes['meta/projects.json'] = plan.metaSha
      return
    }
    if (path === 'memory/memory.json') {
      const text = data.toString('utf8')
      try {
        JSON.parse(text)
      } catch {
        throw new BackupError('DATA_INVALID', '长期记忆内容格式无效')
      }
      bundle.memoryPersistence.write(text)
      return
    }
    if (path === 'todos/todos.json') {
      bundle.todoPersistence.write(parseJsonData(data, path) as never)
      return
    }
    if (path === 'schedules/schedules.json') {
      const raw = parseJsonData(data, path)
      // 跨安装恢复后定时任务一律暂停并标记需确认/重新授权，不自动补跑旧任务。
      const prepared = prepareRestoredScheduleFile(raw, { restoredAt })
      bundle.schedulePersistence.write(prepared.value as never)
      if (prepared.changed) {
        plan.schedulesSha = sha256(json(prepared.value))
        restoredHashes['schedules/schedules.json'] = plan.schedulesSha
      }
      return
    }
    let match: RegExpMatchArray | null
    if ((match = path.match(/^tasks\/([^/]+)\.json$/))) {
      bundle.taskPersistence.write(match[1]!, parseJsonData(data, path) as never)
      return
    }
    if ((match = path.match(/^analysis\/([^/]+)\.json$/))) {
      bundle.analysisPersistence.write(parseJsonData(data, path) as never)
      return
    }
    if ((match = path.match(/^shell\/([^/]+)\.json$/))) {
      bundle.shellHistoryPersistence.write(match[1]!, parseJsonData(data, path) as never)
      return
    }
    if ((match = path.match(/^events\/([^/]+)\.json$/))) {
      const parsed = parseJsonData(data, path)
      if (!Array.isArray(parsed) || !parsed.every((e) => isPlainObject(e))) {
        throw new BackupError('DATA_INVALID', '会话事件日志格式无效')
      }
      if (parsed.some((e) => (e as Record<string, unknown>).type === 'session/header')) {
        throw new BackupError('DATA_INVALID', '归档事件日志不应包含存储格式头部记录')
      }
      bundle.sessionLog.appendRawEvents(match[1]!, parsed as Array<Record<string, unknown>>)
      return
    }
    if ((match = path.match(/^thinking\/([^/]+)\.json$/))) {
      const parsed = parseJsonData(data, path)
      if (
        !Array.isArray(parsed) ||
        !parsed.every(
          (entry) =>
            isPlainObject(entry) &&
            typeof entry.turnId === 'string' &&
            typeof entry.text === 'string',
        )
      ) {
        throw new BackupError('DATA_INVALID', '会话思考旁路格式无效')
      }
      for (const entry of parsed as Array<{ turnId: string; text: string }>) {
        bundle.sessionLog.appendThinkingForRecovery(match[1]!, entry.turnId, entry.text)
      }
      return
    }
    if ((match = path.match(/^attachments\/meta\/([^/]+)\.json$/))) {
      const sessionId = match[1]!
      const validated = validateAttachmentMeta(sessionId, parseJsonData(data, path))
      bundle.attachmentsPersistence.writeMetadata(sessionId, validated.raw as never)
      attachmentMetaParsed.set(sessionId, {
        items: validated.items.map((item) => ({
          id: item.id,
          size: item.size,
          kind: item.kind,
          source: item.source,
        })),
      })
      return
    }
    if ((match = path.match(/^attachments\/blob\/([^/]+)\/([^/]+)\.bin$/))) {
      const sessionId = match[1]!
      const attachmentId = match[2]!
      bundle.attachmentsPersistence.writeBlob(sessionId, attachmentId, data)
      blobSizes.set(`${sessionId}/${attachmentId}`, data.length)
      return
    }
    if ((match = path.match(/^stores\/([^/]+)\/(doc|blob)\/(.+)$/))) {
      const area = match[1] as StoreArea
      const doc = match[2] === 'doc'
      const rel = match[3]!
      if (doc) stores[area].write(rel, data)
      else stores[area].writeBlob(rel, data)
      return
    }
    if ((match = path.match(/^pi-transcripts\/([^/]+)\.json$/))) {
      const sessionId = match[1]!
      const parsed = parseJsonData(data, path)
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
      const declared = plan.piTranscripts.get(sessionId)
      if (!declared) {
        throw new BackupError('MANIFEST_INVALID', '归档包含未在 manifest 声明的 Pi 会话记录')
      }
      if (declared.entries !== parsed.entries.length) {
        throw new BackupError('DATA_INVALID', 'Pi 会话记录条目数与 manifest 不一致')
      }
      if (declared.chain !== parsed.chain) {
        throw new BackupError('INTEGRITY_FAILED', 'Pi 会话记录链摘要与 manifest 不一致')
      }
      const written = transcriptStore.writeNewTranscript(
        sessionId,
        parsed.header as never,
        parsed.entries as never,
      )
      if (written.chain !== parsed.chain) {
        throw new BackupError('INTEGRITY_FAILED', 'Pi 会话记录重建链摘要不一致')
      }
      return
    }
    if (path.startsWith('change-backups/')) {
      const rel = path.slice('change-backups/'.length)
      const full = join(stagingDir, 'change-backups', ...rel.split('/'))
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 })
      if (rel === 'journal.json' || rel.endsWith('/journal.json')) {
        const legacyStore = new EncryptedStore({
          dir: dirname(full),
          provider: stagingProvider,
          purpose: 'change-backups',
        })
        legacyStore.writeFile(basename(full), data)
      } else {
        writeChangeBackupFileAt({
          rootDir: stagingDir,
          provider: stagingProvider,
          targetPath: full,
          content: data,
        })
      }
      return
    }
    throw new BackupError('DATA_INVALID', `归档包含未识别的业务文件路径：${path}`)
  }

  try {
    readEncryptedArchiveStreamed(
      archiveFile,
      passphrase,
      {
        onFileStart(path) {
          assertNotCancelled(cancel)
          currentPath = path
          blobSinkState.current = null
          if (CONTROL_FILES.has(path)) {
            chunks = null
            return
          }
          const attachmentMatch = path.match(/^attachments\/blob\/([^/]+)\/([^/]+)\.bin$/)
          if (
            attachmentMatch &&
            bundle.attachmentsPersistence.createBlobSink &&
            SAFE_SESSION_ID.test(attachmentMatch[1]!) &&
            SAFE_ATTACHMENT_ID.test(attachmentMatch[2]!)
          ) {
            const sessionId = attachmentMatch[1]!
            const attachmentId = attachmentMatch[2]!
            const sink = bundle.attachmentsPersistence.createBlobSink(sessionId, attachmentId)
            blobSinkState.current = { kind: 'attachment', sessionId, attachmentId, sink }
            chunks = null
            return
          }
          const storeMatch = path.match(/^stores\/([^/]+)\/blob\/(.+)$/)
          if (storeMatch && STORE_AREAS.includes(storeMatch[1] as StoreArea)) {
            const area = storeMatch[1] as StoreArea
            const rel = validateStoreRel(storeMatch[2]!)
            const sink = stores[area].createBlobSink(rel)
            blobSinkState.current = { kind: 'store', sessionId: area, attachmentId: rel, sink }
            chunks = null
            return
          }
          if (path.startsWith('change-backups/')) {
            const rel = validateStoreRel(path.slice('change-backups/'.length))
            if (rel === 'journal.json' || rel.endsWith('/journal.json')) {
              chunks = []
              return
            }
            const full = join(stagingDir, 'change-backups', ...rel.split('/'))
            const dir = dirname(full)
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            const sink = createEncryptedFileStorage({
              rootDir: stagingDir,
              dir,
              provider: stagingProvider,
              purpose: 'change-backups',
            }).createBlobSink(basename(full))
            blobSinkState.current = {
              kind: 'store',
              sessionId: 'change-backups',
              attachmentId: rel,
              sink,
            }
            chunks = null
            return
          }
          chunks = []
        },
        onFileChunk(path, chunk) {
          if (path !== currentPath) throw new BackupError('INTEGRITY_FAILED', '备份文件流顺序异常')
          assertNotCancelled(cancel)
          if (blobSinkState.current) {
            blobSinkState.current.sink.write(chunk)
            return
          }
          if (chunks !== null) chunks.push(chunk)
        },
        onFileEnd(path, bytes, digest) {
          assertNotCancelled(cancel)
          seenFiles += 1
          processedStagingBytes += bytes
          progress?.({
            phase: 'restore-staging',
            processedFiles: seenFiles,
            totalFiles: plan.filePaths.size,
            processedBytes: processedStagingBytes,
          })
          const entry = plan.requiredByPath.get(path)
          if (entry) {
            if (bytes !== entry.bytes || digest !== entry.sha256) {
              blobSinkState.current?.sink.abort()
              blobSinkState.current = null
              throw new BackupError('INTEGRITY_FAILED', `归档文件完整性校验失败：${path}`)
            }
          } else if (!CONTROL_FILES.has(path)) {
            blobSinkState.current?.sink.abort()
            blobSinkState.current = null
            throw new BackupError('INTEGRITY_FAILED', `归档包含清单外文件：${path}`)
          }
          if (blobSinkState.current) {
            try {
              blobSinkState.current.sink.finish()
            } catch (error) {
              blobSinkState.current.sink.abort()
              blobSinkState.current = null
              if (error instanceof BackupError) throw error
              throw new BackupError(
                'RESTORE_IO_FAILED',
                `流式写入 ${path} 失败：${error instanceof Error ? error.message : String(error)}`,
              )
            }
            if (blobSinkState.current.kind === 'attachment') {
              blobSizes.set(`${blobSinkState.current.sessionId}/${blobSinkState.current.attachmentId}`, bytes)
            }
            blobSinkState.current = null
            chunks = null
            return
          }
          if (chunks !== null) {
            const data = Buffer.concat(chunks)
            chunks = null
            dispatch(path, data)
          }
        },
      },
      {
        maxFiles: RECOVERY_DEFAULT_MAX_FILES,
        maxTotalBytes: RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
        maxPathLength: 1024,
      },
    )
  } catch (error) {
    if (blobSinkState.current) {
      try {
        blobSinkState.current.sink.abort()
      } catch {
        /* ignore */
      }
      blobSinkState.current = null
    }
    throw error
  }

  // 附件引用交叉校验（manifest ↔ 元数据 ↔ 正文）
  const manifestAttachmentKeys = new Set<string>()
  for (const entry of plan.manifest.attachments) {
    const key = `${entry.sessionId}/${entry.attachmentId}`
    manifestAttachmentKeys.add(key)
    const meta = attachmentMetaParsed.get(entry.sessionId)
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
    if (!blobSizes.has(key)) {
      throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文，拒绝恢复')
    }
    if (blobSizes.get(key) !== item.size) {
      throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '附件正文长度与登记不一致')
    }
  }
  for (const [key] of blobSizes) {
    if (!manifestAttachmentKeys.has(key)) {
      throw new BackupError('ATTACHMENT_META_INVALID', '归档包含未被附件索引引用的悬空正文')
    }
  }
  for (const [sessionId, meta] of attachmentMetaParsed) {
    for (const item of meta.items) {
      const key = `${sessionId}/${item.id}`
      if (!plan.requiredByPath.has(`attachments/blob/${sessionId}/${item.id}.bin`)) {
        throw new BackupError('ATTACHMENT_BLOB_MISSING', '归档缺少必需附件正文，拒绝恢复')
      }
    }
  }
  return { restoredHashes }
}

function verifyRestoredInstallation(
  rootDir: string,
  provider: FileKeyProvider,
  now: () => number,
  plan: ArchivePlan,
): RecoveryVerifiedCounts {
  const bundle = createEncryptedExperimentStorage({ rootDir, provider, now })
  try {
    const stores = storeOf(bundle)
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
    const requiredSha = (path: string): string => {
      const entry = plan.requiredByPath.get(path)
      if (!entry) throw new BackupError('INTEGRITY_FAILED', `恢复校验缺少清单条目：${path}`)
      return entry.sha256
    }
    const hashStream = (chunks: Iterable<Buffer>): { bytes: number; sha256: string } => {
      const digest = createHash('sha256')
      let bytes = 0
      for (const piece of chunks) {
        bytes += piece.length
        digest.update(piece)
      }
      return { bytes, sha256: digest.digest('hex') }
    }

    const metaState = bundle.metaPersistence.readState?.()
    if (!metaState) throw new BackupError('INTEGRITY_FAILED', '恢复后元数据不可读')
    if (metaState.kind !== 'ok') {
      const metaCode = 'code' in metaState ? metaState.code : undefined
      if (metaCode === 'KEY_UNAVAILABLE' || metaCode === 'KEY_DENIED') {
        throw new BackupError('KEY_UNAVAILABLE', `恢复后元数据因密钥不可用无法读取（${metaCode}）`)
      }
      throw new BackupError('INTEGRITY_FAILED', '恢复后元数据不可读')
    }
    if (sha256(Buffer.from(metaState.text, 'utf8')) !== plan.metaSha) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后项目元数据内容不一致')
    }
    counts.requiredFiles += 1
    const projectStore = bundle.projectStoreFactory('/nioma-recovery-verify')
    const actualSessions = projectStore
      .listAllSessions()
      .map((s) => s.id)
      .sort()
    if (!isDeepStrictEqual(actualSessions, plan.sessions)) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后会话清单与归档不一致')
    }
    counts.sessions = actualSessions.length
    const projectApi = projectStore as unknown as { listProjects?: () => unknown[] }
    counts.projects = projectApi.listProjects?.().length ?? 0

    if (plan.memorySha !== undefined) {
      const state = bundle.memoryPersistence.readState()
      if (
        state.kind !== 'ok' ||
        sha256(Buffer.from(state.text, 'utf8')) !== requiredSha('memory/memory.json')
      ) {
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

    for (const sessionId of plan.taskSessions) {
      const result = bundle.taskPersistence.read(sessionId)
      if (
        result.kind !== 'ok' ||
        sha256(json(result.value)) !== requiredSha(`tasks/${sessionId}.json`)
      ) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后任务计划内容不一致')
      }
      counts.tasks += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of plan.sessions) {
      if (!plan.taskSessions.has(sessionId)) {
        if (bundle.taskPersistence.read(sessionId).kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的任务计划')
        }
      }
    }
    for (const sessionId of plan.analysisSessions) {
      const result = bundle.analysisPersistence.read(sessionId)
      if (
        result.kind !== 'ok' ||
        sha256(json(result.state)) !== requiredSha(`analysis/${sessionId}.json`)
      ) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后分析状态内容不一致')
      }
      counts.analysis += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of plan.sessions) {
      if (!plan.analysisSessions.has(sessionId)) {
        if (bundle.analysisPersistence.read(sessionId).kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的分析状态')
        }
      }
    }
    for (const sessionId of plan.shellSessions) {
      const result = bundle.shellHistoryPersistence.read(sessionId)
      if (
        result.kind !== 'ok' ||
        sha256(json(result.value)) !== requiredSha(`shell/${sessionId}.json`)
      ) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后执行记录内容不一致')
      }
      counts.shellHistory += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of plan.sessions) {
      if (!plan.shellSessions.has(sessionId)) {
        if (bundle.shellHistoryPersistence.read(sessionId).kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的执行记录')
        }
      }
    }
    for (const sessionId of plan.eventSessions) {
      const result = bundle.sessionLog.readRawEventsStrict(sessionId)
      if (result.kind !== 'ok') {
        throw new BackupError(
          'INTEGRITY_FAILED',
          `恢复后会话事件日志不可读（${result.kind === 'damaged' ? '存在损坏行' : result.kind}）`,
        )
      }
      const actualEvents = stripSessionHeader(sessionId, result.events)
      if (sha256(json(actualEvents)) !== requiredSha(`events/${sessionId}.json`)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后会话事件日志内容不一致')
      }
      counts.events += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of plan.sessions) {
      if (!plan.eventSessions.has(sessionId)) {
        if (bundle.sessionLog.readRawEventsStrict(sessionId).kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的会话事件日志')
        }
      }
    }
    for (const sessionId of plan.thinkingSessions) {
      const ids = bundle.sessionLog.listThinkingTurnIds(sessionId)
      const entries: Array<{ turnId: string; text: string }> = []
      for (const turnId of ids) {
        const thinking = bundle.sessionLog.readThinking(sessionId, turnId)
        if (thinking === null) {
          throw new BackupError('INTEGRITY_FAILED', '恢复后思考旁路内容不一致')
        }
        entries.push({ turnId, text: thinking.text })
      }
      if (sha256(json(entries)) !== requiredSha(`thinking/${sessionId}.json`)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后思考旁路内容不一致')
      }
      counts.thinkingSessions += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of plan.sessions) {
      if (!plan.thinkingSessions.has(sessionId)) {
        if (bundle.sessionLog.listThinkingTurnIds(sessionId).length > 0) {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的思考旁路')
        }
      }
    }

    if (plan.todosSha !== undefined) {
      const result = bundle.todoPersistence.read()
      if (result.kind !== 'ok' || sha256(json(result.value)) !== requiredSha('todos/todos.json')) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后项目待办内容不一致')
      }
      counts.todos = true
      counts.requiredFiles += 1
    } else if (bundle.todoPersistence.read().kind === 'ok') {
      throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的项目待办')
    }
    if (plan.schedulesSha !== undefined) {
      const result = bundle.schedulePersistence.read()
      if (result.kind !== 'ok' || sha256(json(result.value)) !== plan.schedulesSha) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后定时任务内容不一致')
      }
      counts.schedules = true
      counts.requiredFiles += 1
    } else if (bundle.schedulePersistence.read().kind === 'ok') {
      throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的定时任务')
    }

    // 附件：逐项回读索引与正文，校验摘要与长度
    for (const sessionId of plan.sessions) {
      if (!plan.attachmentMetaSessions.has(sessionId)) {
        const result = bundle.attachmentsPersistence.readMetadata(sessionId)
        if (result.kind !== 'missing') {
          throw new BackupError('INTEGRITY_FAILED', '恢复后出现归档中不存在的附件索引')
        }
        continue
      }
      const result = bundle.attachmentsPersistence.readMetadata(sessionId)
      if (
        result.kind !== 'ok' ||
        sha256(json(result.value)) !== requiredSha(`attachments/meta/${sessionId}.json`)
      ) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后附件索引内容不一致')
      }
      counts.attachmentsMetadata += 1
      counts.requiredFiles += 1
      const validated = validateAttachmentMeta(sessionId, result.value)
      const expectedMap = plan.attachmentsBySession.get(sessionId) ?? new Map()
      for (const item of validated.items) {
        const expected = expectedMap.get(item.id)
        if (!expected) {
          throw new BackupError('ATTACHMENT_META_INVALID', '恢复后附件索引包含归档中不存在的附件')
        }
        if (
          item.size !== expected.metadataSize ||
          item.kind !== expected.kind ||
          item.source !== expected.source
        ) {
          throw new BackupError('ATTACHMENT_META_INVALID', '恢复后附件索引与归档不一致')
        }
        let restoredBytes: number
        let restoredSha: string
        try {
          const iterate = bundle.attachmentsPersistence.iterateBlobChunks
          if (iterate) {
            const hashed = hashStream(
              iterate.call(bundle.attachmentsPersistence, sessionId, item.id),
            )
            restoredBytes = hashed.bytes
            restoredSha = hashed.sha256
          } else {
            const restored = bundle.attachmentsPersistence.readBlob(sessionId, item.id)
            restoredBytes = restored.length
            restoredSha = sha256(restored)
          }
        } catch {
          throw new BackupError('ATTACHMENT_BLOB_MISSING', '恢复后附件正文不可读取')
        }
        if (
          restoredBytes !== item.size ||
          restoredSha !== requiredSha(`attachments/blob/${sessionId}/${item.id}.bin`)
        ) {
          throw new BackupError('ATTACHMENT_CONTENT_MISMATCH', '恢复后附件正文内容不一致')
        }
        counts.attachmentsBlobs += 1
        counts.requiredFiles += 1
      }
      if (validated.items.length !== expectedMap.size) {
        throw new BackupError('ATTACHMENT_META_INVALID', '恢复后附件索引条目数与归档不一致')
      }
    }

    // 业务存储逐文件回读比对
    for (const storeFile of plan.storeFiles) {
      const storage = stores[storeFile.area]
      let actualSha: string
      try {
        if (storeFile.doc) {
          actualSha = sha256(storage.read(storeFile.rel))
        } else {
          actualSha = hashStream(storage.iterateBlobChunks(storeFile.rel)).sha256
        }
      } catch {
        throw new BackupError('INTEGRITY_FAILED', '恢复后业务存储内容不可读')
      }
      if (actualSha !== storeFile.sha256) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后业务存储内容不一致')
      }
      counts.storeFiles += 1
      counts.requiredFiles += 1
    }
    for (const area of STORE_AREAS) {
      const actual = new Set(
        stores[area]
          .list()
          .filter((rel) => !rel.endsWith('.tmp')),
      )
      const expected = plan.storeByArea.get(area) ?? new Map()
      if (!isDeepStrictEqual([...actual].sort(), [...expected.keys()].sort())) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后业务存储文件集合与归档不一致')
      }
    }

    // Pi transcript：逐项回读并比对链摘要与完整内容哈希
    const transcriptStore = new EncryptedPiTranscriptStore({ rootDir, provider, now })
    for (const [sessionId, declared] of plan.piTranscripts) {
      const loaded = transcriptStore.readTranscript(sessionId)
      if (loaded === null) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后缺少 Pi 会话记录')
      }
      // chain 从 header 开始逐条覆盖 JSON 序列化后的 entry，等价于内容完整性哈希；
      // marker/recordCount 属于存储元数据，可能在新安装重新提交时更新，不参与内容比对。
      if (loaded.chain !== declared.chain || loaded.entries.length !== declared.entries) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后 Pi 会话记录内容不一致')
      }
      counts.piTranscripts += 1
      counts.requiredFiles += 1
    }
    for (const sessionId of plan.sessions) {
      if (!plan.piTranscripts.has(sessionId)) {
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
    for (const [path, expected] of plan.changeBackups) {
      const rel = path.slice('change-backups/'.length)
      const full = join(changeRoot, ...rel.split('/'))
      if (!existsSync(full)) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后缺少文件撤销备份')
      }
      let actual: Buffer | null
      try {
        actual = readChangeBackupBufferAt({ rootDir, provider, storedPath: full })
      } catch (error) {
        if (error instanceof KeyError) {
          throw new BackupError('KEY_UNAVAILABLE', '恢复后文件撤销备份密钥不可用')
        }
        throw new BackupError(
          'INTEGRITY_FAILED',
          `恢复后文件撤销备份不可读：${error instanceof Error ? error.message : 'unknown'}`,
        )
      }
      if (
        actual === null ||
        actual.length !== expected.bytes ||
        sha256(actual) !== expected.sha256
      ) {
        throw new BackupError('INTEGRITY_FAILED', '恢复后文件撤销备份内容不一致')
      }
      counts.changeBackups += 1
      counts.requiredFiles += 1
    }
    if (actualChangeBackups.length !== plan.changeBackups.size) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后文件撤销备份数量与归档不一致')
    }

    if (counts.requiredFiles !== plan.manifest.requiredFiles.length) {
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
  let lastStep: RestoreHookStep | 'init' = 'init'
  const hook = (step: RestoreHookStep): void => {
    lastStep = step
    options.hooks?.onStep?.(step)
  }

  // 1) 第一遍流式扫描：校验归档认证、清单与引用关系，不保留业务文件正文；
  //    失败时不触碰任何目录（内存有界）。
  options.progress?.({ phase: 'restore-preparing' })
  assertNotCancelled(options.cancel)
  const plan = scanRecoveryArchivePlan(
    options.archiveFile,
    options.passphrase,
    {
      maxFiles: RECOVERY_DEFAULT_MAX_FILES,
      maxTotalBytes: RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
    },
    options.progress,
    options.cancel,
  )
  assertNotCancelled(options.cancel)
  const manifest = plan.manifest
  const sessions = plan.sessions

  // 2) 目标必须为空/不存在；获取独占恢复锁（含陈旧锁处理）。
  assertEmptyTarget(rootDir)
  const now = options.now ?? Date.now
  const restoreId = randomUUID()
  const releaseLock = acquireRestoreLock(rootDir, restoreId)
  let journalBase: Omit<RestoreJournalRecord, 'updatedAt' | 'step'> | null = null

  let stagingDir: string | null = null
  /** 原子 rename 已完成：目标目录归当前事务所有，但尚未完成最终验证与提交标记。 */
  let published = false
  try {
    hook('lock-acquired')
    // 锁内再次检查目标并清理本目标的孤儿 staging（上次崩溃遗留，仅限可确认归属且无活跃进程）。
    assertEmptyTarget(rootDir)
    cleanupOrphanStagingDirs(rootDir, { activeRestoreId: restoreId, activePid: process.pid })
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
    // 立即写入归属可确认的 pending 事务日志：此后任何清理都必须验证目录名、
    // restoreId、targetRoot 三重归属，避免误删其他恢复任务的数据。
    const createdAt = now()
    journalBase = {
      format: RESTORE_JOURNAL_FORMAT,
      version: RESTORE_JOURNAL_VERSION,
      restoreId,
      status: 'preparing',
      targetRoot: rootDir,
      targetInstallationId: 'pending',
      archiveVersion: EXPERIMENT_RECOVERY_VERSION,
      createdAt,
      ownerPid: process.pid,
    }
    writeJournal(stagingDir, journalBase, now)
    // 在 staging 目录的 keys/ 下创建全新安装身份；提交后随 rename 一起成为
    // 目标安装的密钥状态，目标目录在提交前不被创建或修改。
    const stagingProvider = options.provider.relocate(join(stagingDir, 'keys'))
    const installationId = stagingProvider.instanceId
    journalBase = { ...journalBase, targetInstallationId: installationId }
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

    // 第二遍流式读取：逐文件解密写入 staging（内存只保留当前文件）
    const restoreOutcome = restoreArchiveEntriesToStaging(
      plan,
      options.archiveFile,
      options.passphrase,
      stagingDir,
      stagingProvider,
      bundle,
      now,
      journalBase.createdAt,
      options.progress,
      options.cancel,
    )
    if (Object.keys(restoreOutcome.restoredHashes).length > 0) {
      journalBase = {
        ...journalBase,
        expectedRestoredHashes: restoreOutcome.restoredHashes,
      }
    }
    assertNotCancelled(options.cancel)
    hook('meta-written')
    hook('sessions-written')
    hook('attachments-written')
    hook('stores-written')
    hook('pi-transcripts-written')
    hook('change-backups-written')

    // 关闭写句柄后重新打开实际写入结果做全量校验
    try {
      bundle.storage.close?.()
    } catch {
      /* 已写入内容将在下面重新打开校验 */
    }
    writeJournal(stagingDir, { ...journalBase, status: 'verifying', step: 'verifying' }, now)
    options.progress?.({ phase: 'restore-verifying' })
    assertNotCancelled(options.cancel)
    hook('verifying')
    const verified = verifyRestoredInstallation(stagingDir, stagingProvider, now, plan)
    writeJournal(stagingDir, { ...journalBase, status: 'verified', step: 'verified' }, now)
    hook('verified')

    // 原子发布：目标必须仍为空/不存在且归属未变，不允许覆盖并发出现的用户数据。
    assertNotCancelled(options.cancel)
    hook('before-commit')
    assertNotCancelled(options.cancel)
    const beforeCommit = assertEmptyTarget(rootDir)
    if (beforeCommit.existed) {
      const recheck = lstatSync(rootDir)
      if (
        recheck.isSymbolicLink() ||
        !recheck.isDirectory() ||
        String(recheck.dev) !== beforeCommit.dev ||
        String(recheck.ino) !== beforeCommit.ino ||
        readdirSync(rootDir).length > 0
      ) {
        throw new BackupError('RESTORE_CONFLICT', '恢复目标在提交前归属发生变化，拒绝覆盖')
      }
      rmdirSync(rootDir)
    }
    hook('before-rename')
    const stagingIdentity = lstatSync(stagingDir!)
    renameSync(stagingDir!, rootDir)
    published = true
    stagingDir = null
    try {
      fsyncDirectory(dirname(rootDir))
    } catch {
      /* 平台不支持目录 fsync 时依赖 rename 原子性 */
    }
    const publishedIdentity = lstatSync(rootDir)
    if (
      publishedIdentity.isSymbolicLink() ||
      !publishedIdentity.isDirectory() ||
      String(publishedIdentity.dev) !== String(stagingIdentity.dev) ||
      String(publishedIdentity.ino) !== String(stagingIdentity.ino)
    ) {
      throw new BackupError('RESTORE_CONFLICT', '发布后目标目录身份与本次恢复事务不一致')
    }

    hook('after-rename')
    // 发布完成 ≠ 健康：事务日志进入 published，启动准入仍判为未完成恢复。
    writeJournal(rootDir, { ...journalBase, status: 'published', step: 'published' }, now)
    hook('committed')
    hook('after-commit-before-cleanup')

    writeJournal(rootDir, { ...journalBase, status: 'final-verifying', step: 'final-verifying' }, now)
    options.progress?.({ phase: 'restore-final-verifying' })
    // 注意：原子发布完成后取消请求不再中止（不得删除已发布数据），继续完成最终验证。
    hook('final-verifying')
    // 提交后重新打开目标存储做最终校验；任何失败都保留数据并标记为待恢复/失败。
    if (options.provider.instanceId !== installationId) {
      throw new BackupError('INTEGRITY_FAILED', '提交后目标安装身份与恢复事务不一致')
    }
    verifyRestoredInstallation(rootDir, options.provider, now, plan)
    hook('final-verify-passed')
    // 只有所有必要验证通过后，才持久化最终成功状态 committed。
    writeJournal(rootDir, { ...journalBase, status: 'committed', step: 'committed' }, now)
    hook('final-verified')
    finalizeCommittedRestore(rootDir, journalBase, now)
    return {
      restoredFiles: verified.requiredFiles,
      sessions,
      rootDir,
      formatVersion: EXPERIMENT_RECOVERY_VERSION,
      verified,
    }
  } catch (error) {
    if (stagingDir && journalBase && !published) {
      // staging 清理必须确认目录归属当前恢复事务；无法确认时保留供诊断。
      removeOwnedStagingDir(stagingDir, rootDir, restoreId)
    }
    if (published && journalBase) {
      // 已原子发布的目标目录归本次事务所有，但其中可能已经出现用户数据。
      // 绝不递归删除目标目录：保留全部数据，写入失败/待恢复标记与诊断证据，
      // 由启动准入阻断业务读写，并提供显式可诊断的恢复路径。
      const failure = describeRestoreFailure(error, lastStep, now())
      try {
        writeJournal(
          rootDir,
          {
            ...journalBase,
            status: 'recovery-required',
            step: `post-commit:${lastStep}`,
            failure,
          },
          now,
        )
      } catch {
        // 失败标记写不进去时，事务日志保持 published/final-verifying，仍会被启动准入判为未完成。
      }
      try {
        writeRestoreFailureEvidence(rootDir, restoreId, failure)
      } catch {
        /* 诊断证据写入失败不掩盖原始错误，且不会删除任何用户数据 */
      }
      if (error instanceof BackupError) {
        throw new BackupError(
          error.code,
          `${error.message}（已保留恢复数据与用户数据，安装标记为待恢复）`,
        )
      }
      if (error instanceof KeyError) {
        throw new BackupError(
          'KEY_UNAVAILABLE',
          `${error.message}（已保留恢复数据与用户数据，安装标记为待恢复）`,
        )
      }
      throw new BackupError(
        'RESTORE_INCOMPLETE',
        `恢复提交后处理失败（已保留数据并标记为待恢复）：${failure.message}`,
      )
    }
    mapKeyError(error, '恢复到新安装')
  } finally {
    releaseLock()
  }
}

function describeRestoreFailure(
  error: unknown,
  step: string,
  at: number,
): { code: string; message: string; step: string; at: number } {
  const code =
    error instanceof BackupError
      ? error.code
      : error instanceof KeyError
        ? 'KEY_UNAVAILABLE'
        : typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
          ? String((error as NodeJS.ErrnoException).code)
          : 'RESTORE_INCOMPLETE'
  const rawMessage = error instanceof Error ? error.message : String(error)
  return {
    code,
    message: rawMessage.slice(0, 500),
    step,
    at,
  }
}

function writeRestoreFailureEvidence(
  rootDir: string,
  restoreId: string,
  failure: { code: string; message: string; step: string; at: number },
): void {
  const path = restoreFailureEvidencePath(rootDir)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        format: 'nioma-experiment-restore-failure',
        version: 1,
        restoreId,
        code: failure.code,
        message: failure.message,
        step: failure.step,
        at: failure.at,
        note: '恢复已原子发布但未通过最终验证；数据已保留，安装被阻断，需显式复查恢复。',
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
  try {
    fsyncDirectory(dirname(path))
  } catch {
    /* ignore */
  }
}

export interface ExperimentRecoveryInspectionOptions {
  archiveFile: string
  passphrase: string
  limits?: { maxFiles?: number; maxTotalBytes?: number }
}

export interface ExperimentRecoveryInspection {
  formatVersion: number
  storageSchemaVersion: number
  createdAt: number
  sourceInstanceId: string
  fileCount: number
  totalBytes: number
  sessions: string[]
  attachments: number
  piTranscripts: number
  changeBackups: number
  dataCategories: RecoveryManifest['dataCategories']
  verified: true
}

/**
 * 只读检查恢复材料：验证口令、归档完整性、manifest 与文件哈希，不写入任何位置。
 * 读取恢复材料信息（恢复范围/会话/附件数量）时使用，不把业务正文留在内存。
 */
export function inspectExperimentRecoveryArchive(
  options: ExperimentRecoveryInspectionOptions,
): ExperimentRecoveryInspection {
  const plan = scanRecoveryArchivePlan(
    resolve(options.archiveFile),
    options.passphrase,
    options.limits,
  )
  return {
    formatVersion: plan.manifest.version,
    storageSchemaVersion: plan.manifest.storageSchemaVersion,
    createdAt: plan.manifest.createdAt,
    sourceInstanceId: plan.manifest.sourceInstanceId,
    fileCount: plan.manifest.fileCount,
    totalBytes: plan.manifest.totalBytes,
    sessions: [...plan.manifest.sessions],
    attachments: plan.manifest.attachments.length,
    piTranscripts: plan.manifest.piTranscripts.length,
    changeBackups: plan.manifest.changeBackups.length,
    dataCategories: plan.manifest.dataCategories,
    verified: true,
  }
}

export interface RecoverCommittedRestoreOptions {
  rootDir: string
  provider: FileKeyProvider
  archiveFile: string
  passphrase: string
  now?: () => number
}

export interface RecoverCommittedRestoreResult {
  recovered: boolean
  status: RestoreJournalStatus | 'healthy'
  rootDir: string
}

/**
 * 显式恢复路径：对已发布但未完成最终提交（published / final-verifying /
 * failed / recovery-required 或崩溃遗留的中间状态）的安装重新执行只读最终验证。
 * 绝不覆盖或删除目标目录中的用户数据；验证失败保持阻断状态。
 */
export function recoverCommittedRestore(
  options: RecoverCommittedRestoreOptions,
): RecoverCommittedRestoreResult {
  const rootDir = resolve(options.rootDir)
  const now = options.now ?? Date.now
  const journal = readRestoreJournal(rootDir)
  if (journal.kind === 'absent') {
    return { recovered: false, status: 'healthy', rootDir }
  }
  if (journal.kind === 'corrupt') {
    throw new BackupError('RESTORE_INCOMPLETE', '恢复事务日志损坏，拒绝自动判定为健康安装')
  }
  const record = journal.record
  if (resolve(record.targetRoot) !== rootDir) {
    throw new BackupError('TARGET_INVALID', '恢复事务日志归属与目标目录不一致')
  }
  if (record.status === 'committed') {
    finalizeCommittedRestoreJournal(rootDir, now)
    return { recovered: true, status: 'committed', rootDir }
  }
  if (!existsSync(rootDir)) {
    throw new BackupError('RESTORE_INCOMPLETE', '恢复目标不存在，请重新执行恢复到新目录')
  }
  if (resolve(options.provider.dataDirPath) !== join(rootDir, 'keys')) {
    throw new BackupError('TARGET_INVALID', '恢复复查的密钥提供器必须指向目标目录 keys 子目录')
  }
  const releaseLock = acquireRestoreLock(rootDir, `recover-${randomUUID()}`)
  try {
    let identity: string | null
    try {
      options.provider.assertKeyringAvailable()
      identity = options.provider.instanceId
    } catch (error) {
      mapKeyError(error, '恢复复查密钥不可用')
    }
    if (record.targetInstallationId && record.targetInstallationId !== 'pending' && identity !== record.targetInstallationId) {
      throw new BackupError('INTEGRITY_FAILED', '恢复复查安装身份与事务记录不一致')
    }
    const plan = scanRecoveryArchivePlan(options.archiveFile, options.passphrase, {
      maxFiles: RECOVERY_DEFAULT_MAX_FILES,
      maxTotalBytes: RECOVERY_DEFAULT_MAX_TOTAL_BYTES,
    })
    if (record.expectedRestoredHashes?.['meta/projects.json']) {
      plan.metaSha = record.expectedRestoredHashes['meta/projects.json']!
    }
    if (record.expectedRestoredHashes?.['schedules/schedules.json'] && plan.schedulesSha !== undefined) {
      plan.schedulesSha = record.expectedRestoredHashes['schedules/schedules.json']!
    }
    const base = { ...record, updatedAt: now() }
    try {
      writeJournal(rootDir, { ...base, status: 'final-verifying', step: 'recovery-reverify' }, now)
      verifyRestoredInstallation(rootDir, options.provider, now, plan)
      writeJournal(rootDir, { ...base, status: 'committed', step: 'recovered' }, now)
      finalizeCommittedRestore(rootDir, base, now)
      return { recovered: true, status: 'committed', rootDir }
    } catch (error) {
      const failure = describeRestoreFailure(error, 'recovery-reverify', now())
      try {
        writeJournal(rootDir, { ...base, status: 'recovery-required', step: 'recovery-reverify-failed', failure }, now)
      } catch {
        /* 保持原阻断状态 */
      }
      try {
        writeRestoreFailureEvidence(rootDir, record.restoreId, failure)
      } catch {
        /* ignore */
      }
      if (error instanceof BackupError) throw error
      throw new BackupError('RESTORE_INCOMPLETE', `恢复复查失败：${failure.message}`)
    }
  } finally {
    releaseLock()
  }
}

function finalizeCommittedRestore(
  rootDir: string,
  base: Omit<RestoreJournalRecord, 'updatedAt' | 'step'>,
  now: () => number,
): void {
  // 提交完成：写入最后一次恢复记录并移除事务日志。失败时保留 committed 日志，
  // 下次启动按 committed（已验证）记录收尾，不会视为未完成或损坏。
  try {
    writeFileAtomicDurable(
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
    try {
      const failurePath = restoreFailureEvidencePath(rootDir)
      if (existsSync(failurePath)) unlinkSync(failurePath)
    } catch {
      /* 旧失败证据清理失败不影响已通过最终验证的恢复 */
    }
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
    let st
    try {
      st = lstatSync(target)
    } catch {
      st = null
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) targetState = 'occupied'
    else if (readdirSync(target).length === 0) targetState = 'empty'
    else if (journal.kind === 'corrupt') targetState = 'corrupt-journal'
    else if (journal.kind === 'ok') {
      switch (journal.record.status) {
        case 'committed':
          targetState = 'committed-pending-cleanup'
          break
        case 'published':
        case 'final-verifying':
        case 'verified':
        case 'verifying':
        case 'writing':
        case 'preparing':
          targetState = 'verification-pending'
          break
        case 'failed':
          targetState = 'failed'
          break
        case 'recovery-required':
          targetState = 'recovery-required'
          break
      }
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
