import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  BackupTaskCancelOutcome,
  BackupTaskKind,
  BackupTaskPhase,
  BackupTaskSnapshot,
  BackupTaskStatus,
} from '@nioma/protocol'
import type {
  BackupTaskSpec,
  BackupTaskWorkerInbound,
  BackupTaskWorkerOutbound,
} from './backup-task-worker.ts'

export interface BackupTaskWorkerHandle {
  send(message: BackupTaskWorkerInbound): void
  onMessage(handler: (message: BackupTaskWorkerOutbound) => void): void
  onExit(handler: (code: number | null) => void): void
  kill(): void
  /** 仅隔离测试：真实 utilityProcess/子进程 PID（用于验证异常退出与清理）。 */
  readonly pid?: number
}

export type BackupTaskSpawner = (context: {
  taskId: string
  spec: BackupTaskSpec
  cancelFile: string
}) => BackupTaskWorkerHandle

interface TaskRecord {
  taskId: string
  kind: BackupTaskKind
  status: BackupTaskStatus
  phase: BackupTaskPhase
  progress: BackupTaskSnapshot['progress']
  createdAt: number
  updatedAt: number
  error?: { code: string; message: string }
  result?: BackupTaskSnapshot['result']
  cancelOutcome?: BackupTaskCancelOutcome
  cancelRequestedAfterCommit?: boolean
  cancelRequested: boolean
  workDir: string
  cancelFile: string
  archiveFile?: string
  workerPid?: number
  handle: BackupTaskWorkerHandle
  finished: boolean
  onEvent?: (snapshot: BackupTaskSnapshot) => void
}

export interface BackupTaskManagerOptions {
  spawn: BackupTaskSpawner
  now?: () => number
  workRoot?: string
  onEvent?: (snapshot: BackupTaskSnapshot) => void
}

const POST_COMMIT_PHASES: ReadonlySet<BackupTaskPhase> = new Set([
  'published',
  'final-verifying',
  'completed',
])

/**
 * 主进程侧后台备份/恢复任务管理器：只保存非敏感状态与进度计数，把实际
 * 导出/恢复交给独立 worker 进程；支持进度、可控取消、错误传播、异常退出
 * 识别与资源清理。
 */
export class BackupTaskManager {
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly now: () => number
  private readonly workRoot: string
  private readonly onEvent?: (snapshot: BackupTaskSnapshot) => void

  constructor(private readonly options: BackupTaskManagerOptions) {
    this.now = options.now ?? Date.now
    this.workRoot = options.workRoot ?? join(tmpdir(), 'nioma-backup-tasks')
    this.onEvent = options.onEvent
    mkdirSync(this.workRoot, { recursive: true, mode: 0o700 })
  }

  start(kind: BackupTaskKind, spec: BackupTaskSpec): BackupTaskSnapshot {
    const taskId = randomUUID()
    const workDir = mkdtempSync(join(this.workRoot, 'task-'))
    const cancelFile = join(workDir, 'cancel')
    const createdAt = this.now()
    const record: TaskRecord = {
      taskId,
      kind,
      status: 'queued',
      phase: 'queued',
      progress: { phase: 'queued' },
      createdAt,
      updatedAt: createdAt,
      cancelRequested: false,
      workDir,
      cancelFile,
      ...(typeof (spec as { archiveFile?: unknown }).archiveFile === 'string'
        ? { archiveFile: (spec as { archiveFile: string }).archiveFile }
        : {}),
      handle: {
        send() {},
        onMessage() {},
        onExit() {},
        kill() {},
      },
      finished: false,
    }
    this.tasks.set(taskId, record)
    try {
      const handle = this.options.spawn({ taskId, spec, cancelFile })
      record.handle = handle
      if (typeof handle.pid === 'number') record.workerPid = handle.pid
      handle.onMessage((message) => this.handleWorkerMessage(record, message))
      handle.onExit((code) => this.handleWorkerExit(record, code))
      handle.send({ type: 'run', taskId, spec, cancelFile })
      record.status = 'running'
      record.phase = 'preparing'
      this.touch(record)
    } catch (error) {
      record.finished = true
      record.status = 'failed'
      record.phase = 'failed'
      record.error = {
        code: 'BACKUP_TASK_SPAWN_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
      this.cleanupTaskDir(record)
      this.touch(record)
    }
    return this.snapshotOf(record)
  }

  get(taskId: string): BackupTaskSnapshot | null {
    const record = this.tasks.get(taskId)
    return record ? this.snapshotOf(record) : null
  }

  list(): BackupTaskSnapshot[] {
    return [...this.tasks.values()].map((record) => this.snapshotOf(record))
  }

  cancel(taskId: string): BackupTaskCancelOutcome {
    const record = this.tasks.get(taskId)
    if (!record) return 'not-found'
    if (record.finished) return 'already-finished'
    if (record.status === 'queued') {
      record.cancelRequested = true
      record.cancelOutcome = 'canceled-before-start'
      record.status = 'canceled'
      record.phase = 'canceled'
      record.finished = true
      this.safeKill(record)
      this.cleanupTaskDir(record)
      this.touch(record)
      return 'canceled-before-start'
    }
    if (POST_COMMIT_PHASES.has(record.phase)) {
      // 原子提交后取消不得删除已提交数据，也不中止最终验证。
      record.cancelRequestedAfterCommit = true
      record.cancelOutcome = 'post-commit-cannot-cancel'
      this.touch(record)
      return 'post-commit-cannot-cancel'
    }
    let outcome: BackupTaskCancelOutcome
    if (record.kind === 'export') {
      outcome = 'canceled-during-export'
    } else if (record.phase === 'before-commit' || record.phase === 'verifying-staging') {
      outcome = 'canceled-before-commit'
    } else {
      outcome = 'canceled-during-staging'
    }
    record.cancelRequested = true
    record.cancelOutcome = outcome
    record.phase = 'canceling'
    try {
      writeFileSync(record.cancelFile, `${this.now()}\n`, { mode: 0o600 })
    } catch {
      /* 取消标记写入失败时依赖 worker 完成/退出事件更新状态 */
    }
    record.handle.send({ type: 'cancel', taskId, cancelFile: record.cancelFile })
    this.touch(record)
    return outcome
  }

  /** 仅隔离测试入口：强制终止某个任务的 worker，模拟后台进程异常退出。 */
  testKillWorker(taskId: string): boolean {
    const record = this.tasks.get(taskId)
    if (!record) return false
    record.handle.kill()
    return true
  }

  /** 仅隔离测试入口：观察 worker PID、任务控制目录与活动计数。 */
  testInspect(taskId: string): {
    taskId: string
    workerPid?: number
    workDirExists: boolean
    finished: boolean
    activeCount: number
    status: BackupTaskStatus
    phase: BackupTaskPhase
    workDir: string
  } | null {
    const record = this.tasks.get(taskId)
    if (!record) return null
    if (record.workerPid === undefined && typeof record.handle.pid === 'number') {
      record.workerPid = record.handle.pid
    }
    return {
      taskId: record.taskId,
      ...(typeof record.workerPid === 'number' ? { workerPid: record.workerPid } : {}),
      workDirExists: existsSync(record.workDir),
      workDir: record.workDir,
      finished: record.finished,
      activeCount: [...this.tasks.values()].filter((item) => !item.finished).length,
      status: record.status,
      phase: record.phase,
    }
  }

  /** 应用退出/测试收尾：终止所有仍在运行的 worker 并清理任务控制目录。 */
  dispose(): void {
    for (const record of this.tasks.values()) {
      if (!record.finished) {
        this.safeKill(record)
        record.finished = true
        record.status = 'canceled'
        record.phase = 'canceled'
        if (!record.cancelOutcome) record.cancelOutcome = 'canceled-before-start'
        this.touch(record)
      }
      this.cleanupTaskDir(record)
    }
  }

  private handleWorkerMessage(record: TaskRecord, message: BackupTaskWorkerOutbound): void {
    if (message.taskId !== record.taskId) return
    if (record.workerPid === undefined && typeof record.handle.pid === 'number') {
      record.workerPid = record.handle.pid
    }
    if (message.type === 'phase') {
      record.phase = message.phase
      record.progress = { ...record.progress, phase: message.phase }
      this.touch(record)
      return
    }
    if (message.type === 'progress') {
      record.phase = message.progress.phase
      record.progress = message.progress
      this.touch(record)
      return
    }
    if (message.type === 'done') {
      record.finished = true
      if (message.ok) {
        record.status = 'succeeded'
        record.phase = 'completed'
        record.progress = { ...record.progress, phase: 'completed' }
        if (message.result) record.result = message.result
        if (record.cancelRequestedAfterCommit || record.cancelRequested) {
          record.cancelOutcome = 'post-commit-cannot-cancel'
        }
      } else if (message.canceled) {
        record.status = 'canceled'
        record.phase = 'canceled'
        record.progress = { ...record.progress, phase: 'canceled' }
        record.cancelOutcome = message.cancelOutcome ?? record.cancelOutcome ?? 'canceled-before-start'
        record.error = message.error
      } else {
        record.status = 'failed'
        record.phase = 'failed'
        record.progress = { ...record.progress, phase: 'failed' }
        if (message.error) record.error = message.error
      }
      this.cleanupTaskDir(record)
      this.touch(record)
    }
  }

  private handleWorkerExit(record: TaskRecord, code: number | null): void {
    if (record.finished) return
    record.finished = true
    record.status = 'failed'
    record.phase = 'failed'
    record.error = {
      code: 'BACKUP_TASK_WORKER_EXITED',
      message: `后台备份/恢复任务进程异常退出（退出码 ${code ?? 'unknown'}）`,
    }
    record.progress = { ...record.progress, phase: 'failed' }
    this.cleanupTaskDir(record)
    this.touch(record)
  }

  private cleanupTaskDir(record: TaskRecord): void {
    try {
      if (existsSync(record.workDir)) {
        rmSync(record.workDir, { recursive: true, force: true })
      }
    } catch {
      /* 清理失败不影响任务结果 */
    }
    // worker 被强制终止时不会执行 finally：由主进程清理该任务的归档临时文件，
    // 不触碰已原子 rename 的最终归档或其他任务文件。
    // 第二十七轮审计修复：不再按宽泛的名称前缀删除，只匹配备份写出临时文件
    // 的精确模式 `${archiveFile}.${pid}.${uuid}(.payload)?.tmp`，避免误删用户
    // 同名目录里的其他文件。
    if (record.archiveFile) {
      try {
        const dir = dirname(record.archiveFile)
        const base = basename(record.archiveFile)
        const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const tmpPattern = new RegExp(
          `^${escaped}\\.\\d+\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\\.payload)?\\.tmp$`,
        )
        if (existsSync(dir)) {
          for (const name of readdirSync(dir)) {
            if (tmpPattern.test(name)) {
              rmSync(join(dir, name), { force: true })
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  private safeKill(record: TaskRecord): void {
    try {
      record.handle.kill()
    } catch {
      /* ignore */
    }
  }

  private touch(record: TaskRecord): void {
    record.updatedAt = this.now()
    this.onEvent?.(this.snapshotOf(record))
  }

  private snapshotOf(record: TaskRecord): BackupTaskSnapshot {
    return {
      taskId: record.taskId,
      kind: record.kind,
      status: record.status,
      phase: record.phase,
      progress: { ...record.progress },
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.error ? { error: record.error } : {}),
      ...(record.result ? { result: record.result } : {}),
      ...(record.cancelOutcome ? { cancelOutcome: record.cancelOutcome } : {}),
      ...(record.cancelRequestedAfterCommit ? { cancelRequestedAfterCommit: true } : {}),
    }
  }
}
