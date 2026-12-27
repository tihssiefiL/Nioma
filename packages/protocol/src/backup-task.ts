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
