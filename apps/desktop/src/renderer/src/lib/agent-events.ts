import type { RuntimeEvent } from '@nioma/protocol'

type Listener = (event: RuntimeEvent) => void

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

type BatchListener = (events: RuntimeEvent[]) => void

const listeners = new Set<Listener>()
const batchListeners = new Set<BatchListener>()
let timer: ReturnType<typeof setInterval> | null = null

function ensureTimer(): void {
  if (timer) return
  timer = setInterval(() => {
    void window.nioma.agent
      .poll()
      .then((events) => {
        const merged = coalesceRuntimeEvents(events)
        for (const batch of [...batchListeners]) batch(merged)
        for (const event of merged) {
          for (const item of [...listeners]) item(event)
        }
      })
      .catch(() => {})
  }, 150)
}

function stopTimerIfIdle(): void {
  if (listeners.size === 0 && batchListeners.size === 0 && timer) {
    clearInterval(timer)
    timer = null
  }
}

export function subscribeAgentEvents(listener: Listener): () => void {
  listeners.add(listener)
  ensureTimer()
  return () => {
    listeners.delete(listener)
    stopTimerIfIdle()
  }
}

/** 订阅每个轮询批次的合并事件（用于状态机一次应用整批事件）。 */
export function subscribeAgentEventBatches(listener: BatchListener): () => void {
  batchListeners.add(listener)
  ensureTimer()
  return () => {
    batchListeners.delete(listener)
    stopTimerIfIdle()
  }
}
