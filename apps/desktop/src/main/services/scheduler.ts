import { nextRunAt, type Schedule, type ScheduleRun } from '@nioma/protocol'
import type { ScheduleStore } from './schedule-store'

export interface SchedulerDeps {
  store: ScheduleStore
  /** 真正起一轮对话；抛错即视为本次失败。 */
  run: (schedule: Schedule) => Promise<{ sessionId: string; runId: string }>
  /** 该会话是否正在运行；忙时跳过，不排队（排队会让任务越积越多）。 */
  isBusy: (sessionId?: string) => boolean
  now?: () => number
  tickMs?: number
  onChanged?: () => void
}

/** 定时器轮询间隔：够准，又不至于每秒扫一遍。 */
const DEFAULT_TICK_MS = 30_000

/**
 * 本地定时器。
 *
 * 只在应用运行时存在：没有守护进程，也不承诺“关机期间漏掉的补跑”。漏掉的
 * 触发在恢复时按“下一次”重算，而不是一次性补一堆——补跑既有延迟也有副作用。
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  /**
   * 正在启动中的任务。
   *
   * `isBusy` 依赖运行时的 `run.started` 事件，而事件到达前有一个窗口：定时扫描
   * 与「立即运行」在这段时间里都可能各触发一次。用本地集合把窗口闭上，比让
   * 一个任务在同一秒跑两遍便宜得多。
   */
  private readonly starting = new Set<string>()
  private readonly now: () => number

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? DEFAULT_TICK_MS)
    // 启动时先看一次：应用刚打开，到点但还没跑的任务不该等到下一个整分钟。
    void this.tick()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * 扫一遍到期任务。导出用于测试；重复进入会被忽略，避免上一轮还没跑完又叠一轮。
   */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const now = this.now()
      for (const schedule of this.deps.store.list()) {
        if (!schedule.enabled || schedule.nextRunAt > now) continue
        await this.fire(schedule, now)
      }
    } finally {
      this.ticking = false
    }
  }

  /** 运行结束后结算记录；由主进程在收到 run.finished 时调用。 */
  settle(runId: string, ok: boolean, note?: string): void {
    this.deps.store.settleRun(runId, ok ? 'done' : 'failed', note, this.now())
    this.deps.onChanged?.()
  }

  /** 手动“立即运行”：不推进既定排期，只多一条运行记录。 */
  async runNow(id: string): Promise<void> {
    const schedule = this.deps.store.get(id)
    if (!schedule) throw new Error('定时任务不存在，请刷新列表')
    await this.execute(schedule, null, this.now())
  }

  /** 这个任务此刻是否正在启动或运行（含运行时事件尚未到达的窗口）。 */
  isStarting(scheduleId: string): boolean {
    return this.starting.has(scheduleId)
  }

  private async fire(schedule: Schedule, now: number): Promise<void> {
    // 先把下一次排期推进，再执行：即使执行失败或进程中途退出，也不会在同一
    // 个时间点上反复触发。
    await this.execute(schedule, nextRunAt(schedule, now), now)
  }

  private async execute(schedule: Schedule, next: number | null, now: number): Promise<void> {
    // 同一个任务不允许有两个启动中的请求：定时扫描与「立即运行」会撞在一起。
    if (this.starting.has(schedule.id)) {
      if (next !== null) this.deps.store.advance(schedule.id, next, undefined, now)
      this.deps.store.pushRun(schedule.id, skipped('上一次触发还在启动，本次跳过', now))
      this.deps.onChanged?.()
      return
    }
    this.starting.add(schedule.id)
    try {
      await this.runOnce(schedule, next, now)
    } finally {
      this.starting.delete(schedule.id)
    }
  }

  private async runOnce(schedule: Schedule, next: number | null, now: number): Promise<void> {
    if (next !== null) this.deps.store.advance(schedule.id, next, undefined, now)

    if (this.deps.isBusy(schedule.sessionId)) {
      this.deps.store.pushRun(schedule.id, skipped('会话正在运行，本次跳过', now))
      this.deps.onChanged?.()
      return
    }

    const startedAt = now
    try {
      const { sessionId, runId } = await this.deps.run(schedule)
      // 记住目标会话，下次复用同一段对话。
      if (sessionId !== schedule.sessionId) {
        this.deps.store.advance(schedule.id, next ?? schedule.nextRunAt, sessionId, now)
      }
      this.deps.store.pushRun(schedule.id, {
        startedAt,
        status: 'running',
        sessionId,
        runId,
      })
    } catch (error) {
      this.deps.store.pushRun(schedule.id, {
        startedAt,
        finishedAt: this.now(),
        status: 'failed',
        note: error instanceof Error ? error.message : String(error),
      })
    }
    this.deps.onChanged?.()
  }
}

function skipped(note: string, now: number): ScheduleRun {
  return { startedAt: now, finishedAt: now, status: 'skipped', note }
}
