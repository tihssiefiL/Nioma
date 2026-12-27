import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { BackupError, createEncryptedArchive, readEncryptedArchive } from './prototype/backup.ts'
import type { FileKeyProvider } from './prototype/key-provider.ts'
import { KeyError } from './prototype/key-provider.ts'
import { createInitialStorageState, readStorageState } from './prototype/storage-state.ts'
import {
  createEncryptedExperimentStorage,
  type EncryptedExperimentStorageBundle,
} from './encrypted-experiment.ts'
import type { ProtectedFileStorage } from './protected-file-storage.ts'

/**
 * 加密实验目录的跨安装恢复材料最小原型（第二十二轮 P1）。
 *
 * 与既有“同环境整目录复制”不同：导出时只读取已校验的加密业务数据，形成
 * 口令加密归档（复用 prototype/backup 的 scrypt + AES-256-GCM 归档格式），
 * 不打包 keys/、state/、临时文件或源安装密钥状态；恢复到全新安装时，使用
 * 目标安装自己的密钥提供器重新加密写入（新 instanceId + 新密钥）。
 *
 * 本轮原型覆盖业务范围：项目/会话元数据、会话事件日志、任务计划、需求分析、
 * 执行记录（shell）、长期记忆、项目待办、定时任务、引用、附件、模板/库资源、
 * UI 偏好、Git 草稿、用户技能、终端/审计日志。Pi transcript、change-backups、
 * spool、远程临时上传不在此最小原型内（见 round22 报告矩阵）。
 */

export const EXPERIMENT_RECOVERY_FORMAT = 'nioma-experiment-recovery'
export const EXPERIMENT_RECOVERY_VERSION = 1

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const SAFE_ATTACHMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export interface ExperimentRecoveryExportOptions {
  rootDir: string
  provider: FileKeyProvider
  outputFile: string
  passphrase: string
  now?: () => number
}

export interface ExperimentRecoveryExportResult {
  bytes: number
  fileCount: number
  sessions: string[]
}

export interface ExperimentRecoveryRestoreOptions {
  archiveFile: string
  passphrase: string
  rootDir: string
  provider: FileKeyProvider
  now?: () => number
}

export interface ExperimentRecoveryRestoreResult {
  restoredFiles: number
  sessions: string[]
  rootDir: string
}

function mapKeyError(error: unknown, action: string): never {
  if (error instanceof KeyError) {
    throw new BackupError('KEY_UNAVAILABLE', `${action}：${error.code}: ${error.message}`)
  }
  if (error instanceof BackupError) throw error
  throw new BackupError('INTEGRITY_FAILED', `${action}失败：${error instanceof Error ? error.message : String(error)}`)
}

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8')
}

type StoreArea =
  | 'references'
  | 'library'
  | 'ui'
  | 'git-drafts'
  | 'skills'
  | 'logs-terminal'
  | 'audit'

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

function snapshotStores(
  bundle: EncryptedExperimentStorageBundle,
  files: Record<string, Buffer>,
): void {
  const stores = storeOf(bundle)
  for (const area of Object.keys(stores) as StoreArea[]) {
    const storage = stores[area]
    for (const rel of storage.list()) {
      if (rel.endsWith('.tmp')) continue
      const kind = isDocPath(area, rel) ? 'doc' : 'blob'
      try {
        const data = kind === 'doc' ? storage.read(rel) : storage.readBlob(rel)
        files[`stores/${area}/${kind}/${rel}`] = data
      } catch (error) {
        mapKeyError(error, `导出 ${area}/${rel}`)
      }
    }
  }
}

export function exportExperimentRecoveryArchive(
  options: ExperimentRecoveryExportOptions,
): ExperimentRecoveryExportResult {
  const rootDir = resolve(options.rootDir)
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

  const files: Record<string, Buffer> = {}
  const sessions: string[] = []

  try {
    // 元数据（项目/会话索引）
    const meta = bundle.metaPersistence.read()
    if (meta === null) throw new BackupError('INTEGRITY_FAILED', '源安装缺少项目元数据')
    files['meta/projects.json'] = Buffer.from(meta, 'utf8')

    const projectStore = bundle.projectStoreFactory('/nioma-recovery-export')
    sessions.push(...projectStore.listAllSessions().map((session) => session.id))

    // 长期记忆
    const memoryState = bundle.memoryPersistence.readState()
    if (memoryState.kind === 'ok') {
      files['memory/memory.json'] = Buffer.from(memoryState.text, 'utf8')
    } else if (memoryState.kind !== 'fresh' && memoryState.kind !== 'missing') {
      throw new BackupError('INTEGRITY_FAILED', `长期记忆不可读：${memoryState.kind}`)
    }

    // 会话任务/分析/执行记录/事件日志
    for (const sessionId of sessions) {
      if (!SAFE_SESSION_ID.test(sessionId)) {
        throw new BackupError('PATH_INVALID', '会话 ID 非法')
      }
      const task = bundle.taskPersistence.read(sessionId)
      if (task.kind === 'ok') files[`tasks/${sessionId}.json`] = json(task.value)
      else if (task.kind === 'error') throw new BackupError('INTEGRITY_FAILED', `任务计划不可读：${task.message}`)

      const analysis = bundle.analysisPersistence.read(sessionId)
      if (analysis.kind === 'ok') files[`analysis/${sessionId}.json`] = json(analysis.state)
      else if (analysis.kind === 'error') {
        throw new BackupError('INTEGRITY_FAILED', `需求分析不可读：${analysis.message}`)
      }

      const shell = bundle.shellHistoryPersistence.read(sessionId)
      if (shell.kind === 'ok') files[`shell/${sessionId}.json`] = json(shell.value)
      else if (shell.kind === 'error') {
        throw new BackupError('INTEGRITY_FAILED', `执行记录不可读：${shell.message}`)
      }

      const events = bundle.sessionLog.readRawEvents(sessionId)
      if (events && events.length > 0) files[`events/${sessionId}.json`] = json(events)
    }

    // 项目待办/任务库、定时任务
    const todos = bundle.todoPersistence.read()
    if (todos.kind === 'ok') files['todos/todos.json'] = json(todos.value)
    else if (todos.kind === 'error') throw new BackupError('INTEGRITY_FAILED', `项目待办不可读：${todos.error.message}`)

    const schedules = bundle.schedulePersistence.read()
    if (schedules.kind === 'ok') files['schedules/schedules.json'] = json(schedules.value)
    else if (schedules.kind === 'error') {
      throw new BackupError('INTEGRITY_FAILED', `定时任务不可读：${schedules.error.message}`)
    }

    // 附件（索引 + 正文，使用加密存储的原始逻辑内容；恢复时用目标密钥重新加密）
    for (const sessionId of sessions) {
      const metaResult = bundle.attachmentsPersistence.readMetadata(sessionId)
      if (metaResult.kind === 'missing') continue
      if (metaResult.kind === 'error') {
        throw new BackupError('INTEGRITY_FAILED', `附件索引不可读：${metaResult.error.message}`)
      }
      files[`attachments/meta/${sessionId}.json`] = json(metaResult.value)
      const items = (metaResult.value as { items?: Array<{ id?: unknown }> } | null)?.items
      if (Array.isArray(items)) {
        for (const item of items) {
          if (typeof item?.id !== 'string' || !SAFE_ATTACHMENT_ID.test(item.id)) continue
          if (!bundle.attachmentsPersistence.blobExists(sessionId, item.id)) continue
          files[`attachments/blob/${sessionId}/${item.id}.bin`] =
            bundle.attachmentsPersistence.readBlob(sessionId, item.id)
        }
      }
    }

    // 其它统一加密业务存储（文档/分块资源）
    snapshotStores(bundle, files)
  } catch (error) {
    mapKeyError(error, '导出恢复材料')
  }

  files['format.json'] = json({
    format: EXPERIMENT_RECOVERY_FORMAT,
    v: EXPERIMENT_RECOVERY_VERSION,
    sessions,
  })
  const archive = createEncryptedArchive({
    files,
    outputFile: options.outputFile,
    passphrase: options.passphrase,
    sourceInstanceId: options.provider.instanceId,
    now,
  })
  // 释放源会话句柄，关闭写缓冲与文件描述符。
  try {
    bundle.storage.close?.()
  } catch {
    /* 导出已完成，句柄释放失败不影响归档完整性 */
  }
  return { bytes: archive.bytes, fileCount: archive.fileCount, sessions }
}

function assertSafeArchivePath(path: string): void {
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    /^[A-Za-z]:/.test(path) ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new BackupError('PATH_INVALID', `归档包含非法路径：${path}`)
  }
}

function assertEmptyTarget(rootDir: string): boolean {
  if (!existsSync(rootDir)) return false
  const st = statSync(rootDir)
  if (!st.isDirectory()) {
    throw new BackupError('RESTORE_CONFLICT', '恢复目标不是空目录，拒绝覆盖')
  }
  if (readdirSync(rootDir).length > 0) {
    throw new BackupError('RESTORE_CONFLICT', '恢复目标已有数据，拒绝覆盖；请恢复到新的安装目录')
  }
  return true
}

export function restoreExperimentRecoveryArchive(
  options: ExperimentRecoveryRestoreOptions,
): ExperimentRecoveryRestoreResult {
  const rootDir = resolve(options.rootDir)
  // 1) 先在内存中读取并校验归档/口令/结构，失败时不触碰目标目录。
  const { files } = readEncryptedArchive(options.archiveFile, options.passphrase)
  const formatRaw = files['format.json']
  if (!formatRaw) throw new BackupError('FORMAT_UNSUPPORTED', '不是 Nioma 加密实验恢复材料')
  let format: { format?: unknown; v?: unknown; sessions?: unknown }
  try {
    format = JSON.parse(formatRaw.toString('utf8')) as typeof format
  } catch {
    throw new BackupError('INTEGRITY_FAILED', '恢复材料清单格式无效')
  }
  if (format.format !== EXPERIMENT_RECOVERY_FORMAT || format.v !== EXPERIMENT_RECOVERY_VERSION) {
    throw new BackupError('FORMAT_UNSUPPORTED', '恢复材料版本不支持')
  }
  if (!Array.isArray(format.sessions) || !format.sessions.every((id) => typeof id === 'string' && SAFE_SESSION_ID.test(id))) {
    throw new BackupError('INTEGRITY_FAILED', '恢复材料会话清单无效')
  }
  const sessions = format.sessions as string[]
  const metaRaw = files['meta/projects.json']
  if (!metaRaw) throw new BackupError('INTEGRITY_FAILED', '恢复材料缺少项目元数据')
  // 所有路径先校验，且拒绝包含密钥/状态文件（生产恢复不应复制源密钥状态）。
  for (const path of Object.keys(files)) {
    assertSafeArchivePath(path)
    if (path.startsWith('keys/') || path.startsWith('state/')) {
      throw new BackupError('INTEGRITY_FAILED', '恢复材料不得包含源安装密钥或状态文件')
    }
  }

  // 2) 目标必须为空/不存在，且目标钥匙串可用（先检查，失败不创建任何文件）。
  const existedEmpty = assertEmptyTarget(rootDir)
  try {
    options.provider.assertKeyringAvailable()
  } catch (error) {
    mapKeyError(error, '目标安装密钥不可用')
  }
  const now = options.now ?? Date.now

  let touched = false
  try {
    touched = true
    mkdirSync(rootDir, { recursive: true, mode: 0o700 })
    const installationId = options.provider.instanceId
    if (readStorageState(rootDir).kind === 'absent') {
      createInitialStorageState({ rootDir, installationId, now })
    }
    const bundle = createEncryptedExperimentStorage({ rootDir, provider: options.provider, now })

    // 元数据最后写？先写元数据让后续状态一致；任何失败整体清理新建目录。
    bundle.metaPersistence.write(metaRaw.toString('utf8'))
    const memoryRaw = files['memory/memory.json']
    if (memoryRaw) bundle.memoryPersistence.write(memoryRaw.toString('utf8'))

    for (const sessionId of sessions) {
      const taskRaw = files[`tasks/${sessionId}.json`]
      if (taskRaw) bundle.taskPersistence.write(sessionId, JSON.parse(taskRaw.toString('utf8')))
      const analysisRaw = files[`analysis/${sessionId}.json`]
      if (analysisRaw) bundle.analysisPersistence.write(JSON.parse(analysisRaw.toString('utf8')))
      const shellRaw = files[`shell/${sessionId}.json`]
      if (shellRaw) bundle.shellHistoryPersistence.write(sessionId, JSON.parse(shellRaw.toString('utf8')))
      const eventsRaw = files[`events/${sessionId}.json`]
      if (eventsRaw) {
        const events = JSON.parse(eventsRaw.toString('utf8')) as Array<Record<string, unknown>>
        if (!Array.isArray(events)) throw new BackupError('INTEGRITY_FAILED', '事件日志格式无效')
        bundle.sessionLog.appendRawEvents(sessionId, events)
      }
    }

    const todosRaw = files['todos/todos.json']
    if (todosRaw) bundle.todoPersistence.write(JSON.parse(todosRaw.toString('utf8')))
    const schedulesRaw = files['schedules/schedules.json']
    if (schedulesRaw) bundle.schedulePersistence.write(JSON.parse(schedulesRaw.toString('utf8')))

    for (const sessionId of sessions) {
      const meta = files[`attachments/meta/${sessionId}.json`]
      if (meta) {
        bundle.attachmentsPersistence.writeMetadata(sessionId, JSON.parse(meta.toString('utf8')))
        const parsed = JSON.parse(meta.toString('utf8')) as { items?: Array<{ id?: unknown }> }
        for (const item of parsed.items ?? []) {
          if (typeof item?.id !== 'string' || !SAFE_ATTACHMENT_ID.test(item.id)) continue
          const blob = files[`attachments/blob/${sessionId}/${item.id}.bin`]
          if (blob) bundle.attachmentsPersistence.writeBlob(sessionId, item.id, blob)
        }
      }
    }

    const stores = storeOf(bundle)
    for (const [path, data] of Object.entries(files)) {
      if (!path.startsWith('stores/')) continue
      const rest = path.slice('stores/'.length)
      const slash = rest.indexOf('/')
      const area = rest.slice(0, slash) as StoreArea
      const afterArea = rest.slice(slash + 1)
      const kindEnd = afterArea.indexOf('/')
      const kind = afterArea.slice(0, kindEnd)
      const rel = afterArea.slice(kindEnd + 1)
      const storage = stores[area]
      if (!storage) throw new BackupError('INTEGRITY_FAILED', `未知业务存储区域：${area}`)
      if (kind === 'doc') storage.write(rel, data)
      else if (kind === 'blob') storage.writeBlob(rel, data)
      else throw new BackupError('INTEGRITY_FAILED', `未知存储类型：${kind}`)
    }

    // 3) 回读验证：重新打开存储确认元数据/任务/分析/附件/待办可读。
    const verify = createEncryptedExperimentStorage({ rootDir, provider: options.provider, now })
    const verifyMeta = verify.metaPersistence.readState?.()
    if (!verifyMeta || verifyMeta.kind !== 'ok') {
      throw new BackupError('INTEGRITY_FAILED', `恢复后元数据不可读：${verifyMeta?.kind ?? 'unknown'}`)
    }
    for (const sessionId of sessions) {
      if (files[`tasks/${sessionId}.json`]) {
        const result = verify.taskPersistence.read(sessionId)
        if (result.kind !== 'ok') throw new BackupError('INTEGRITY_FAILED', '恢复后任务计划回读失败')
      }
      if (files[`analysis/${sessionId}.json`]) {
        const result = verify.analysisPersistence.read(sessionId)
        if (result.kind !== 'ok') throw new BackupError('INTEGRITY_FAILED', '恢复后分析状态回读失败')
      }
      if (files[`shell/${sessionId}.json`]) {
        const result = verify.shellHistoryPersistence.read(sessionId)
        if (result.kind !== 'ok') throw new BackupError('INTEGRITY_FAILED', '恢复后执行记录回读失败')
      }
      if (files[`attachments/meta/${sessionId}.json`]) {
        const result = verify.attachmentsPersistence.readMetadata(sessionId)
        if (result.kind !== 'ok') throw new BackupError('INTEGRITY_FAILED', '恢复后附件索引回读失败')
      }
    }
    if (files['todos/todos.json']) {
      const result = verify.todoPersistence.read()
      if (result.kind !== 'ok') throw new BackupError('INTEGRITY_FAILED', '恢复后项目待办回读失败')
    }
    if (files['schedules/schedules.json']) {
      const result = verify.schedulePersistence.read()
      if (result.kind !== 'ok') throw new BackupError('INTEGRITY_FAILED', '恢复后定时任务回读失败')
    }
    try {
      verify.storage.close?.()
    } catch {
      /* ignore */
    }
    return { restoredFiles: Object.keys(files).length, sessions, rootDir }
  } catch (error) {
    if (touched) {
      try {
        rmSync(rootDir, { recursive: true, force: true })
        if (existedEmpty) mkdirSync(rootDir, { recursive: true, mode: 0o700 })
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
    }
    if (error instanceof BackupError) throw error
    mapKeyError(error, '恢复到新安装')
  }
}
