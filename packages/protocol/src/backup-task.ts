/**
 * 加密备份/恢复后台任务协议（第二十四轮）。
 *
 * 大容量导出与恢复在独立 utilityProcess/子进程中执行；主进程与渲染层只接收
 * 进度计数与最终状态，不传输口令、密钥或用户正文。本轮只开放内部测试入口，
 * 不开放正式用户设置开关。
 */
export const BACKUP_TASK_IPC = {
  LIST: 'backup-task:list',
  STATUS: 'backup-task:status',
  CANCEL: 'backup-task:cancel',
  EVENT: 'backup-task:event',
  /**
   * 仅限隔离实验测试入口（主进程只在未打包 + isolated-test 模式下注册；
   * 正式环境不存在这些 handler，不是正式任务执行入口）。
   */
  START: 'backup-task:start',
  TEST_KILL: 'backup-task:testKill',
  TEST_INFO: 'backup-task:testInfo',
} as const

export type BackupTaskIpcChannel = (typeof BACKUP_TASK_IPC)[keyof typeof BACKUP_TASK_IPC]

export type BackupTaskKind = 'export' | 'restore'

export type BackupTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export type BackupTaskPhase =
  | 'queued'
  | 'preparing'
  | 'scanning'
  | 'collecting'
  | 'staging'
  | 'writing-archive'
  | 'verifying-staging'
  | 'verifying-archive'
  | 'before-commit'
  | 'published'
  | 'final-verifying'
  | 'completed'
  | 'canceling'
  | 'canceled'
  | 'failed'

/** 取消结果：明确区分导出中、staging 中、提交前与提交后取消。 */
export type BackupTaskCancelOutcome =
  | 'canceled-before-start'
  | 'canceled-during-export'
  | 'canceled-during-staging'
  | 'canceled-before-commit'
  | 'post-commit-cannot-cancel'
  | 'already-finished'
  | 'not-found'

export interface BackupTaskProgress {
  phase: BackupTaskPhase
  processedFiles?: number
  totalFiles?: number
  processedBytes?: number
  totalBytes?: number
}

export interface BackupTaskResultSummary {
  /** 归档字节数（导出）或恢复文件数量（恢复）。 */
  bytes?: number
  fileCount?: number
  restoredFiles?: number
  sessions?: number
  formatVersion?: number
}

/** 隔离测试入口启动参数（正式环境不可用）。 */
export interface BackupTaskStartInput {
  kind: BackupTaskKind
  /** 导出为源安装根目录；恢复为目标安装根目录。 */
  rootDir: string
  archiveFile: string
  passphrase: string
  /** 仅隔离测试：在指定阶段暂停，用于验证取消/退出竞态。 */
  testPauseAtPhase?: BackupTaskPhase
  testPauseMs?: number
  /** 仅隔离测试：覆盖测试根密钥（验证密钥不可用）。 */
  testRootKeyHex?: string
}

export interface BackupTaskTestInfo {
  taskId: string
  workerPid?: number
  workDirExists: boolean
  finished: boolean
  activeCount: number
  status: BackupTaskStatus
  phase: BackupTaskPhase
  /** 仅隔离测试：任务控制目录路径（退出清理验证）。 */
  workDir?: string
}

export interface BackupTaskSnapshot {
  taskId: string
  kind: BackupTaskKind
  status: BackupTaskStatus
  phase: BackupTaskPhase
  progress: BackupTaskProgress
  createdAt: number
  updatedAt: number
  error?: { code: string; message: string }
  result?: BackupTaskResultSummary
  cancelOutcome?: BackupTaskCancelOutcome
  /** 是否收到提交后取消请求（仅记录，不中止已发布恢复）。 */
  cancelRequestedAfterCommit?: boolean
}

export function isBackupTaskKind(value: unknown): value is BackupTaskKind {
  return value === 'export' || value === 'restore'
}

export function isBackupTaskCancelOutcome(value: unknown): value is BackupTaskCancelOutcome {
  return (
    value === 'canceled-before-start' ||
    value === 'canceled-during-export' ||
    value === 'canceled-during-staging' ||
    value === 'canceled-before-commit' ||
    value === 'post-commit-cannot-cancel' ||
    value === 'already-finished' ||
    value === 'not-found'
  )
}

/** 取消结果是否意味着目标任务已进入不可中止阶段。 */
export function isCancelRejectedOutcome(outcome: BackupTaskCancelOutcome): boolean {
  return (
    outcome === 'post-commit-cannot-cancel' ||
    outcome === 'already-finished' ||
    outcome === 'not-found'
  )
}
