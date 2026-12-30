import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { resolveProjectPath } from './worker-fs'

export const WORKER_COMMAND_OUTPUT_LIMIT = 200_000
const WORKER_COMMAND_CONCURRENCY = 5
const SENSITIVE_ENV_KEY = /(key|token|secret|password|passwd|auth|credential|cookie)/i

export interface WorkerCommandJob {
  id: string
  projectId: string
  command: string
  cwd: string
  startedAt: number
  endedAt?: number
  exitCode: number | null
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'timeout'
  output: string
  truncated: boolean
}

export interface WorkerCommandHooks {
  onOutput?: (job: WorkerCommandJob, chunk: string) => void
  onEnd?: (job: WorkerCommandJob) => void
}

function safeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (SENSITIVE_ENV_KEY.test(key)) continue
    env[key] = value
  }
  // 外部命令不应看到 Nioma 的接入凭据。
  delete env.NIOMA_WORKER_TOKEN
  return env
}

/** 受控命令执行：输出有界、可取消、增量读取，不向子进程传递凭据环境变量。 */
export class WorkerCommandRunner {
  private readonly jobs = new Map<string, WorkerCommandJob>()
  private readonly children = new Map<string, ChildProcess>()
  private seq = 0

  constructor(
    private readonly resolveRoot: (projectId: string) => string,
    private readonly now: () => number = Date.now,
  ) {}

  list(): WorkerCommandJob[] {
    return [...this.jobs.values()].map((job) => ({ ...job }))
  }

  get(jobId: string): WorkerCommandJob | undefined {
    const job = this.jobs.get(jobId)
    return job ? { ...job } : undefined
  }

  runningCount(): number {
    return [...this.jobs.values()].filter((job) => job.status === 'running').length
  }

  async execute(
    projectId: string,
    input: {
      command: string
      cwd?: string
      timeoutSeconds?: number
      waitSeconds?: number
    },
    hooks: WorkerCommandHooks = {},
  ): Promise<WorkerCommandJob> {
    const command = input.command?.trim()
    if (!command) throw new Error('WORKER_INVALID_INPUT: command 不能为空')
    if (command.length > 2000) throw new Error('WORKER_INVALID_INPUT: command 过长')
    if (this.runningCount() >= WORKER_COMMAND_CONCURRENCY) {
      throw new Error('WORKER_BUSY: 并发命令数已达上限')
    }
    const root = this.resolveRoot(projectId)
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new Error('WORKER_NOT_FOUND: 项目目录不存在')
    }
    const cwd = resolveProjectPath(root, input.cwd ?? '.')
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error('WORKER_NOT_FOUND: 工作目录不存在')
    const timeoutSeconds = Math.min(Math.max(Math.floor(input.timeoutSeconds ?? 300), 1), 3600)
    const waitSeconds = Math.min(Math.max(Math.floor(input.waitSeconds ?? 20), 0), 30)
    const id = `wcmd-${this.now().toString(36)}-${++this.seq}`
    const job: WorkerCommandJob = {
      id,
      projectId,
      command,
      cwd,
      startedAt: this.now(),
      exitCode: null,
      status: 'running',
      output: '',
      truncated: false,
    }
    this.jobs.set(id, job)
    if (this.jobs.size > 50) {
      const oldest = [...this.jobs.values()].find((item) => item.status !== 'running')
      if (oldest) this.jobs.delete(oldest.id)
    }

    const child = spawn(command, {
      cwd,
      shell: process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh',
      env: safeEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.children.set(id, child)
    const append = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      if (job.output.length >= WORKER_COMMAND_OUTPUT_LIMIT) {
        job.truncated = true
        return
      }
      const remaining = WORKER_COMMAND_OUTPUT_LIMIT - job.output.length
      const slice = text.length > remaining ? text.slice(0, remaining) : text
      if (slice.length < text.length) job.truncated = true
      job.output += slice
      hooks.onOutput?.(job, slice)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutSeconds * 1000)
    timer.unref?.()

    const finished = new Promise<void>((resolveFinish) => {
      const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
        clearTimeout(timer)
        this.children.delete(id)
        job.exitCode = code
        job.endedAt = this.now()
        job.status = timedOut
          ? 'timeout'
          : job.status === 'cancelled' || signal
            ? 'cancelled'
            : code === 0
              ? 'done'
              : 'failed'
        hooks.onEnd?.(job)
        resolveFinish()
      }
      child.once('error', (error) => {
        job.output += `\n[启动失败] ${error.message}`
        settle(null, null)
      })
      child.once('close', (code, signal) => settle(code, signal))
    })

    if (waitSeconds > 0) {
      await Promise.race([
        finished,
        new Promise<void>((resolveWait) => {
          const wait = setTimeout(resolveWait, waitSeconds * 1000)
          wait.unref?.()
          void finished.then(() => clearTimeout(wait))
        }),
      ])
    }
    return this.get(id) ?? job
  }

  output(jobId: string, offset = 0): {
    jobId: string
    status: WorkerCommandJob['status']
    exitCode: number | null
    output: string
    offset: number
    nextOffset?: number
    done: boolean
    truncated: boolean
  } {
    const job = this.jobs.get(jobId)
    if (!job) throw new Error('WORKER_TASK_NOT_FOUND: 命令不存在')
    const safeOffset = Math.max(Math.floor(offset), 0)
    const end = safeOffset + 8000
    const slice = job.output.slice(safeOffset, end)
    const nextOffset = end < job.output.length ? end : undefined
    return {
      jobId,
      status: job.status,
      exitCode: job.exitCode,
      output: slice,
      offset: safeOffset,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      done: job.status !== 'running',
      truncated: job.truncated,
    }
  }

  cancel(jobId: string): { jobId: string; status: WorkerCommandJob['status']; cancelled: boolean } {
    const job = this.jobs.get(jobId)
    if (!job) throw new Error('WORKER_TASK_NOT_FOUND: 命令不存在')
    const child = this.children.get(jobId)
    if (!child || job.status !== 'running') {
      return { jobId, status: job.status, cancelled: false }
    }
    job.status = 'cancelled'
    child.kill('SIGTERM')
    return { jobId, status: job.status, cancelled: true }
  }

  cancelAll(): void {
    for (const [id, child] of this.children) {
      const job = this.jobs.get(id)
      if (job) job.status = 'cancelled'
      child.kill('SIGTERM')
    }
  }
}
