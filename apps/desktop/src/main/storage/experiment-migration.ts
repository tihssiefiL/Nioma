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
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { AnalysisState } from '@nioma/protocol'
import { createEncryptedExperimentStorage } from './encrypted-experiment.ts'
import {
  createInitialStorageState,
  readStorageState,
} from './prototype/storage-state.ts'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider.ts'
import { createEncryptedChangeBackupStore } from './change-backup.ts'
import { EncryptedPiTranscriptStore } from './pi-session-encryption.ts'
import { createEncryptedBackup, readEncryptedBackup } from './prototype/backup.ts'
import { acquireOwnershipLock, OwnershipLockError } from './prototype/lock-ownership.ts'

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

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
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

export function migrationReportPath(configDir: string): string {
  return join(configDir, STATE_DIR_NAME, REPORT_FILE)
}

export function migrationGatePath(configDir: string): string {
  return join(configDir, ROOT_DIR_NAME, GATE_FILE)
}

export function readMigrationReport(configDir: string): MigrationReport | null {
  return readJsonFile<MigrationReport>(migrationReportPath(configDir))
}

export function createMigrationProvider(testRootKeyHex: string, rootDir: string): FileKeyProvider {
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
  if (cancel?.isCancelled()) {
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
  const provider = createMigrationProvider(options.testRootKeyHex, targetRoot)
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
    writeJsonAtomic(gatePath, report)
  }
  const setStep = (id: string, status: MigrationStepRecord['status'], patch?: Partial<MigrationStepRecord>): void => {
    const step = report.steps.find((item) => item.id === id)
    if (!step) return
    Object.assign(step, { status, ...patch, at: now() })
  }
  const emit = (phase: MigrationPhase, extra: Partial<{ step: string }> = {}): void => {
    progress?.({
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

    // ---- 2. 创建/打开目标加密存储 ----
    setStep('backups', 'running')
    report.state = 'copying'
    emit('copying', { step: 'backups' })
    // 续跑前清理上一次未完成迁移写入的半成品数据（保留 keys/state 与迁移门禁），
    // 保证逐文件迁移可重复执行且不会向会话日志重复追加事件。
    if (resuming && existsSync(targetRoot)) {
      for (const entry of readdirSync(targetRoot, { withFileTypes: true })) {
        if (entry.name === 'keys' || entry.name === 'state' || entry.name === 'migration-state.json') {
          continue
        }
        rmSync(join(targetRoot, entry.name), { recursive: true, force: true })
      }
    }
    if (!resuming || readStorageState(targetRoot).kind === 'absent') {
      mkdirSync(targetRoot, { recursive: true, mode: 0o700 })
      createInitialStorageState({ rootDir: targetRoot, installationId: provider.instanceId, now })
    }
    const bundle = createEncryptedExperimentStorage({ rootDir: targetRoot, provider, now })
    openBundle = bundle
    const encryptedChangeStore = createEncryptedChangeBackupStore({
      rootDir: targetRoot,
      configDir,
      provider,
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
        }
        await yieldLoop()
      }
    }
    setStep('backups', 'done', {
      processedFiles: report.progress.processedFiles,
      totalFiles: report.progress.totalFiles,
    })
    persistReport()

    // ---- 2b. 项目与会话元数据 ----
    assertNotCancelled(cancel)
    setStep('meta', 'running')
    if (meta.rawText !== null) {
      bundle.metaPersistence.write(meta.rawText)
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
    })
    for (const sessionId of sessionIds) {
      assertNotCancelled(cancel)
      const sessionDir = join(configDir, 'sessions', sessionId)
      if (!existsSync(sessionDir)) continue
      const eventsPath = join(sessionDir, 'events.jsonl')
      if (existsSync(eventsPath)) {
        const rawLines = readFileSync(eventsPath, 'utf8').split('\n')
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
          }
        }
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
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(shellPath).size
      }
      const referencesPath = join(sessionDir, 'references.json')
      if (existsSync(referencesPath)) {
        const parsed = readJsonTextSafe(referencesPath)
        bundle.referenceStorage.writeJson(`${sessionId}.json`, parsed)
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(referencesPath).size
      }
      await yieldLoop()
    }
    setStep('documents', 'done')
    persistReport()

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
        report.progress.processedBytes += data.length
      }
      report.progress.processedFiles += 1
      report.progress.processedBytes += Buffer.byteLength(raw)
      await yieldLoop()
    }
    setStep('attachments', 'done')
    persistReport()

    // ---- 2f. 记忆 / 待办 / 定时任务 / 技能 / 模板资源 / UI 偏好 / 日志 ----
    assertNotCancelled(cancel)
    setStep('stores', 'running')
    const memoryPath = join(configDir, 'memory.json')
    if (existsSync(memoryPath)) {
      const text = readFileSync(memoryPath, 'utf8')
      JSON.parse(text)
      bundle.memoryPersistence.write(text)
      report.progress.processedFiles += 1
      report.progress.processedBytes += Buffer.byteLength(text)
    }
    const todosPath = join(configDir, 'todos.json')
    if (existsSync(todosPath)) {
      const parsed = readJsonTextSafe(todosPath)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('DATA_INVALID', '待办数据格式无效')
      bundle.todoPersistence.write(parsed as never)
      report.progress.processedFiles += 1
      report.progress.processedBytes += statSync(todosPath).size
    }
    const schedulesPath = join(configDir, 'schedules.json')
    if (existsSync(schedulesPath)) {
      const parsed = readJsonTextSafe(schedulesPath)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('DATA_INVALID', '定时任务格式无效')
      bundle.schedulePersistence.write(parsed as never)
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
        report.progress.processedFiles += 1
        for (const resource of listFilesRecursive(root)) {
          if (resource.rel === 'SKILL.md') continue
          bundle.skillStorage.writeBlob(`users/${entry.name}/${resource.rel}`, readFileSync(resource.abs))
          report.progress.processedFiles += 1
          report.progress.processedBytes += resource.size
        }
      }
    }
    const skillsIndexPath = join(configDir, 'skills-index.json')
    if (existsSync(skillsIndexPath)) {
      bundle.skillStorage.writeJson('skills-index.json', readJsonTextSafe(skillsIndexPath))
      report.progress.processedFiles += 1
    }
    const skillUsagePath = join(configDir, 'skill-usage.jsonl')
    if (existsSync(skillUsagePath)) {
      bundle.skillStorage.writeText('skill-usage.jsonl', readFileSync(skillUsagePath, 'utf8'))
      report.progress.processedFiles += 1
    }
    // 模板与库资源：templates.json + assets/<id>。
    const templatesPath = join(configDir, 'library-templates.json')
    if (existsSync(templatesPath)) {
      bundle.libraryStorage.writeJson('templates.json', readJsonTextSafe(templatesPath))
      report.progress.processedFiles += 1
    }
    const assetsDir = join(configDir, 'library-assets')
    if (existsSync(assetsDir)) {
      for (const name of readdirSync(assetsDir)) {
        const abs = join(assetsDir, name)
        if (!statSync(abs).isFile()) continue
        bundle.libraryStorage.writeBlob(`assets/${name}`, readFileSync(abs))
        report.progress.processedFiles += 1
        report.progress.processedBytes += statSync(abs).size
      }
    }
    const uiPath = join(configDir, 'ui.json')
    if (existsSync(uiPath)) {
      bundle.uiPrefsStorage.writeJson('ui.json', readJsonTextSafe(uiPath))
      report.progress.processedFiles += 1
    }
    const gitDraftsPath = join(configDir, 'git-drafts.json')
    if (existsSync(gitDraftsPath)) {
      bundle.gitDraftsStorage.writeJson('git-drafts.json', readJsonTextSafe(gitDraftsPath))
      report.progress.processedFiles += 1
    }
    const auditDir = join(configDir, 'audit')
    if (existsSync(auditDir)) {
      for (const name of readdirSync(auditDir)) {
        if (!name.endsWith('.jsonl')) continue
        bundle.auditLogStorage.writeText(name, readFileSync(join(auditDir, name), 'utf8'))
        report.progress.processedFiles += 1
      }
    }
    const terminalLogDir = join(configDir, 'logs', 'terminal')
    if (existsSync(terminalLogDir)) {
      for (const name of readdirSync(terminalLogDir)) {
        if (!name.endsWith('.jsonl')) continue
        bundle.terminalLogStorage.writeText(name, readFileSync(join(terminalLogDir, name), 'utf8'))
        report.progress.processedFiles += 1
      }
    }
    setStep('stores', 'done')
    persistReport()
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
    report.state = 'completed'
    report.completedAt = now()
    setStep('switch', 'done')
    persistReport()
    emit('completed', { step: 'switch' })
    return report
  } catch (error) {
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
}): Record<string, { ok: boolean; count: number }> {
  const { configDir, targetRoot, provider, sessionIds } = input
  const bundle = createEncryptedExperimentStorage({
    rootDir: targetRoot,
    provider,
    now: input.now,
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
      const piStore = new EncryptedPiTranscriptStore({ rootDir: targetRoot, provider, now: input.now })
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

/** 显式回滚未完成的迁移（只删除本次创建的加密目标目录，源数据不变）。 */
export function rollbackExperimentMigration(options: {
  configDir: string
  now?: () => number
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
  rmSync(targetRoot, { recursive: true, force: true })
  const next: MigrationReport = {
    ...report,
    state: 'rolled-back',
    rolledBackAt: now(),
    updatedAt: now(),
  }
  writeJsonAtomic(migrationReportPath(configDir), next)
  return next
}

/** 显式清理迁移后的旧明文数据（需要明确确认；不在迁移完成时自动执行）。 */
export function cleanupLegacyPlaintext(options: {
  configDir: string
  confirm: boolean
}): { removed: number } {
  if (options.confirm !== true) {
    throw new ExperimentMigrationError(
      'CONFIRM_REQUIRED',
      '清理旧明文数据需要用户明确确认（confirm: true）',
    )
  }
  const configDir = canonical(options.configDir)
  const report = readMigrationReport(configDir)
  if (!report || report.state !== 'completed') {
    throw new ExperimentMigrationError('MIGRATION_NOT_COMPLETED', '迁移尚未完成，拒绝清理明文数据')
  }
  let removed = 0
  // 只清理迁移覆盖的明文业务文件，保留凭据/远程/配置与非业务文件。
  const purgePaths = [
    'projects.json',
    'memory.json',
    'todos.json',
    'schedules.json',
    'skills-index.json',
    'library-templates.json',
    'ui.json',
    'git-drafts.json',
    'skill-usage.jsonl',
  ]
  for (const rel of purgePaths) {
    const abs = join(configDir, rel)
    if (existsSync(abs)) {
      rmSync(abs, { force: true })
      removed += 1
    }
  }
  const sessionDirs = join(configDir, 'sessions')
  if (existsSync(sessionDirs)) {
    for (const id of listSessionDirs(configDir)) {
      const dir = join(sessionDirs, id)
      for (const name of ['events.jsonl', 'tasks.json', 'analysis.json', 'shell.json', 'references.json', 'attachments.json']) {
        const abs = join(dir, name)
        if (existsSync(abs)) {
          rmSync(abs, { force: true })
          removed += 1
        }
      }
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
        removed += 1
      }
    }
  }
  for (const dirName of ['skills', 'library-assets', 'backups', 'audit', 'logs/terminal']) {
    const dir = join(configDir, dirName)
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
      removed += 1
    }
  }
  const sessionsRoot = join(configDir, 'sessions')
  if (existsSync(sessionsRoot)) {
    rmSync(sessionsRoot, { recursive: true, force: true })
    removed += 1
  }
  return { removed }
}
