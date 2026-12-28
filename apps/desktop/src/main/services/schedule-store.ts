import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  SCHEDULE_HISTORY_LIMIT,
  isIconValue,
  nextRunAt,
  validateScheduleInput,
  type Schedule,
  type ScheduleInput,
  type ScheduleRun,
  type TaskResultKind,
  type TurnOutcomeSummary,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'

export interface ScheduleFile {
  version: 1
  items: Schedule[]
}

export interface SchedulePersistenceError {
  code: string
  message: string
  retryable: boolean
  recoveryRequired: boolean
}

export type SchedulePersistenceReadResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'missing' }
  | { kind: 'error'; error: SchedulePersistenceError }

export interface SchedulePersistence {
  read(): SchedulePersistenceReadResult
  write(value: ScheduleFile): void
}

export class ScheduleStoreError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ) {
    super(message)
    this.name = 'ScheduleStoreError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

/**
 * 定时任务存储：一个 JSON 文件，没有数据库。
 *
 * 与记忆、待办一致：文件只是投影，读进内存后所有改动整体原子写回。任务量是
 * 个位数，不值得引入增量写与并发控制。
 */
export class ScheduleStore {
  private backupRequired = false
  private items: Schedule[] = []
  private loadError: ScheduleStoreError | null = null
  private readonly file: string
  private readonly persistence: SchedulePersistence | undefined

  constructor(
    file: string = join(getConfigDir(), 'schedules.json'),
    persistence?: SchedulePersistence,
  ) {
    this.file = file
    this.persistence = persistence
    this.load()
  }

  /** 加密模式读取失败（密钥不可用/损坏）时显式失败，不返回空列表。 */
  private ensureUsable(): void {
    if (this.loadError) {
      throw new ScheduleStoreError(this.loadError.code, this.loadError.message, this.loadError)
    }
  }

  /** 供调度器判断读取是否可用（不吞掉错误）。 */
  isUsable(): boolean {
    return this.loadError === null
  }

  list(): Schedule[] {
    this.ensureUsable()
    return this.items.map((item) => ({ ...item, history: [...item.history] }))
  }

  get(id: string): Schedule | undefined {
    this.ensureUsable()
    const found = this.items.find((item) => item.id === id)
    return found ? { ...found, history: [...found.history] } : undefined
  }

  create(input: ScheduleInput, now = Date.now()): Schedule {
    this.ensureUsable()
    const error = validateScheduleInput(input)
    if (error) throw new Error(error)

    const schedule: Schedule = {
      ...normalize(input),
      id: `sch-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      nextRunAt: nextRunAt(input, now),
      history: [],
    }
    this.items.push(schedule)
    this.save()
    return { ...schedule, history: [] }
  }

  update(id: string, patch: Partial<ScheduleInput> & { enabled?: boolean }, now = Date.now()): Schedule {
    this.ensureUsable()
    const current = this.items.find((item) => item.id === id)
    if (!current) throw new Error('定时任务不存在，请刷新列表')

    // 换项目：旧会话属于原项目，必须解绑，否则新指令仍会在旧项目的工作目录执行。
    const projectChanged =
      (patch.projectId !== undefined && patch.projectId !== current.projectId) ||
      (patch.mode !== undefined && patch.mode !== (current.mode ?? 'agent'))
    const merged: ScheduleInput = {
      ...current,
      ...patch,
      ...(projectChanged && patch.sessionId === undefined ? { sessionId: undefined } : {}),
    }
    const error = validateScheduleInput(merged)
    if (error) throw new Error(error)

    const enabled = patch.enabled ?? current.enabled
    const next: Schedule = {
      ...current,
      ...normalize(merged),
      enabled,
      updatedAt: now,
      // 改排期或重新启用都要从“现在”重算，否则可能立刻补跑一次旧时间点。
      nextRunAt:
        patch.enabled !== undefined && patch.enabled !== current.enabled
          ? nextRunAt(merged, now)
          : sameTiming(current, merged)
            ? current.nextRunAt
            : nextRunAt(merged, now),
    }
    // 用户显式重新启用恢复后的任务：视为已确认恢复调度，清除挂起标记。
    if (patch.enabled === true) delete next.authorizationRequired
    // 换项目时清掉旧项目的会话绑定（normalize 省略字段，需要显式删除）。
    if (!merged.sessionId) delete next.sessionId
    if (merged.output !== 'directory') delete next.directory
    if (!merged.output || merged.output === 'session') delete next.filename
    if (!merged.channelId) delete next.channelId
    if (!merged.modelId) delete next.modelId
    this.items = this.items.map((item) => (item.id === id ? next : item))
    this.save()
    return { ...next, history: [...next.history] }
  }

  /** 由调度器在跨安装恢复/工作区待授权时调用：暂停并标记需用户明确确认。 */
  suspendForAuthorization(
    id: string,
    reason: 'workspace-reauth' | 'restore-confirmation',
    now = Date.now(),
  ): Schedule {
    this.ensureUsable()
    const current = this.items.find((item) => item.id === id)
    if (!current) throw new Error('定时任务不存在，请刷新列表')
    const next: Schedule = {
      ...current,
      enabled: false,
      authorizationRequired: reason,
      updatedAt: now,
      // 恢复调度时按「现在」重算，避免暂停期间积压的旧时间点被补跑。
      nextRunAt: nextRunAt(current, now),
    }
    this.items = this.items.map((item) => (item.id === id ? next : item))
    this.save()
    return { ...next, history: [...next.history] }
  }

  remove(id: string): void {
    this.ensureUsable()
    this.items = this.items.filter((item) => item.id !== id)
    this.save()
  }

  /** 触发后推进下一次时间；顺带记住目标会话。 */
  advance(id: string, next: number, sessionId?: string, now = Date.now()): void {
    this.ensureUsable()
    this.patch(id, (item) => ({
      ...item,
      nextRunAt: next,
      lastRunAt: now,
      updatedAt: now,
      ...(sessionId ? { sessionId } : {}),
    }))
  }

  /**
   * 只绑定目标会话，不碰 nextRunAt / lastRunAt。
   *
   * 手动“立即运行”启动期间若定时扫描已经推进过排期，这里绝不能把旧时间写回去。
   */
  bindSession(id: string, sessionId: string, now = Date.now()): void {
    this.ensureUsable()
    this.patch(id, (item) => ({
      ...item,
      sessionId,
      updatedAt: now,
    }))
  }

  /** 追加一条运行记录，并把仍在 running 的记录按 id 结算。 */
  pushRun(id: string, run: ScheduleRun): void {
    this.ensureUsable()
    this.patch(id, (item) => ({
      ...item,
      history: [run, ...item.history].slice(0, SCHEDULE_HISTORY_LIMIT),
    }))
  }

  settleRun(
    runId: string,
    status: 'done' | 'failed',
    note?: string,
    now = Date.now(),
    extra: { resultKind?: TaskResultKind; outcome?: TurnOutcomeSummary } = {},
  ): void {
    this.ensureUsable()
    const previous = this.items
    let touched = false
    this.items = this.items.map((item) => {
      const index = item.history.findIndex((run) => run.runId === runId && run.status === 'running')
      if (index < 0) return item
      touched = true
      const history = [...item.history]
      history[index] = {
        ...history[index]!,
        status,
        finishedAt: now,
        ...(note ? { note } : {}),
        ...(extra.resultKind ? { resultKind: extra.resultKind } : {}),
        ...(extra.outcome ? { outcome: extra.outcome } : {}),
      }
      return { ...item, history }
    })
    if (touched) {
      try {
        this.save()
      } catch (error) {
        // 落盘失败回滚内存，避免「内存已结算、磁盘仍 running」导致补偿重试无效。
        this.items = previous
        throw error
      }
    }
  }

  private patch(id: string, update: (item: Schedule) => Schedule): void {
    const previous = this.items
    let touched = false
    this.items = this.items.map((item) => {
      if (item.id !== id) return item
      touched = true
      return update(item)
    })
    if (touched) {
      try {
        this.save()
      } catch (error) {
        this.items = previous
        throw error
      }
    }
  }

  private load(): void {
    if (this.persistence) {
      let result: SchedulePersistenceReadResult
      try {
        result = this.persistence.read()
      } catch (error) {
        this.loadError = new ScheduleStoreError(
          'SCHEDULE_READ_FAILED',
          `定时任务读取失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: true },
        )
        return
      }
      if (result.kind === 'missing') return
      if (result.kind === 'error') {
        this.loadError = new ScheduleStoreError(result.error.code, result.error.message, result.error)
        return
      }
      const parsed = result.value as Partial<ScheduleFile> | null
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
        this.loadError = new ScheduleStoreError(
          'SCHEDULE_STORE_CORRUPT',
          '加密定时任务结构无效，拒绝按空列表覆盖',
          { recoveryRequired: true },
        )
        return
      }
      this.items = parsed.items
        .filter((item): item is Schedule => typeof item?.id === 'string')
        .map((item) => ({
          ...normalize(item),
          id: item.id,
          enabled: item.enabled !== false,
          createdAt: item.createdAt ?? Date.now(),
          updatedAt: item.updatedAt ?? item.createdAt ?? Date.now(),
          nextRunAt: item.nextRunAt ?? nextRunAt(item, Date.now()),
          ...(typeof item.lastRunAt === 'number' ? { lastRunAt: item.lastRunAt } : {}),
          history: settleStaleRuns(item.history),
          ...(item.authorizationRequired === 'workspace-reauth' ||
          item.authorizationRequired === 'restore-confirmation'
            ? { authorizationRequired: item.authorizationRequired }
            : {}),
        }))
      return
    }
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<ScheduleFile>
      if (!Array.isArray(parsed.items)) throw new Error('定时任务列表无效')
      this.items = parsed.items
        .filter((item): item is Schedule => typeof item?.id === 'string')
        .map((item) => ({
          ...normalize(item),
          id: item.id,
          enabled: item.enabled !== false,
          createdAt: item.createdAt ?? Date.now(),
          updatedAt: item.updatedAt ?? item.createdAt ?? Date.now(),
          nextRunAt: item.nextRunAt ?? nextRunAt(item, Date.now()),
          ...(typeof item.lastRunAt === 'number' ? { lastRunAt: item.lastRunAt } : {}),
          history: settleStaleRuns(item.history),
          ...(item.authorizationRequired === 'workspace-reauth' ||
          item.authorizationRequired === 'restore-confirmation'
            ? { authorizationRequired: item.authorizationRequired }
            : {}),
        }))
      this.backupRequired = this.items.length !== parsed.items.length
    } catch {
      this.backupRequired = true
      this.items = []
    }
  }

  private save(): void {
    const payload: ScheduleFile = { version: 1, items: this.items }
    if (this.persistence) {
      try {
        this.persistence.write(payload)
      } catch (error) {
        const code =
          typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code
            : 'SCHEDULE_WRITE_FAILED'
        throw new ScheduleStoreError(
          code,
          `定时任务写入失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: true },
        )
      }
      return
    }
    mkdirSync(dirname(this.file), { recursive: true })
    // 仅在将要覆盖时备份，备份失败则保留原文件。
    if (this.backupRequired) {
      copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`, constants.COPYFILE_EXCL)
      this.backupRequired = false
    }
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(temp, this.file)
  }
}

/**
 * 启动时把上次遗留的 running 记录标成中断。
 *
 * 应用退出或崩溃时，那一轮不可能还在跑；留着 `running` 会让人以为任务卡住了，
 * 也会让“最近一次运行结果”永远显示成进行中。
 */
function settleStaleRuns(history: unknown): Schedule['history'] {
  if (!Array.isArray(history)) return []
  return (history as Schedule['history'])
    .slice(0, SCHEDULE_HISTORY_LIMIT)
    .map((run) =>
      run?.status === 'running'
        ? {
            ...run,
            status: 'failed' as const,
            finishedAt: run.finishedAt ?? run.startedAt,
            // 明确区分异常中断，避免恢复后只看到 failed 无法解释原因。
            resultKind: 'interrupted' as const,
            note: '应用重启，本次运行中断',
          }
        : run,
    )
}

/** 只保留已知字段，避免把 UI 状态或任意键写进存储。 */
function normalize(input: ScheduleInput): ScheduleInput {
  return {
    title: input.title.trim().slice(0, 80),
    icon: isIconValue(input.icon) ? input.icon : 'clock',
    mode: input.mode === 'chat' ? 'chat' : 'agent',
    projectId: input.projectId,
    output: input.output ?? 'session',
    ...(input.output === 'directory' ? { directory: input.directory } : {}),
    ...(input.output && input.output !== 'session' ? { filename: input.filename } : {}),
    prompt: input.prompt.trim().slice(0, 4000),
    kind: input.kind === 'daily' ? 'daily' : 'interval',
    ...(input.kind === 'daily'
      ? { timeOfDay: input.timeOfDay }
      : { intervalMinutes: Math.round(input.intervalMinutes ?? 60) }),
    ...(input.channelId ? { channelId: input.channelId } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  }
}

/** 排期是否完全相同：只看影响触发时间的字段。 */
function sameTiming(a: ScheduleInput, b: ScheduleInput): boolean {
  return a.kind === b.kind && a.intervalMinutes === b.intervalMinutes && a.timeOfDay === b.timeOfDay
}
