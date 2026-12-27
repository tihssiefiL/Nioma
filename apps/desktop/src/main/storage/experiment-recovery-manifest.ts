/**
 * 恢复归档 manifest、数据分类与格式常量（第二十四轮从 experiment-recovery 拆出）。
 * 公共导出保持兼容：experiment-recovery.ts 仍重新导出这些公开常量与类型。
 */
export const EXPERIMENT_RECOVERY_FORMAT = 'nioma-experiment-recovery'
export const EXPERIMENT_RECOVERY_VERSION = 2
export const EXPERIMENT_RECOVERY_SCHEMA_VERSION = 1
export const RECOVERY_DEFAULT_MAX_FILES = 200_000
export const RECOVERY_DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
export const RECOVERY_DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024

export const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const SAFE_ATTACHMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const SHA256_HEX = /^[0-9a-f]{64}$/

export const STORE_AREAS = [
  'references',
  'library',
  'ui',
  'git-drafts',
  'skills',
  'logs-terminal',
  'audit',
] as const
export type StoreArea = (typeof STORE_AREAS)[number]

export const CONTROL_FILES = new Set(['manifest.json', 'format.json'])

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

