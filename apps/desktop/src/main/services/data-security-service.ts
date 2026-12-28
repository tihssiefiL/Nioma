/**
 * 数据安全主进程服务（第二十六轮）。
 *
 * 统一编排：
 * - 存储状态 / 健康 / 恢复需求 / 唯一权威判定（明文配置目录 vs encrypted-experiment）；
 * - 系统安全存储健康状态（统一能力模型 + 平台适配）；
 * - 真实后台加密备份/恢复（复用 utilityProcess BackupTaskManager 与既有实验恢复归档，
 *   进度与取消来自真实后台任务；正式模式未通过生产准入时明确禁用）；
 * - 历史明文 → encrypted-experiment 迁移（预检/恢复材料/进度/取消/续跑/验证/回滚/报告）；
 * - 脱敏诊断信息（不含口令、密钥、凭据或业务正文）。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  DATA_SECURITY_IPC,
  describeError,
  isWeakBackupPassphrase,
  type DataSecurityBackupStartInput,
  type DataSecurityCapability,
  type DataSecurityCapabilityId,
  type DataSecurityCleanupPreflight,
  type DataSecurityCleanupResult,
  type DataSecurityDiagnostics,
  type DataSecurityInspection,
  type DataSecurityKeyringStatus,
  type DataSecurityLastBackup,
  type DataSecurityMigrationPreflight,
  type DataSecurityMigrationProgressEvent,
  type DataSecurityMigrationStartInput,
  type DataSecurityMigrationSummary,
  type DataSecurityRestoreInspectInput,
  type DataSecurityRestoreStartInput,
  type DataSecurityRollbackPreview,
  type DataSecurityStatus,
  type DataSecurityStorageMode,
  type DataSecurityTaskSnapshot,
} from '@nioma/protocol'
import type { SafeStorageAdapter } from '../storage/credential-store'
import { createElectronBackupTaskSpawner } from '../storage/backup-task-electron'
import { BackupTaskManager, type BackupTaskSpawner } from '../storage/backup-task-manager'
import type { BackupTaskSpec } from '../storage/backup-task-worker'
import { inspectExperimentRecoveryArchive } from '../storage/experiment-recovery'
import { inspectExperimentRestoreState } from '../storage/experiment-recovery'
import { detectEncryptedData, readStorageState } from '../storage/prototype/storage-state'
import { BackupError } from '../storage/prototype/backup'
import {
  evaluatePlatformKeyringStatus,
  classifySystemKeyringHealth,
} from '../storage/system-keyring-adapters'
import {
  assessEncryptedStorageStartup,
  createEncryptedExperimentStorage,
} from '../storage/encrypted-experiment'
import {
  ExperimentMigrationError,
  cleanupLegacyPlaintext,
  collectSourceCoverage,
  createMigrationProvider,
  migrationReportPath,
  preflightExperimentMigration,
  preflightLegacyCleanup,
  readMigrationReport,
  rollbackExperimentMigration,
  runExperimentMigration,
  type MigrationReport,
} from '../storage/experiment-migration'
import {
  cleanupOwnedEntries,
  readOwnershipManifest,
} from '../storage/transaction-owned-cleanup'

const KEYRING_ACCOUNT = 'nioma-encryption-experiment'
const HEX_KEY = /^[0-9a-fA-F]{64}$/
const STATE_FILE = 'data-security-state.json'
const HEX_UUID = /^[a-z0-9-]{4,64}$/

interface PersistedState {
  lastBackup?: DataSecurityLastBackup
}

export interface DataSecurityServiceOptions {
  configDir: string
  env?: NodeJS.ProcessEnv
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
  appVersion?: string
  spawner?: BackupTaskSpawner
  workRoot?: string
  onEvent?: (event: DataSecurityMigrationProgressEvent) => void
  now?: () => number
}

function canonical(path: string): string {
  return resolve(path)
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

function productionReasons(): string[] {
  return [
    '正式加密存储与真实系统安全存储（Keychain/DPAPI/Secret Service）尚未通过生产准入验收（NOT VERIFIED）',
    '真实用户历史数据迁移尚未在签名安装包与隔离系统账户上完成演练',
    '正式默认存储行为保持明文不变，正式加密开关尚未开放',
  ]
}

function isForbiddenHome(configDir: string, env: NodeJS.ProcessEnv): boolean {
  // 与实验门禁一致：正式/开发用户数据目录绝不进入实验加密流程。
  void env
  const normalized = canonical(configDir)
  return normalized.endsWith('/.nioma') || normalized.endsWith('/.nioma-dev')
}

export class DataSecurityService {
  private readonly configDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly protection: SafeStorageAdapter
  private readonly platform: NodeJS.Platform
  private readonly appVersion?: string
  private readonly now: () => number
  private readonly onEvent?: (event: DataSecurityMigrationProgressEvent) => void
  private readonly tasks: BackupTaskManager
  private readonly taskArchiveFiles = new Map<string, string>()
  private readonly taskPreservedRoots = new Map<string, string>()
  private restartRequired = false
  private readonly statePath: string
  private migrationCancel: { cancelled: boolean } | null = null
  private migrationPromise: Promise<MigrationReport | null> | null = null
  private migrationLive: {
    report?: MigrationReport
    phase?: string
    processedFiles?: number
    totalFiles?: number
    processedBytes?: number
    totalBytes?: number
  } = {}

  constructor(options: DataSecurityServiceOptions) {
    this.configDir = canonical(options.configDir)
    this.env = options.env ?? process.env
    this.protection = options.protection
    this.platform = options.platform ?? process.platform
    this.appVersion = options.appVersion
    this.now = options.now ?? Date.now
    this.onEvent = options.onEvent
    this.statePath = join(this.configDir, 'data-security', STATE_FILE)
    this.tasks = new BackupTaskManager({
      spawn: options.spawner ?? createElectronBackupTaskSpawner(),
      ...(options.workRoot ? { workRoot: options.workRoot } : {}),
      ...(options.now ? { now: options.now } : {}),
      onEvent: (snapshot) => this.handleTaskEvent(snapshot),
    })
  }

  private readonly rootDir = (): string => join(this.configDir, 'encrypted-experiment')

  /**
   * 仅包含空白初始化状态/密钥/默认空会话的刚创建加密根：没有任何用户业务数据，
   * 可被显式恢复替换。真实用户项目/会话/附件/记忆等任一存在都会返回 false。
   */
  private isFreshEmptyEncryptedRoot(): boolean {
    const rootDir = this.rootDir()
    const state = readStorageState(rootDir)
    if (state.kind !== 'ok') return false
    const signals = detectEncryptedData(rootDir)
    if (
      signals.sessionData ||
      signals.generationMarkers ||
      signals.backups ||
      signals.memory ||
      signals.tasks ||
      signals.analysis ||
      signals.spool
    ) {
      return false
    }
    const testKey = this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
    if (!this.isolatedTestMode() || !HEX_KEY.test(testKey)) return false
    // 空白安装启动时可能写入默认空会话元数据与空 UI 偏好；只允许这两类。
    const provider = createMigrationProvider(testKey, rootDir)
    try {
      const meta = createEncryptedExperimentStorage({ rootDir, provider, now: this.now }).metaPersistence
      const metaState = meta.readState?.()
      if (metaState && metaState.kind !== 'fresh' && metaState.kind !== 'ok') return false
      if (metaState?.kind === 'ok') {
        const parsed = JSON.parse(metaState.text) as {
          projects?: unknown[]
          sessions?: Array<{ id?: unknown; logInitialized?: unknown }>
        }
        if (!Array.isArray(parsed.projects) || parsed.projects.length > 0) return false
        const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : []
        if (
          sessions.some(
            (session) =>
              session.id !== 'default' ||
              session.logInitialized === true,
          )
        ) {
          return false
        }
      }
    } catch {
      return false
    }
    const allowedPrefixes = ['keys/', 'state/', 'meta/', 'ui/']
    const walk = (dir: string): boolean => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const rel = relative(rootDir, full).split(sep).join('/')
        if (entry.isDirectory()) {
          if (!walk(full)) return false
          continue
        }
        if (!entry.isFile()) continue
        if (allowedPrefixes.some((prefix) => rel.startsWith(prefix))) continue
        if (rel === 'skills/skills-index.json') {
          try {
            const index = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
            const lists = Object.values(index).filter((value) => Array.isArray(value))
            if (lists.every((list) => (list as unknown[]).length === 0)) continue
          } catch {
            /* 无法确认空白索引时按非空处理 */
          }
        }
        return false
      }
      return true
    }
    try {
      return walk(rootDir)
    } catch {
      return false
    }
  }

  private prepareRestoreTarget(): { preservedPath?: string } {
    const targetState = inspectExperimentRestoreState(this.rootDir())
    if (targetState.target === 'absent' || targetState.target === 'empty') return {}
    if (targetState.target === 'healthy' && this.isFreshEmptyEncryptedRoot()) {
      const preservedPath = join(
        this.configDir,
        'data-security',
        `pre-restore-empty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      )
      mkdirSync(dirname(preservedPath), { recursive: true, mode: 0o700 })
      renameSync(this.rootDir(), preservedPath)
      return { preservedPath }
    }
    throw new Error(
      describeError(
        'STORAGE_RESTORE_CONFLICT',
        targetState.target === 'occupied'
          ? '目标安装已有数据，拒绝覆盖；请恢复到新的空安装'
          : '目标安装已有加密存储或未完成恢复事务，拒绝覆盖',
      ),
    )
  }

  private isolatedTestMode(): boolean {
    const env = this.env
    if (isForbiddenHome(this.configDir, env)) return false
    if (env.NIOMA_ENCRYPTION_EXPERIMENT !== '1') return false
    if (env.NIOMA_ENCRYPTION_EXPERIMENT_MODE !== 'isolated-test') return false
    if (!HEX_KEY.test(env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? '')) return false
    const home = env.NIOMA_HOME
    if (!home) return false
    return canonical(home) === this.configDir
  }

  private readPersisted(): PersistedState {
    if (!existsSync(this.statePath)) return {}
    try {
      return JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedState
    } catch {
      return {}
    }
  }

  private persistPatch(patch: Partial<PersistedState>): void {
    try {
      writeJsonAtomic(this.statePath, { ...this.readPersisted(), ...patch })
    } catch {
      /* 非敏感状态摘要落盘失败不影响主流程 */
    }
  }

  private summaryOf(report: MigrationReport): DataSecurityMigrationSummary {
    const verificationOk =
      report.verification
        ? Object.values(report.verification.classes).every((entry) => entry.ok)
        : undefined
    return {
      migrationId: report.migrationId,
      state: report.state,
      startedAt: report.startedAt,
      updatedAt: report.updatedAt,
      ...(report.completedAt ? { completedAt: report.completedAt } : {}),
      ...(report.rolledBackAt ? { rolledBackAt: report.rolledBackAt } : {}),
      ...(report.progress.totalFiles ? { sourceFiles: report.progress.totalFiles } : {}),
      ...(report.progress.totalBytes ? { totalBytes: report.progress.totalBytes } : {}),
      processedFiles: report.progress.processedFiles,
      processedBytes: report.progress.processedBytes,
      ...(report.backup ? { backupPath: report.backup.path, backupVerified: report.backup.verified } : {}),
      ...(report.failure ? { failure: report.failure } : {}),
      ...(verificationOk !== undefined ? { verificationOk } : {}),
      ...(report.resumedCount ? { resumedCount: report.resumedCount } : {}),
      ...(report.rollback
        ? {
            rollback: {
              complete: report.rollback.complete,
              removedFiles: report.rollback.removedFiles.length,
              retained: report.rollback.retained.length,
              at: report.rollback.at,
            },
          }
        : {}),
    }
  }

  private keyringStatus(): { status: DataSecurityKeyringStatus; lastErrorCode?: string } {
    const platformStatus = evaluatePlatformKeyringStatus({
      protection: this.protection,
      platform: this.platform,
    })
    const rootDir = this.rootDir()
    const stateInfo = readStorageState(rootDir)
    const testKey = this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
    const provider =
      this.isolatedTestMode() && HEX_KEY.test(testKey)
        ? createMigrationProvider(testKey, rootDir)
        : undefined
    let lastError: string | undefined
    if (platformStatus.code === 'KEY_DENIED') lastError = 'KEY_DENIED'
    const report = readMigrationReport(this.configDir)
    const storageState = stateInfo.kind
    if (storageState === 'ok' && provider) {
      try {
        provider.describe()
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code) lastError = code
      }
    }
    if (storageState === 'ok' && !existsSync(join(rootDir, 'keys')) && !this.isolatedTestMode()) {
      lastError = 'KEY_MISSING'
    }
    const classified = classifySystemKeyringHealth({
      platformStatus,
      storageRoot: rootDir,
      ...(provider ? { provider: { describe: () => provider.describe() } } : {}),
      ...(lastError ? { lastErrorCode: lastError } : {}),
    })
    // 隔离实验模式使用 MockKeyring：完整可操作但明确标注真实平台未验证。
    if (this.isolatedTestMode() && HEX_KEY.test(testKey) && !classified.insecureBackend) {
      const mockReport = classifySystemKeyringHealth({
        platformStatus: {
          ...platformStatus,
          available: true,
          code: 'OK',
          insecureBackend: false,
          guidance: '隔离测试 MockKeyring 可用（真实系统钥匙串未验证）',
        },
        storageRoot: rootDir,
        provider: { describe: () => provider!.describe() },
      })
      return {
        lastErrorCode: undefined,
        status: {
          ...mockReport,
          state: mockReport.diagnostic.keyFilesPresent || report?.state === 'completed' ? 'available' : mockReport.state,
          guidance: '隔离测试模式：使用 MockKeyring 完成演练；真实系统安全存储仍未验证（NOT VERIFIED）',
          diagnostic: { ...mockReport.diagnostic },
        },
      }
    }
    return { lastErrorCode: lastError, status: classified }
  }

  private storageAssessment(): {
    mode: DataSecurityStorageMode
    authority: DataSecurityStatus['authority']
    health: DataSecurityStatus['health']
    healthMessage: string
    requiresRecovery: boolean
    recoveryReason?: string
  } {
    const rootDir = this.rootDir()
    const stateInfo = readStorageState(rootDir)
    const report = readMigrationReport(this.configDir)
    const gateIncomplete =
      report && report.state !== 'completed' && report.state !== 'rolled-back'
    const hasPlaintext =
      existsSync(join(this.configDir, 'projects.json')) || existsSync(join(this.configDir, 'sessions'))
    const assess = assessEncryptedStorageStartup({
      env: { ...this.env, NIOMA_ENCRYPTION_EXPERIMENT: '1', NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test', NIOMA_HOME: this.configDir },
      configDir: this.configDir,
    })
    if (gateIncomplete) {
      const reason =
        report.state === 'interrupted'
          ? '上一次加密迁移被中断，源数据保持完整；请续跑迁移或显式回滚'
          : report.state === 'copying' || report.state === 'verifying' || report.state === 'preparing'
            ? '加密迁移正在进行中'
            : `上一次加密迁移失败（${report.failure?.code ?? report.state}），请重试/续跑或回滚`
      return {
        mode: 'blocked',
        authority: stateInfo.kind === 'ok' ? 'encrypted-experiment' : 'plaintext-config',
        health: report.state === 'copying' || report.state === 'verifying' || report.state === 'preparing' ? 'healthy' : 'recovery-required',
        healthMessage: reason,
        requiresRecovery: !['copying', 'verifying', 'preparing'].includes(report.state),
        recoveryReason: reason,
      }
    }
    if (stateInfo.kind === 'ok') {
      return {
        mode: 'encrypted',
        authority: 'encrypted-experiment',
        health: 'healthy',
        healthMessage: '加密存储初始化状态正常（唯一权威：encrypted-experiment）',
        requiresRecovery: false,
      }
    }
    if (stateInfo.kind === 'corrupt' || stateInfo.kind === 'unsupported') {
      return {
        mode: 'blocked',
        authority: 'encrypted-experiment',
        health: stateInfo.kind === 'corrupt' ? 'error' : 'blocked',
        healthMessage: stateInfo.message,
        requiresRecovery: true,
        recoveryReason: stateInfo.message,
      }
    }
    if (assess.mode === 'blocked') {
      return {
        mode: 'blocked',
        authority: hasPlaintext ? 'plaintext-config' : 'none',
        health: 'blocked',
        healthMessage: assess.reason,
        requiresRecovery: assess.requiresRecovery,
        recoveryReason: assess.reason,
      }
    }
    if (existsSync(rootDir) && readMigrationReport(this.configDir)?.state === 'rolled-back') {
      return {
        mode: 'plaintext',
        authority: hasPlaintext ? 'plaintext-config' : 'none',
        health: hasPlaintext ? 'healthy' : 'healthy',
        healthMessage: hasPlaintext
          ? '当前为默认明文存储（encrypted-experiment 已回滚，不参与读取）'
          : '尚未初始化业务数据',
        requiresRecovery: false,
      }
    }
    return {
      mode: 'plaintext',
      authority: hasPlaintext ? 'plaintext-config' : 'none',
      health: 'healthy',
      healthMessage: hasPlaintext
        ? '当前为默认明文存储；加密存储尚未启用（唯一权威：明文配置目录）'
        : '新安装：默认明文存储，尚未启用加密存储',
      requiresRecovery: false,
    }
  }

  private capability(
    id: DataSecurityCapabilityId,
    context: {
      isolated: boolean
      storage: ReturnType<DataSecurityService['storageAssessment']>
      report: MigrationReport | null
      tasksActive: boolean
    },
  ): DataSecurityCapability {
    const productionBlocked = '正式模式下未满足生产准入：' + productionReasons()[0]
    if (!context.isolated) {
      return { allowed: false, reason: productionBlocked }
    }
    if (this.restartRequired && id !== 'cleanupLegacy') {
      // 清理旧明文只作用于迁移覆盖的旧数据（并重新校验新权威），不写入新权威，
      // 因此不要求先重启；其余涉及新权威的读写操作必须先重启加载新存储。
      return {
        allowed: false,
        reason: '存储权威已变更：请先重启应用以加载新的存储，再继续备份/恢复/迁移操作',
      }
    }
    if (id === 'enableEncryption' || id === 'migrate') {
      if (context.tasksActive) return { allowed: false, reason: '有备份/恢复任务正在运行' }
      if (context.report && ['preparing', 'copying', 'verifying'].includes(context.report.state)) {
        return { allowed: false, reason: '迁移正在进行中' }
      }
      if (context.storage.mode === 'encrypted') {
        return {
          allowed: false,
          reason: '当前已是加密存储权威；再次迁移需要先显式恢复或回滚',
        }
      }
      if (context.storage.mode === 'blocked' && !context.report?.state.includes('interrupted') && !context.report?.failure) {
        return { allowed: false, reason: context.storage.recoveryReason ?? context.storage.healthMessage }
      }
      return { allowed: true }
    }
    if (id === 'backup') {
      if (context.tasksActive) return { allowed: false, reason: '已有后台备份/恢复任务正在运行' }
      if (context.storage.mode !== 'encrypted') {
        return { allowed: false, reason: '当前存储模式不是加密存储，无法创建加密备份' }
      }
      return { allowed: true }
    }
    if (id === 'restore') {
      if (context.tasksActive) return { allowed: false, reason: '已有后台备份/恢复任务正在运行' }
      return { allowed: true }
    }
    if (id === 'cleanupLegacy') {
      const hasPlaintext =
        existsSync(join(this.configDir, 'projects.json')) ||
        existsSync(join(this.configDir, 'sessions'))
      if (context.report?.state !== 'completed') {
        return { allowed: false, reason: '迁移尚未完成，禁止清理旧明文数据' }
      }
      if (!hasPlaintext) return { allowed: false, reason: '没有可清理的旧明文业务数据' }
      return { allowed: true }
    }
    return { allowed: false, reason: '未知操作' }
  }

  private tasksActive(): boolean {
    return this.tasks.list().some((task) => task.status === 'queued' || task.status === 'running')
  }

  status(): DataSecurityStatus {
    const isolated = this.isolatedTestMode()
    const storage = this.storageAssessment()
    const report = readMigrationReport(this.configDir)
    const keyring = this.keyringStatus().status
    const persisted = this.readPersisted()
    const tasksActive = this.tasksActive()
    const context = { isolated, storage, report, tasksActive }
    const capabilities: Record<DataSecurityCapabilityId, DataSecurityCapability> = {
      enableEncryption: this.capability('enableEncryption', context),
      backup: this.capability('backup', context),
      restore: this.capability('restore', context),
      migrate: this.capability('migrate', context),
      cleanupLegacy: this.capability('cleanupLegacy', context),
    }
    return {
      storageMode: storage.mode,
      encryptionActive: storage.mode === 'encrypted',
      authority: storage.authority,
      health: storage.health,
      healthMessage: this.restartRequired
        ? `${storage.healthMessage}；存储权威已变更，请重启应用以加载新存储`
        : storage.healthMessage,
      requiresRecovery: storage.requiresRecovery,
      ...(storage.recoveryReason ? { recoveryReason: storage.recoveryReason } : {}),
      restartRequired: this.restartRequired,
      isolatedTestMode: isolated,
      productionReady: false,
      productionReasons: productionReasons(),
      keyring,
      ...(persisted.lastBackup ? { lastBackup: persisted.lastBackup } : {}),
      ...(report ? { lastMigration: this.summaryOf(report) } : {}),
      capabilities,
      encryptionScope: [
        '项目与会话元数据、会话事件日志与思考旁路',
        'Pi 会话 transcript、任务计划、需求分析、执行记录与会话引用',
        '长期记忆、项目待办、定时任务、用户技能与提示词模板/资源',
        '附件索引与分块密文正文、文件变更备份与撤销记录、UI 偏好与配置草稿',
      ],
      protectionBoundaries: [
        '工作区项目文件本身不加密（保持项目目录明文可用），工作区授权仍按 read/write 独立控制',
        '凭据（API Key）、远程配对信息、iroh 身份与 MCP 环境不进入备份/迁移归档，恢复后需重新授权',
        '系统安全存储（钥匙串/DPAPI/Secret Service）不可用时不会降级明文或自动生成新密钥',
        '正式加密存储尚未开放；当前仅隔离实验模式（isolated-test + 临时 HOME + MockKeyring）可操作',
      ],
      recoveryMaterialNote:
        '迁移或恢复前请先创建口令加密备份并妥善保存口令；口令不会写入本地存储、日志或诊断信息，遗失后无法解密恢复材料。',
      updatedAt: this.now(),
    }
  }

  diagnostics(): DataSecurityDiagnostics {
    const status = this.status()
    const rootFiles = (() => {
      try {
        const state = readStorageState(this.rootDir())
        return state.kind === 'ok' ? { generation: state.state.generation } : {}
      } catch {
        return {}
      }
    })()
    void rootFiles
    const lines = [
      `Nioma 数据安全诊断（脱敏）`,
      `生成时间: ${new Date(status.updatedAt).toISOString()}`,
      `平台: ${this.platform}${this.appVersion ? ` / 应用版本 ${this.appVersion}` : ''}`,
      `存储模式: ${status.storageMode} / 权威: ${status.authority} / 健康: ${status.health}`,
      `是否需要恢复: ${status.requiresRecovery ? '是' : '否'}`,
      `需要重启应用: ${status.restartRequired ? '是' : '否'}`,
      `存储说明: ${status.healthMessage}`,
      `隔离实验模式: ${status.isolatedTestMode ? '是' : '否'}`,
      `正式生产准入: ${status.productionReady ? '已通过' : '未通过'}`,
      `系统安全存储: ${status.keyring.state}（${status.keyring.backendId}/${status.keyring.backend}）`,
      `安全存储说明: ${status.keyring.guidance}`,
      ...(status.keyring.userAction ? [`用户可处理: ${status.keyring.userAction}`] : []),
      `密钥文件存在: ${status.keyring.diagnostic.keyFilesPresent ? '是' : '否'} / 密钥数量: ${status.keyring.diagnostic.keyCount}`,
      ...(status.lastBackup
        ? [`最近备份: ${new Date(status.lastBackup.createdAt).toISOString()} / ${status.lastBackup.bytes} 字节 / ${status.lastBackup.fileCount} 文件 / 已验证=${status.lastBackup.verified}`]
        : ['最近备份: 无']),
      ...(status.lastMigration
        ? [`最近迁移: 状态=${status.lastMigration.state} / 成功文件=${status.lastMigration.processedFiles ?? 0} / 验证=${status.lastMigration.verificationOk ?? 'n/a'}`]
        : ['最近迁移: 无']),
      `生产阻断原因: ${status.productionReasons.join('；')}`,
    ]
    const text = lines.join('\n')
    return {
      generatedAt: status.updatedAt,
      ...(this.appVersion ? { appVersion: this.appVersion } : {}),
      platform: this.platform,
      storage: {
        mode: status.storageMode,
        authority: status.authority,
        health: status.health,
        requiresRecovery: status.requiresRecovery,
      },
      keyring: status.keyring,
      ...(status.lastMigration ? { migration: status.lastMigration } : {}),
      ...(status.lastBackup ? { lastBackup: status.lastBackup } : {}),
      gates: {
        isolatedTestMode: status.isolatedTestMode,
        productionReady: status.productionReady,
        reasons: status.productionReasons,
      },
      text,
    }
  }

  /* ------------------------------------------------------------------ */
  /* 后台备份 / 恢复                                                      */
  /* ------------------------------------------------------------------ */

  private handleTaskEvent(snapshot: import('@nioma/protocol').BackupTaskSnapshot): void {
    const archiveFile = this.taskArchiveFiles.get(snapshot.taskId) ?? ''
    const task: DataSecurityTaskSnapshot = {
      ...snapshot,
      archiveFile,
    }
    if (snapshot.kind === 'restore' && snapshot.status === 'succeeded') {
      this.restartRequired = true
      const preserved = this.taskPreservedRoots.get(snapshot.taskId)
      if (preserved) {
        try {
          rmSync(preserved, { recursive: true, force: true })
        } catch {
          /* 空白初始化备份清理失败不影响已恢复数据 */
        }
        this.taskPreservedRoots.delete(snapshot.taskId)
      }
    } else if (
      snapshot.kind === 'restore' &&
      (snapshot.status === 'failed' || snapshot.status === 'canceled')
    ) {
      const preserved = this.taskPreservedRoots.get(snapshot.taskId)
      if (preserved && !existsSync(this.rootDir())) {
        try {
          renameSync(preserved, this.rootDir())
          this.taskPreservedRoots.delete(snapshot.taskId)
        } catch {
          /* 保留空白初始化状态副本，便于诊断 */
        }
      }
    }
    if (snapshot.kind === 'export' && snapshot.status === 'succeeded' && snapshot.result) {
      this.persistPatch({
        lastBackup: {
          archiveFile,
          bytes: snapshot.result.bytes ?? 0,
          fileCount: snapshot.result.fileCount ?? 0,
          createdAt: this.now(),
          verified: true,
        },
      })
    }
    this.onEvent?.({ type: 'task-event', task })
  }

  listTasks(): DataSecurityTaskSnapshot[] {
    return this.tasks.list().map((snapshot) => ({
      ...snapshot,
      archiveFile: this.taskArchiveFiles.get(snapshot.taskId) ?? '',
    }))
  }

  private baseSpec(passphrase: string, archiveFile: string, kind: 'export' | 'restore'): BackupTaskSpec {
    if (!this.isolatedTestMode()) {
      throw new Error(describeError('STORAGE_KEY_UNAVAILABLE', '正式模式下未开放加密备份/恢复'))
    }
    if (isWeakBackupPassphrase(passphrase)) {
      throw new Error('口令至少 8 个字符')
    }
    if (typeof archiveFile !== 'string' || !archiveFile.trim() || archiveFile.includes('\0')) {
      throw new Error('备份文件路径无效')
    }
    const keyHex = this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
    if (!HEX_KEY.test(keyHex)) throw new Error(describeError('STORAGE_KEY_UNAVAILABLE'))
    const archive = resolve(archiveFile)
    if (kind === 'export' && canonical(archive).startsWith(`${this.rootDir()}/`)) {
      throw new Error('备份文件不能保存在加密存储目录内部')
    }
    const pausePhase = this.env.NIOMA_R26_E2E_PAUSE_PHASE
    const pauseMs = Number(this.env.NIOMA_R26_E2E_PAUSE_MS ?? 0)
    return {
      kind,
      rootDir: this.rootDir(),
      archiveFile: archive,
      passphrase,
      keyringAccount: KEYRING_ACCOUNT,
      rootKeyHex: keyHex,
      ...(pausePhase ? { testPauseAtPhase: pausePhase as never } : {}),
      ...(Number.isFinite(pauseMs) && pauseMs > 0 ? { testPauseMs: pauseMs } : {}),
    }
  }

  startBackup(input: DataSecurityBackupStartInput): DataSecurityTaskSnapshot {
    if (!this.isolatedTestMode()) {
      throw new Error('正式模式下未开放加密备份（生产准入门禁）')
    }
    if (this.tasksActive()) throw new Error('已有后台备份/恢复任务正在运行，请等待完成或取消')
    const storage = this.storageAssessment()
    if (storage.mode !== 'encrypted') {
      throw new Error('当前存储模式不是加密存储，无法创建加密备份')
    }
    const spec = this.baseSpec(input.passphrase, input.archiveFile, 'export')
    const snapshot = this.tasks.start('export', spec)
    this.taskArchiveFiles.set(snapshot.taskId, spec.archiveFile)
    return this.listTasks().find((task) => task.taskId === snapshot.taskId)!
  }

  startRestore(input: DataSecurityRestoreStartInput): DataSecurityTaskSnapshot {
    if (!this.isolatedTestMode()) {
      throw new Error('正式模式下未开放加密恢复（生产准入门禁）')
    }
    if (this.tasksActive()) throw new Error('已有后台备份/恢复任务正在运行，请等待完成或取消')
    const spec = this.baseSpec(input.passphrase, input.archiveFile, 'restore')
    if (!existsSync(spec.archiveFile)) throw new Error('备份文件不存在，请重新选择')
    const prepared = this.prepareRestoreTarget()
    let snapshot
    try {
      snapshot = this.tasks.start('restore', spec)
    } catch (error) {
      if (prepared.preservedPath && !existsSync(this.rootDir())) {
        try {
          renameSync(prepared.preservedPath, this.rootDir())
        } catch {
          /* ignore */
        }
      }
      throw error
    }
    this.taskArchiveFiles.set(snapshot.taskId, spec.archiveFile)
    if (prepared.preservedPath) this.taskPreservedRoots.set(snapshot.taskId, prepared.preservedPath)
    return this.listTasks().find((task) => task.taskId === snapshot.taskId)!
  }

  cancelTask(taskId: string): import('@nioma/protocol').BackupTaskCancelOutcome {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return this.tasks.cancel(taskId)
  }

  inspectRestore(input: DataSecurityRestoreInspectInput): DataSecurityInspection {
    if (typeof input.archiveFile !== 'string' || !input.archiveFile.trim()) {
      throw new Error('请选择备份文件')
    }
    if (isWeakBackupPassphrase(input.passphrase)) {
      throw new Error('口令至少 8 个字符')
    }
    const archiveFile = resolve(input.archiveFile)
    if (!existsSync(archiveFile)) throw new Error('备份文件不存在，请重新选择')
    if (!this.isolatedTestMode()) {
      throw new Error('正式模式下未开放恢复操作')
    }
    let inspected
    try {
      inspected = inspectExperimentRecoveryArchive({
        archiveFile,
        passphrase: input.passphrase,
      })
    } catch (error) {
      if (error instanceof BackupError) {
        if (error.code === 'CREDENTIAL_INVALID' || error.code === 'INTEGRITY_FAILED') {
          throw new Error(describeError('STORAGE_BACKUP_CREDENTIAL_INVALID'))
        }
        throw new Error(error.message)
      }
      throw error
    }
    const targetState = inspectExperimentRestoreState(this.rootDir())
    const freshEmpty =
      targetState.target === 'healthy' && this.isFreshEmptyEncryptedRoot()
    const effectiveTarget = freshEmpty ? 'empty' : targetState.target
    const conflict = effectiveTarget !== 'absent' && effectiveTarget !== 'empty'
    const conflictMessage = !conflict
      ? ''
      : effectiveTarget === 'occupied'
        ? '当前安装目标目录已有数据，恢复会拒绝覆盖；请选择新的空安装目录或先在旧安装确认无需保留'
        : effectiveTarget === 'healthy'
          ? '当前安装已存在健康加密存储；恢复会拒绝覆盖现有数据'
          : effectiveTarget === 'failed' || effectiveTarget === 'recovery-required' || effectiveTarget === 'verification-pending'
            ? '检测到上一次未完成的恢复事务，需要先完成复查或清理'
            : ''
    return {
      formatVersion: inspected.formatVersion,
      storageSchemaVersion: inspected.storageSchemaVersion,
      createdAt: inspected.createdAt,
      fileCount: inspected.fileCount,
      totalBytes: inspected.totalBytes,
      sessions: inspected.sessions,
      attachments: inspected.attachments,
      piTranscripts: inspected.piTranscripts,
      changeBackups: inspected.changeBackups,
      dataCategories: inspected.dataCategories,
      verified: true,
      target: {
        state: effectiveTarget,
        conflict,
        message:
          conflictMessage ||
          (effectiveTarget === 'empty'
            ? freshEmpty
              ? '目标安装为空白加密存储，可安全恢复（空的初始化状态会被替换）'
              : '目标目录为空，可以安全恢复'
            : effectiveTarget === 'absent'
              ? '目标安装尚无加密存储，可以安全恢复'
              : '目标目录存在未完成恢复事务，请先完成恢复复查'),
        ...(targetState.journal?.status ? { journalStatus: targetState.journal.status } : {}),
        stagingDirs: targetState.stagingDirs.length,
      },
    }
  }

  /* ------------------------------------------------------------------ */
  /* 历史迁移                                                              */
  /* ------------------------------------------------------------------ */

  migrationPreflight(): DataSecurityMigrationPreflight {
    const result = preflightExperimentMigration({
      configDir: this.configDir,
      ...(this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY !== undefined
        ? { testRootKeyHex: this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY }
        : {}),
    })
    return {
      canMigrate: result.canMigrate && this.isolatedTestMode(),
      reasons: this.isolatedTestMode()
        ? result.reasons
        : ['正式模式下未开放历史数据加密迁移（生产准入门禁）', ...result.reasons],
      checks: result.checks,
      steps: result.sixSteps,
    }
  }

  migrationStatus(): DataSecurityMigrationSummary | null {
    const report = this.migrationLive.report ?? readMigrationReport(this.configDir)
    if (!report) return null
    return {
      ...this.summaryOf(report),
      ...(this.migrationLive.phase ? { phase: this.migrationLive.phase } : {}),
      processedFiles: this.migrationLive.processedFiles ?? report.progress.processedFiles,
      totalFiles: this.migrationLive.totalFiles ?? report.progress.totalFiles,
      processedBytes: this.migrationLive.processedBytes ?? report.progress.processedBytes,
      totalBytes: this.migrationLive.totalBytes ?? report.progress.totalBytes,
    } as DataSecurityMigrationSummary
  }

  startMigration(input: DataSecurityMigrationStartInput): DataSecurityMigrationSummary | null {
    return this.beginMigration(input, false)
  }

  resumeMigration(input: DataSecurityMigrationStartInput): DataSecurityMigrationSummary | null {
    return this.beginMigration(input, true)
  }

  private beginMigration(
    input: DataSecurityMigrationStartInput,
    resume: boolean,
  ): DataSecurityMigrationSummary | null {
    if (!this.isolatedTestMode()) {
      throw new Error('正式模式下未开放历史数据加密迁移（生产准入门禁）')
    }
    if (this.migrationPromise) throw new Error('已有迁移任务正在运行')
    if (this.tasksActive()) throw new Error('后台备份/恢复任务正在运行，请先等待完成或取消')
    if (isWeakBackupPassphrase(input.passphrase)) throw new Error('备份口令至少 8 个字符')
    if (typeof input.backupFile !== 'string' || !input.backupFile.trim()) {
      throw new Error('请选择迁移前恢复材料的保存位置')
    }
    const preflight = preflightExperimentMigration({
      configDir: this.configDir,
      testRootKeyHex: this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? '',
      ...(input.testAvailableDiskBytes !== undefined
        ? { availableDiskBytes: input.testAvailableDiskBytes }
        : {}),
    })
    if (!preflight.canMigrate && !(resume && preflight.checks.resumable)) {
      throw new Error(preflight.reasons.join('；') || '迁移预检未通过')
    }
    if (resume && !preflight.checks.resumable) {
      throw new Error('没有可恢复的未完成迁移')
    }
    const cancel = { cancelled: false }
    this.migrationCancel = cancel
    const keyHex = this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
    // 仅 isolated-test：可选的确定性复制阶段闸门（E2E 测试在 copying 期间新增
    // 无关文件并触发真实取消；正常迁移不设置该环境变量时完全无影响）。
    const gateDir = this.env.NIOMA_E2E_MIGRATION_GATE_DIR
    const testHooks =
      this.isolatedTestMode() && typeof gateDir === 'string' && gateDir
        ? {
            afterTargetInitialized: async (): Promise<void> => {
              mkdirSync(gateDir, { recursive: true })
              writeFileSync(
                join(gateDir, 'copying-reached.json'),
                JSON.stringify({ at: this.now(), configDir: this.configDir }),
              )
              const release = join(gateDir, 'release-copying')
              const deadline = Date.now() + 90_000
              while (!existsSync(release) && Date.now() < deadline) {
                await new Promise<void>((resolveTick) => setTimeout(resolveTick, 50))
              }
            },
          }
        : undefined
    this.migrationLive = { phase: 'preflight' }
    const backupFile = resolve(input.backupFile)
    void (async () => {
      this.migrationPromise = (async (): Promise<MigrationReport | null> => {
        try {
          const report = await runExperimentMigration({
            configDir: this.configDir,
            passphrase: input.passphrase,
            backupFile,
            testRootKeyHex: keyHex,
            ...(input.testAvailableDiskBytes !== undefined
              ? { availableDiskBytes: input.testAvailableDiskBytes }
              : {}),
            cancel: { isCancelled: () => cancel.cancelled },
            ...(testHooks ? { testHooks } : {}),
            progress: (event) => {
              const current =
                this.migrationLive.report ?? readMigrationReport(this.configDir) ?? undefined
              const phase = event.step ? `${event.phase}:${event.step}` : event.phase
              this.migrationLive = {
                ...(current ? { report: current } : {}),
                phase,
                ...(event.processedFiles !== undefined ? { processedFiles: event.processedFiles } : {}),
                ...(event.totalFiles !== undefined ? { totalFiles: event.totalFiles } : {}),
                ...(event.processedBytes !== undefined ? { processedBytes: event.processedBytes } : {}),
                ...(event.totalBytes !== undefined ? { totalBytes: event.totalBytes } : {}),
              }
              this.onEvent?.({
                type: 'migration-progress',
                migration: {
                  migrationId: current?.migrationId ?? '',
                  state: event.state,
                  startedAt: current?.startedAt ?? this.now(),
                  updatedAt: this.now(),
                  phase,
                  ...(event.processedFiles !== undefined ? { processedFiles: event.processedFiles } : {}),
                  ...(event.totalFiles !== undefined ? { totalFiles: event.totalFiles } : {}),
                  ...(event.processedBytes !== undefined ? { processedBytes: event.processedBytes } : {}),
                  ...(event.totalBytes !== undefined ? { totalBytes: event.totalBytes } : {}),
                },
              })
            },
          })
          this.migrationLive.report = report
          if (report.state === 'completed') this.restartRequired = true
          this.onEvent?.({
            type: 'migration-progress',
            migration: { ...this.summaryOf(report), phase: report.state } as never,
          })
          return report
        } catch (error) {
          const report = readMigrationReport(this.configDir)
          if (report) this.migrationLive.report = report
          this.onEvent?.({
            type: 'migration-progress',
            migration: report
              ? ({ ...this.summaryOf(report), phase: report.state } as never)
              : ({
                  migrationId: '',
                  state: 'failed',
                  startedAt: this.now(),
                  updatedAt: this.now(),
                  failure: {
                    code: error instanceof ExperimentMigrationError ? error.code : 'MIGRATION_FAILED',
                    message: error instanceof Error ? error.message : String(error),
                    at: this.now(),
                  },
                } as never),
          })
          return null
        } finally {
          this.migrationCancel = null
          this.migrationPromise = null
        }
      })()
      await this.migrationPromise
    })()
    return this.migrationStatus()
  }

  cancelMigration(): boolean {
    if (!this.migrationCancel) return false
    this.migrationCancel.cancelled = true
    return true
  }

  waitForMigration(): Promise<MigrationReport | null> {
    return this.migrationPromise ?? Promise.resolve(readMigrationReport(this.configDir))
  }

  rollbackMigration(): DataSecurityMigrationSummary {
    if (!this.isolatedTestMode()) throw new Error('正式模式下未开放迁移回滚')
    if (this.migrationPromise) throw new Error('迁移正在进行中，无法回滚')
    const report = rollbackExperimentMigration({ configDir: this.configDir, now: this.now })
    this.migrationLive = { report }
    const summary = this.summaryOf(report)
    this.onEvent?.({
      type: 'migration-progress',
      migration: { ...summary, phase: report.state } as never,
    })
    return summary
  }

  /** 清理旧明文前的真实预检（只读）：展示可安全清理/需保留文件、变化与未识别文件、恢复材料与存储健康。 */
  cleanupLegacyPreflight(): DataSecurityCleanupPreflight {
    if (!this.isolatedTestMode()) throw new Error('正式模式下未开放清理旧数据预检')
    const testKey = this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
    return preflightLegacyCleanup({
      configDir: this.configDir,
      ...(HEX_KEY.test(testKey) ? { testRootKeyHex: testKey } : {}),
      now: this.now,
    })
  }

  cleanupLegacy(confirm: boolean): DataSecurityCleanupResult {
    if (!this.isolatedTestMode()) throw new Error('正式模式下未开放清理旧数据')
    const testKey = this.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
    const result = cleanupLegacyPlaintext({
      configDir: this.configDir,
      confirm,
      ...(HEX_KEY.test(testKey) ? { testRootKeyHex: testKey } : {}),
      now: this.now,
    })
    return {
      status: result.status,
      retryable: result.retryable,
      blockedReasons: result.blockedReasons,
      removed: result.removedFiles.length,
      removedDirectories: result.removedDirectories.length,
      bytesFreed: result.bytesFreed,
      retained: result.retained.map((item) => ({
        rel: item.rel,
        reason: item.reason,
        ...(item.detail ? { detail: item.detail } : {}),
      })),
      changedFiles: result.changedFiles,
      notVerifiedFiles: result.notVerifiedFiles,
      unrecognizedFiles: result.unrecognizedFiles,
      errors: result.errors,
      message: result.message,
    }
  }

  /** 回滚前的真实预检：本次迁移创建的数据、将保留的原始数据、归属冲突与是否允许安全回滚。 */
  rollbackMigrationPreview(): DataSecurityRollbackPreview {
    const report = readMigrationReport(this.configDir)
    const reasons: string[] = []
    if (!this.isolatedTestMode()) reasons.push('正式模式下未开放迁移回滚')
    if (!report) {
      return {
        allowed: false,
        reasons: [...reasons, '没有可回滚的迁移记录'],
        migrationId: '',
        state: 'none',
        targetRoot: this.rootDir(),
        createdFiles: 0,
        createdBytes: 0,
        preservedSourceFiles: 0,
        conflicts: 0,
        conflictDetails: [],
        ownershipManifestOk: false,
        ownershipManifestMessage: '缺少迁移报告',
      }
    }
    const manifestRead = readOwnershipManifest(this.configDir)
    const ownershipManifestOk = manifestRead.kind === 'ok'
    const ownershipManifestMessage =
      manifestRead.kind === 'ok'
        ? '归属清单可用'
        : manifestRead.kind === 'absent'
          ? '缺少迁移事务归属清单'
          : `归属清单损坏：${manifestRead.message}`
    if (!ownershipManifestOk) reasons.push(ownershipManifestMessage)
    if (manifestRead.kind === 'ok') {
      const manifest = manifestRead.manifest
      if (manifest.transactionId !== report.migrationId) reasons.push('归属清单事务编号与迁移报告不一致')
      if (manifest.installationId !== report.installationId) reasons.push('归属清单安装实例与迁移报告不一致')
    }
    if (report.state === 'completed') reasons.push('迁移已完成并切换为加密权威，不能自动回滚')
    else if (report.state === 'rolled-back') reasons.push('该迁移已经回滚')
    if (!existsSync(join(this.configDir, 'projects.json')) && !existsSync(join(this.configDir, 'sessions'))) {
      reasons.push('源明文数据缺失，拒绝回滚删除迁移目标')
    }
    if (this.migrationPromise) reasons.push('迁移正在进行中')
    let createdFiles = 0
    let createdBytes = 0
    let conflictDetails: Array<{ rel: string; reason: string; detail?: string }> = []
    if (manifestRead.kind === 'ok' && existsSync(this.rootDir())) {
      const preview = cleanupOwnedEntries({
        rootDir: this.rootDir(),
        manifest: manifestRead.manifest,
        rootKind: 'target',
        allowControl: true,
        requireVerified: false,
        pruneEmptyDirs: false,
        dryRun: true,
      })
      createdFiles = preview.removed.length
      createdBytes = preview.bytesFreed
      conflictDetails = preview.retained.map((item) => ({
        rel: item.rel,
        reason: item.reason,
        ...(item.detail ? { detail: item.detail } : {}),
      }))
    }
    const sourceCoverage = collectSourceCoverage(this.configDir, report.sessions ?? [])
    const preservedSourceFiles = sourceCoverage.files.length
    return {
      allowed: reasons.length === 0,
      reasons,
      migrationId: report.migrationId,
      state: report.state,
      targetRoot: report.targetRoot,
      createdFiles,
      createdBytes,
      preservedSourceFiles,
      conflicts: conflictDetails.length,
      conflictDetails: conflictDetails.slice(0, 200),
      ownershipManifestOk,
      ownershipManifestMessage,
    }
  }

  dispose(): void {
    for (const task of this.tasks.list()) {
      if (task.status === 'queued' || task.status === 'running') {
        this.tasks.cancel(task.taskId)
      }
    }
  }
}

export { DATA_SECURITY_IPC, migrationReportPath }
export function isAllowedDataSecurityChannel(channel: string): boolean {
  return Object.values(DATA_SECURITY_IPC).includes(channel as never)
}
