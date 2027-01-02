/**
 * H1/H2 Core 事件总线：纯 TS，不依赖 Electron。
 * 供 Headless HTTP SSE / 未来 WebSocket / Electron 适配器订阅 Core 变更事件。
 */
export interface CoreEvent {
  id: number
  method: string
  params: unknown
  ts: number
}

export interface CoreEventReplay {
  events: CoreEvent[]
  gap: boolean
  oldest?: number
}

export class CoreEventBus {
  private seq = 0
  private readonly recent: CoreEvent[] = []
  private readonly listeners = new Set<(event: CoreEvent) => void>()

  constructor(private readonly historyLimit = 200) {}

  emit(method: string, params?: unknown): CoreEvent {
    const event: CoreEvent = {
      id: ++this.seq,
      method,
      params: params === undefined ? null : params,
      ts: Date.now(),
    }
    this.recent.push(event)
    if (this.recent.length > this.historyLimit) {
      this.recent.splice(0, this.recent.length - this.historyLimit)
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // 单个订阅者异常不影响其他订阅者与 Core 调用。
      }
    }
    return event
  }

  subscribe(listener: (event: CoreEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 返回 id > since 的事件；若 since 早于历史窗口，标记 gap 并给出仍可用的最旧事件 id。 */
  replaySince(since: number): CoreEventReplay {
    if (!Number.isFinite(since)) return { events: [], gap: false }
    const oldest = this.recent[0]?.id
    const gap = oldest !== undefined && since + 1 < oldest
    return {
      events: this.recent.filter((event) => event.id > since),
      gap,
      ...(oldest !== undefined ? { oldest } : {}),
    }
  }
}
