import {
  nextRunAt,
  resolveTaskResult,
  type Schedule,
  type ScheduleRun,
  type ScheduleRunNowResult,
  type TaskResult,
  type TaskResultChangeLike,
  type TurnDeliverable,
  type TurnOutcomeSummary,
} from '@nioma/protocol'
import type { ScheduleStore } from './schedule-store'

export interface SchedulerDeps {
  store: ScheduleStore
  /** 真正起一轮对话；抛错即视为本次失败。 */
  run: (schedule: Schedule) => Promise<{ sessionId: string; runId: string; saveReply?: (text: string) => string }>
  /** 该会话是否正在运行；忙时跳过，不排队（排队会让任务越积越多）。 */
  isBusy: (sessionId?: string) => boolean
  /**
   * 工作区待重新绑定/授权时的阻塞原因；返回非空时暂停该任务且不执行。
   * 缺省视为工作区可用（兼容既有测试与通用任务）。
   */
  workspaceBlockedReason?: (schedule: Schedule) => string | null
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
  /** 记录存储曾因密钥不可用/损坏不可读；恢复后先跳过错过触发，不补跑有副作用任务。 */
  private storeUnavailableSeen = false
  /**
   * 正在启动中的任务。
   *
   * `isBusy` 依赖运行时的 `run.started` 事件，而事件到达前有一个窗口：定时扫描
   * 与「立即运行」在这段时间里都可能各触发一次。用本地集合把窗口闭上，比让
   * 一个任务在同一秒跑两遍便宜得多。
   */
  private readonly exports = new Map<
    string,
    { schedule: Schedule; save: (text: string) => string; savedNote?: string }
  >()
  private readonly starting = new Set<string>()
  private readonly now: () => number

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? DEFAULT_TICK_MS)
    // 启动时先对账：应用关闭期间错过的触发不补跑，推进到下一次并记一条 skipped。
    this.sweepMissedOnStart()
  }

  /**
   * 应用关闭期间错过的触发：不补跑（避免用户不在场时集中产生副作用），
   * 但必须留下记录并把排期推进到下一次。
   */
  private sweepMissedOnStart(): void {
    try {
      const now = this.now()
      let changed = false
      for (const schedule of this.deps.store.list()) {
        if (!schedule.enabled || schedule.nextRunAt > now) continue
        this.deps.store.advance(schedule.id, nextRunAt(schedule, now), undefined, now)
        this.deps.store.pushRun(
          schedule.id,
          skipped('应用关闭期间错过触发，本次跳过', now),
        )
        changed = true
      }
      if (changed) this.deps.onChanged?.()
    } catch {
      // 存储不可用（密钥锁定/损坏/blocked）：不补跑、不当作空列表。
      this.storeUnavailableSeen = true
    }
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
      let schedules: Schedule[]
      try {
        schedules = this.deps.store.list()
      } catch {
        this.storeUnavailableSeen = true
        return
      }
      if (this.storeUnavailableSeen) {
        // 存储恢复可用：先把不可用期间错过的触发记为 skipped 并推进排期，
        // 不未经确认补跑有副作用的定时任务。
        this.storeUnavailableSeen = false
        this.sweepMissedOnStart()
        try {
          schedules = this.deps.store.list()
        } catch {
          this.storeUnavailableSeen = true
          return
        }
      }
      const now = this.now()
      // 前一个任务启动期间，后续任务可能已被删除、暂停或改期。
      for (const { id } of schedules) {
        const schedule = this.deps.store.get(id)
        if (!schedule?.enabled || schedule.nextRunAt > now) continue
        await this.fire(schedule, now)
      }
    } catch {
      // 存储中途不可用：停止本轮，下一次 tick 重试；恢复后走错过跳过逻辑。
      this.storeUnavailableSeen = true
    } finally {
      this.ticking = false
    }
  }

  /**
   * 运行结束后结算记录；由主进程在收到 run.finished 时调用。
   *
   * 第十五轮：不再仅凭 ok/生命周期 done 判定任务完成，统一通过 resolveTaskResult
   * 消费结构化 outcome / 交付物对账结果；旧调用不传 details 时仍保持二元语义兼容。
   */
  settle(
    runId: string,
    ok: boolean,
    note?: string,
    text = '',
    details: {
      status?: 'done' | 'stopped' | 'failed'
      outcome?: TurnOutcomeSummary
      changes?: readonly TaskResultChangeLike[]
      deliverables?: readonly TurnDeliverable[]
      /** 结构化运行错误（第二十一轮）：让调度记录得到可读中断原因。 */
      error?: import('@nioma/protocol').RunErrorInfo
      /** 调用方已计算的统一结果，优先使用。 */
      result?: TaskResult
    } = {},
  ): boolean {
    const pending = this.exports.get(runId)
    try {
      const lifecycleStatus = details.status ?? (ok ? 'done' : 'failed')
      // 旧调用（测试 / 老入口）没有结构化 details 时保持二元语义兼容；
      // 生产链路（main/index.ts）总会传入 result 或 outcome。
      const hasStructured =
        details.result !== undefined ||
        details.status !== undefined ||
        details.outcome !== undefined ||
        details.changes !== undefined ||
        details.deliverables !== undefined
      const result = hasStructured
        ? (details.result ??
          resolveTaskResult({
            status: lifecycleStatus,
            ...(details.outcome ? { outcome: details.outcome } : {}),
            text,
            ...(details.changes ? { changes: details.changes } : {}),
            ...(details.deliverables ? { deliverables: details.deliverables } : {}),
            ...(details.error ? { error: details.error } : {}),
            ...(note ? { failureReason: note } : {}),
          }))
        : undefined
      if (result && (lifecycleStatus !== 'done' || !result.succeeded)) {
        ok = false
        if (!note?.trim()) note = result.reason
      }
      if (ok && pending) {
        const before = pending.schedule
        const current = this.deps.store.get(before.id)
        if (current) {
          try {
            if (current.output !== before.output || current.directory !== before.directory ||
              current.projectId !== before.projectId || current.sessionId !== before.sessionId ||
              current.filename !== before.filename) throw new Error('任务保存设置已更改')
            // 导出文件写入成功后缓存结果：结算落盘失败补偿时不得重复生成报告。
            if (pending.savedNote === undefined) {
              pending.savedNote = '已保存至 ' + pending.save(text)
            }
            note = pending.savedNote
          } catch (error) {
            ok = false
            note = '回复保留在会话中，文件保存失败：' + (error instanceof Error ? error.message : String(error))
          }
        }
      }
      this.deps.store.settleRun(runId, ok ? 'done' : 'failed', note, this.now(), {
        ...(result ? { resultKind: result.kind } : {}),
        ...(details.outcome ? { outcome: details.outcome } : {}),
      })
      this.exports.delete(runId)
      this.deps.onChanged?.()
      return true
    } catch {
      // 存储不可用（密钥锁定/损坏/blocked）：保留会话回复，但向上返回失败，
      // 由终态结算状态机保留 pending-recovery 并在后续补偿，不静默吞掉。
      this.storeUnavailableSeen = true
      return false
    }
  }

  /** 手动“立即运行”：不推进既定排期，只多一条运行记录，并返回真实启动结果。 */
  async runNow(id: string): Promise<ScheduleRunNowResult> {
    const schedule = this.deps.store.get(id)
    if (!schedule) throw new Error('定时任务不存在，请刷新列表')
    return this.execute(schedule, null, this.now())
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

  private async execute(
    schedule: Schedule,
    next: number | null,
    now: number,
  ): Promise<ScheduleRunNowResult> {
    // 同一个任务不允许有两个启动中的请求：定时扫描与「立即运行」会撞在一起。
    if (this.starting.has(schedule.id)) {
      if (next !== null) this.deps.store.advance(schedule.id, next, undefined, now)
      const note = '上一次触发还在启动，本次跳过'
      this.deps.store.pushRun(schedule.id, skipped(note, now))
      this.deps.onChanged?.()
      return { status: 'skipped', note }
    }
    this.starting.add(schedule.id)
    try {
      return await this.runOnce(schedule, next, now)
    } finally {
      this.starting.delete(schedule.id)
    }
  }

  /** 跨安装恢复/工作区待授权保护：暂停而不是反复失败重试。 */
  private pauseForAuthorization(
    schedule: Schedule,
    note: string,
    now: number,
  ): ScheduleRunNowResult {
    try {
      // 明确写入暂停与待授权原因，等待用户重新绑定/授权后明确重新启用任务。
      const reason = schedule.mode === 'chat' ? 'restore-confirmation' : 'workspace-reauth'
      this.deps.store.suspendForAuthorization(schedule.id, reason, now)
    } catch {
      /* 存储不可用时至少不执行 */
    }
    try {
      this.deps.store.pushRun(schedule.id, skipped(note, now))
    } catch {
      /* ignore */
    }
    this.deps.onChanged?.()
    return { status: 'skipped', note }
  }

  private authorizationBlock(schedule: Schedule): string | null {
    if (schedule.authorizationRequired) {
      return schedule.authorizationRequired === 'workspace-reauth'
        ? '该任务来自跨安装恢复且依赖工作区权限：请先重新绑定/授权项目，再明确重新启用任务'
        : '该任务来自跨安装恢复：请确认后明确重新启用任务'
    }
    const blocked = this.deps.workspaceBlockedReason?.(schedule)
    return blocked ?? null
  }

  private async runOnce(
    schedule: Schedule,
    next: number | null,
    now: number,
  ): Promise<ScheduleRunNowResult> {
    const block = this.authorizationBlock(schedule)
    if (block) {
      return this.pauseForAuthorization(schedule, block, now)
    }
    if (next !== null) this.deps.store.advance(schedule.id, next, undefined, now)

    if (this.deps.isBusy(schedule.sessionId)) {
      const note = '会话正在运行，本次跳过'
      this.deps.store.pushRun(schedule.id, skipped(note, now))
      this.deps.onChanged?.()
      return { status: 'skipped', note }
    }

    const startedAt = now
    try {
      const { sessionId, runId, saveReply } = await this.deps.run(schedule)
      if (saveReply) this.exports.set(runId, { schedule: { ...schedule, sessionId }, save: saveReply })
      // 会话绑定单独写：手动运行期间排期可能已被扫描推进，不能写回旧的 nextRunAt。
      const current = this.deps.store.get(schedule.id)
      if (sessionId !== schedule.sessionId && current && current.sessionId === schedule.sessionId &&
          current.projectId === schedule.projectId && current.mode === schedule.mode) {
        this.deps.store.bindSession(schedule.id, sessionId, now)
      }
      this.deps.store.pushRun(schedule.id, {
        startedAt,
        status: 'running',
        sessionId,
        runId,
      })
      this.deps.onChanged?.()
      return { status: 'started', sessionId }
    } catch (error) {
      const note = error instanceof Error ? error.message : String(error)
      this.deps.store.pushRun(schedule.id, {
        startedAt,
        finishedAt: this.now(),
        status: 'failed',
        note,
      })
      this.deps.onChanged?.()
      return { status: 'failed', note }
    }
  }
}

function skipped(note: string, now: number): ScheduleRun {
  return { startedAt: now, finishedAt: now, status: 'skipped', note }
}
