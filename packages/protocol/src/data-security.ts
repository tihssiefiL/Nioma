/**
 * 数据与安全设置页协议（第二十六轮）。
 *
 * 主进程负责所有敏感操作（口令只经 IPC 传给主进程/独立后台 worker，不持久化、
 * 不写日志、不回传渲染层）；renderer 只接收真实进度、状态摘要与脱敏诊断。
 */
export const DATA_SECURITY_IPC = {
  STATUS: 'dataSecurity:status',
  DIAGNOSTICS: 'dataSecurity:diagnostics',
  PICK_BACKUP_SAVE: 'dataSecurity:pickBackupSave',
  PICK_BACKUP_OPEN: 'dataSecurity:pickBackupOpen',
  BACKUP_START: 'dataSecurity:backupStart',
  BACKUP_CANCEL: 'dataSecurity:backupCancel',
  BACKUP_LIST: 'dataSecurity:backupList',
  BACKUP_INSPECT: 'dataSecurity:backupInspect',
  RESTORE_INSPECT: 'dataSecurity:restoreInspect',
  RESTORE_START: 'dataSecurity:restoreStart',
  RESTORE_CANCEL: 'dataSecurity:restoreCancel',
  MIGRATION_PREFLIGHT: 'dataSecurity:migrationPreflight',
  MIGRATION_START: 'dataSecurity:migrationStart',
  MIGRATION_CANCEL: 'dataSecurity:migrationCancel',
  MIGRATION_RESUME: 'dataSecurity:migrationResume',
  MIGRATION_ROLLBACK: 'dataSecurity:migrationRollback',
  MIGRATION_ROLLBACK_PREVIEW: 'dataSecurity:migrationRollbackPreview',
  MIGRATION_STATUS: 'dataSecurity:migrationStatus',
  MIGRATION_PICK_BACKUP_SAVE: 'dataSecurity:migrationPickBackupSave',
  CLEANUP_LEGACY: 'dataSecurity:cleanupLegacy',
  CLEANUP_PREFLIGHT: 'dataSecurity:cleanupPreflight',
  EVENT: 'dataSecurity:event',
} as const

export type DataSecurityStorageMode = 'plaintext' | 'encrypted' | 'blocked'

export type DataSecurityCapabilityId =
  | 'enableEncryption'
  | 'backup'
  | 'restore'
  | 'migrate'
  | 'cleanupLegacy'

export interface DataSecurityCapability {
  allowed: boolean
  /** 不允许时的中文原因（设置页禁用按钮并展示）。 */
  reason?: string
}

export type SystemKeyringHealthState =
  | 'available'
  | 'unavailable'
  | 'uninitialized'
  | 'locked'
  | 'user-denied'
  | 'key-missing'
  | 'insecure-backend'
  | 'identity-mismatch'
  | 'recovery-needed'

export interface DataSecurityKeyringStatus {
  platform: string
  backendId: string
  backend: string
  state: SystemKeyringHealthState
  available: boolean
  insecureBackend: boolean
  retryable: boolean
  guidance: string
  userAction?: string
  diagnostic: {
    keyFilesPresent: boolean
    keyCount: number
    storageState: string
    keyringReportedAvailable?: boolean
  }
}

export interface DataSecurityLastBackup {
  archiveFile: string
  bytes: number
  fileCount: number
  createdAt: number
  verified: boolean
}

export interface DataSecurityMissionStep {
  id: string
  title: string
  detail: string
}

export interface DataSecurityMigrationSummary {
  migrationId: string
  state: string
  startedAt: number
  updatedAt: number
  completedAt?: number
  rolledBackAt?: number
  sourceFiles?: number
  totalBytes?: number
  processedFiles?: number
  processedBytes?: number
  backupPath?: string
  backupVerified?: boolean
  failure?: { code: string; message: string; at: number }
  verificationOk?: boolean
  resumedCount?: number
  /** 最近一次回滚的真实结果（complete=false 时不能视为完整回滚）。 */
  rollback?: {
    complete: boolean
    removedFiles: number
    retained: number
    at: number
  }
}

export interface DataSecurityCleanupDetail {
  rel: string
  action: 'remove' | 'retain'
  reason?: string
}

export interface DataSecurityRecoveryMaterialStatus {
  present: boolean
  verified: boolean
  path?: string
  message: string
}

export interface DataSecurityCleanupPreflight {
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
  recoveryMaterial: DataSecurityRecoveryMaterialStatus
  storageHealth: { ok: boolean; message: string }
  details: DataSecurityCleanupDetail[]
}

export interface DataSecurityCleanupResult {
  status: 'cleaned' | 'partial' | 'nothing-to-clean' | 'blocked' | 'failed'
  retryable: boolean
  blockedReasons: string[]
  removed: number
  removedDirectories: number
  bytesFreed: number
  retained: Array<{ rel: string; reason: string; detail?: string }>
  changedFiles: number
  notVerifiedFiles: number
  unrecognizedFiles: number
  errors: Array<{ rel: string; code: string; message: string }>
  message: string
}

export interface DataSecurityRollbackPreview {
  allowed: boolean
  reasons: string[]
  migrationId: string
  state: string
  targetRoot: string
  /** 本次迁移创建、可安全删除的目标文件数量/字节数。 */
  createdFiles: number
  createdBytes: number
  /** 回滚会保留的原始明文源文件数量。 */
  preservedSourceFiles: number
  /** 归属冲突（变化/未识别/符号链接等）数量与明细。 */
  conflicts: number
  conflictDetails: Array<{ rel: string; reason: string; detail?: string }>
  ownershipManifestOk: boolean
  ownershipManifestMessage?: string
}

export interface DataSecurityChecks {
  currentMode: DataSecurityStorageMode | 'unknown'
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

export interface DataSecurityStatus {
  storageMode: DataSecurityStorageMode
  encryptionActive: boolean
  /** 唯一权威来源说明（明文配置目录 / encrypted-experiment）。 */
  authority: 'plaintext-config' | 'encrypted-experiment' | 'none'
  health: 'healthy' | 'recovery-required' | 'blocked' | 'error'
  healthMessage: string
  requiresRecovery: boolean
  recoveryReason?: string
  /** 迁移或恢复改变了权威存储，需要重启应用后才能继续写入新权威。 */
  restartRequired: boolean
  /** 是否处于隔离实验模式（仅该模式可执行加密/迁移/备份/恢复演练）。 */
  isolatedTestMode: boolean
  productionReady: boolean
  productionReasons: string[]
  keyring: DataSecurityKeyringStatus
  lastBackup?: DataSecurityLastBackup
  lastMigration?: DataSecurityMigrationSummary
  capabilities: Record<DataSecurityCapabilityId, DataSecurityCapability>
  encryptionScope: string[]
  protectionBoundaries: string[]
  recoveryMaterialNote: string
  updatedAt: number
}

export interface DataSecurityTaskSnapshot {
  taskId: string
  kind: 'export' | 'restore'
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'
  phase: string
  progress: {
    phase: string
    processedFiles?: number
    totalFiles?: number
    processedBytes?: number
    totalBytes?: number
  }
  createdAt: number
  updatedAt: number
  archiveFile: string
  error?: { code: string; message: string }
  result?: { bytes?: number; fileCount?: number; restoredFiles?: number; sessions?: number; formatVersion?: number }
  cancelOutcome?: string
  cancelRequestedAfterCommit?: boolean
}

export interface DataSecurityBackupStartInput {
  passphrase: string
  archiveFile: string
}

export interface DataSecurityRestoreStartInput {
  passphrase: string
  archiveFile: string
}

export interface DataSecurityRestoreInspectInput {
  passphrase: string
  archiveFile: string
}

export interface DataSecurityInspection {
  formatVersion: number
  storageSchemaVersion: number
  createdAt: number
  fileCount: number
  totalBytes: number
  sessions: string[]
  attachments: number
  piTranscripts: number
  changeBackups: number
  dataCategories: {
    authoritative: string[]
    derived: string[]
    temporaryExcluded: string[]
    environmentDependent: string[]
  }
  verified: true
  /** 当前安装目标目录状态（冲突/空/待验证等）。 */
  target: {
    state: string
    conflict: boolean
    message: string
    journalStatus?: string
    stagingDirs: number
  }
}

export interface DataSecurityMigrationPreflight {
  canMigrate: boolean
  reasons: string[]
  checks: DataSecurityChecks
  steps: DataSecurityMissionStep[]
}

export interface DataSecurityMigrationStartInput {
  passphrase: string
  backupFile: string
  /** 仅测试入口可用；真实用户界面不传。 */
  testAvailableDiskBytes?: number
}

export interface DataSecurityMigrationProgressEvent {
  type: 'migration-progress' | 'task-event'
  migration?: DataSecurityMigrationSummary & {
    phase?: string
    processedFiles?: number
    totalFiles?: number
    processedBytes?: number
    totalBytes?: number
  }
  task?: DataSecurityTaskSnapshot
}

export interface DataSecurityDiagnostics {
  generatedAt: number
  appVersion?: string
  platform: string
  storage: {
    mode: string
    authority: string
    health: string
    requiresRecovery: boolean
    totalFiles?: number
    totalBytes?: number
  }
  keyring: DataSecurityKeyringStatus
  migration?: DataSecurityMigrationSummary
  lastBackup?: DataSecurityLastBackup
  gates: {
    isolatedTestMode: boolean
    productionReady: boolean
    reasons: string[]
  }
  /** 脱敏诊断文本（可直接复制给支持人员；不含口令、密钥、凭据或正文）。 */
  text: string
}

export function isWeakBackupPassphrase(passphrase: unknown): boolean {
  return typeof passphrase !== 'string' || passphrase.length < 8
}
