import { describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { AgentEventPoller, coalesceRuntimeEvents } from './agent-events'

function delta(sessionId: string, runId: string, text: string): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId, seq: 1, delta: { type: 'text', text } }
}

function finished(sessionId: string, runId: string): RuntimeEvent {
  return { kind: 'event', type: 'run.finished', sessionId, runId, status: 'done' }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('AgentEventPoller 单飞轮询与恢复', () => {
  it('同一时刻只有一个 poll 在途；返回顺序与应用顺序一致（Q13）', async () => {
    const pending: Array<ReturnType<typeof deferred<RuntimeEvent[]>>> = []
    let inFlight = 0
    let maxInFlight = 0
    const source = {
      poll: vi.fn(() => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        const d = deferred<RuntimeEvent[]>()
        pending.push(d)
        return d.promise.finally(() => {
          inFlight -= 1
        })
      }),
    }
    const poller = new AgentEventPoller(source, { intervalMs: 15 })
    const received: string[] = []
    const batches: number[] = []
    const unsubscribe = poller.subscribe((event) => {
      if (event.type === 'run.delta') received.push(event.delta.text)
    })
    const unsubscribeBatch = poller.subscribeBatches((events) => batches.push(events.length))

    // 等第一次 poll 发出
    await wait(30)
    expect(source.poll).toHaveBeenCalledTimes(1)
    // 在途时多次触发立即轮询：不并发，只记一次 pendingImmediate
    poller.pollNow()
    poller.pollNow()
    poller.pollNow()
    expect(source.poll).toHaveBeenCalledTimes(1)

    pending[0]!.resolve([delta('s1', 'r1', 'A'), finished('s1', 'r1')])
    await wait(20)
    // 第一次返回后立刻发起下一轮（pendingImmediate），仍未并发
    expect(maxInFlight).toBe(1)
    expect(source.poll).toHaveBeenCalledTimes(2)
    pending[1]!.resolve([delta('s1', 'r1', 'B'), delta('s1', 'r1', 'C')])
    await wait(30)
    expect(maxInFlight).toBe(1)
    expect(received.join('')).toBe('ABC')
    expect(batches.length).toBeGreaterThanOrEqual(2)
    expect(poller.stats().polls).toBe(2)
    unsubscribe()
    unsubscribeBatch()
    poller.dispose()
  })

  it('退订后在途响应不回调旧监听器，但事件暂存并在新订阅时补发（Q10/Q14）', async () => {
    const d = deferred<RuntimeEvent[]>()
    let calls = 0
    const source = {
      poll: () => {
        calls += 1
        return calls === 1 ? d.promise : Promise.resolve([])
      },
    }
    const poller = new AgentEventPoller(source, { intervalMs: 10 })
    const oldListener = vi.fn()
    const unsubscribe = poller.subscribe(oldListener)
    await wait(20)
    expect(calls).toBe(1)
    unsubscribe()
    d.resolve([delta('s1', 'r1', 'x'), delta('s1', 'r1', 'y'), finished('s1', 'r1')])
    await wait(20)
    expect(oldListener).not.toHaveBeenCalled()
    expect(poller.stats().staleResponses).toBe(1)
    const recovered = vi.fn()
    const unsubscribe2 = poller.subscribe(recovered)
    // 相邻同轮文本增量先合并，所以是「合并文本 + 终态」两条事件
    expect(recovered).toHaveBeenCalledTimes(2)
    expect(poller.stats().recoveries).toBe(1)
    unsubscribe2()
    poller.dispose()
  })

  it('窗口关闭/销毁后在途响应不回调，也不会继续排定时器（Q14）', async () => {
    const d = deferred<RuntimeEvent[]>()
    const source = { poll: vi.fn(() => d.promise) }
    const poller = new AgentEventPoller(source, { intervalMs: 10 })
    const listener = vi.fn()
    poller.subscribe(listener)
    await wait(20)
    poller.dispose()
    d.resolve([delta('s1', 'r1', 'late')])
    await wait(40)
    expect(listener).not.toHaveBeenCalled()
    expect(poller.stats().pending).toBe(false)
    // dispose 后新的订阅不会重启轮询
    const post = vi.fn()
    poller.subscribe(post)
    await wait(30)
    expect(source.poll).toHaveBeenCalledTimes(1)
    expect(post).not.toHaveBeenCalled()
  })

  it('Renderer 暂停消费后恢复：积压批次按顺序全部应用，不丢事件', async () => {
    const queue: RuntimeEvent[][] = []
    const source = {
      poll: async () => queue.shift() ?? [],
    }
    const poller = new AgentEventPoller(source, { intervalMs: 1 })
    const received: string[] = []
    const unsubscribe = poller.subscribe((event) => {
      if (event.type === 'run.delta') received.push(event.delta.text)
    })
    // 模拟最小化/不可见期间主进程队列积压，恢复后一次性排入多批事件
    for (let i = 0; i < 50; i += 1) queue.push([delta('s1', 'r1', `p${i};`)])
    poller.pollNow()
    const deadline = Date.now() + 2000
    while (received.length < 50 && Date.now() < deadline) await wait(10)
    expect(received.join('')).toBe(Array.from({ length: 50 }, (_, i) => `p${i};`).join(''))
    expect(poller.stats().failedPolls).toBe(0)
    unsubscribe()
    poller.dispose()
  })

  it('poll 抛错后继续按间隔重试，不中断后续事件', async () => {
    let calls = 0
    const source = {
      poll: async () => {
        calls += 1
        if (calls === 1) throw new Error('boom')
        if (calls === 2) return [delta('s1', 'r1', 'ok')]
        return []
      },
    }
    const poller = new AgentEventPoller(source, { intervalMs: 10 })
    const received: string[] = []
    const unsubscribe = poller.subscribe((event) => {
      if (event.type === 'run.delta') received.push(event.delta.text)
    })
    await wait(80)
    expect(received.join('')).toBe('ok')
    expect(poller.stats().failedPolls).toBe(1)
    unsubscribe()
    poller.dispose()
  })

  it('交付信封：成功应用后携带 ack 游标；重放同一批次不重复应用（ack/重试幂等）', async () => {
    const requests: Array<{ ackBatchId?: number; clientId?: string }> = []
    const responses: Array<{ batchId: number; events: RuntimeEvent[]; replay?: boolean }> = [
      { batchId: 1, events: [delta('s1', 'r1', 'once')] },
      // 模拟「确认请求未到达主进程」：再次返回同一批次 1（重放）。
      { batchId: 1, events: [delta('s1', 'r1', 'once')], replay: true },
      { batchId: 2, events: [delta('s1', 'r1', '-twice')] },
      { batchId: 2, events: [] },
    ]
    const source = {
      poll: async (request?: { ackBatchId?: number; clientId?: string }) => {
        requests.push(request ?? {})
        const item = responses.shift()
        return item ?? { batchId: 2, events: [] }
      },
    }
    const poller = new AgentEventPoller(source, { intervalMs: 5 })
    const received: string[] = []
    const unsubscribe = poller.subscribe((event) => {
      if (event.type === 'run.delta') received.push(event.delta.text)
    })
    await wait(100)
    expect(received).toEqual(['once', '-twice'])
    expect(requests[0]?.ackBatchId).toBeUndefined()
    expect(requests[0]?.clientId).toBeTruthy()
    expect(requests[1]?.ackBatchId).toBe(1)
    expect(requests[1]?.clientId).toBe(requests[0]?.clientId)
    expect(requests[2]?.ackBatchId).toBe(1)
    expect(requests[3]?.ackBatchId).toBe(2)
    const stats = poller.stats()
    expect(stats.replayedBatches).toBeGreaterThanOrEqual(1)
    expect(stats.failedDispatches).toBe(0)
    expect(stats.appliedBatchId).toBe(2)
    unsubscribe()
    poller.dispose()
  })

  it('应用失败（批次监听器抛错）不推进 ack，后续重试同一批次成功（可靠重试）', async () => {
    const requests: Array<{ ackBatchId?: number; clientId?: string }> = []
    let attempts = 0
    const source = {
      poll: async (request?: { ackBatchId?: number; clientId?: string }) => {
        requests.push(request ?? {})
        // 在 ack 到达前一直重放批次 7；ack=7 后返回空。
        if (request?.ackBatchId === 7) return { batchId: 7, events: [] }
        attempts += 1
        return { batchId: 7, events: [delta('s1', 'r1', 'retry-me')] }
      },
    }
    const poller = new AgentEventPoller(source, { intervalMs: 5 })
    let shouldFail = true
    const applied: string[] = []
    const unsubscribe = poller.subscribeBatches((events) => {
      if (shouldFail) {
        shouldFail = false
        throw new Error('renderer apply failed')
      }
      for (const event of events) if (event.type === 'run.delta') applied.push(event.delta.text)
    })
    await wait(100)
    expect(applied).toEqual(['retry-me'])
    expect(attempts).toBeGreaterThanOrEqual(2)
    expect(requests[1]?.ackBatchId).toBeUndefined()
    const stats = poller.stats()
    expect(stats.failedDispatches).toBe(1)
    expect(stats.appliedBatchId).toBe(7)
    unsubscribe()
    poller.dispose()
  })

  it('页面生命周期 clientId 每个 Poller 唯一；旧生命周期确认不混入新生命周期', async () => {
    const clients: Array<string | undefined> = []
    const makeSource = () => ({
      poll: async (request?: { ackBatchId?: number; clientId?: string }) => {
        clients.push(request?.clientId)
        return { batchId: 1, events: [] }
      },
    })
    const p1 = new AgentEventPoller(makeSource(), { intervalMs: 5 })
    const u1 = p1.subscribe(() => undefined)
    await wait(30)
    p1.dispose()
    u1()
    const p2 = new AgentEventPoller(makeSource(), { intervalMs: 5 })
    const u2 = p2.subscribe(() => undefined)
    await wait(30)
    p2.dispose()
    u2()
    expect(clients.length).toBeGreaterThanOrEqual(2)
    expect(clients[0]).toBeTruthy()
    expect(clients[0]).not.toBe(clients[clients.length - 1])
  })
})

describe('coalesceRuntimeEvents 批次合并', () => {
  it('两会话交替的批次按顺序保留各自文本，不串会话', () => {
    const merged = coalesceRuntimeEvents([
      delta('a', 'ra', '1'),
      delta('b', 'rb', 'x'),
      delta('a', 'ra', '2'),
      finished('a', 'ra'),
    ])
    expect(merged.map((event) => (event.type === 'run.delta' ? `${event.sessionId}:${event.delta.text}` : event.type))).toEqual([
      'a:1',
      'b:x',
      'a:2',
      'run.finished',
    ])
  })
})
