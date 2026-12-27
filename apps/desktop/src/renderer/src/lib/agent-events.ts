import type { RuntimeEvent } from '@nioma/protocol'

type Listener = (event: RuntimeEvent) => void
type BatchListener = (events: RuntimeEvent[]) => void

/**
 * 合并同一轮询批次里相邻的同轮同类型流式增量。
 *
 * 只合并相邻的 run.delta（文本/思考各自合并），不改动工具、审批、错误与终态
 * 事件的顺序；所有增量文本按到达顺序拼接，最终内容与逐条应用一致。
 */
export function coalesceRuntimeEvents(events: readonly RuntimeEvent[]): RuntimeEvent[] {
  const merged: RuntimeEvent[] = []
  for (const event of events) {
    const last = merged[merged.length - 1]
    if (
      event.type === 'run.delta' &&
      last?.type === 'run.delta' &&
      last.runId === event.runId &&
      last.sessionId === event.sessionId &&
      last.delta.type === event.delta.type
    ) {
      merged[merged.length - 1] = {
        ...last,
        seq: event.seq,
        delta: { type: last.delta.type, text: last.delta.text + event.delta.text },
      }
      continue
    }
    merged.push(event)
  }
  return merged
}

export interface AgentEventPollerOptions {
  /** 轮询间隔（毫秒）。 */
  intervalMs?: number
  /** 事件发生后尽快再拉一次的最小延迟（默认 0 = 只按固定间隔）。 */
  minDelayMs?: number
}

export interface AgentEventPollerStats {
  polls: number
  failedPolls: number
  eventsReceived: number
  eventsDispatched: number
  batches: number
  /** 响应回来前订阅已全部退订（或被 dispose）：事件暂存，不回调旧监听器。 */
  staleResponses: number
  /** 暂存并在后续订阅时补发的恢复次数。 */
  recoveries: number
  deferredEvents: number
  inFlight: boolean
  lastPollMs: number
  maxPollMs: number
}

export type AgentEventSource = { poll: () => Promise<RuntimeEvent[]> }

/**
 * 事件轮询器：单飞（同一时刻最多一个 poll 在途）、顺序消费、防过期回调。
 *
 * - 用 setTimeout 链而不是 setInterval：上一次 poll 未结束时绝不发起下一次，
 *   避免并发 poll、返回顺序反转、重复消费与状态应用顺序错乱。
 * - 每次 dispatch 前检查 generation：退订/销毁后返回的旧响应不会回调旧监听器，
 *   而是合并进 deferred，有新订阅时补发（不丢失已从主进程取走的事件）。
 * - 页面从最小化/隐藏恢复时由外部调用 pollNow() 立即触发一轮，缩短恢复延迟。
 */
export class AgentEventPoller {
  private listeners = new Set<Listener>()
  private batchListeners = new Set<BatchListener>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight = false
  private pendingImmediate = false
  private generation = 0
  private disposed = false
  private deferred: RuntimeEvent[] = []
  private readonly intervalMs: number
  private readonly minDelayMs: number
  private statsState: AgentEventPollerStats = {
    polls: 0,
    failedPolls: 0,
    eventsReceived: 0,
    eventsDispatched: 0,
    batches: 0,
    staleResponses: 0,
    recoveries: 0,
    deferredEvents: 0,
    inFlight: false,
    lastPollMs: 0,
    maxPollMs: 0,
  }

  constructor(
    private readonly source: AgentEventSource,
    options: AgentEventPollerOptions = {},
  ) {
    this.intervalMs = Math.max(1, options.intervalMs ?? 150)
    this.minDelayMs = Math.max(0, options.minDelayMs ?? 0)
  }

  subscribe(listener: Listener): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    this.onSubscriberAdded()
    return () => {
      this.listeners.delete(listener)
      this.stopTimerIfIdle()
    }
  }

  subscribeBatches(listener: BatchListener): () => void {
    if (this.disposed) return () => {}
    this.batchListeners.add(listener)
    this.onSubscriberAdded()
    return () => {
      this.batchListeners.delete(listener)
      this.stopTimerIfIdle()
    }
  }

  /** 立即安排一轮轮询（页面恢复/测试用）；在途时等它结束后立刻再拉一次。 */
  pollNow(): void {
    if (this.disposed || this.listeners.size + this.batchListeners.size === 0) return
    if (this.inFlight) {
      this.pendingImmediate = true
      return
    }
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, 0)
  }

  stats(): AgentEventPollerStats & { listeners: number; batchListeners: number; pending: boolean } {
    return {
      ...this.statsState,
      listeners: this.listeners.size,
      batchListeners: this.batchListeners.size,
      pending: this.timer !== null || this.inFlight,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.listeners.clear()
    this.batchListeners.clear()
    this.deferred = []
  }

  private onSubscriberAdded(): void {
    if (this.deferred.length > 0) {
      const pending = this.deferred
      this.deferred = []
      this.statsState.deferredEvents = 0
      this.statsState.recoveries += 1
      this.dispatch(pending)
    }
    if (this.timer === null && !this.inFlight) this.schedule(this.intervalMs)
  }

  private stopTimerIfIdle(): void {
    if (this.listeners.size > 0 || this.batchListeners.size > 0) return
    // 退订时让在途响应失效：回来后不再回调旧监听器，改为暂存。
    this.generation += 1
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private schedule(delayMs: number): void {
    if (this.disposed) return
    if (this.listeners.size === 0 && this.batchListeners.size === 0) return
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, Math.max(0, delayMs))
  }

  private async tick(): Promise<void> {
    if (this.disposed) return
    if (this.inFlight) return
    this.inFlight = true
    this.statsState.inFlight = true
    const generation = this.generation
    const startedAt = performance.now()
    let events: RuntimeEvent[] | null = null
    try {
      events = await this.source.poll()
    } catch {
      this.statsState.failedPolls += 1
    }
    const elapsed = performance.now() - startedAt
    this.statsState.lastPollMs = elapsed
    if (elapsed > this.statsState.maxPollMs) this.statsState.maxPollMs = elapsed
    this.inFlight = false
    this.statsState.inFlight = false

    if (this.disposed) return
    if (events && events.length > 0) {
      this.statsState.polls += 1
      this.statsState.eventsReceived += events.length
      if (generation !== this.generation) {
        // 订阅已退订或发生代际变化：不回调旧监听器，合并暂存等待新订阅者。
        this.statsState.staleResponses += 1
        this.deferred = coalesceRuntimeEvents([...this.deferred, ...events])
        this.statsState.deferredEvents = this.deferred.length
      } else if (this.listeners.size + this.batchListeners.size > 0) {
        this.dispatch(events)
      } else {
        this.deferred = coalesceRuntimeEvents([...this.deferred, ...events])
        this.statsState.deferredEvents = this.deferred.length
      }
    } else if (events) {
      this.statsState.polls += 1
    }

    if (this.disposed) return
    if (this.pendingImmediate && this.listeners.size + this.batchListeners.size > 0) {
      this.pendingImmediate = false
      this.schedule(this.minDelayMs)
      return
    }
    this.schedule(this.intervalMs)
  }

  private dispatch(raw: readonly RuntimeEvent[]): void {
    if (this.listeners.size + this.batchListeners.size === 0) {
      this.deferred = coalesceRuntimeEvents([...this.deferred, ...raw])
      this.statsState.deferredEvents = this.deferred.length
      return
    }
    const merged = coalesceRuntimeEvents(raw)
    this.statsState.batches += 1
    this.statsState.eventsDispatched += merged.length
    for (const batch of [...this.batchListeners]) {
      if (!this.batchListeners.has(batch)) continue
      try {
        batch(merged)
      } catch {
        /* 单个订阅者失败不影响其他监听器 */
      }
    }
    for (const event of merged) {
      for (const item of [...this.listeners]) {
        if (!this.listeners.has(item)) continue
        try {
          item(event)
        } catch {
          /* 同上 */
        }
      }
    }
  }
}

/* --- 默认单例（绑定 window.nioma.agent.poll） -------------------------- */

let defaultPoller: AgentEventPoller | null = null
let resumeListenersAttached = false

function poller(): AgentEventPoller {
  if (!defaultPoller) {
    defaultPoller = new AgentEventPoller({
      poll: () => {
        if (typeof window === 'undefined' || !window.nioma?.agent?.poll) {
          return Promise.resolve([])
        }
        return window.nioma.agent.poll()
      },
    })
  }
  return defaultPoller
}

function attachResumeListeners(): void {
  if (resumeListenersAttached || typeof window === 'undefined') return
  resumeListenersAttached = true
  const trigger = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    poller().pollNow()
  }
  window.addEventListener('focus', trigger)
  window.addEventListener('pageshow', trigger)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') trigger()
    })
  }
}

export function subscribeAgentEvents(listener: Listener): () => void {
  attachResumeListeners()
  return poller().subscribe(listener)
}

/** 订阅每个轮询批次的合并事件（用于状态机一次应用整批事件）。 */
export function subscribeAgentEventBatches(listener: BatchListener): () => void {
  attachResumeListeners()
  return poller().subscribeBatches(listener)
}

/** 窗口恢复/测试时立即触发一次轮询。 */
export function triggerAgentEventPoll(): void {
  poller().pollNow()
}

export function agentEventPollerStats(): ReturnType<AgentEventPoller['stats']> {
  return poller().stats()
}
