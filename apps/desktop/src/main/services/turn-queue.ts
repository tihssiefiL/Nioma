import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TurnQueueItem, TurnQueueSnapshot } from '@nioma/protocol'
import {
  resolveSessionDispatch,
  type SessionDispatchDecision,
  type SessionSettlementState,
} from './session-dispatch-guard'

interface StoredItem extends TurnQueueItem {
  /** 手机追加时的请求标识（重复请求返回同一队列项，位置按真实队列计算）。 */
  requestId?: string
  /** 入队时的取消代次：用于区分「取消前遗留条目」与用户取消后重新追加的新消息（Q5/Q9）。 */
  generation?: number
}

interface StoredQueue {
  items: StoredItem[]
  paused: boolean
  /** 用户显式点「继续」后允许在非 done 状态派发。 */
  resume?: boolean
}

export interface TurnQueueEnqueueResult {
  queueId: string
  /** 当前在队列中的位置（从 1 开始）；已离队（sent）时为 0。 */
  position: number
  /** queued：等待中；sending：正在发出；sent：已发出离队；removed：已被移除（未发送）。 */
  status: 'queued' | 'sending' | 'sent' | 'removed'
}

export interface TurnQueueDeps {
  /** 持久化文件（重启后队列暂停，需要用户确认）。 */
  file: string
  /** 会话是否仍在运行（运行中不派发下一条）。 */
  isRunning: (sessionId: string) => boolean
  /** 会话是否存在（已删除的会话不派发）。 */
  sessionExists: (sessionId: string) => boolean
  /** 主进程唯一调度入口：真正发出队首消息。 */
  send: (sessionId: string, text: string) => Promise<unknown>
  /** 排队快照变化后广播给渲染层与远控。 */
  onChanged?: (sessionId: string) => void
  /**
   * 该会话终态结算状态（第十八轮 P0）：settling / pending-recovery 时任何入口
   * 都不得派发下一轮或启动新任务；由主进程绑定 RunFinishedSettlement。
   */
  settlementState?: (sessionId: string) => SessionSettlementState
  now?: () => number
}

type OutcomeKind = 'sent' | 'removed'

interface OutcomeRecord {
  queueId: string
  outcome: OutcomeKind
}

interface PersistedOutcome {
  sessionId: string
  requestId: string
  queueId: string
  outcome: OutcomeKind
}

interface PersistedFile {
  v: 2
  queues: Record<string, { items: Array<{ id?: string; text?: string; requestId?: string }>; paused?: boolean }>
  /** 已离队请求的去重结果（区分已发出 sent 与已移除 removed）。 */
  records?: PersistedOutcome[]
  /** 上一版的字段名（只含 sent）；读取时按 sent 兼容。 */
  sent?: Array<{ sessionId: string; requestId: string; queueId: string }>
}

const OUTCOME_LIMIT = 200

/**
 * 会话排队（运行中追加）：主进程持有唯一队列并承担唯一调度者。
 *
 * 桌面渲染层（沿用原 TurnActions 规则）与手机（`sessions/enqueue`）都只读写这一份；
 * 两边都走**增量操作**（追加 / 暂停继续 / 编辑 / 移动 / 移除 / 清空），
 * 不再用旧快照整体覆盖——否则手机刚追加的消息会被桌面的旧快照冲掉。
 * 队列在本轮结束后按「上一轮是否成功 / 用户是否显式继续」决定是否派发下一条，
 * 失败或停止后暂停、不自动重试。
 */
export class TurnQueueService {
  private readonly queues = new Map<string, StoredQueue>()
  /** 已离队请求的去重结果：`sessionId:requestId` → 原队列项 id 与结果（sent / removed）。 */
  private readonly outcomes = new Map<string, OutcomeRecord>()
  private readonly outcomeOrder: string[] = []
  private readonly sending = new Set<string>()
  /** 每个会话最近一次轮次终态（'done' | 'failed' | 'stopped' | 'interrupted'）。 */
  private readonly lastStatus = new Map<string, string>()
  /** 终态接收时间：旧运行的延迟补偿不得覆盖更新运行的终态（Q10）。 */
  private readonly lastStatusAt = new Map<string, number>()
  /** 用户主动暂停/取消/移除/清空队列的代次：延迟补偿不得越过用户取消。 */
  private readonly cancelGeneration = new Map<string, number>()
  private readonly now: () => number

  constructor(private readonly deps: TurnQueueDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.load()
  }

  /** 某会话的排队快照（队列项带 id，渲染层用 id 定位增量操作）。 */
  snapshot(sessionId: string): TurnQueueSnapshot {
    const queue = this.queues.get(sessionId)
    const decision = this.dispatchDecision(sessionId, queue)
    return {
      sessionId,
      items: queue ? queue.items.map(({ id, text }) => ({ id, text })) : [],
      paused: queue?.paused ?? false,
      sending: this.sending.has(sessionId),
      dispatchState: decision.state,
      ...(decision.reason && queue && queue.items.length > 0
        ? { blockedReason: decision.reason }
        : {}),
    }
  }

  /** 所有非空队列（桌面任务中心与刷新恢复用）。 */
  list(): TurnQueueSnapshot[] {
    return [...this.queues.keys()]
      .filter((sessionId) => {
        const alive = this.deps.sessionExists(sessionId)
        if (!alive) this.queues.delete(sessionId)
        return alive && (this.queues.get(sessionId)?.items.length ?? 0) > 0
      })
      .map((sessionId) => this.snapshot(sessionId))
  }

  /**
   * 手机追加一条消息：显式绑定会话与请求标识。
   *
   * 去重按**真实队列状态**回答：仍在队列里返回当前位置与发送状态；已离队（已发出或
   * 被移除）返回 `sent`（position 0），既不重复入队也不假称仍在排队。
   * 不在这里决定发送时机——统一由 [pump] 在轮次结束后调度。
   */
  enqueue(sessionId: string, text: string, requestId: string): TurnQueueEnqueueResult {
    const queue = this.queues.get(sessionId)
    const existingIndex = queue
      ? queue.items.findIndex((item) => item.requestId === requestId)
      : -1
    if (queue && existingIndex >= 0) {
      const item = queue.items[existingIndex]!
      return {
        queueId: item.id,
        position: existingIndex + 1,
        status: this.sending.has(sessionId) && existingIndex === 0 ? 'sending' : 'queued',
      }
    }
    const outcome = this.outcomes.get(`${sessionId}:${requestId}`)
    if (outcome) return { queueId: outcome.queueId, position: 0, status: outcome.outcome }
    const item: StoredItem = {
      id: `q-${randomUUID()}`,
      text,
      requestId,
      generation: this.cancelGeneration.get(sessionId) ?? 0,
    }
    queue ? queue.items.push(item) : this.queues.set(sessionId, { items: [item], paused: false })
    const position = this.queues.get(sessionId)!.items.length
    this.persist()
    this.emit(sessionId)
    return { queueId: item.id, position, status: 'queued' }
  }

  /** 桌面渲染层追加一条排队消息（与手机追加互不覆盖）。 */
  append(sessionId: string, text: string): TurnQueueSnapshot {
    const trimmed = text.trim()
    if (!trimmed) return this.snapshot(sessionId)
    const queue = this.queues.get(sessionId)
    const item: StoredItem = {
      id: `q-${randomUUID()}`,
      text: trimmed,
      generation: this.cancelGeneration.get(sessionId) ?? 0,
    }
    if (queue) queue.items.push(item)
    else this.queues.set(sessionId, { items: [item], paused: false })
    this.persist()
    this.emit(sessionId)
    this.pump(sessionId)
    return this.snapshot(sessionId)
  }

  /** 暂停 / 继续：继续时按渲染层给出的 `resume` 决定是否允许在非 done 状态派发。 */
  setPaused(sessionId: string, paused: boolean, resume?: boolean): TurnQueueSnapshot {
    const queue = this.queues.get(sessionId)
    if (!queue) return this.snapshot(sessionId)
    if (paused) this.bumpCancelGeneration(sessionId)
    queue.paused = paused
    if (paused) queue.resume = undefined
    else if (resume) queue.resume = true
    this.persist()
    this.emit(sessionId)
    if (!paused) this.pump(sessionId)
    return this.snapshot(sessionId)
  }

  /** 编辑一条排队消息（按队列项 id 定位；正在发出的队首不可改）。 */
  edit(sessionId: string, queueId: string, text: string): TurnQueueSnapshot {
    const trimmed = text.trim()
    const queue = this.queues.get(sessionId)
    const index = queue ? queue.items.findIndex((item) => item.id === queueId) : -1
    if (!queue || index < 0 || !trimmed || this.isLockedHead(sessionId, index)) {
      return this.snapshot(sessionId)
    }
    queue.items[index] = { ...queue.items[index]!, text: trimmed }
    this.persist()
    this.emit(sessionId)
    return this.snapshot(sessionId)
  }

  /** 移动一条排队消息到指定位置（正在发出的队首不可移动，也不能被移到队首之前）。 */
  move(sessionId: string, queueId: string, toIndex: number): TurnQueueSnapshot {
    const queue = this.queues.get(sessionId)
    const from = queue ? queue.items.findIndex((item) => item.id === queueId) : -1
    if (!queue || from < 0) return this.snapshot(sessionId)
    if (this.isLockedHead(sessionId, from)) return this.snapshot(sessionId)
    const minIndex = this.sending.has(sessionId) ? 1 : 0
    const to = Math.max(minIndex, Math.min(queue.items.length - 1, Math.trunc(toIndex)))
    if (to === from) return this.snapshot(sessionId)
    const [item] = queue.items.splice(from, 1)
    queue.items.splice(to, 0, item!)
    this.persist()
    this.emit(sessionId)
    return this.snapshot(sessionId)
  }

  /** 移除一条排队消息（正在发出的队首不可移除，回到本轮结束后由停止/完成处理）。 */
  remove(sessionId: string, queueId: string): TurnQueueSnapshot {
    const queue = this.queues.get(sessionId)
    const index = queue ? queue.items.findIndex((item) => item.id === queueId) : -1
    if (!queue || index < 0 || this.isLockedHead(sessionId, index)) return this.snapshot(sessionId)
    this.bumpCancelGeneration(sessionId)
    const [removed] = queue.items.splice(index, 1)
    if (removed?.requestId) this.rememberOutcome(sessionId, removed.requestId, removed.id, 'removed')
    if (queue.items.length === 0) this.queues.delete(sessionId)
    this.persist()
    this.emit(sessionId)
    return this.snapshot(sessionId)
  }

  /** 清空某会话的排队（与停止当前轮次是两个动作）；正在发出的队首保留到本轮结束。 */
  clear(sessionId: string): TurnQueueSnapshot {
    const queue = this.queues.get(sessionId)
    if (!queue) return this.snapshot(sessionId)
    this.bumpCancelGeneration(sessionId)
    const keepHead = this.sending.has(sessionId) ? queue.items.slice(0, 1) : []
    const dropped = this.sending.has(sessionId) ? queue.items.slice(1) : queue.items
    for (const item of dropped) {
      if (item.requestId) this.rememberOutcome(sessionId, item.requestId, item.id, 'removed')
    }
    if (keepHead.length === 0) this.queues.delete(sessionId)
    else queue.items = keepHead
    this.persist()
    this.emit(sessionId)
    return this.snapshot(sessionId)
  }

  /** 会话被删除：去掉该会话的排队（不记为已发送，重试也不会复活）。 */
  drop(sessionId: string): void {
    const queue = this.queues.get(sessionId)
    if (!queue) return
    this.bumpCancelGeneration(sessionId)
    for (const item of queue.items) {
      if (item.requestId) this.rememberOutcome(sessionId, item.requestId, item.id, 'removed')
    }
    this.queues.delete(sessionId)
    this.persist()
    this.emit(sessionId)
  }

  /** 会话是否有未发出的排队消息（含暂停状态）——工具开关与模型切换的忙碌校验。 */
  hasPending(sessionId: string): boolean {
    return (this.queues.get(sessionId)?.items.length ?? 0) > 0
  }

  /**
   * 轮次结束回调：成功（done）才允许自动派发下一条；失败 / 停止 / 中断会暂停队列，
   * 等用户显式「继续」，不自动重试。
   *
   * options.releaseToken 是终态首次接收时的队列代次：结算进入 pending-recovery
   * 等待补偿期间若用户主动暂停/取消/移除/清空队列，代次变化，补偿成功后的
   * 延迟释放不会自动派发已取消/受干预的队列（恢复需用户显式继续）。
   */
  onRunFinished(
    sessionId: string,
    status: string,
    options?: { runId?: string; releaseToken?: number; receivedAt?: number },
  ): void {
    const queue = this.queues.get(sessionId)
    const receivedAt = options?.receivedAt ?? this.now()
    const previousAt = this.lastStatusAt.get(sessionId)
    // Q10：旧运行的延迟补偿终态（receivedAt 更早）不得覆盖更新运行的终态/队列状态；
    // 新运行仍在进行时由 pump 的运行态判断兜底。
    if (previousAt !== undefined && receivedAt < previousAt) {
      if (options?.releaseToken !== undefined && options.releaseToken !== this.captureReleaseToken(sessionId)) {
        return
      }
      this.pumpIfIdle(sessionId)
      return
    }
    this.lastStatus.set(sessionId, status)
    this.lastStatusAt.set(sessionId, receivedAt)
    if (
      options?.releaseToken !== undefined &&
      options.releaseToken !== this.captureReleaseToken(sessionId)
    ) {
      // 用户取消/干预优先于补偿成功后的自动派发：取消代次之前遗留的条目不再自动
      // 派发；用户取消后重新追加的新消息（代次更新）或显式 resume 仍可在结算
      // 完成后按统一资格判断释放。
      const staleItem =
        queue?.items.some((item) => (item.generation ?? 0) <= options.releaseToken!) === true
      if (queue && queue.items.length > 0 && staleItem && queue.resume !== true) {
        queue.paused = true
        queue.resume = undefined
        this.persist()
        this.emit(sessionId)
      }
      return
    }
    if (!queue || queue.items.length === 0) return
    if (status !== 'done') {
      queue.paused = true
      queue.resume = undefined
      this.persist()
      this.emit(sessionId)
      return
    }
    // 结算尚未完成时 pump 会被统一资格判断拦住；真正 settled 后由 notifySettled 释放。
    this.pump(sessionId)
  }

  /** 终态结算真正完成（首次/补偿/重复终态）后由主进程调用：此时才允许释放队列。 */
  notifySettled(sessionId: string): void {
    this.pumpIfIdle(sessionId)
  }

  /**
   * 用户主动停止运行：作废延迟补偿的自动派发资格并暂停队列，
   * 之后即使待恢复的历史补偿成功也不会自动启动下一轮（Q9）。
   */
  markUserStopped(sessionId: string): void {
    this.bumpCancelGeneration(sessionId)
    const queue = this.queues.get(sessionId)
    if (!queue) return
    if (queue.paused && queue.resume === undefined) {
      this.emit(sessionId)
      return
    }
    queue.paused = true
    queue.resume = undefined
    this.persist()
    this.emit(sessionId)
  }

  /** 当前统一调度资格判断（诊断/测试/界面共用）。 */
  dispatchDecision(sessionId: string, queue = this.queues.get(sessionId)): SessionDispatchDecision {
    const settlement = this.deps.settlementState?.(sessionId) ?? 'idle'
    return resolveSessionDispatch({
      running: this.deps.isRunning(sessionId),
      settlement,
      queuePaused: queue?.paused ?? false,
      ...(this.lastStatus.get(sessionId) !== undefined ? { lastStatus: this.lastStatus.get(sessionId)! } : {}),
      resume: queue?.resume === true,
    })
  }

  private pumpIfIdle(sessionId: string): void {
    this.pump(sessionId)
  }

  /** 当前用户队列取消代次（结算首次接收时捕获，补偿释放时比对）。 */
  captureReleaseToken(sessionId: string): number {
    return this.cancelGeneration.get(sessionId) ?? 0
  }

  private bumpCancelGeneration(sessionId: string): void {
    this.cancelGeneration.set(sessionId, (this.cancelGeneration.get(sessionId) ?? 0) + 1)
  }

  /** 主进程唯一调度：空闲且未暂停时发出队首一条；失败即暂停，等待用户处理。 */
  pump(sessionId: string): void {
    const queue = this.queues.get(sessionId)
    if (!queue || queue.items.length === 0) return
    if (this.sending.has(sessionId)) return
    if (!this.deps.sessionExists(sessionId)) return
    const decision = this.dispatchDecision(sessionId, queue)
    if (!decision.canAutoDispatch) {
      // 终态结算未完成 / 运行中：保留队列与用户「继续」意图，等待结算/结束；
      // 只有上一轮停止/失败/需显式继续时才暂停队列（沿用既有语义）。
      if (
        (decision.code === 'last-stopped' ||
          decision.code === 'last-failed' ||
          decision.code === 'needs-resume') &&
        !queue.paused
      ) {
        queue.paused = true
        this.persist()
        this.emit(sessionId)
      }
      return
    }
    const first = queue.items[0]
    if (!first) return
    queue.resume = undefined
    this.sending.add(sessionId)
    this.persist()
    this.emit(sessionId)
    void this.deps
      .send(sessionId, first.text)
      .then(() => {
        // 发出成功：队首离队并进入本轮；下一条等下一次 run.finished 再派发。
        const current = this.queues.get(sessionId)
        if (current && current.items[0]?.id === first.id) {
          if (first.requestId) this.rememberOutcome(sessionId, first.requestId, first.id, 'sent')
          current.items = current.items.slice(1)
          if (current.items.length === 0) this.queues.delete(sessionId)
        }
        this.persist()
        this.emit(sessionId)
      })
      .catch(() => {
        // 启动失败：队首保留并暂停，不自动重试，等用户确认后再继续。
        const current = this.queues.get(sessionId)
        if (current) {
          current.paused = true
          current.resume = undefined
        }
        this.persist()
        this.emit(sessionId)
      })
      .finally(() => {
        this.sending.delete(sessionId)
        this.emit(sessionId)
      })
  }

  private isLockedHead(sessionId: string, index: number): boolean {
    return index === 0 && this.sending.has(sessionId)
  }

  private rememberOutcome(
    sessionId: string,
    requestId: string,
    queueId: string,
    outcome: OutcomeKind,
  ): void {
    const key = `${sessionId}:${requestId}`
    if (this.outcomes.has(key)) return
    this.outcomes.set(key, { queueId, outcome })
    this.outcomeOrder.push(key)
    while (this.outcomeOrder.length > OUTCOME_LIMIT) {
      const oldest = this.outcomeOrder.shift()
      if (typeof oldest === 'string') this.outcomes.delete(oldest)
    }
  }

  private emit(sessionId: string): void {
    this.deps.onChanged?.(sessionId)
  }

  private persist(): void {
    try {
      const queues: PersistedFile['queues'] = {}
      for (const [sessionId, queue] of this.queues) {
        if (queue.items.length === 0) continue
        queues[sessionId] = {
          paused: queue.paused,
          items: queue.items.map((item) => ({
            id: item.id,
            text: item.text,
            ...(item.requestId ? { requestId: item.requestId } : {}),
          })),
        }
      }
      const records: PersistedOutcome[] = []
      for (const key of this.outcomeOrder) {
        const outcome = this.outcomes.get(key)
        if (!outcome) continue
        const split = key.lastIndexOf(':')
        records.push({
          sessionId: key.slice(0, split),
          requestId: key.slice(split + 1),
          queueId: outcome.queueId,
          outcome: outcome.outcome,
        })
      }
      const data: PersistedFile = { v: 2, queues, records }
      mkdirSync(dirname(this.deps.file), { recursive: true })
      writeFileSync(this.deps.file, JSON.stringify(data), 'utf8')
    } catch {
      // 持久化失败不影响本次运行；重启后队列可能丢失（与旧版队列保存失败提示一致）。
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.deps.file)) return
      const raw = JSON.parse(readFileSync(this.deps.file, 'utf8')) as unknown
      const file: PersistedFile =
        raw && typeof raw === 'object' && (raw as { v?: unknown }).v === 2
          ? (raw as PersistedFile)
          : // 兼容上一版：只有 会话 → 队列 的映射。
            { v: 2, queues: (raw ?? {}) as PersistedFile['queues'], sent: [] }
      for (const [sessionId, entry] of Object.entries(file.queues ?? {})) {
        if (!entry || !Array.isArray(entry.items)) continue
        const items: StoredItem[] = entry.items
          .filter((item) => typeof item?.text === 'string' && item.text.trim().length > 0)
          .map((item) => ({
            id: typeof item.id === 'string' && item.id ? item.id : `q-${randomUUID()}`,
            text: String(item.text),
            ...(typeof item.requestId === 'string' ? { requestId: item.requestId } : {}),
          }))
        if (items.length === 0) continue
        // 重启后一律暂停：意外退出时队首可能已发出，必须由用户确认再继续。
        this.queues.set(sessionId, { items, paused: true })
      }
      for (const entry of Array.isArray(file.records) ? file.records : []) {
        if (typeof entry?.sessionId !== 'string' || typeof entry?.requestId !== 'string') continue
        const outcome: OutcomeKind = entry.outcome === 'removed' ? 'removed' : 'sent'
        this.rememberOutcome(
          entry.sessionId,
          entry.requestId,
          typeof entry.queueId === 'string' ? entry.queueId : '',
          outcome,
        )
      }
      // 上一版只有 sent 列表：按已发出兼容读回。
      for (const entry of Array.isArray(file.sent) ? file.sent : []) {
        if (typeof entry?.sessionId !== 'string' || typeof entry?.requestId !== 'string') continue
        this.rememberOutcome(
          entry.sessionId,
          entry.requestId,
          typeof entry.queueId === 'string' ? entry.queueId : '',
          'sent',
        )
      }
    } catch {
      // 损坏的队列文件忽略，不阻断启动。
    }
  }
}
