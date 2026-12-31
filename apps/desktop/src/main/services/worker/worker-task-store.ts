import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  WORKER_TASK_HISTORY_LIMIT,
  isTerminalWorkerStatus,
  isWorkerTaskStatus,
  normalizeWorkerTaskInput,
  sanitizeWorkerSourceLabel,
  type WorkerMessage,
  type WorkerTask,
  type WorkerTaskInput,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

interface WorkerTaskFile {
  version: 1
  tasks: WorkerTask[]
}

const ACTIVE_STATUSES = new Set([
  'queued',
  'running',
  'waiting_approval',
  'waiting_input',
  'pausing',
  'resuming',
])

/**
 * 外部任务存储：与 schedules 同构的单 JSON 文件。
 *
 * 启动时把上次遗留的活跃任务标成 interrupted：进程重启后那一轮不可能还在跑，
 * 与定时任务「不补跑」的原则一致——由控制端决定是否重试，而不是替它重放。
 */
export class WorkerTaskStore {
  private tasks: WorkerTask[] = []

  constructor(private readonly file: string = join(getConfigDir(), 'worker-tasks.json')) {
    this.load()
  }

  /** 最新在前。 */
  list(): WorkerTask[] {
    return [...this.tasks]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((task) => cloneTask(task))
  }

  get(id: string): WorkerTask | undefined {
    const found = this.tasks.find((task) => task.id === id)
    return found ? cloneTask(found) : undefined
  }

  findByRunId(runId: string): WorkerTask | undefined {
    const found = this.tasks.find((task) => task.runId === runId)
    return found ? cloneTask(found) : undefined
  }

  findBySession(sessionId: string): WorkerTask | undefined {
    const matches = this.tasks
      .filter((task) => task.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
    const found = matches[0]
    return found ? cloneTask(found) : undefined
  }

  create(
    input: WorkerTaskInput,
    now = Date.now(),
    options: { sessionId?: string; origin?: 'task' | 'session'; sourceLabel?: string } = {},
  ): WorkerTask {
    const normalized = normalizeWorkerTaskInput(input)
    const sourceLabel = sanitizeWorkerSourceLabel(options.sourceLabel)
    const task: WorkerTask = {
      id: `wt-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      projectId: normalized.projectId,
      input: normalized,
      status: 'queued',
      attempt: 1,
      createdAt: now,
      messages: [],
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
    }
    this.tasks = [...this.tasks, task]
    this.prune()
    this.save()
    return cloneTask(task)
  }

  update(id: string, patch: Partial<WorkerTask>): WorkerTask | undefined {
    const previous = this.tasks
    let updated: WorkerTask | undefined
    this.tasks = this.tasks.map((task) => {
      if (task.id !== id) return task
      updated = { ...task, ...patch }
      return updated
    })
    if (!updated) return undefined
    try {
      this.save()
    } catch (error) {
      // 落盘失败回滚内存，保证终态结算失败补偿时任务仍可被重新结算。
      this.tasks = previous
      throw error
    }
    return cloneTask(updated)
  }

  appendMessage(id: string, message: WorkerMessage): WorkerTask | undefined {
    const current = this.tasks.find((task) => task.id === id)
    if (!current) return undefined
    return this.update(id, { messages: [...current.messages, message] })
  }

  /** 超出历史上限时丢最旧的已结束任务；活跃任务永远保留。 */
  private prune(): void {
    if (this.tasks.length <= WORKER_TASK_HISTORY_LIMIT) return
    const ordered = [...this.tasks].sort((a, b) => a.createdAt - b.createdAt)
    let overflow = this.tasks.length - WORKER_TASK_HISTORY_LIMIT
    const dropped = new Set<string>()
    for (const task of ordered) {
      if (overflow <= 0) break
      if (!isTerminalWorkerStatus(task.status)) continue
      dropped.add(task.id)
      overflow -= 1
    }
    if (dropped.size > 0) this.tasks = this.tasks.filter((task) => !dropped.has(task.id))
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<WorkerTaskFile>
      const raw = Array.isArray(parsed.tasks) ? parsed.tasks : []
      this.tasks = raw
        .filter((task): task is WorkerTask => typeof task?.id === 'string' && typeof task.projectId === 'string')
        .map((task) => {
          const status = isWorkerTaskStatus(task.status) ? task.status : 'interrupted'
          const base: WorkerTask = {
            id: task.id,
            projectId: task.projectId,
            input: normalizeWorkerTaskInput(task.input ?? ({} as WorkerTaskInput)),
            status,
            attempt: typeof task.attempt === 'number' && task.attempt > 0 ? task.attempt : 1,
            createdAt: typeof task.createdAt === 'number' ? task.createdAt : Date.now(),
            messages: Array.isArray(task.messages) ? task.messages : [],
            ...(task.sessionId ? { sessionId: task.sessionId } : {}),
            ...(task.runId ? { runId: task.runId } : {}),
            ...(typeof task.startedAt === 'number' ? { startedAt: task.startedAt } : {}),
            ...(typeof task.finishedAt === 'number' ? { finishedAt: task.finishedAt } : {}),
            ...(task.error ? { error: task.error } : {}),
            ...(task.awaitingApproval ? { awaitingApproval: task.awaitingApproval } : {}),
            ...(task.result ? { result: task.result } : {}),
            ...(typeof task.pausedAt === 'number' ? { pausedAt: task.pausedAt } : {}),
            ...(task.origin ? { origin: task.origin } : {}),
            ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
            ...(task.progress ? { progress: task.progress } : {}),
          }
          // 已暂停的任务跨重启保留，等待控制端/用户恢复。
          if (base.status === 'paused') return base
          if (!ACTIVE_STATUSES.has(base.status)) return base
          // 旧审批/交互请求随进程退出失效：不能跨重启继续等待或自动通过。
          const { awaitingApproval: _staleApproval, ...rest } = base
          // 正在暂停中的任务在重启后直接视为已暂停，可从检查点恢复。
          if (base.status === 'pausing') {
            return {
              ...rest,
              status: 'paused' as const,
              pausedAt: base.pausedAt ?? Date.now(),
              checkpoint:
                base.checkpoint ??
                {
                  taskId: base.id,
                  ...(base.sessionId ? { sessionId: base.sessionId } : {}),
                  ...(base.runId ? { runId: base.runId } : {}),
                  attempt: base.attempt,
                  savedAt: Date.now(),
                  changedFiles: [],
                  completedSteps: 0,
                  resumePrompt: '任务在暂停过程中应用重启，请从已有进度继续。',
                },
            }
          }
          return {
            ...rest,
            status: 'interrupted' as const,
            finishedAt: base.finishedAt ?? base.startedAt ?? base.createdAt,
            error: '应用重启，任务中断',
          }
        })
    } catch {
      // 文件损坏不覆盖：按空列表处理，任务历史丢失但应用可用。
      this.tasks = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: WorkerTaskFile = { version: 1, tasks: this.tasks }
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(temp, this.file)
  }
}

function cloneTask(task: WorkerTask): WorkerTask {
  return {
    ...task,
    input: {
      ...task.input,
      ...(task.input.acceptanceCriteria ? { acceptanceCriteria: [...task.input.acceptanceCriteria] } : {}),
    },
    messages: task.messages.map((message) => ({ ...message })),
    ...(task.awaitingApproval ? { awaitingApproval: { ...task.awaitingApproval } } : {}),
    ...(task.progress ? { progress: { ...task.progress } } : {}),
    ...(task.checkpoint
      ? {
          checkpoint: {
            ...task.checkpoint,
            changedFiles: [...task.checkpoint.changedFiles],
          },
        }
      : {}),
    ...(task.result
      ? {
          result: {
            ...task.result,
            changedFiles: [...task.result.changedFiles],
            verification: task.result.verification.map((check) => ({ ...check })),
            ...(task.result.usage ? { usage: { ...task.result.usage } } : {}),
          },
        }
      : {}),
  }
}
