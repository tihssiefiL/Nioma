import type { RuntimeEvent } from '@nioma/protocol'

/**
 * 主进程 → 渲染层的运行时事件队列（有界）。
 *
 * 相邻的同轮同类型流式增量合并为一条事件：高频小块 token 不再让队列被上限
 * 挤掉（丢字），也显著减少 150ms 轮询 IPC 的事件数量；非增量事件、跨轮/
 * 跨会话/跨类型事件与工具/审批/错误顺序保持原样。
 */
export class RuntimeEventQueue {
  private readonly events: RuntimeEvent[] = []
  private dropped = 0

  constructor(private readonly limit = 2000) {}

  push(event: RuntimeEvent): void {
    const last = this.events[this.events.length - 1]
    if (
      event.type === 'run.delta' &&
      last?.type === 'run.delta' &&
      last.runId === event.runId &&
      last.sessionId === event.sessionId &&
      last.delta.type === event.delta.type
    ) {
      this.events[this.events.length - 1] = {
        ...last,
        seq: event.seq,
        delta: { type: last.delta.type, text: last.delta.text + event.delta.text },
      }
      return
    }
    this.events.push(event)
    if (this.events.length > this.limit) {
      // 极端情况下优先丢弃最旧的增量事件（可再生成），保留审批/错误/终态事件。
      const deltaIndex = this.events.findIndex((item) => item.type === 'run.delta')
      if (deltaIndex >= 0) this.events.splice(deltaIndex, 1)
      else this.events.shift()
      this.dropped += 1
    }
  }

  drain(): RuntimeEvent[] {
    return this.events.splice(0)
  }

  size(): number {
    return this.events.length
  }

  droppedCount(): number {
    return this.dropped
  }
}
