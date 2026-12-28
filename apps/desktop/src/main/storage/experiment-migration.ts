/**
 * 明文存储 → encrypted-experiment（唯一生产目标权威布局）迁移转换器（第二十六轮）。
 *
 * 复用既有加密存储组件（meta / 会话日志 / Pi transcript / 记忆 / 任务 / 分析 /
 * 附件分块密文 / 引用 / 技能 / 模板资源 / 待办 / 定时任务 / 变更备份），把
 * 默认明文业务数据逐类写入统一的 encrypted-experiment 布局；不新建第二套加密体系。
 *
 * 约束：
 * - 只读取明文源目录，迁移完成前绝不修改/删除源数据；
 * - 迁移期间在目标根写入 `migration-state.json`（非 completed 时启动门禁直接阻断）；
 * - 目标目录已有数据时拒绝覆盖（除非是同一迁移的未完成续跑）；
 * - 迁移前必须提供已校验的口令加密恢复材料；
 * - 每个阶段可取消（安全中断，源数据不变；可续跑或显式回滚）；
 * - 完成后验证逐类回读比对；失败不会静默回退使用旧数据。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute as isAbsolutePath, join, relative, resolve, sep } from 'node:path'
import type { AnalysisState } from '@nioma/protocol'
import { createEncryptedExperimentStorage } from './encrypted-experiment.ts'
import {
  createInitialStorageState,
  detectEncryptedData,
  readStorageState,
} from './prototype/storage-state.ts'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider.ts'
import { createEncryptedChangeBackupStore } from './change-backup.ts'
import { EncryptedPiTranscriptStore } from './pi-session-encryption.ts'
import { createEncryptedBackup, readEncryptedBackup } from './prototype/backup.ts'
import { acquireOwnershipLock, OwnershipLockError } from './prototype/lock-ownership.ts'
import {
  cleanupOwnedEntries,
  fingerprintFile,
  readOwnershipManifest,
  writeOwnershipManifest,
  OWNERSHIP_MANIFEST_FORMAT,
  OWNERSHIP_MANIFEST_VERSION,
  type CleanupRetainedEntry,
  type OwnedCleanupOptions,
  type OwnedCleanupResult,
  type OwnershipEntry,
  type OwnershipScope,
  type TransactionOwnershipManifest,
} from './transaction-owned-cleanup.ts'
import {
  createTransactionWriteContext,
  notifyWriteCommitted,
  type TransactionWriteContext,
} from './transaction-write-observer.ts'

const MIGRATION_FORMAT = 'nioma-experiment-migration'
const MIGRATION_VERSION = 1
const ROOT_DIR_NAME = 'encrypted-experiment'
const STATE_DIR_NAME = 'data-security'
const GATE_FILE = 'migration-state.json'
const REPORT_FILE = 'migration-report.json'
const LOCK_FILE = 'migration.lock'
const KEYRING_ACCOUNT = 'nioma-encryption-experiment'

export type MigrationPhase =
  | 'preflight'
  | 'backup'
  | 'preparing'
  | 'copying'
  | 'verifying'
  | 'switching'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'rolled-back'

export type ExperimentMigrationState =
  | 'not-started'
  | 'preparing'
  | 'copying'
  | 'verifying'
  | 'switching'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'rollback-required'
  | 'rolled-back'
  /** 回滚已执行但仍有无法确认归属/已变化的内容保留（不能声称完整回滚，可重试）。 */
  | 'rollback-partial'

export interface MigrationStepRecord {
  id: string
  label: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  processedFiles?: number
  totalFiles?: number
  processedBytes?: number
  totalBytes?: number
  at?: number
}

export interface MigrationBackupRecord {
  path: string
  bytes: number
  fileCount: number
  verified: boolean
  createdAt: number
}

export interface MigrationVerificationRecord {
  classes: Record<string, { ok: boolean; count: number }>
  verifiedAt: number
}

export interface MigrationRollbackRecord {
  at: number
  complete: boolean
  removedFiles: string[]
  retained: Array<{ rel: string; reason: string; detail?: string }>
  directoriesRemoved: number
  rootRemoved: boolean
  errors: Array<{ rel: string; code: string; message: string }>
}

export interface MigrationReport {
  format: typeof MIGRATION_FORMAT
  version: typeof MIGRATION_VERSION
  migrationId: string
  state: ExperimentMigrationState
  sourceDir: string
  targetRoot: string
  installationId: string
  startedAt: number
  updatedAt: number
  completedAt?: number
  rolledBackAt?: number
  steps: MigrationStepRecord[]
  progress: { processedFiles: number; totalFiles: number; processedBytes: number; totalBytes: number }
  backup?: MigrationBackupRecord
  failure?: { code: string; message: string; at: number }
  verification?: MigrationVerificationRecord
  resumedCount?: number
  /** 本次迁移涉及的会话 ID（清理/回滚前用于重新验证加密权威可读性）。 */
  sessions?: string[]
  /** 最近一次回滚的诊断结果（不声称成功除非 complete）。 */
  rollback?: MigrationRollbackRecord
}

export class ExperimentMigrationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`)
    this.name = 'ExperimentMigrationError'
    this.code = code
  }
}

export interface MigrationCancelToken {
  isCancelled(): boolean
}

export interface ExperimentMigrationOptions {
  /** 明文安装根（隔离 NIOMA_HOME）。 */
  configDir: string
  /** 加密口令（迁移前恢复材料口令，同时用于校验恢复材料）。 */
  passphrase: string
  /** 迁移前恢复材料输出文件。 */
  backupFile: string
  /** 仅 isolated-test：32 字节十六进制测试根密钥。 */
  testRootKeyHex: string
  /** 测试注入：覆盖可用磁盘字节数。 */
  availableDiskBytes?: number
  now?: () => number
  cancel?: MigrationCancelToken
  progress?: (event: {
    phase: MigrationPhase
    state: ExperimentMigrationState
    processedFiles?: number
    totalFiles?: number
    processedBytes?: number
    totalBytes?: number
    step?: string
  }) => void
  /** 测试/运维：跳过备份创建（仅用于已明确提供有效备份且校验通过的恢复流程）。 */
  existingBackupFile?: boolean
  /**
   * 仅隔离测试使用的故障/时序注入钩子（不改变正常业务路径）。
   * - beforeOwnershipPersist：在归属清单持久化前触发（模拟持久化失败/崩溃）；
   * - afterFileWriteBeforeOwnership：文件已落盘、归属记录尚未提交时触发（崩溃窗口注入）。
   */
  testHooks?: MigrationTestHooks
}

export interface MigrationTestHooks {
  beforeOwnershipPersist?: (info: { attempt: number }) => void
  afterFileWriteBeforeOwnership?: (info: { rel: string }) => void
  /** 目标加密存储完成初始化（copying 阶段开始）后触发；仅隔离测试用于确定性时序注入。 */
  afterTargetInitialized?: () => void | Promise<void>
}

export interface MigrationPreflightResult {
  canMigrate: boolean
  reasons: string[]
  checks: {
    currentMode: 'plaintext' | 'encrypted' | 'blocked' | 'unknown'
    sourceExists: boolean
    sourceBytes: number
    sourceFiles: number
    requiredBytes: number
    availableBytes: number
    diskSufficient: boolean
    keyringAvailable: boolean
    keyringMessage: string
    activeWrites: boolean
    targetOccupied: boolean
    resumable: boolean
  }
  sixSteps: Array<{ id: string; title: string; detail: string }>
}

function canonical(path: string): string {
  return resolve(path)
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function writeJsonAtomic(
  path: string,
  value: unknown,
  writeContext?: TransactionWriteContext | null,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
  notifyWriteCommitted(path, writeContext)
}

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

function listFilesRecursive(dir: string, base = dir): Array<{ abs: string; rel: string; size: number }> {
  if (!existsSync(dir)) return []
  const out: Array<{ abs: string; rel: string; size: number }> = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name)
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(abs)
      } else if (st.isFile()) {
        out.push({ abs, rel: relative(base, abs).split(sep).join('/'), size: st.size })
      }
    }
  }
  walk(dir)
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

function safeSessionId(id: string): boolean {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 256 &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('/') &&
    !id.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(id)
  )
}

function readProjectMeta(sourceDir: string): {
  rawText: string | null
  sessionIds: string[]
} {
  const metaPath = join(sourceDir, 'projects.json')
  if (!existsSync(metaPath)) {
    const sessionIds = listSessionDirs(sourceDir)
    return { rawText: null, sessionIds }
  }
  const rawText = readFileSync(metaPath, 'utf8')
  const ids = new Set<string>()
  try {
    const parsed = JSON.parse(rawText) as { sessions?: Array<{ id?: unknown }> }
    if (Array.isArray(parsed.sessions)) {
      for (const session of parsed.sessions) {
        if (typeof session?.id === 'string' && safeSessionId(session.id)) ids.add(session.id)
      }
    }
  } catch {
    throw new ExperimentMigrationError('DATA_INVALID', '明文 projects.json 无法解析')
  }
  for (const id of listSessionDirs(sourceDir)) ids.add(id)
  return { rawText, sessionIds: [...ids].sort() }
}

function listSessionDirs(sourceDir: string): string[] {
  const dir = join(sourceDir, 'sessions')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && safeSessionId(entry.name))
    .map((entry) => entry.name)
    .sort()
}

function estimateSource(sourceDir: string): { files: number; bytes: number } {
  const files = listFilesRecursive(sourceDir).filter(
    (entry) =>
      !entry.rel.startsWith(`${ROOT_DIR_NAME}/`) &&
      !entry.rel.startsWith(`${STATE_DIR_NAME}/`) &&
      entry.rel !== `${STATE_DIR_NAME}` &&
      // 凭据/远程配对不进入迁移数据（保持现有排除语义）。
      !/^(channels\.json|secret-keys\.json|secrets(\.v2|\.state|\.migration)?\.json|master\.key|mcp\.json|remote-config\.json|remote-identity\.json|iroh-identity\.json)$/.test(
        entry.rel,
      ) &&
      !entry.rel.startsWith('remote/'),
  )
  return {
    files: files.length,
    bytes: files.reduce((sum, entry) => sum + entry.size, 0),
  }
}

function availableDiskBytes(dir: string): number {
  let current = resolve(dir)
  for (;;) {
    try {
      const stats = statfsSync(current)
      return Number(stats.bavail) * Number(stats.bsize)
    } catch {
      const parent = dirname(current)
      if (parent === current) return 0
      current = parent
    }
  }
}

// ---------------------------------------------------------------------------
// 第二十七轮：迁移事务归属清单（仅适用于当前事务明确覆盖的文件）
// ---------------------------------------------------------------------------

const SOURCE_TOP_LEVEL_FILES = [
  'projects.json',
  'memory.json',
  'todos.json',
  'schedules.json',
  'skills-index.json',
  'library-templates.json',
  'ui.json',
  'git-drafts.json',
  'skill-usage.jsonl',
] as const

const SOURCE_DIR_SCOPES = ['sessions', 'skills', 'library-assets', 'backups', 'audit', 'logs/terminal'] as const

const TARGET_CONTROL_PREFIXES = ['keys/', 'state/'] as const
const TARGET_CONTROL_FILES = new Set(['migration-state.json', 'migration.lock'])

function isTargetControlFile(rel: string): boolean {
  if (TARGET_CONTROL_FILES.has(rel)) return true
  return TARGET_CONTROL_PREFIXES.some((prefix) => rel.startsWith(prefix))
}

export interface SourceCoverage {
  /** 本次迁移明确覆盖的源文件（相对配置目录 POSIX 路径）。 */
  files: string[]
  /** 覆盖文件所在（及其祖先）目录，仅用于「确认属于本次迁移且为空时」回收。 */
  dirs: string[]
}

/**
 * 枚举本次迁移实际覆盖的旧明文文件集合（与迁移写入路径严格对应）。
 * 仅用于归属清单与安全清理；不删除任何内容，也不假设未列入者为可清。
 */
export function collectSourceCoverage(configDir: string, sessionIds: string[]): SourceCoverage {
  const files = new Set<string>()
  const dirs = new Set<string>()
  const addDirChain = (rel: string): void => {
    const parts = rel.split('/')
    parts.pop()
    while (parts.length > 0) {
      dirs.add(parts.join('/'))
      parts.pop()
    }
  }
  const addFile = (rel: string): void => {
    const abs = join(configDir, rel)
    let st
    try {
      st = lstatSync(abs)
    } catch {
      return
    }
    if (st.isSymbolicLink() || !st.isFile()) return
    files.add(rel)
    addDirChain(rel)
  }
  for (const rel of SOURCE_TOP_LEVEL_FILES) addFile(rel)

  for (const sessionId of sessionIds) {
    const dir = join(configDir, 'sessions', sessionId)
    if (!existsSync(dir)) continue
    for (const name of [
      'events.jsonl',
      'tasks.json',
      'analysis.json',
      'shell.json',
      'references.json',
      'attachments.json',
    ]) {
      addFile(`sessions/${sessionId}/${name}`)
    }
    const thinkingDir = join(dir, 'thinking')
    if (existsSync(thinkingDir)) {
      for (const name of readdirSync(thinkingDir)) {
        if (name.endsWith('.md')) addFile(`sessions/${sessionId}/thinking/${name}`)
      }
    }
    const piDir = join(dir, 'pi')
    if (existsSync(piDir)) {
      if (existsSync(join(piDir, 'current.json'))) addFile(`sessions/${sessionId}/pi/current.json`)
      let transcriptFile: string | null = null
      const pointer = readJsonFile<{ path?: unknown }>(join(piDir, 'current.json'))
      if (typeof pointer?.path === 'string' && existsSync(pointer.path)) {
        transcriptFile = pointer.path
      } else {
        const last = readdirSync(piDir)
          .filter((name) => name.endsWith('.jsonl'))
          .sort()
          .at(-1)
        if (last) transcriptFile = join(piDir, last)
      }
      if (transcriptFile) {
        const relInPi = relative(piDir, transcriptFile)
        if (relInPi && !relInPi.startsWith('..') && !relInPi.includes(sep)) {
          addFile(`sessions/${sessionId}/pi/${relInPi}`)
        }
      }
    }
    const attachmentsPath = join(dir, 'attachments.json')
    const uploadsDir = join(dir, 'uploads')
    if (existsSync(attachmentsPath) && existsSync(uploadsDir)) {
      try {
        const shape = JSON.parse(readFileSync(attachmentsPath, 'utf8')) as {
          items?: Array<{ id?: unknown }>
        }
        const uploadNames = readdirSync(uploadsDir)
        for (const item of shape.items ?? []) {
          const itemId = typeof item?.id === 'string' ? item.id : ''
          if (!itemId) continue
          const file = uploadNames.find((name) => name.startsWith(`${itemId}-`) || name === itemId)
          if (file) addFile(`sessions/${sessionId}/uploads/${file}`)
        }
      } catch {
        /* 索引损坏时该会话附件不进入可清理清单（默认保留） */
      }
    }
  }

  const skillsDir = join(configDir, 'skills')
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !safeSessionId(entry.name)) continue
      const root = join(skillsDir, entry.name)
      if (!existsSync(join(root, 'SKILL.md'))) continue
      for (const resource of listFilesRecursive(root)) {
        addFile(`skills/${entry.name}/${resource.rel}`)
      }
    }
  }
  const assetsDir = join(configDir, 'library-assets')
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) {
      const abs = join(assetsDir, name)
      try {
        if (lstatSync(abs).isFile() && !lstatSync(abs).isSymbolicLink()) addFile(`library-assets/${name}`)
      } catch {
        /* ignore */
      }
    }
  }
  const backupsRoot = join(configDir, 'backups')
  if (existsSync(backupsRoot)) {
    for (const entry of readdirSync(backupsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const file of listFilesRecursive(join(backupsRoot, entry.name))) {
        addFile(`backups/${entry.name}/${file.rel}`)
      }
    }
  }
  const auditDir = join(configDir, 'audit')
  if (existsSync(auditDir)) {
    for (const name of readdirSync(auditDir)) {
      if (name.endsWith('.jsonl')) addFile(`audit/${name}`)
    }
  }
  const terminalDir = join(configDir, 'logs', 'terminal')
  if (existsSync(terminalDir)) {
    for (const name of readdirSync(terminalDir)) {
      if (name.endsWith('.jsonl')) addFile(`logs/terminal/${name}`)
    }
  }
  return { files: [...files].sort(), dirs: [...dirs].sort() }
}

function buildOwnershipScopes(): OwnershipScope[] {
  const scopes: OwnershipScope[] = []
  for (const rel of SOURCE_TOP_LEVEL_FILES) scopes.push({ root: 'source', rel })
  for (const rel of SOURCE_DIR_SCOPES) scopes.push({ root: 'source', rel })
  scopes.push({ root: 'target', rel: '' })
  return scopes
}

export function migrationReportPath(configDir: string): string {
  return join(configDir, STATE_DIR_NAME, REPORT_FILE)
}

export function migrationGatePath(configDir: string): string {
  return join(configDir, ROOT_DIR_NAME, GATE_FILE)
}

export function readMigrationReport(configDir: string): MigrationReport | null {
  return readJsonFile<MigrationReport>(migrationReportPath(configDir))
}

export function createMigrationProvider(
  testRootKeyHex: string,
  rootDir: string,
  writeContext?: TransactionWriteContext | null,
): FileKeyProvider {
  if (!/^[0-9a-fA-F]{64}$/.test(testRootKeyHex)) {
    throw new ExperimentMigrationError(
      'KEY_UNAVAILABLE',
      '隔离实验模式缺少有效的 32 字节十六进制测试根密钥',
    )
  }
  const keyring = new MockSystemKeyring(KEYRING_ACCOUNT, Buffer.from(testRootKeyHex, 'hex'))
  return new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
    writeContext,
  })
}

function detectTargetState(configDir: string): {
  mode: 'plaintext' | 'encrypted' | 'blocked' | 'unknown'
  targetOccupied: boolean
  resumable: boolean
  reason?: string
} {
  const rootDir = join(configDir, ROOT_DIR_NAME)
  const report = readMigrationReport(configDir)
  const gate = readJsonFile<MigrationReport>(migrationGatePath(configDir))
  const stateInfo = readStorageState(rootDir)
  const occupied = existsSync(rootDir)
  if (gate && gate.state !== 'completed' && gate.state !== 'rolled-back') {
    const resumable = ['preparing', 'copying', 'verifying', 'interrupted', 'failed'].includes(
      gate.state,
    )
    return { mode: 'blocked', targetOccupied: occupied, resumable, reason: `上一次迁移未完成（${gate.state}）` }
  }
  if (report?.state === 'rolled-back' && !occupied) {
    return { mode: 'plaintext', targetOccupied: false, resumable: false }
  }
  // 部分回滚后目标目录可能只残留无法确认归属的无关文件（无任何已知加密数据/
  // 初始化状态/密钥）：允许在这些文件原样保留的前提下重新发起完整迁移。
  if (report?.state === 'rollback-partial') {
    const state = readStorageState(rootDir)
    const signals = detectEncryptedData(rootDir)
    if (state.kind === 'absent' && !signals.any) {
      return { mode: 'plaintext', targetOccupied: occupied, resumable: false }
    }
    return {
      mode: 'blocked',
      targetOccupied: occupied,
      resumable: false,
      reason: '部分回滚后仍存在未确认归属的加密数据残留，需人工处理后再迁移',
    }
  }
  if (stateInfo.kind === 'ok' && report?.state === 'completed') {
    return { mode: 'encrypted', targetOccupied: true, resumable: false }
  }
  if (occupied) {
    return {
      mode: 'blocked',
      targetOccupied: true,
      resumable: false,
      reason: '目标目录已存在数据但缺少匹配的迁移记录',
    }
  }
  const hasPlaintext = existsSync(join(configDir, 'projects.json')) || existsSync(join(configDir, 'sessions'))
  return { mode: hasPlaintext ? 'plaintext' : 'plaintext', targetOccupied: false, resumable: false }
}

function lockActive(configDir: string): boolean {
  const lockPath = join(configDir, STATE_DIR_NAME, LOCK_FILE)
  return existsSync(lockPath)
}

/** 迁移预检：不修改任何文件。 */
export function preflightExperimentMigration(options: {
  configDir: string
  testRootKeyHex?: string
  availableDiskBytes?: number
}): MigrationPreflightResult {
  const configDir = canonical(options.configDir)
  const source = estimateSource(configDir)
  const target = (() => {
    try {
      return detectTargetState(configDir)
    } catch {
      return {
        mode: 'unknown' as const,
        targetOccupied: false,
        resumable: false,
        reason: '无法判断目标存储状态',
      }
    }
  })()
  const reasons: string[] = []
  if (target.mode === 'encrypted') reasons.push('当前已经是加密存储权威（encrypted-experiment）')
  else if (target.mode === 'blocked') reasons.push(target.reason ?? '存储状态被阻断')
  else if (source.files === 0) reasons.push('没有检测到可迁移的明文业务数据')

  const available = options.availableDiskBytes ?? availableDiskBytes(configDir)
  // 迁移写入密文 + 验证/快照冗余：至少 1.5 倍源数据，再加 1MB 元数据余量。
  const required = Math.ceil(source.bytes * 1.5) + 1024 * 1024
  const diskSufficient = available >= required
  if (!diskSufficient) reasons.push('可用磁盘空间不足')

  const keyHex = options.testRootKeyHex ?? ''
  const keyOk = /^[0-9a-fA-F]{64}$/.test(keyHex)
  if (!keyOk) reasons.push('系统安全存储/测试密钥不可用')

  const activeWrites = lockActive(configDir)
  if (activeWrites) reasons.push('存在活跃迁移/写入任务')

  return {
    canMigrate: reasons.length === 0,
    reasons,
    checks: {
      currentMode: target.mode,
      sourceExists: source.files > 0,
      sourceBytes: source.bytes,
      sourceFiles: source.files,
      requiredBytes: required,
      availableBytes: available,
      diskSufficient,
      keyringAvailable: keyOk,
      keyringMessage: keyOk
        ? '隔离测试密钥环可用（MockKeyring）'
        : '缺少有效的隔离测试根密钥',
      activeWrites,
      targetOccupied: target.targetOccupied,
      resumable: target.resumable,
    },
    sixSteps: [
      { id: 'preflight', title: '1. 迁移前检查', detail: '检查存储模式、文件数量与大小、可用空间与密钥能力' },
      { id: 'backup', title: '2. 创建并验证恢复材料', detail: '生成口令加密的历史明文备份并回读校验' },
      { id: 'copy', title: '3. 加密写入新存储', detail: '逐类写入 encrypted-experiment 密文布局，源数据保持不变' },
      { id: 'verify', title: '4. 回读验证', detail: '逐类解密回读并比对内容，失败不会切换权威' },
      { id: 'switch', title: '5. 切换权威', detail: '标记唯一权威为加密存储，重启后加密模式生效' },
      { id: 'report', title: '6. 完成报告', detail: '保留旧数据，需用户显式确认后才会清理' },
    ],
  }
}

function rewriteBackupPaths(value: unknown, mapping: Map<string, string>): unknown {
  if (typeof value === 'string') return mapping.get(value) ?? value
  if (Array.isArray(value)) return value.map((item) => rewriteBackupPaths(item, mapping))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if ((key === 'backupPath' || key === 'afterBackupPath') && typeof item === 'string') {
        out[key] = mapping.get(item) ?? item
      } else {
        out[key] = rewriteBackupPaths(item, mapping)
      }
    }
    return out
  }
  return value
}

async function yieldLoop(): Promise<void> {
  await new Promise<void>((resolveTick) => setImmediate(resolveTick))
}

function assertNotCancelled(cancel: MigrationCancelToken | undefined): void {
  // 取消令牌属于外部回调：未携带本事务写入上下文的写入不会被认领。
  const cancelled = cancel ? cancel.isCancelled() : false
  if (cancelled) {
    throw new ExperimentMigrationError('USER_CANCELLED', '迁移已被用户取消，源数据保持不变')
  }
}

function buildSteps(): MigrationStepRecord[] {
  return [
    { id: 'preflight', label: '读取并校验明文源数据', status: 'pending' },
    { id: 'backup', label: '创建并验证迁移前恢复材料', status: 'pending' },
    { id: 'backups', label: '迁移文件变更备份与写入日志', status: 'pending' },
    { id: 'meta', label: '迁移项目与会话元数据', status: 'pending' },
    { id: 'sessions', label: '迁移会话事件、思考旁路与 Pi transcript', status: 'pending' },
    { id: 'documents', label: '迁移任务、分析、执行记录与引用', status: 'pending' },
    { id: 'attachments', label: '迁移附件索引与分块密文正文', status: 'pending' },
    { id: 'stores', label: '迁移记忆、待办、定时任务、技能与模板', status: 'pending' },
    { id: 'verify', label: '逐类回读验证', status: 'pending' },
    { id: 'switch', label: '切换唯一权威并生成报告', status: 'pending' },
  ]
}

function readJsonTextSafe(path: string): unknown {
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new ExperimentMigrationError('DATA_INVALID', `明文文件无法解析：${relative(process.cwd(), path)}`)
  }
}

/**
 * 执行迁移（同步逻辑 + 周期性让出事件循环，便于进度推送与取消）。
 * 迁移完成前明文源目录始终只读；失败/取消保留现场便于恢复或回滚。
 */
export async function runExperimentMigration(
  options: ExperimentMigrationOptions,
): Promise<MigrationReport> {
  const configDir = canonical(options.configDir)
  const now = options.now ?? Date.now
  const targetRoot = join(configDir, ROOT_DIR_NAME)
  const reportPath = migrationReportPath(configDir)
  const gatePath = migrationGatePath(configDir)
  const progress = options.progress
  const cancel = options.cancel
  const preflight = preflightExperimentMigration({
    configDir,
    testRootKeyHex: options.testRootKeyHex,
    ...(options.availableDiskBytes !== undefined ? { availableDiskBytes: options.availableDiskBytes } : {}),
  })
  const existingReport = readMigrationReport(configDir)
  const resuming =
    preflight.checks.resumable &&
    existingReport &&
    ['preparing', 'copying', 'verifying', 'interrupted', 'failed', 'rollback-required'].includes(
      existingReport.state,
    )
  if (!preflight.canMigrate && !resuming) {
    throw new ExperimentMigrationError('PRECHECK_FAILED', preflight.reasons.join('；'))
  }
  if (!/^[0-9a-fA-F]{64}$/.test(options.testRootKeyHex)) {
    throw new ExperimentMigrationError('KEY_UNAVAILABLE', '缺少有效的隔离测试根密钥')
  }
  if (typeof options.passphrase !== 'string' || options.passphrase.length < 8) {
    throw new ExperimentMigrationError('WEAK_PASSPHRASE', '备份口令至少 8 个字符')
  }
  if (typeof options.backupFile !== 'string' || !options.backupFile.trim()) {
    throw new ExperimentMigrationError('BACKUP_REQUIRED', '必须选择恢复材料保存位置')
  }

  let lock
  let openBundle: ReturnType<typeof createEncryptedExperimentStorage> | undefined
  try {
    lock = acquireOwnershipLock(join(configDir, STATE_DIR_NAME, LOCK_FILE), {
      purpose: 'plaintext-to-encrypted-migration',
      maxAttempts: 1,
    })
  } catch (error) {
    if (error instanceof OwnershipLockError) {
      throw new ExperimentMigrationError('ACTIVE_WRITES', '检测到活跃写入或其它迁移任务正在运行')
    }
    throw error
  }

  const startedAt = resuming && existingReport ? existingReport.startedAt : now()
  const migrationId = resuming && existingReport ? existingReport.migrationId : randomUUID().slice(0, 12)
  // 第二十九轮：每个迁移事务创建独立的显式写入归属上下文（能力对象）。
  // 只有通过本事务专属存储实例/直接写入传入该上下文的写入才能登记归属；
  // 初始化阶段清单尚未就绪时先缓冲，待归属记录器就绪后按实际写入重放。
  const pendingCommittedWrites: string[] = []
  let routeCommittedWrite: ((abs: string) => void) | null = null
  const writeContext = createTransactionWriteContext({
    transactionId: migrationId,
    onCommittedWrite: (abs) => {
      if (routeCommittedWrite) routeCommittedWrite(abs)
      else pendingCommittedWrites.push(abs)
    },
  })
  let provider: FileKeyProvider
  let providerInstanceId: string
  try {
    provider = createMigrationProvider(options.testRootKeyHex, targetRoot, writeContext)
    // 触发实例标识延迟初始化（首次会写出 keys/<namespace>-instance.json）。
    providerInstanceId = provider.instanceId
  } catch (error) {
    writeContext.close()
    try {
      lock.release()
    } catch {
      /* ignore */
    }
    throw error
  }
  const existingManifestRead = readOwnershipManifest(configDir)
  if (existingManifestRead.kind === 'corrupt' && (resuming || existsSync(targetRoot))) {
    writeContext.close()
    try {
      lock.release()
    } catch {
      /* ignore */
    }
    throw new ExperimentMigrationError(
      'OWNERSHIP_CONFLICT',
      `迁移事务归属清单损坏，无法确认目标目录归属，拒绝继续（${existingManifestRead.message}）`,
    )
  }
  const resumedManifest =
    resuming &&
    existingManifestRead.kind === 'ok' &&
    existingManifestRead.manifest.transactionId === migrationId &&
    existingManifestRead.manifest.installationId === providerInstanceId &&
    resolve(existingManifestRead.manifest.sourceRoot) === configDir &&
    resolve(existingManifestRead.manifest.targetRoot) === resolve(targetRoot)
      ? existingManifestRead.manifest
      : null
  let ownershipManifest: TransactionOwnershipManifest = resumedManifest
    ? { ...resumedManifest, updatedAt: now() }
    : {
        format: OWNERSHIP_MANIFEST_FORMAT,
        version: OWNERSHIP_MANIFEST_VERSION,
        transactionId: migrationId,
        installationId: providerInstanceId,
        storageGeneration: null,
        provenance: 'write-registered',
        operation: 'plaintext-to-encrypted-migration',
        sourceRoot: configDir,
        targetRoot,
        createdAt: startedAt,
        updatedAt: now(),
        scopes: buildOwnershipScopes(),
        entries: [],
      }
  // 第二十八轮：目标文件归属只来自可信实际写入（写入观察器），不再做目录扫描认领。
  const targetRootAbs = resolve(targetRoot)
  const targetEntries = new Map<string, OwnershipEntry>()
  for (const entry of ownershipManifest.entries) {
    if (entry.root === 'target') targetEntries.set(entry.rel, entry)
  }
  const combineTargetEntries = (): void => {
    ownershipManifest.entries = [
      ...ownershipManifest.entries.filter((entry) => entry.root !== 'target'),
      ...[...targetEntries.values()].sort((a, b) => a.rel.localeCompare(b.rel)),
    ]
  }
  let ownershipPersistAttempts = 0
  const persistOwnershipManifest = (): void => {
    ownershipPersistAttempts += 1
    options.testHooks?.beforeOwnershipPersist?.({ attempt: ownershipPersistAttempts })
    ownershipManifest.updatedAt = now()
    writeOwnershipManifest(configDir, ownershipManifest)
  }
  const recordOwnedTargetPath = (absPath: string): void => {
    const abs = resolve(absPath)
    const rel = relative(targetRootAbs, abs).split(sep).join('/')
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolutePath(rel)) return
    // 根及每一级路径必须是真实目录/普通文件，含符号链接一律不认领。
    const segments = rel.split('/')
    let current = targetRootAbs
    let kind: 'file' | 'directory' = 'file'
    for (let i = 0; i < segments.length; i += 1) {
      current = join(current, segments[i]!)
      let st
      try {
        st = lstatSync(current)
      } catch {
        return
      }
      if (st.isSymbolicLink()) return
      const isLast = i === segments.length - 1
      if (isLast) {
        if (st.isFile()) kind = 'file'
        else if (st.isDirectory()) kind = 'directory'
        else return
      } else if (!st.isDirectory()) {
        return
      }
    }
    if (kind === 'file') {
      options.testHooks?.afterFileWriteBeforeOwnership?.({ rel })
      const fp = fingerprintFile(abs)
      if (!fp) return
      const control = isTargetControlFile(rel)
      const prev = targetEntries.get(rel)
      const recordedAt = prev?.kind === 'file' ? prev.recordedAt : now()
      targetEntries.set(
        rel,
        control
          ? {
              root: 'target',
              rel,
              kind: 'file',
              category: 'control',
              mutable: true,
              bytes: fp.bytes,
              identity: fp.identity,
              migrated: true,
              verified: true,
              recordedAt,
            }
          : {
              root: 'target',
              rel,
              kind: 'file',
              category: 'migrated-data',
              bytes: fp.bytes,
              sha256: fp.sha256,
              identity: fp.identity,
              migrated: true,
              verified:
                prev?.kind === 'file' && prev.sha256 === fp.sha256 ? prev.verified === true : false,
              recordedAt,
            },
      )
    } else {
      const prev = targetEntries.get(rel)
      if (prev && prev.kind === 'directory') return
      targetEntries.set(rel, {
        root: 'target',
        rel,
        kind: 'directory',
        category: 'control',
        mutable: true,
        migrated: true,
        verified: true,
        recordedAt: prev?.recordedAt ?? now(),
      })
    }
    // 记录父目录归属（仅当它们确实是真实目录）。
    if (kind === 'file') {
      const parts = rel.split('/')
      let prefix = ''
      for (let i = 0; i < parts.length - 1; i += 1) {
        prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!
        if (!targetEntries.has(prefix)) {
          try {
            const st = lstatSync(join(targetRootAbs, prefix))
            if (st.isDirectory() && !st.isSymbolicLink()) {
              targetEntries.set(prefix, {
                root: 'target',
                rel: prefix,
                kind: 'directory',
                category: 'control',
                mutable: true,
                migrated: true,
                verified: true,
                recordedAt: now(),
              })
            }
          } catch {
            /* 目录不存在则忽略（父目录会在文件写入时创建） */
          }
        }
      }
    }
    combineTargetEntries()
    try {
      persistOwnershipManifest()
    } catch {
      /* 观察器不破坏写入路径；后续检查点会重试持久化，最终化仍失败则迁移失败 */
    }
  }
  routeCommittedWrite = recordOwnedTargetPath
  for (const abs of pendingCommittedWrites.splice(0)) {
    try {
      recordOwnedTargetPath(abs)
    } catch {
      /* 预写入归属重放失败不阻断启动；对应文件将在清理时按未确认归属保留 */
    }
  }
  /** 检查点刷新：只刷新清单既有归属的状态，不扫描/认领目录中新出现的未知文件。 */
  const refreshTargetOwnership = (options2: { verified: boolean }): void => {
    if (options2.verified) {
      for (const entry of targetEntries.values()) {
        if (entry.kind !== 'file' || entry.category !== 'migrated-data') continue
        const abs = join(targetRoot, entry.rel)
        let fp: ReturnType<typeof fingerprintFile> = null
        try {
          fp = fingerprintFile(abs)
        } catch {
          fp = null
        }
        entry.verified =
          fp !== null &&
          entry.sha256 === fp.sha256 &&
          entry.identity === fp.identity &&
          entry.migrated === true
      }
    }
    const stateInfo = readStorageState(targetRoot)
    if (stateInfo.kind === 'ok') ownershipManifest.storageGeneration = stateInfo.state.generation
    combineTargetEntries()
    persistOwnershipManifest()
  }
  const safeRefreshTargetOwnership = (verified: boolean): void => {
    try {
      refreshTargetOwnership({ verified })
    } catch {
      /* 清理/取消路径不因归属清单刷新失败而丢失原始错误 */
    }
  }
  const report: MigrationReport = {
    format: MIGRATION_FORMAT,
    version: MIGRATION_VERSION,
    migrationId,
    state: resuming && existingReport ? existingReport.state : 'preparing',
    sourceDir: configDir,
    targetRoot,
    installationId: provider.instanceId,
    startedAt,
    updatedAt: now(),
    steps: buildSteps(),
    progress: { processedFiles: 0, totalFiles: 0, processedBytes: 0, totalBytes: 0 },
    ...(resuming && existingReport?.sessions ? { sessions: existingReport.sessions } : {}),
    ...(resuming && existingReport?.backup ? { backup: existingReport.backup } : {}),
    ...(resuming && existingReport?.resumedCount !== undefined
      ? { resumedCount: existingReport.resumedCount + 1 }
      : resuming
        ? { resumedCount: 1 }
        : {}),
  }
  const persistReport = (): void => {
    report.updatedAt = now()
    writeJsonAtomic(reportPath, report)
    writeJsonAtomic(gatePath, report, writeContext)
  }
  const setStep = (id: string, status: MigrationStepRecord['status'], patch?: Partial<MigrationStepRecord>): void => {
    const step = report.steps.find((item) => item.id === id)
    if (!step) return
    Object.assign(step, { status, ...patch, at: now() })
  }
  const emit = (phase: MigrationPhase, extra: Partial<{ step: string }> = {}): void => {
    if (!progress) return
    // 外部进度回调未持有本事务写入上下文：回调内及其派生的异步写入不会被认领。
    progress({
      phase,
      state: report.state,
      processedFiles: report.progress.processedFiles,
      totalFiles: report.progress.totalFiles,
      processedBytes: report.progress.processedBytes,
      totalBytes: report.progress.totalBytes,
      ...extra,
    })
  }
  const fail = (code: string, message: string): never => {
    report.state = 'failed'
    report.failure = { code, message, at: now() }
    report.updatedAt = now()
    try {
      persistReport()
    } catch {
      /* 保留原始错误 */
    }
    throw new ExperimentMigrationError(code, message)
  }

  // 第二十八轮：只有真实参与迁移写入的源文件才进入可清理证据集合。
  const migratedSourceEvidence = new Set<string>()
  try {
    // 已完成的迁移不重复执行（幂等）。
    if (existingReport?.state === 'completed' && !resuming) {
      throw new ExperimentMigrationError('ALREADY_MIGRATED', '当前安装已经完成迁移')
    }
    report.state = 'preparing'
    persistReport()
    setStep('preflight', 'running')
    emit('preflight')

    const meta = readProjectMeta(configDir)
    const sessionIds = meta.sessionIds
    report.sessions = sessionIds
    const sourceStats = estimateSource(configDir)
    report.progress.totalFiles = sourceStats.files + 10
    report.progress.totalBytes = sourceStats.bytes
    setStep('preflight', 'done', {
      processedFiles: sourceStats.files,
      totalFiles: sourceStats.files,
      processedBytes: sourceStats.bytes,
      totalBytes: sourceStats.bytes,
    })
    persistReport()
    await yieldLoop()
    assertNotCancelled(cancel)

    // ---- 1. 恢复材料：必须真实创建并回读验证 ----
    setStep('backup', 'running')
    emit('backup')
    let backup = report.backup
    if (!backup) {
      const outputFile = resolve(options.backupFile)
      mkdirSync(dirname(outputFile), { recursive: true })
      let created: { manifest: { files: unknown[] }; bytes: number } | undefined
      try {
        created = createEncryptedBackup({
          sourceDir: configDir,
          outputFile,
          passphrase: options.passphrase,
          sourceInstanceId: provider.instanceId,
          now,
        })
      } catch (error) {
        fail(
          'BACKUP_FAILED',
          `创建迁移前恢复材料失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      // 回读验证恢复材料（口令正确、清单与文件内容可校验）。
      try {
        const verified = readEncryptedBackup(outputFile, options.passphrase)
        if (!created || verified.manifest.files.length !== created.manifest.files.length) {
          throw new ExperimentMigrationError('BACKUP_INVALID', '恢复材料文件清单不一致')
        }
      } catch (error) {
        fail(
          'BACKUP_INVALID',
          `恢复材料校验失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      backup = {
        path: outputFile,
        bytes: statSync(outputFile).size,
        fileCount: created!.manifest.files.length,
        verified: true,
        createdAt: now(),
      }
      report.backup = backup
    } else {
      // 续跑：确认已有恢复材料仍然可读且口令有效。
      try {
        readEncryptedBackup(backup.path, options.passphrase)
      } catch {
        fail('BACKUP_INVALID', '续跑前恢复材料校验失败，请重新提供有效备份')
      }
    }
    setStep('backup', 'done', { processedFiles: 1, totalFiles: 1 })
    persistReport()
    await yieldLoop()
    assertNotCancelled(cancel)

    // 第二十七轮：迁移开始前快照源文件身份与哈希（用于清理前校验内容未被修改）。
    const sourceCoverage = collectSourceCoverage(configDir, sessionIds)
    const sourceStartFingerprints = new Map<string, ReturnType<typeof fingerprintFile>>()
    for (const rel of sourceCoverage.files) {
      sourceStartFingerprints.set(rel, fingerprintFile(join(configDir, rel)))
    }

    // ---- 2. 创建/打开目标加密存储 ----
    setStep('backups', 'running')
    report.state = 'copying'
    emit('copying', { step: 'backups' })
    // 续跑前清理上一次未完成迁移写入的半成品数据：仅删除归属清单内、内容复核一致的
    // 本事务文件；keys/state/门禁与清单之外的未知内容一律保留（不再递归删除目标根内容）。
    if (resuming && existsSync(targetRoot)) {
      cleanupOwnedEntries({
        rootDir: targetRoot,
        manifest: ownershipManifest,
        rootKind: 'target',
        allowControl: false,
        requireVerified: false,
        pruneEmptyDirs: true,
      })
    }
    if (!resuming || readStorageState(targetRoot).kind === 'absent') {
      mkdirSync(targetRoot, { recursive: true, mode: 0o700 })
      createInitialStorageState({
        rootDir: targetRoot,
        installationId: provider.instanceId,
        now,
        writeContext,
      })
    }
    safeRefreshTargetOwnership(false)
    if (options.testHooks?.afterTargetInitialized) {
      await options.testHooks.afterTargetInitialized()
    }
    const bundle = createEncryptedExperimentStorage({
      rootDir: targetRoot,
      provider,
      now,
      writeContext,
    })
    openBundle = bundle
    const encryptedChangeStore = createEncryptedChangeBackupStore({
      rootDir: targetRoot,
      configDir,
      provider,
      writeContext,
    })

    // ---- 2a. 变更备份与写入日志（先迁移以便重写事件中的 backupPath） ----
    const backupPathMap = new Map<string, string>()
    const plainBackupsRoot = join(configDir, 'backups')
    if (existsSync(plainBackupsRoot)) {
      for (const entry of readdirSync(plainBackupsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        assertNotCancelled(cancel)
        const runName = entry.name
        const runDir = join(plainBackupsRoot, runName)
        const logicalDir = join(plainBackupsRoot, runName)
        const files = listFilesRecursive(runDir)
        for (const file of files) {
          if (file.rel === 'journal.jsonl') continue
          const content = readFileSync(file.abs)
          const stored = encryptedChangeStore.writeFile(logicalDir, file.rel, content)
          backupPathMap.set(file.abs, stored)
          migratedSourceEvidence.add(`backups/${runName}/${file.rel}`)
          report.progress.processedFiles += 1
          report.progress.processedBytes += file.size
        }
        const journalPath = join(runDir, 'journal.jsonl')
        if (existsSync(journalPath)) {
          const lines: unknown[] = []
          for (const line of readFileSync(journalPath, 'utf8').split('\n')) {
            if (!line.trim()) continue
            try {
              lines.push(rewriteBackupPaths(JSON.parse(line), backupPathMap))
            } catch {
              fail('DATA_INVALID', `写入日志无法解析：backups/${runName}/journal.jsonl`)
            }
          }
          encryptedChangeStore.writeJournal(logicalDir, lines)
          const mappedJournal = join(encryptedChangeStore.directoryFor(logicalDir), 'journal.json')
          backupPathMap.set(journalPath, mappedJournal)
          migratedSourceEvidence.add(`backups/${runName}/journal.jsonl`)
        }
        await yieldLoop()
      }
    }
    setStep('backups', 'done', {
      processedFiles: report.progress.processedFiles,
      totalFiles: report.progress.totalFiles,
    })
    persistReport()
    safeRefreshTargetOwnership(false)

    // ---- 2b. 项目与会话元数据 ----
    assertNotCancelled(cancel)
    setStep('meta', 'running')
    if (meta.rawText !== null) {
      bundle.metaPersistence.write(meta.rawText)
      migratedSourceEvidence.add('projects.json')
      report.progress.processedFiles += 1
      report.progress.processedBytes += Buffer.byteLength(meta.rawText)
    }
    setStep('meta', 'done')
    await yieldLoop()

    // ---- 2c. 会话事件 / 思考旁路 / Pi transcript ----
    setStep('sessions', 'running')
    const piStore = new EncryptedPiTranscriptStore({
      rootDir: targetRoot,
      provider,
      now,
      writeContext,
    })
    for (const sessionId of sessionIds) {
      assertNotCancelled(cancel)
      const sessionDir = join(configDir, 'sessions', sessionId)
      if (!existsSync(sessionDir)) continue
      const eventsPath = join(sessionDir, 'events.jsonl')
      if (existsSync(eventsPath)) {
        const rawLines = readFileSync(eventsPath, 'utf8').split('\n')
        let wroteEvents = false
        for (const line of rawLines) {
          if (!line.trim()) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(line)
          } catch {
            fail('DATA_INVALID', `会话事件无法解析：${sessionId}`)
          }
          if (parsed && typeof parsed === 'object') {
            // 加密日志会在首条写入时自动写入当前格式版本 header；源明文 header 不重复追加。
            if ((parsed as { type?: unknown }).type === 'session/header') continue
            bundle.storage.appendEvent(sessionId, rewriteBackupPaths(parsed, backupPathMap))
            wroteEvents = true
          }
        }
        if (wroteEvents) migratedSourceEvidence.add(`sessions/${sessionId}/events.jsonl`)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(eventsPath).size
      }
      const thinkingDir = join(sessionDir, 'thinking')
      if (existsSync(thinkingDir)) {
        for (const name of readdirSync(thinkingDir)) {
          if (!name.endsWith('.md')) continue
          const turnId = name.slice(0, -3)
          const text = readFileSync(join(thinkingDir, name), 'utf8')
          bundle.storage.writeThinking(sessionId, turnId, text)
          migratedSourceEvidence.add(`sessions/${sessionId}/thinking/${name}`)
          report.progress.processedFiles += 1
          report.progress.processedBytes += Buffer.byteLength(text)
        }
      }
      // Pi transcript：优先 current.json 指针，否则取最新 .jsonl。
      const piDir = join(sessionDir, 'pi')
      if (existsSync(piDir)) {
        let transcriptFile: string | null = null
        const pointer = readJsonFile<{ path?: unknown }>(join(piDir, 'current.json'))
        if (typeof pointer?.path === 'string' && existsSync(pointer.path)) {
          transcriptFile = pointer.path
        } else {
          const jsonl = readdirSync(piDir)
            .filter((name) => name.endsWith('.jsonl'))
            .sort()
          const last = jsonl.at(-1)
          if (last) transcriptFile = join(piDir, last)
        }
        if (transcriptFile) {
          const records: unknown[] = []
          for (const line of readFileSync(transcriptFile, 'utf8').split('\n')) {
            if (!line.trim()) continue
            try {
              records.push(JSON.parse(line))
            } catch {
              fail('DATA_INVALID', `Pi 会话记录无法解析：${sessionId}`)
            }
          }
          const headerRaw = records.find(
            (item) => item && typeof item === 'object' && (item as { type?: unknown }).type === 'session',
          )
          if (headerRaw && typeof headerRaw === 'object' && typeof (headerRaw as { id?: unknown }).id === 'string') {
            const rawHeader = headerRaw as { type: 'session'; id: string; cwd?: unknown; [key: string]: unknown }
            const header = {
              ...rawHeader,
              cwd: typeof rawHeader.cwd === 'string' && rawHeader.cwd ? rawHeader.cwd : configDir,
            } as { type: 'session'; id: string; cwd: string; [key: string]: unknown }
            let previousId: string | null = null
            const entries = records
              .filter(
                (item) =>
                  item &&
                  typeof item === 'object' &&
                  item !== headerRaw &&
                  typeof (item as { type?: unknown }).type === 'string' &&
                  typeof (item as { id?: unknown }).id === 'string',
              )
              .map((item) => {
                const raw = item as { type: string; id: string; parentId?: unknown; [key: string]: unknown }
                const parentId =
                  raw.parentId === null
                    ? null
                    : typeof raw.parentId === 'string'
                      ? raw.parentId
                      : previousId
                previousId = raw.id
                return { ...raw, parentId }
              })
            if (entries.every((entry) => entry.parentId === null || typeof entry.parentId === 'string')) {
              piStore.writeNewTranscript(sessionId, header, entries)
              const relInPi = relative(piDir, transcriptFile)
              if (relInPi && !relInPi.startsWith('..') && !relInPi.includes(sep)) {
                migratedSourceEvidence.add(`sessions/${sessionId}/pi/${relInPi.split(sep).join('/')}`)
              }
              if (existsSync(join(piDir, 'current.json'))) {
                migratedSourceEvidence.add(`sessions/${sessionId}/pi/current.json`)
              }
              report.progress.processedFiles += 1
              report.progress.processedBytes += statSync(transcriptFile).size
            }
          }
        }
      }
      await yieldLoop()
    }
    // 有历史事件的会话标记已初始化，避免启动门禁把已迁移日志当成缺失。
    // 空白事件文件不创建加密日志，也不标记已初始化（合法空会话）。
    const migratedStore = bundle.projectStoreFactory(configDir)
    for (const sessionId of sessionIds) {
      const session = migratedStore.getSession(sessionId)
      const logState = bundle.storage.getSessionHealth(sessionId).state
      if (
        session &&
        session.logInitialized !== true &&
        (logState === 'available' || logState === 'empty')
      ) {
        migratedStore.markSessionLogInitialized(sessionId)
      }
    }
    setStep('sessions', 'done')
    persistReport()
    safeRefreshTargetOwnership(false)

    // ---- 2d. 任务 / 分析 / 执行记录 / 引用 ----
    assertNotCancelled(cancel)
    setStep('documents', 'running')
    for (const sessionId of sessionIds) {
      const sessionDir = join(configDir, 'sessions', sessionId)
      if (!existsSync(sessionDir)) continue
      const tasksPath = join(sessionDir, 'tasks.json')
      if (existsSync(tasksPath)) {
        const parsed = readJsonTextSafe(tasksPath)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail('DATA_INVALID', `任务计划格式无效：${sessionId}`)
        }
        bundle.taskPersistence.write(sessionId, parsed as never)
        migratedSourceEvidence.add(`sessions/${sessionId}/tasks.json`)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(tasksPath).size
      }
      const analysisPath = join(sessionDir, 'analysis.json')
      if (existsSync(analysisPath)) {
        const parsed = readJsonTextSafe(analysisPath) as Partial<AnalysisState>
        if (!parsed || typeof parsed !== 'object' || typeof parsed.sessionId !== 'string') {
          fail('DATA_INVALID', `需求分析状态格式无效：${sessionId}`)
        }
        bundle.analysisPersistence.write(parsed as AnalysisState)
        migratedSourceEvidence.add(`sessions/${sessionId}/analysis.json`)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(analysisPath).size
      }
      const shellPath = join(sessionDir, 'shell.json')
      if (existsSync(shellPath)) {
        const parsed = readJsonTextSafe(shellPath)
        if (!parsed || typeof parsed !== 'object') {
          fail('DATA_INVALID', `执行记录格式无效：${sessionId}`)
        }
        bundle.shellHistoryPersistence.write(sessionId, parsed as never)
        migratedSourceEvidence.add(`sessions/${sessionId}/shell.json`)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(shellPath).size
      }
      const referencesPath = join(sessionDir, 'references.json')
      if (existsSync(referencesPath)) {
        const parsed = readJsonTextSafe(referencesPath)
        bundle.referenceStorage.writeJson(`${sessionId}.json`, parsed)
        migratedSourceEvidence.add(`sessions/${sessionId}/references.json`)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(referencesPath).size
      }
      await yieldLoop()
    }
    setStep('documents', 'done')
    persistReport()
    safeRefreshTargetOwnership(false)

    // ---- 2e. 附件索引与分块密文正文 ----
    assertNotCancelled(cancel)
    setStep('attachments', 'running')
    for (const sessionId of sessionIds) {
      const sessionDir = join(configDir, 'sessions', sessionId)
      const metaPath = join(sessionDir, 'attachments.json')
      if (!existsSync(metaPath)) continue
      const raw = readFileSync(metaPath, 'utf8')
      const shape = JSON.parse(raw) as { version?: number; items?: unknown }
      if (!shape || typeof shape !== 'object' || !Array.isArray(shape.items)) {
        fail('DATA_INVALID', `附件索引格式无效：${sessionId}`)
      }
      const items = shape.items as Array<{ id?: unknown; name?: unknown }>
      bundle.attachmentsPersistence.writeMetadata(sessionId, shape as never)
      migratedSourceEvidence.add(`sessions/${sessionId}/attachments.json`)
      const uploadsDir = join(sessionDir, 'uploads')
      const uploadNames = existsSync(uploadsDir) ? readdirSync(uploadsDir) : []
      for (const item of items) {
        const itemId = typeof item.id === 'string' ? item.id : ''
        if (!itemId) {
          fail('DATA_INVALID', `附件条目缺少 ID：${sessionId}`)
        }
        const file = uploadNames.find((name) => name.startsWith(`${itemId}-`) || name === itemId)
        if (!file) {
          fail('ATTACHMENT_BLOB_MISSING', `附件正文缺失：${sessionId}/${itemId}`)
          throw new ExperimentMigrationError('ATTACHMENT_BLOB_MISSING', '附件正文缺失')
        }
        const data = readFileSync(join(uploadsDir, file))
        bundle.attachmentsPersistence.writeBlob(sessionId, itemId, data)
        migratedSourceEvidence.add(`sessions/${sessionId}/uploads/${file}`)
        report.progress.processedBytes += data.length
      }
      report.progress.processedFiles += 1
      report.progress.processedBytes += Buffer.byteLength(raw)
      await yieldLoop()
    }
    setStep('attachments', 'done')
    persistReport()
    safeRefreshTargetOwnership(false)

    // ---- 2f. 记忆 / 待办 / 定时任务 / 技能 / 模板资源 / UI 偏好 / 日志 ----
    assertNotCancelled(cancel)
    setStep('stores', 'running')
    const memoryPath = join(configDir, 'memory.json')
    if (existsSync(memoryPath)) {
      const text = readFileSync(memoryPath, 'utf8')
      JSON.parse(text)
      bundle.memoryPersistence.write(text)
      migratedSourceEvidence.add('memory.json')
      report.progress.processedFiles += 1
      report.progress.processedBytes += Buffer.byteLength(text)
    }
    const todosPath = join(configDir, 'todos.json')
    if (existsSync(todosPath)) {
      const parsed = readJsonTextSafe(todosPath)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('DATA_INVALID', '待办数据格式无效')
      bundle.todoPersistence.write(parsed as never)
      migratedSourceEvidence.add('todos.json')
      report.progress.processedFiles += 1
      report.progress.processedBytes += statSync(todosPath).size
    }
    const schedulesPath = join(configDir, 'schedules.json')
    if (existsSync(schedulesPath)) {
      const parsed = readJsonTextSafe(schedulesPath)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('DATA_INVALID', '定时任务格式无效')
      bundle.schedulePersistence.write(parsed as never)
      migratedSourceEvidence.add('schedules.json')
      report.progress.processedFiles += 1
      report.progress.processedBytes += statSync(schedulesPath).size
    }
    // 用户技能：users/<name>/SKILL.md 文本密文 + 资源分块密文。
    const skillsDir = join(configDir, 'skills')
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || !safeSessionId(entry.name)) continue
        assertNotCancelled(cancel)
        const root = join(skillsDir, entry.name)
        const skillFile = join(root, 'SKILL.md')
        if (!existsSync(skillFile)) continue
        bundle.skillStorage.writeText(`users/${entry.name}/SKILL.md`, readFileSync(skillFile, 'utf8'))
        migratedSourceEvidence.add(`skills/${entry.name}/SKILL.md`)
        report.progress.processedFiles += 1
        for (const resource of listFilesRecursive(root)) {
          if (resource.rel === 'SKILL.md') continue
          bundle.skillStorage.writeBlob(`users/${entry.name}/${resource.rel}`, readFileSync(resource.abs))
          migratedSourceEvidence.add(`skills/${entry.name}/${resource.rel.split(sep).join('/')}`)
          report.progress.processedFiles += 1
          report.progress.processedBytes += resource.size
        }
      }
    }
    const skillsIndexPath = join(configDir, 'skills-index.json')
    if (existsSync(skillsIndexPath)) {
      bundle.skillStorage.writeJson('skills-index.json', readJsonTextSafe(skillsIndexPath))
      migratedSourceEvidence.add('skills-index.json')
      report.progress.processedFiles += 1
    }
    const skillUsagePath = join(configDir, 'skill-usage.jsonl')
    if (existsSync(skillUsagePath)) {
      bundle.skillStorage.writeText('skill-usage.jsonl', readFileSync(skillUsagePath, 'utf8'))
      migratedSourceEvidence.add('skill-usage.jsonl')
      report.progress.processedFiles += 1
    }
    // 模板与库资源：templates.json + assets/<id>。
    const templatesPath = join(configDir, 'library-templates.json')
    if (existsSync(templatesPath)) {
      bundle.libraryStorage.writeJson('templates.json', readJsonTextSafe(templatesPath))
      migratedSourceEvidence.add('library-templates.json')
      report.progress.processedFiles += 1
    }
    const assetsDir = join(configDir, 'library-assets')
    if (existsSync(assetsDir)) {
      for (const name of readdirSync(assetsDir)) {
        const abs = join(assetsDir, name)
        if (!statSync(abs).isFile()) continue
        bundle.libraryStorage.writeBlob(`assets/${name}`, readFileSync(abs))
        migratedSourceEvidence.add(`library-assets/${name}`)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(abs).size
      }
    }
    const uiPath = join(configDir, 'ui.json')
    if (existsSync(uiPath)) {
      bundle.uiPrefsStorage.writeJson('ui.json', readJsonTextSafe(uiPath))
      migratedSourceEvidence.add('ui.json')
      report.progress.processedFiles += 1
    }
    const gitDraftsPath = join(configDir, 'git-drafts.json')
    if (existsSync(gitDraftsPath)) {
      bundle.gitDraftsStorage.writeJson('git-drafts.json', readJsonTextSafe(gitDraftsPath))
      migratedSourceEvidence.add('git-drafts.json')
      report.progress.processedFiles += 1
    }
    const auditDir = join(configDir, 'audit')
    if (existsSync(auditDir)) {
      for (const name of readdirSync(auditDir)) {
        if (!name.endsWith('.jsonl')) continue
        bundle.auditLogStorage.writeText(name, readFileSync(join(auditDir, name), 'utf8'))
        migratedSourceEvidence.add(`audit/${name}`)
        report.progress.processedFiles += 1
      }
    }
    const terminalLogDir = join(configDir, 'logs', 'terminal')
    if (existsSync(terminalLogDir)) {
      for (const name of readdirSync(terminalLogDir)) {
        if (!name.endsWith('.jsonl')) continue
        bundle.terminalLogStorage.writeText(name, readFileSync(join(terminalLogDir, name), 'utf8'))
        migratedSourceEvidence.add(`logs/terminal/${name}`)
        report.progress.processedFiles += 1
      }
    }
    setStep('stores', 'done')
    persistReport()
    safeRefreshTargetOwnership(false)
    await yieldLoop()
    assertNotCancelled(cancel)

    // 关闭写句柄释放会话日志锁与缓冲，避免取消/续跑/验证阶段与同进程句柄争锁。
    try {
      bundle.storage.close?.()
    } catch {
      /* ignore */
    }
    openBundle = undefined

    // ---- 3. 回读验证 ----
    report.state = 'verifying'
    setStep('verify', 'running')
    emit('verifying', { step: 'verify' })
    const verifyResult = verifyMigratedInstallation({
      configDir,
      targetRoot,
      provider,
      sessionIds,
      metaRawText: meta.rawText,
      now,
      writeContext,
    })
    report.verification = { classes: verifyResult, verifiedAt: now() }
    const failedClass = Object.entries(verifyResult).find(([, value]) => !value.ok)
    if (failedClass) {
      fail('VERIFY_FAILED', `迁移结果验证失败：${failedClass[0]}`)
    }
    setStep('verify', 'done')
    persistReport()

    // ---- 4. 切换权威 ----
    report.state = 'switching'
    setStep('switch', 'running')
    emit('switching', { step: 'switch' })
    const stateInfo = readStorageState(targetRoot)
    if (stateInfo.kind !== 'ok' || stateInfo.state.installationId !== provider.instanceId) {
      fail('VERIFY_FAILED', '目标存储初始化状态与迁移安装不一致')
    }
    // 第二十七轮：在切换权威前记录完整的事务归属清单（目标已写入文件 + 源文件覆盖）。
    // 源文件仅在「迁移前后内容与身份均未变化」时才标记为 verified（可清理）。
    const finalCoverage = collectSourceCoverage(configDir, sessionIds)
    const sourceEntries: OwnershipEntry[] = []
    for (const rel of finalCoverage.files) {
      const start = sourceStartFingerprints.get(rel) ?? null
      const end = fingerprintFile(join(configDir, rel))
      if (!end) continue
      // 清理资格必须同时具备：本次迁移实际写入证据 + 迁移前后内容与文件身份未变化。
      const actuallyMigrated = migratedSourceEvidence.has(rel)
      const unchanged =
        start !== null &&
        start !== undefined &&
        start.sha256 === end.sha256 &&
        start.identity === end.identity
      sourceEntries.push({
        root: 'source',
        rel,
        kind: 'file',
        category: 'migrated-data',
        bytes: end.bytes,
        sha256: start ? start.sha256 : end.sha256,
        identity: start?.identity ?? end.identity,
        migrated: actuallyMigrated,
        verified: actuallyMigrated && unchanged,
        recordedAt: now(),
      })
    }
    for (const rel of finalCoverage.dirs) {
      let isRealDir = false
      try {
        const st = lstatSync(join(configDir, rel))
        isRealDir = st.isDirectory() && !st.isSymbolicLink()
      } catch {
        isRealDir = false
      }
      if (!isRealDir) continue
      sourceEntries.push({
        root: 'source',
        rel,
        kind: 'directory',
        category: 'migrated-data',
        migrated: true,
        verified: true,
        recordedAt: now(),
      })
    }
    ownershipManifest.entries = [
      ...ownershipManifest.entries.filter((entry) => entry.root !== 'source'),
      ...sourceEntries,
    ]
    refreshTargetOwnership({ verified: true })
    ownershipManifest.completedAt = now()
    persistOwnershipManifest()

    report.state = 'completed'
    report.completedAt = now()
    setStep('switch', 'done')
    persistReport()
    emit('completed', { step: 'switch' })
    return report
  } catch (error) {
    // 失败/取消路径也刷新目标归属快照（仅记录当前实际存在的内容），供后续安全回滚使用。
    safeRefreshTargetOwnership(false)
    if (error instanceof ExperimentMigrationError) {
      if (error.code === 'USER_CANCELLED') {
        report.state = 'interrupted'
        report.failure = { code: error.code, message: error.message, at: now() }
        try {
          persistReport()
        } catch {
          /* ignore */
        }
        emit('interrupted')
        throw error
      }
      // fail() 已写入报告；其它错误补写失败状态，保持加密启动门禁阻断。
      if (report.state !== 'failed') {
        report.state = 'failed'
        report.failure = { code: error.code, message: error.message, at: now() }
        try {
          persistReport()
        } catch {
          /* ignore */
        }
      }
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    report.state = 'failed'
    report.failure = { code: 'MIGRATION_FAILED', message, at: now() }
    try {
      persistReport()
    } catch {
      /* ignore */
    }
    emit('failed')
    throw new ExperimentMigrationError('MIGRATION_FAILED', message)
  } finally {
    // 事务结束关闭写入上下文：之后任何延迟异步写入都不再归属本事务。
    writeContext.close()
    try {
      openBundle?.storage.close?.()
    } catch {
      /* ignore */
    }
    try {
      lock?.release()
    } catch {
      /* ignore */
    }
  }
}

function verifyMigratedInstallation(input: {
  configDir: string
  targetRoot: string
  provider: FileKeyProvider
  sessionIds: string[]
  metaRawText: string | null
  now: () => number
  writeContext?: TransactionWriteContext | null
}): Record<string, { ok: boolean; count: number }> {
  const { configDir, targetRoot, provider, sessionIds } = input
  const bundle = createEncryptedExperimentStorage({
    rootDir: targetRoot,
    provider,
    now: input.now,
    ...(input.writeContext ? { writeContext: input.writeContext } : {}),
  })
  const classes: Record<string, { ok: boolean; count: number }> = {}
  const check = (name: string, count: number, fn: () => boolean): void => {
    let ok = false
    try {
      ok = fn()
    } catch {
      ok = false
    }
    classes[name] = { ok, count }
  }

  check('project-meta', input.metaRawText ? 1 : 0, () => {
    if (input.metaRawText === null) return true
    const state = bundle.metaPersistence.readState?.()
    if (!state || state.kind !== 'ok') return false
    const expected = JSON.parse(input.metaRawText) as {
      projects?: unknown[]
      sessions?: Array<Record<string, unknown>>
    }
    const actual = JSON.parse(state.text) as {
      projects?: unknown[]
      sessions?: Array<Record<string, unknown>>
    }
    if (JSON.stringify(actual.projects ?? []) !== JSON.stringify(expected.projects ?? [])) return false
    const expSessions = expected.sessions ?? []
    const actSessions = actual.sessions ?? []
    if (expSessions.length !== actSessions.length) return false
    for (let i = 0; i < expSessions.length; i += 1) {
      const exp = { ...expSessions[i] }
      const act = { ...actSessions[i] }
      delete act.logInitialized
      delete exp.logInitialized
      if (JSON.stringify(act) !== JSON.stringify(exp)) return false
    }
    return true
  })
  check('memory', existsSync(join(configDir, 'memory.json')) ? 1 : 0, () => {
    const srcPath = join(configDir, 'memory.json')
    if (!existsSync(srcPath)) return true
    const state = bundle.memoryPersistence.readState()
    return state.kind === 'ok' && state.text === readFileSync(srcPath, 'utf8')
  })
  for (const sessionId of sessionIds) {
    const sessionDir = join(configDir, 'sessions', sessionId)
    check(`session-events:${sessionId}`, 1, () => {
      const srcPath = join(sessionDir, 'events.jsonl')
      if (!existsSync(srcPath)) return true
      const expected = readFileSync(srcPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
        .filter((line) => line && typeof line === 'object' && (line as { type?: unknown }).type !== 'session/header')
      const result = bundle.storage.readTextResult(sessionId)
      if (result.state === 'fresh') return expected.length === 0
      if (!result.text) return expected.length === 0
      const actual = result.text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
        .filter((line) => line && typeof line === 'object' && (line as { type?: unknown }).type !== 'session/header')
      // backupPath 会被改写到加密路径：按原始事件数量与其余字段比对。
      if (actual.length !== expected.length) return false
      for (let i = 0; i < expected.length; i += 1) {
        const a = JSON.parse(JSON.stringify(actual[i], (k, v) => (k === 'backupPath' || k === 'afterBackupPath' ? undefined : v)))
        const b = JSON.parse(JSON.stringify(expected[i], (k, v) => (k === 'backupPath' || k === 'afterBackupPath' ? undefined : v)))
        if (JSON.stringify(a) !== JSON.stringify(b)) return false
      }
      return true
    })
    check(`session-docs:${sessionId}`, 1, () => {
      const tasksPath = join(sessionDir, 'tasks.json')
      if (existsSync(tasksPath)) {
        const read = bundle.taskPersistence.read(sessionId)
        if (read.kind !== 'ok') return false
        if (JSON.stringify(read.value) !== JSON.stringify(JSON.parse(readFileSync(tasksPath, 'utf8')))) return false
      }
      const analysisPath = join(sessionDir, 'analysis.json')
      if (existsSync(analysisPath)) {
        const read = bundle.analysisPersistence.read(sessionId)
        if (read.kind !== 'ok') return false
        if (JSON.stringify(read.state) !== JSON.stringify(JSON.parse(readFileSync(analysisPath, 'utf8')))) return false
      }
      const shellPath = join(sessionDir, 'shell.json')
      if (existsSync(shellPath)) {
        const read = bundle.shellHistoryPersistence.read(sessionId)
        if (read.kind !== 'ok') return false
        if (JSON.stringify(read.value) !== JSON.stringify(JSON.parse(readFileSync(shellPath, 'utf8')))) return false
      }
      const referencesPath = join(sessionDir, 'references.json')
      if (existsSync(referencesPath)) {
        const read = bundle.referenceStorage.readJsonOrNull(`${sessionId}.json`)
        if (JSON.stringify(read) !== JSON.stringify(JSON.parse(readFileSync(referencesPath, 'utf8')))) return false
      }
      return true
    })
    check(`attachments:${sessionId}`, 1, () => {
      const metaPath = join(sessionDir, 'attachments.json')
      if (!existsSync(metaPath)) return true
      const expected = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        items?: Array<{ id?: string }>
      }
      const read = bundle.attachmentsPersistence.readMetadata(sessionId)
      if (read.kind !== 'ok') return false
      if (JSON.stringify(read.value) !== JSON.stringify(expected)) return false
      const uploadsDir = join(sessionDir, 'uploads')
      const uploadNames = existsSync(uploadsDir) ? readdirSync(uploadsDir) : []
      for (const item of expected.items ?? []) {
        if (!item.id) return false
        const file = uploadNames.find((name) => name.startsWith(`${item.id}-`) || name === item.id)
        if (!file) return false
        const data = readFileSync(join(uploadsDir, file))
        if (!bundle.attachmentsPersistence.blobExists(sessionId, item.id)) return false
        if (bundle.attachmentsPersistence.blobSize(sessionId, item.id) !== data.length) return false
        const readBack = bundle.attachmentsPersistence.readBlob(sessionId, item.id)
        if (sha256(readBack) !== sha256(data)) return false
      }
      return true
    })
    check(`thinking:${sessionId}`, 1, () => {
      const dir = join(sessionDir, 'thinking')
      if (!existsSync(dir)) return true
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.md')) continue
        const turnId = name.slice(0, -3)
        const expected = readFileSync(join(dir, name), 'utf8')
        if (bundle.storage.readThinking(sessionId, turnId) !== expected) return false
      }
      return true
    })
    check(`pi-transcript:${sessionId}`, 1, () => {
      const piDir = join(sessionDir, 'pi')
      if (!existsSync(piDir)) return true
      const pointer = readJsonFile<{ path?: unknown }>(join(piDir, 'current.json'))
      const transcript =
        typeof pointer?.path === 'string' && existsSync(pointer.path)
          ? pointer.path
          : (() => {
              const jsonl = readdirSync(piDir).filter((name) => name.endsWith('.jsonl')).sort()
              return jsonl.length > 0 ? join(piDir, jsonl.at(-1)!) : null
            })()
      if (!transcript) return true
      const piStore = new EncryptedPiTranscriptStore({
        rootDir: targetRoot,
        provider,
        now: input.now,
        ...(input.writeContext ? { writeContext: input.writeContext } : {}),
      })
      const loaded = piStore.readTranscript(sessionId)
      if (!loaded) return false
      const expectedLines = readFileSync(transcript, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
      const expectedEntries = expectedLines.filter(
        (item) => item && item.type !== 'session',
      ).length
      return loaded.entries.length === expectedEntries
    })
  }
  check('todos', existsSync(join(configDir, 'todos.json')) ? 1 : 0, () => {
    const path = join(configDir, 'todos.json')
    if (!existsSync(path)) return true
    const read = bundle.todoPersistence.read()
    return read.kind === 'ok' && JSON.stringify(read.value) === JSON.stringify(JSON.parse(readFileSync(path, 'utf8')))
  })
  check('schedules', existsSync(join(configDir, 'schedules.json')) ? 1 : 0, () => {
    const path = join(configDir, 'schedules.json')
    if (!existsSync(path)) return true
    const read = bundle.schedulePersistence.read()
    return read.kind === 'ok' && JSON.stringify(read.value) === JSON.stringify(JSON.parse(readFileSync(path, 'utf8')))
  })
  check('skills', existsSync(join(configDir, 'skills')) ? 1 : 0, () => {
    const dir = join(configDir, 'skills')
    if (!existsSync(dir)) return true
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !safeSessionId(entry.name)) continue
      const skillFile = join(dir, entry.name, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      if (bundle.skillStorage.readText(`users/${entry.name}/SKILL.md`) !== readFileSync(skillFile, 'utf8')) {
        return false
      }
      for (const resource of listFilesRecursive(join(dir, entry.name))) {
        if (resource.rel === 'SKILL.md') continue
        const read = bundle.skillStorage.readBlob(`users/${entry.name}/${resource.rel}`)
        if (sha256(read) !== sha256(readFileSync(resource.abs))) return false
      }
    }
    return true
  })
  check('library', 1, () => {
    const templatesPath = join(configDir, 'library-templates.json')
    if (existsSync(templatesPath)) {
      const read = bundle.libraryStorage.readJsonOrNull('templates.json')
      if (JSON.stringify(read) !== JSON.stringify(JSON.parse(readFileSync(templatesPath, 'utf8')))) return false
    }
    const assetsDir = join(configDir, 'library-assets')
    if (existsSync(assetsDir)) {
      for (const name of readdirSync(assetsDir)) {
        const abs = join(assetsDir, name)
        if (!statSync(abs).isFile()) continue
        if (sha256(bundle.libraryStorage.readBlob(`assets/${name}`)) !== sha256(readFileSync(abs))) return false
      }
    }
    return true
  })
  check('change-backups', existsSync(join(configDir, 'backups')) ? 1 : 0, () => {
    const root = join(configDir, 'backups')
    if (!existsSync(root)) return true
    const encrypted = createEncryptedChangeBackupStore({ rootDir: targetRoot, configDir, provider })
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const runDir = join(root, entry.name)
      for (const file of listFilesRecursive(runDir)) {
        if (file.rel === 'journal.jsonl') continue
        const mapped = encrypted.directoryFor(runDir)
        const stored = join(mapped, `${file.rel}.enc`)
        if (!existsSync(stored)) return false
        const read = encrypted.readText(stored)
        if (read.state !== 'ok' || sha256(read.text) !== sha256(readFileSync(file.abs))) return false
      }
      if (
        existsSync(join(runDir, 'journal.jsonl')) &&
        !existsSync(join(encrypted.directoryFor(runDir), 'journal.json'))
      ) {
        return false
      }
    }
    return true
  })
  try {
    bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  return classes
}

function manifestMatchesReport(
  manifest: TransactionOwnershipManifest,
  report: MigrationReport,
  configDir: string,
  targetRoot: string,
): string | null {
  if (manifest.transactionId !== report.migrationId) return '归属清单事务编号与迁移报告不一致'
  if (manifest.installationId !== report.installationId) return '归属清单安装实例与迁移报告不一致'
  if (resolve(manifest.sourceRoot) !== resolve(configDir)) return '归属清单源目录与当前安装不一致'
  if (resolve(manifest.targetRoot) !== resolve(targetRoot)) return '归属清单目标目录与当前安装不一致'
  return null
}

function badReadKind(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const kind = (result as { kind?: unknown }).kind
  if (typeof kind !== 'string') return null
  if (['corrupt', 'unavailable', 'unsupported', 'error', 'missing'].includes(kind)) return kind
  return null
}

/**
 * 清理/回滚前重新验证加密权威仍然可读（防止「目标数据验证失败时清理旧数据」）。
 * 只读校验，不修改任何内容。
 */
export function verifyEncryptedAuthorityIntact(input: {
  configDir: string
  report: MigrationReport
  manifest: TransactionOwnershipManifest
  testRootKeyHex?: string
  now?: () => number
}): { ok: boolean; issues: string[]; message: string } {
  const issues: string[] = []
  const targetRoot = join(input.configDir, ROOT_DIR_NAME)
  const stateInfo = readStorageState(targetRoot)
  if (stateInfo.kind !== 'ok') {
    issues.push('目标加密存储初始化状态不可用或损坏')
  } else if (stateInfo.state.installationId !== input.report.installationId) {
    issues.push('目标加密存储安装实例与迁移报告不一致')
  }
  if (input.manifest.storageGeneration !== null) {
    if (stateInfo.kind === 'ok' && stateInfo.state.generation < input.manifest.storageGeneration) {
      issues.push('目标加密存储代数低于迁移完成时记录')
    }
  }
  if (!input.testRootKeyHex || !/^[0-9a-fA-F]{64}$/.test(input.testRootKeyHex)) {
    issues.push('缺少隔离测试根密钥，无法验证加密数据可读性')
    return { ok: false, issues, message: issues.join('；') }
  }
  let bundle: ReturnType<typeof createEncryptedExperimentStorage> | undefined
  try {
    const provider = createMigrationProvider(input.testRootKeyHex, targetRoot)
    if (provider.instanceId !== input.report.installationId) {
      issues.push('密钥提供器安装实例与迁移报告不一致')
    }
    bundle = createEncryptedExperimentStorage({
      rootDir: targetRoot,
      provider,
      ...(input.now ? { now: input.now } : {}),
    })
    // 只校验本次迁移实际覆盖过的数据类（未迁移的类别允许缺失，不应阻断清理）。
    const sourceFiles = new Set(
      input.manifest.entries
        .filter((entry) => entry.root === 'source' && entry.kind === 'file')
        .map((entry) => entry.rel),
    )
    const metaState = bundle.metaPersistence.readState?.() ?? { kind: 'ok' as const, text: '' }
    if (sourceFiles.has('projects.json') || metaState.kind !== 'fresh') {
      const metaBad = badReadKind(metaState)
      if (metaBad) issues.push(`项目元数据不可读（${metaBad}）`)
      else if (metaState.kind === 'ok' && metaState.text) {
        try {
          JSON.parse(metaState.text)
        } catch {
          issues.push('项目元数据无法解析')
        }
      }
    }
    const storeChecks: Array<[string, string, unknown]> = [
      ['长期记忆', 'memory.json', bundle.memoryPersistence.readState()],
      ['待办', 'todos.json', bundle.todoPersistence.read()],
      ['定时任务', 'schedules.json', bundle.schedulePersistence.read()],
    ]
    for (const [name, rel, result] of storeChecks) {
      if (!sourceFiles.has(rel)) continue
      const bad = badReadKind(result)
      if (bad) issues.push(`${name}密文不可读（${bad}）`)
    }
    for (const sessionId of input.report.sessions ?? []) {
      if (sourceFiles.has(`sessions/${sessionId}/events.jsonl`)) {
        const health = bundle.storage.getSessionHealth(sessionId).state
        if (!['available', 'empty', 'fresh'].includes(health)) {
          issues.push(`会话 ${sessionId} 事件日志不可读（${health}）`)
        }
      }
      if (
        sourceFiles.has(`sessions/${sessionId}/tasks.json`) &&
        badReadKind(bundle.taskPersistence.read(sessionId))
      ) {
        issues.push(`会话 ${sessionId} 任务计划不可读`)
      }
      if (
        sourceFiles.has(`sessions/${sessionId}/analysis.json`) &&
        badReadKind(bundle.analysisPersistence.read(sessionId))
      ) {
        issues.push(`会话 ${sessionId} 需求分析不可读`)
      }
      if (sourceFiles.has(`sessions/${sessionId}/attachments.json`)) {
        const meta = bundle.attachmentsPersistence.readMetadata(sessionId)
        const metaBad = badReadKind(meta)
        if (metaBad) {
          issues.push(`会话 ${sessionId} 附件索引不可读（${metaBad}）`)
        } else if (meta.kind === 'ok') {
          const items = (meta.value as { items?: Array<{ id?: unknown }> } | undefined)?.items ?? []
          for (const item of items) {
            const id = typeof item?.id === 'string' ? item.id : ''
            if (!id || !bundle.attachmentsPersistence.blobExists(sessionId, id)) {
              issues.push(`会话 ${sessionId} 附件 ${id || '?'} 正文缺失`)
            }
          }
        }
      }
    }
  } catch (error) {
    issues.push(`加密权威校验异常：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    try {
      bundle?.storage.close?.()
    } catch {
      /* ignore */
    }
  }
  return { ok: issues.length === 0, issues, message: issues.join('；') }
}

/**
 * 回滚未完成的迁移：仅删除归属清单内、属于本事务的加密目标内容。
 * - 清单缺失/损坏/与报告不一致 → OWNERSHIP_CONFLICT（安全停止，不删除任何内容）；
 * - 清单外文件、已变化文件、符号链接等一律保留并在 report.rollback 中报告；
 * - 部分完成时状态为 rollback-partial（可安全重试，不声称完整回滚）；
 * - 完成后目标根仅在为空时用非递归 rmdir 回收。
 */
export function rollbackExperimentMigration(options: {
  configDir: string
  now?: () => number
  hooks?: OwnedCleanupOptions['hooks']
}): MigrationReport {
  const configDir = canonical(options.configDir)
  const now = options.now ?? Date.now
  const report = readMigrationReport(configDir)
  if (!report) {
    throw new ExperimentMigrationError('NO_MIGRATION', '没有可回滚的迁移记录')
  }
  if (report.state === 'completed') {
    throw new ExperimentMigrationError(
      'ROLLBACK_UNAVAILABLE',
      '迁移已完成并切换为加密权威，不能自动回滚；请使用迁移前恢复材料或显式清理旧数据',
    )
  }
  if (report.state === 'rolled-back') {
    return report
  }
  const targetRoot = report.targetRoot
  if (canonical(targetRoot) !== join(configDir, ROOT_DIR_NAME)) {
    throw new ExperimentMigrationError('ROLLBACK_UNAVAILABLE', '迁移目标目录与当前安装不一致')
  }
  if (!existsSync(join(configDir, 'projects.json')) && !existsSync(join(configDir, 'sessions'))) {
    throw new ExperimentMigrationError('ROLLBACK_UNAVAILABLE', '源明文数据缺失，拒绝回滚删除迁移目标')
  }
  const manifestRead = readOwnershipManifest(configDir)
  if (manifestRead.kind === 'absent') {
    throw new ExperimentMigrationError(
      'OWNERSHIP_CONFLICT',
      '缺少迁移事务归属清单，无法确认目标目录内容归属，拒绝回滚（未删除任何内容）',
    )
  }
  if (manifestRead.kind === 'corrupt') {
    throw new ExperimentMigrationError(
      'OWNERSHIP_CONFLICT',
      `迁移事务归属清单损坏，拒绝回滚（未删除任何内容）：${manifestRead.message}`,
    )
  }
  const manifest = manifestRead.manifest
  const mismatch = manifestMatchesReport(manifest, report, configDir, targetRoot)
  if (mismatch) {
    throw new ExperimentMigrationError('OWNERSHIP_CONFLICT', `${mismatch}，拒绝回滚（未删除任何内容）`)
  }
  const stateInfo = readStorageState(targetRoot)
  if (stateInfo.kind === 'ok' && stateInfo.state.installationId !== report.installationId) {
    throw new ExperimentMigrationError('OWNERSHIP_CONFLICT', '目标加密存储属于其他安装实例，拒绝回滚')
  }
  let lock
  try {
    lock = acquireOwnershipLock(join(configDir, STATE_DIR_NAME, LOCK_FILE), {
      purpose: 'experiment-migration-rollback',
      // 2 次尝试：首次发现已退出进程遗留的陈旧锁时回收，再创建新锁（活跃持锁者直接拒绝）。
      maxAttempts: 2,
      ...(options.now ? { now: options.now } : {}),
    })
  } catch (error) {
    if (error instanceof OwnershipLockError) {
      throw new ExperimentMigrationError(
        'ACTIVE_WRITES',
        '检测到活跃写入或其他迁移/清理任务正在运行，无法执行回滚，请稍后重试',
      )
    }
    throw error
  }
  try {
    const result = cleanupOwnedEntries({
      rootDir: targetRoot,
      manifest,
      rootKind: 'target',
      allowControl: true,
      requireVerified: false,
      pruneEmptyDirs: true,
      removeRootWhenEmpty: true,
      ...(options.hooks ? { hooks: options.hooks } : {}),
    })
    const rooted = !existsSync(targetRoot)
    const complete = result.complete && (rooted || result.rootRemoved)
    const at = now()
    const next: MigrationReport = {
      ...report,
      state: complete ? 'rolled-back' : 'rollback-partial',
      updatedAt: at,
      ...(complete ? { rolledBackAt: at } : {}),
      rollback: {
        at,
        complete,
        removedFiles: result.removed,
        retained: result.retained.map((item) => ({
          rel: item.rel,
          reason: item.reason,
          ...(item.detail ? { detail: item.detail } : {}),
        })),
        directoriesRemoved: result.directoriesRemoved.length,
        rootRemoved: result.rootRemoved,
        errors: result.errors,
      },
      ...(complete
        ? {}
        : {
            failure: {
              code: 'ROLLBACK_INCOMPLETE',
              message: `回滚未完成：仅清理了归属本事务的内容，保留 ${result.retained.length} 项（变化/未识别/清理失败），可安全重试`,
              at,
            },
          }),
    }
    writeJsonAtomic(migrationReportPath(configDir), next)
    return next
  } finally {
    try {
      lock.release()
    } catch {
      /* ignore */
    }
  }
}

export interface LegacyCleanupDetail {
  rel: string
  action: 'remove' | 'retain'
  reason?: string
  bytes?: number
}

export interface LegacyCleanupPreflight {
  status: 'ready' | 'nothing-to-clean' | 'blocked'
  blockedReasons: string[]
  migrationId: string
  migratedFiles: number
  verifiedFiles: number
  safeToCleanFiles: number
  reclaimableBytes: number
  retainFiles: number
  changedFiles: number
  notVerifiedFiles: number
  unrecognizedFiles: number
  ownershipConflictFiles: number
  directoriesRemovable: number
  recoveryMaterial: { present: boolean; verified: boolean; path?: string; message: string }
  storageHealth: { ok: boolean; message: string }
  details: LegacyCleanupDetail[]
}

export interface LegacyCleanupResult {
  status: 'cleaned' | 'partial' | 'nothing-to-clean' | 'blocked' | 'failed'
  retryable: boolean
  blockedReasons: string[]
  /** 兼容原有字段：本次清理的路径数量（文件 + 目录）。 */
  removed: number
  removedFiles: string[]
  removedDirectories: string[]
  bytesFreed: number
  retained: CleanupRetainedEntry[]
  changedFiles: number
  notVerifiedFiles: number
  unrecognizedFiles: number
  errors: Array<{ rel: string; code: string; message: string }>
  message: string
}

interface CleanupContext {
  report: MigrationReport
  manifest: TransactionOwnershipManifest
  targetRoot: string
}

function resolveCleanupContext(
  options: { configDir: string; testRootKeyHex?: string; now?: () => number },
  mode: 'preflight' | 'cleanup',
): { ok: true; context: CleanupContext } | { ok: false; blockedReasons: string[]; report?: MigrationReport } {
  const configDir = canonical(options.configDir)
  const report = readMigrationReport(configDir)
  if (!report) {
    if (mode === 'preflight') return { ok: false, blockedReasons: ['缺少迁移报告'] }
    throw new ExperimentMigrationError('NO_MIGRATION', '没有可清理的迁移记录')
  }
  if (report.state !== 'completed') {
    if (mode === 'preflight') return { ok: false, blockedReasons: ['迁移尚未完成，禁止清理旧明文数据'], report }
    throw new ExperimentMigrationError('MIGRATION_NOT_COMPLETED', '迁移尚未完成，拒绝清理明文数据')
  }
  const targetRoot = join(configDir, ROOT_DIR_NAME)
  const manifestRead = readOwnershipManifest(configDir)
  if (manifestRead.kind === 'absent') {
    if (mode === 'preflight') return { ok: false, blockedReasons: ['缺少迁移事务归属清单，无法确认可清理范围'], report }
    throw new ExperimentMigrationError(
      'OWNERSHIP_UNAVAILABLE',
      '缺少迁移事务归属清单，无法确认哪些旧明文文件属于本次迁移，拒绝清理',
    )
  }
  if (manifestRead.kind === 'corrupt') {
    if (mode === 'preflight') return { ok: false, blockedReasons: [`归属清单损坏：${manifestRead.message}`], report }
    throw new ExperimentMigrationError(
      'OWNERSHIP_CONFLICT',
      `迁移事务归属清单损坏，拒绝清理：${manifestRead.message}`,
    )
  }
  const manifest = manifestRead.manifest
  const mismatch = manifestMatchesReport(manifest, report, configDir, targetRoot)
  if (mismatch) {
    if (mode === 'preflight') return { ok: false, blockedReasons: [mismatch], report }
    throw new ExperimentMigrationError('OWNERSHIP_CONFLICT', `${mismatch}，拒绝清理`)
  }
  const blockedReasons: string[] = []
  if (!report.backup || report.backup.verified !== true) {
    blockedReasons.push('迁移前恢复材料未记录为已验证，拒绝清理旧明文数据')
  } else if (!existsSync(report.backup.path)) {
    blockedReasons.push('迁移前恢复材料文件缺失，拒绝清理旧明文数据')
  }
  const health = verifyEncryptedAuthorityIntact({
    configDir,
    report,
    manifest,
    ...(options.testRootKeyHex ? { testRootKeyHex: options.testRootKeyHex } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  if (!health.ok) {
    blockedReasons.push(`加密权威校验未通过：${health.message}`)
  }
  if (blockedReasons.length > 0) {
    if (mode === 'preflight') return { ok: false, blockedReasons, report }
    return { ok: false, blockedReasons, report }
  }
  return { ok: true, context: { report, manifest, targetRoot } }
}

function buildCleanupPreflight(
  configDir: string,
  context: CleanupContext,
  now: () => number,
): LegacyCleanupPreflight {
  const sourceEntries = context.manifest.entries.filter(
    (entry) => entry.root === 'source' && entry.kind === 'file',
  )
  const migratedFiles = sourceEntries.filter((entry) => entry.migrated === true).length
  const verifiedFiles = sourceEntries.filter(
    (entry) => entry.migrated === true && entry.verified === true,
  ).length
  const scan = cleanupOwnedEntries({
    rootDir: configDir,
    manifest: context.manifest,
    rootKind: 'source',
    allowControl: false,
    requireVerified: true,
    pruneEmptyDirs: false,
    dryRun: true,
  })
  const count = (reason: string): number =>
    scan.retained.filter((item) => item.reason === reason).length
  const changedFiles = count('changed')
  const notVerifiedFiles = count('not-verified')
  const unrecognizedFiles = count('unrecognized')
  const ownershipConflictFiles =
    count('ownership-conflict') + count('type-changed') + count('scope-unsafe')
  const details: LegacyCleanupDetail[] = [
    ...scan.removed.map((rel) => ({ rel, action: 'remove' as const })),
    ...scan.retained.map((item) => ({
      rel: item.rel,
      action: 'retain' as const,
      reason: item.detail ? `${item.reason}: ${item.detail}` : item.reason,
    })),
  ].sort((a, b) => a.rel.localeCompare(b.rel))
  const backup = context.report.backup
  const recoveryMaterial = {
    present: Boolean(backup && existsSync(backup.path)),
    verified: Boolean(backup && backup.verified === true && existsSync(backup.path)),
    ...(backup ? { path: backup.path } : {}),
    message: !backup
      ? '缺少迁移前恢复材料记录'
      : !existsSync(backup.path)
        ? '恢复材料文件缺失（可能被移动或删除），清理已被阻断'
        : backup.verified === true
          ? '恢复材料存在且已回读验证通过'
          : '恢复材料存在但未记录为已验证',
  }
  const health = { ok: true, message: '加密权威可读（由清理入口再次验证）' }
  const status: LegacyCleanupPreflight['status'] =
    scan.removed.length === 0 && scan.retained.length === 0 ? 'nothing-to-clean' : 'ready'
  return {
    status,
    blockedReasons: [],
    migrationId: context.report.migrationId,
    migratedFiles,
    verifiedFiles,
    safeToCleanFiles: scan.removed.length,
    reclaimableBytes: scan.bytesFreed,
    retainFiles: scan.retained.length,
    changedFiles,
    notVerifiedFiles,
    unrecognizedFiles,
    ownershipConflictFiles,
    directoriesRemovable: 0,
    recoveryMaterial,
    storageHealth: { ok: true, message: '加密权威可读（由清理入口再次验证）' },
    details,
  }
}

/** 清理旧明文前的只读预检（不删除任何内容）。 */
export function preflightLegacyCleanup(options: {
  configDir: string
  testRootKeyHex?: string
  now?: () => number
}): LegacyCleanupPreflight {
  const configDir = canonical(options.configDir)
  const now = options.now ?? Date.now
  const resolved = resolveCleanupContext(options, 'preflight')
  if (!resolved.ok) {
    const report = resolved.report
    const manifestRead = readOwnershipManifest(configDir)
    const backup = report?.backup
    const recoveryMaterial = {
      present: Boolean(backup && existsSync(backup.path)),
      verified: Boolean(backup && backup.verified === true && existsSync(backup.path)),
      ...(backup ? { path: backup.path } : {}),
      message: backup ? '恢复材料状态请检查目标文件' : '缺少迁移前恢复材料记录',
    }
    const health = report
      ? manifestRead.kind === 'ok'
        ? verifyEncryptedAuthorityIntact({
            configDir,
            report,
            manifest: manifestRead.manifest,
            ...(options.testRootKeyHex ? { testRootKeyHex: options.testRootKeyHex } : {}),
            now,
          })
        : { ok: false, issues: ['归属清单不可用'], message: '归属清单不可用' }
      : { ok: false, issues: ['缺少迁移报告'], message: '缺少迁移报告' }
    return {
      status: 'blocked',
      blockedReasons: resolved.blockedReasons,
      migrationId: report?.migrationId ?? '',
      migratedFiles: 0,
      verifiedFiles: 0,
      safeToCleanFiles: 0,
      reclaimableBytes: 0,
      retainFiles: 0,
      changedFiles: 0,
      notVerifiedFiles: 0,
      unrecognizedFiles: 0,
      ownershipConflictFiles: 0,
      directoriesRemovable: 0,
      recoveryMaterial,
      storageHealth: { ok: health.ok, message: health.message || '未验证' },
      details: [],
    }
  }
  const preflight = buildCleanupPreflight(configDir, resolved.context, now)
  const manifestRead = readOwnershipManifest(configDir)
  const health =
    manifestRead.kind === 'ok'
      ? verifyEncryptedAuthorityIntact({
          configDir,
          report: resolved.context.report,
          manifest: manifestRead.manifest,
          ...(options.testRootKeyHex ? { testRootKeyHex: options.testRootKeyHex } : {}),
          now,
        })
      : { ok: false, issues: ['归属清单不可用'], message: '归属清单不可用' }
  preflight.storageHealth = { ok: health.ok, message: health.ok ? '加密权威可读' : health.message }
  return preflight
}

/**
 * 显式清理迁移后的旧明文业务数据（需要明确确认；不在迁移完成时自动执行）。
 * 仅删除归属清单内、迁移时已验证、内容与身份未发生变化的旧文件；
 * 变化/未识别/未验证文件保留并报告，不声称完成全部明文清理。
 */
export function cleanupLegacyPlaintext(options: {
  configDir: string
  confirm: boolean
  testRootKeyHex?: string
  now?: () => number
  hooks?: OwnedCleanupOptions['hooks']
}): LegacyCleanupResult {
  if (options.confirm !== true) {
    throw new ExperimentMigrationError(
      'CONFIRM_REQUIRED',
      '清理旧明文数据需要用户明确确认（confirm: true）',
    )
  }
  const configDir = canonical(options.configDir)
  const now = options.now ?? Date.now
  const resolved = resolveCleanupContext(options, 'cleanup')
  if (!resolved.ok) {
    return {
      status: 'blocked',
      retryable: true,
      blockedReasons: resolved.blockedReasons,
      removed: 0,
      removedFiles: [],
      removedDirectories: [],
      bytesFreed: 0,
      retained: [],
      changedFiles: 0,
      notVerifiedFiles: 0,
      unrecognizedFiles: 0,
      errors: [],
      message: `清理被阻断：${resolved.blockedReasons.join('；')}`,
    }
  }
  const { manifest } = resolved.context
  let cleanupLock
  try {
    cleanupLock = acquireOwnershipLock(join(configDir, STATE_DIR_NAME, LOCK_FILE), {
      purpose: 'legacy-plaintext-cleanup',
      // 2 次尝试：允许回收已退出进程遗留的陈旧锁（活跃持锁者直接拒绝）。
      maxAttempts: 2,
      now,
    })
  } catch (error) {
    if (error instanceof OwnershipLockError) {
      return {
        status: 'blocked',
        retryable: true,
        blockedReasons: ['检测到活跃写入或其他迁移/回滚/清理任务正在运行'],
        removed: 0,
        removedFiles: [],
        removedDirectories: [],
        bytesFreed: 0,
        retained: [],
        changedFiles: 0,
        notVerifiedFiles: 0,
        unrecognizedFiles: 0,
        errors: [],
        message: '清理被阻断：存在活跃锁',
      }
    }
    throw error
  }
  let result: OwnedCleanupResult
  try {
    result = cleanupOwnedEntries({
      rootDir: configDir,
      manifest,
      rootKind: 'source',
      allowControl: false,
      requireVerified: true,
      pruneEmptyDirs: true,
      ...(options.hooks ? { hooks: options.hooks } : {}),
    })
  } finally {
    try {
      cleanupLock.release()
    } catch {
      /* ignore */
    }
  }
  const count = (reason: string): number =>
    result.retained.filter((item) => item.reason === reason).length
  const changedFiles = count('changed')
  const notVerifiedFiles = count('not-verified')
  const unrecognizedFiles = count('unrecognized')
  const failedDeletes = count('delete-failed')
  const retainedCount = result.retained.length
  const removedCount = result.removed.length + result.directoriesRemoved.length
  let status: LegacyCleanupResult['status']
  let message: string
  if (retainedCount === 0 && result.errors.length === 0) {
    if (removedCount === 0) {
      status = 'nothing-to-clean'
      message = '没有需要清理的旧明文文件（可能已清理）'
    } else {
      status = 'cleaned'
      message = `已安全清理 ${result.removed.length} 个旧明文文件`
    }
  } else if (result.removed.length === 0 && failedDeletes > 0) {
    status = 'failed'
    message = `清理失败：${failedDeletes} 个文件无法删除（可安全重试）`
  } else {
    status = 'partial'
    message =
      `部分清理完成：已清理 ${result.removed.length} 个文件；保留 ${retainedCount} 项` +
      `（变化 ${changedFiles}、未验证 ${notVerifiedFiles}、未识别 ${unrecognizedFiles}）`
  }
  return {
    status,
    retryable: status !== 'cleaned' && status !== 'nothing-to-clean',
    blockedReasons: [],
    removed: removedCount,
    removedFiles: result.removed,
    removedDirectories: result.directoriesRemoved,
    bytesFreed: result.bytesFreed,
    retained: result.retained,
    changedFiles,
    notVerifiedFiles,
    unrecognizedFiles,
    errors: result.errors,
    message,
  }
}

export type { OwnedCleanupResult, OwnedCleanupOptions }
