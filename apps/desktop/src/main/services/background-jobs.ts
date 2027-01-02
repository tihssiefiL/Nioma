import { describeError } from '@nioma/protocol'

/**
 * In-memory background jobs.
 *
 * A job is a command that outlives the tool call which started it. The store
 * owns the status, the bounded output buffer and the abort signal; how the
 * command actually runs is injected by the runtime, so policy, approval and the
 * sandbox stay in exactly one place (`granted-bash`).
 *
 * Deliberately memory-only: a job dies with the app. Persisting a live process
 * across restarts would require a supervisor and an output log with its own
 * recovery contract; until that exists, saying "jobs do not survive a restart"
 * is honest and cheap.
 */

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled'

export interface JobSnapshot {
  id: string
  sessionId: string
  command: string
  status: JobStatus
  startedAt: number
  finishedAt?: number
  /** 开头被丢弃的字符数（输出超过保留上限时）。 */
  droppedChars: number
  /** 当前保留的字符数。 */
  size: number
  /** 失败原因；取消与成功都没有。 */
  error?: string
}

export interface JobOutput {
  job: JobSnapshot
  /** 从 offset 开始保留的内容。 */
  output: string
  /** 下次读取应传的 offset。 */
  nextOffset: number
  /** 读取起点因超出保留范围被前移时，这里给出实际起点。 */
  skipped: number
}

export interface StartJobInput {
  id: string
  sessionId: string
  command: string
  /**
   * Run the command. `onChunk` appends streamed output; the promise settles
   * when the command ends. Rejection = failure (not cancellation).
   */
  run: (signal: AbortSignal, onChunk: (text: string) => void) => Promise<void>
}

export interface BackgroundJobsOptions {
  /** 每个作业保留的字符上限；超出部分从头丢弃。 */
  maxChars?: number
  /** 一个会话同时运行的作业上限。 */
  maxRunningPerSession?: number
  now?: () => number
}

/** 保留 256K 字符：足够读完一次构建日志，又不至于把主进程内存拖垮。 */
export const DEFAULT_JOB_MAX_CHARS = 256_000
/** 一个会话最多同时跑 3 个作业：再多就不是“后台”而是难以管理的并发了。 */
export const DEFAULT_MAX_RUNNING_JOBS = 3
/** 一次读取返回的字符上限；完整内容可以按 offset 分段取。 */
export const JOB_READ_LIMIT = 8_000
/**
 * 保留多少个已结束的作业。
 *
 * 作业表只增不减会让长时间运行的会话慢慢吃内存；但立刻删掉又会让“刚才那个
 * 跑完了吗”无从查起。所以只保留最近 N 个已结束的，运行中的永不回收。
 */
export const MAX_RETAINED_JOBS = 20

interface JobEntry {
  snapshot: JobSnapshot
  chunks: string[]
  /** 已保留内容的起始 offset（等于被丢弃的字符数）。 */
  base: number
  controller: AbortController
  settled: boolean
}

export class BackgroundJobs {
  private readonly jobs = new Map<string, JobEntry>()
  private readonly maxChars: number
  private readonly maxRunningPerSession: number
  private readonly now: () => number

  constructor(options: BackgroundJobsOptions = {}) {
    this.maxChars = options.maxChars ?? DEFAULT_JOB_MAX_CHARS
    this.maxRunningPerSession = options.maxRunningPerSession ?? DEFAULT_MAX_RUNNING_JOBS
    this.now = options.now ?? Date.now
  }

  /**
   * Start a job and return immediately.
   *
   * The command runs detached from the tool call: this method does not await
   * `run`. A command that never exits keeps its job in `running` until the user
   * cancels it or the app quits.
   */
  start(input: StartJobInput): JobSnapshot {
    if (this.jobs.has(input.id)) {
      throw new Error(`作业 ${input.id} 已存在`)
    }
    if (this.runningCount(input.sessionId) >= this.maxRunningPerSession) {
      throw new Error(
        describeError('JOB_LIMIT_REACHED', `最多同时运行 ${this.maxRunningPerSession} 个`),
      )
    }

    const controller = new AbortController()
    const entry: JobEntry = {
      snapshot: {
        id: input.id,
        sessionId: input.sessionId,
        command: input.command,
        status: 'running',
        startedAt: this.now(),
        droppedChars: 0,
        size: 0,
      },
      chunks: [],
      base: 0,
      controller,
      settled: false,
    }
    this.jobs.set(input.id, entry)

    void input
      .run(controller.signal, (text) => this.append(entry, text))
      .then(
        () => this.settle(entry, 'done'),
        (error: unknown) => {
          // A cancelled job was aborted on purpose; its rejection is not a failure.
          this.settle(
            entry,
            controller.signal.aborted ? 'cancelled' : 'failed',
            controller.signal.aborted
              ? undefined
              : error instanceof Error
                ? error.message
                : String(error),
          )
        },
      )

    return { ...entry.snapshot }
  }

  /** One job's snapshot, or undefined when the id is unknown. */
  get(id: string): JobSnapshot | undefined {
    const entry = this.jobs.get(id)
    return entry ? { ...entry.snapshot } : undefined
  }

  /** 进程内作业的聚合计数，供诊断使用。 */
  stats(): { total: number; running: number } {
    let running = 0
    for (const entry of this.jobs.values()) {
      if (entry.snapshot.status === 'running') running += 1
    }
    return { total: this.jobs.size, running }
  }

  /** 项目概览只返回命令摘要，不传输出、错误详情和其他会话的作业。 */
  forSessions(ids: ReadonlySet<string>): import('@nioma/protocol').ProjectJob[] {
    return [...this.jobs.values()]
      .map(entry => entry.snapshot)
      .filter(job => ids.has(job.sessionId))
      .map(({ id, sessionId, command, startedAt, finishedAt, status }) => ({
        id, sessionId, command: command.slice(0, 200), startedAt, finishedAt, status,
      }))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  /** All jobs of a session, newest first. */
  list(sessionId: string): JobSnapshot[] {
    return [...this.jobs.values()]
      .filter((entry) => entry.snapshot.sessionId === sessionId)
      .sort((a, b) => b.snapshot.startedAt - a.snapshot.startedAt)
      .map((entry) => ({ ...entry.snapshot }))
  }

  /**
   * Read output from an offset.
   *
   * `skipped` tells the caller its offset fell behind the retained window, so
   * the model learns the beginning is gone instead of assuming it read it all.
   * At most {@link JOB_READ_LIMIT} characters come back; a larger remainder has
   * to be fetched with the returned `nextOffset`.
   */
  output(id: string, offset = 0, sessionId?: string): JobOutput | undefined {
    const entry = this.owned(id, sessionId)
    if (!entry) return undefined

    const text = entry.chunks.join('')
    const requested = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0
    const start = Math.max(entry.base, Math.min(requested, entry.base + text.length))
    const skipped = start - requested
    const slice = text.slice(start - entry.base)
    const output = slice.slice(0, JOB_READ_LIMIT)

    return {
      job: { ...entry.snapshot },
      output,
      nextOffset: start + output.length,
      skipped: skipped > 0 ? skipped : 0,
    }
  }

  /**
   * Cancel a job: abort its signal (the bash tool kills the process tree) and
   * mark it cancelled right away, so a slow teardown cannot look like success.
   */
  cancel(id: string, sessionId?: string): JobSnapshot | undefined {
    const entry = this.owned(id, sessionId)
    if (!entry) return undefined
    if (!entry.settled) {
      entry.controller.abort()
      this.settle(entry, 'cancelled')
    }
    return { ...entry.snapshot }
  }

  /** Abort everything; called when the runtime shuts down. */
  cancelAll(): void {
    for (const entry of this.jobs.values()) {
      if (!entry.settled) {
        entry.controller.abort()
        this.settle(entry, 'cancelled')
      }
    }
  }

  /** 取消指定会话仍在运行的后台作业（会话删除时清理），返回被取消的数量。 */
  cancelSession(sessionId: string): number {
    let cancelled = 0
    for (const entry of this.jobs.values()) {
      if (entry.snapshot.sessionId !== sessionId || entry.settled) continue
      entry.controller.abort()
      this.settle(entry, 'cancelled')
      cancelled += 1
    }
    return cancelled
  }

  /**
   * 取作业并校验归属。
   *
   * 作业 id 是随机串，但“猜不到”不是权限边界：子会话与主会话共享同一个运行时
   * 进程，不校验归属的话，一个子会话能读到另一个会话的命令输出。
   */
  private owned(id: string, sessionId?: string): JobEntry | undefined {
    const entry = this.jobs.get(id)
    if (!entry) return undefined
    if (sessionId !== undefined && entry.snapshot.sessionId !== sessionId) return undefined
    return entry
  }

  private runningCount(sessionId: string): number {
    let count = 0
    for (const entry of this.jobs.values()) {
      if (entry.snapshot.sessionId === sessionId && entry.snapshot.status === 'running') count += 1
    }
    return count
  }

  private settle(entry: JobEntry, status: JobStatus, error?: string): void {
    // A cancelled job may reject after being settled; keep the first verdict.
    if (entry.settled) return
    entry.settled = true
    entry.snapshot = {
      ...entry.snapshot,
      status,
      finishedAt: this.now(),
      ...(error ? { error } : {}),
    }
    this.pruneFinished()
  }

  /** 只回收已结束的作业，按结束时间从旧到新，直到回到上限以内。 */
  private pruneFinished(): void {
    const finished = [...this.jobs.values()]
      .filter((entry) => entry.settled)
      .sort((a, b) => (a.snapshot.finishedAt ?? 0) - (b.snapshot.finishedAt ?? 0))
    let excess = finished.length - MAX_RETAINED_JOBS
    for (const entry of finished) {
      if (excess <= 0) break
      this.jobs.delete(entry.snapshot.id)
      excess -= 1
    }
  }

  /** Append streamed output, dropping the oldest characters past the bound. */
  private append(entry: JobEntry, text: string): void {
    if (!text || entry.settled) return
    entry.chunks.push(text)
    entry.snapshot = { ...entry.snapshot, size: entry.snapshot.size + text.length }

    let overflow = entry.snapshot.size - this.maxChars
    while (overflow > 0 && entry.chunks.length > 0) {
      const first = entry.chunks[0] ?? ''
      if (first.length <= overflow) {
        entry.chunks.shift()
        entry.base += first.length
        entry.snapshot = { ...entry.snapshot, droppedChars: entry.base, size: entry.snapshot.size - first.length }
        overflow -= first.length
        continue
      }
      const cut = first.slice(overflow)
      entry.chunks[0] = cut
      entry.base += overflow
      entry.snapshot = { ...entry.snapshot, droppedChars: entry.base, size: entry.snapshot.size - overflow }
      overflow = 0
    }
  }
}
