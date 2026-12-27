import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from './runtime-event-queue'

function tool(
  sessionId: string,
  runId: string,
  id: string,
  status: 'running' | 'ok' | 'error' = 'ok',
): RuntimeEvent {
  return { kind: 'event', type: 'run.tool', sessionId, runId, step: { id, name: 'read', input: {}, status } }
}

function delta(sessionId: string, runId: string, text: string): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId, seq: 0, delta: { type: 'text', text } }
}

function finished(
  sessionId: string,
  runId: string,
  status: 'done' | 'failed' | 'stopped' = 'done',
): RuntimeEvent {
  return { kind: 'event', type: 'run.finished', sessionId, runId, status }
}

function approval(sessionId: string, runId: string, interactionId: string): RuntimeEvent {
  return {
    kind: 'event',
    type: 'interaction.requested',
    sessionId,
    runId,
    interaction: {
      interactionId,
      kind: 'approval',
      approval: {
        sessionId,
        runId,
        tool: 'bash',
        summary: '测试审批',
        input: {},
        risk: 'write',
        createdAt: 1,
        expiresAt: 2,
      } as never,
    },
  }
}

function label(event: RuntimeEvent): string {
  if (event.type === 'run.tool') return `tool:${event.sessionId}:${event.step.id}`
  if (event.type === 'run.finished') return `finished:${event.sessionId}:${event.status}`
  if (event.type === 'interaction.requested') return `approval:${event.sessionId}:${event.interaction.interactionId}`
  if (event.type === 'run.delta') return `delta:${event.sessionId}:${event.delta.text}`
  return event.type
}

const tempDirs: string[] = []
function tempSpool(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-queue-concurrency-'))
  tempDirs.push(dir)
  return join(dir, 'spool', 'events.jsonl')
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PROD = {
  limit: 2048,
  byteLimit: 4 * 1024 * 1024,
  writeMode: 'async' as const,
}

/** 持续 poll 直到队列没有待交付事件，返回按到达顺序拼接的全部事件。 */
async function drainByPolling(queue: RuntimeEventQueue, clientId = 'client'): Promise<RuntimeEvent[]> {
  const all: RuntimeEvent[] = []
  let ack: number | undefined
  for (let guard = 0; guard < 10000; guard += 1) {
    const result = await queue.pollAsync(ack, clientId)
    if (result.replay) {
      throw new Error('unexpected replay during drain')
    }
    if (result.events.length > 0) all.push(...result.events)
    ack = result.batchId
    if (result.events.length === 0) break
  }
  return all
}

describe('RuntimeEventQueue 并发一致性（Q29–Q40，第十六轮）', () => {
  it('Q29 生产配置 2500 个事件：消费期间继续生产不再反转顺序', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, spoolPath: tempSpool() })
    queue.push(tool('s1', 'r1', '1'))
    const firstPoll = queue.pollAsync(undefined, 'c')
    queueMicrotask(() => {
      for (let i = 2; i <= 2500; i += 1) queue.push(tool('s1', 'r1', `${i}`))
    })
    const first = await firstPoll
    expect(first.events.map(label)).toEqual(['tool:s1:1'])
    let ack = first.batchId
    const received = [...first.events]
    for (let i = 0; i < 50; i += 1) {
      const next = await queue.pollAsync(ack, 'c')
      ack = next.batchId
      if (next.events.length === 0) break
      received.push(...next.events)
    }
    const ids = received.map((event) => (event.type === 'run.tool' ? Number(event.step.id) : -1))
    expect(ids).toEqual(Array.from({ length: 2500 }, (_, i) => i + 1))
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    expect(queue.pendingCount()).toBe(0)
    await queue.dispose()
  })

  it('Q30 持续生产与持续消费同时发生：无丢失、无重复、会话内严格有序', async () => {
    const queue = new RuntimeEventQueue({
      ...PROD,
      limit: 16,
      byteLimit: 4096,
      spoolPath: tempSpool(),
    })
    const total = 4000
    const seen: string[] = []
    let produced = 0
    let ack: number | undefined
    for (let guard = 0; guard < 100000; guard += 1) {
      // 每次消费前生产一小批（含增量合并场景）。
      for (let i = 0; i < 20 && produced < total; i += 1) {
        produced += 1
        queue.push(tool('s1', 'r1', `${produced}`))
        if (produced % 7 === 0) queue.push(delta('s2', 'r2', `m${produced};`))
      }
      const result = await queue.pollAsync(ack, 'client-a')
      ack = result.batchId
      for (const event of result.events) {
        if (event.type === 'run.tool') seen.push(event.step.id)
      }
      if (produced >= total && result.events.length === 0) break
    }
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => `${i + 1}`))
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    await queue.dispose()
  })

  it('Q31 多会话交替高频生产与消费：不串会话、各会话内有序', async () => {
    const queue = new RuntimeEventQueue({
      ...PROD,
      limit: 32,
      byteLimit: 8192,
      spoolPath: tempSpool(),
    })
    const sessions = ['sa', 'sb', 'sc', 'sd']
    const expected = new Map(sessions.map((id) => [id, [] as string[]]))
    const received = new Map(sessions.map((id) => [id, [] as string[]]))
    let ack: number | undefined
    for (let round = 0; round < 500; round += 1) {
      for (const id of sessions) {
        const idText = `${id}-${round}`
        expected.get(id)!.push(idText)
        queue.push(tool(id, `r-${id}`, idText))
      }
      if (round % 3 === 0) {
        const result = await queue.pollAsync(ack, 'client-b')
        ack = result.batchId
        for (const event of result.events) {
          if (event.type === 'run.tool') received.get(event.sessionId)!.push(event.step.id)
        }
      }
    }
    for (let i = 0; i < 20; i += 1) {
      const result = await queue.pollAsync(ack, 'client-b')
      ack = result.batchId
      if (result.events.length === 0) break
      for (const event of result.events) {
        if (event.type === 'run.tool') received.get(event.sessionId)!.push(event.step.id)
      }
    }
    for (const id of sessions) expect(received.get(id)).toEqual(expected.get(id))
    await queue.dispose()
  })

  it('Q32 异步写盘尚未完成时触发 poll：快照包含待写缓冲，顺序正确且不重复', async () => {
    const spoolPath = tempSpool()
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 2048, spoolPath })
    for (let i = 1; i <= 40; i += 1) queue.push(tool('s1', 'r1', `${i}`))
    // 此刻异步写盘仍在待写缓冲 / 正在排队，尚未完成。
    expect(queue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    const result = await queue.pollAsync(undefined, 'client')
    const ids = result.events.map((event) => (event.type === 'run.tool' ? Number(event.step.id) : -1))
    expect(ids).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
    const second = await queue.pollAsync(result.batchId, 'client')
    expect(second.events).toHaveLength(0)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    await queue.dispose()
  })

  it('Q33 异步读取 spool 期间继续写入：水印之后的事件留在后续 poll，顺序不反转', async () => {
    const spoolPath = tempSpool()
    const queue = new RuntimeEventQueue({ ...PROD, limit: 16, byteLimit: 2048, spoolPath })
    // 先把前 3000 个事件写入磁盘（等待写盘完成由 poll 的串行链保证）。
    for (let i = 1; i <= 3000; i += 1) queue.push(tool('s1', 'r1', `a${i}`))
    const pollPromise = queue.pollAsync(undefined, 'client')
    // 让 poll 取到快照并开始异步读取磁盘后，再继续生产。
    await Promise.resolve()
    await Promise.resolve()
    for (let i = 1; i <= 200; i += 1) queue.push(tool('s1', 'r1', `b${i}`))
    const first = await pollPromise
    const received: string[] = []
    for (const event of first.events) {
      if (event.type === 'run.tool') received.push(event.step.id)
    }
    let ack = first.batchId
    for (let i = 0; i < 30; i += 1) {
      const next = await queue.pollAsync(ack, 'client')
      ack = next.batchId
      for (const event of next.events) {
        if (event.type === 'run.tool') received.push(event.step.id)
      }
      if (next.events.length === 0) break
    }
    const expected = [
      ...Array.from({ length: 3000 }, (_, i) => `a${i + 1}`),
      ...Array.from({ length: 200 }, (_, i) => `b${i + 1}`),
    ]
    expect(received).toEqual(expected)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    await queue.dispose()
  })

  it('Q34 异步写盘失败与恢复交替：顺序完整、不丢失、不重复', async () => {
    const spoolPath = tempSpool()
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 2048, spoolPath })
    const total = 300
    const received: string[] = []
    let ack: number | undefined
    for (let i = 1; i <= total; i += 1) {
      queue.push(tool('s1', 'r1', `${i}`))
      if (i === 80) {
        // 用同名普通文件占住 spool 目录路径，使异步 mkdir/append 可预测地失败。
        rmSync(dirname(spoolPath), { recursive: true, force: true })
        writeFileSync(dirname(spoolPath), 'blocked')
      }
      if (i === 160) {
        // 恢复磁盘可写。
        rmSync(dirname(spoolPath), { recursive: true, force: true })
      }
      if (i % 25 === 0) {
        const result = await queue.pollAsync(ack, 'client')
        ack = result.batchId
        for (const event of result.events) {
          if (event.type === 'run.tool') received.push(event.step.id)
        }
      }
    }
    for (let i = 0; i < 50; i += 1) {
      const result = await queue.pollAsync(ack, 'client')
      ack = result.batchId
      for (const event of result.events) {
        if (event.type === 'run.tool') received.push(event.step.id)
      }
      if (result.events.length === 0) break
    }
    expect(received).toEqual(Array.from({ length: total }, (_, i) => `${i + 1}`))
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    expect(queue.statsSnapshot().spoolWriteFailures).toBeGreaterThan(0)
    await queue.dispose()
  })

  it('Q35 多个 pollAsync 同时到达：串行处理、单一批次生效、无重复无遗漏', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, spoolPath: tempSpool() })
    for (let i = 1; i <= 30; i += 1) queue.push(tool('s1', 'r1', `${i}`))
    const concurrent = await Promise.all([
      queue.pollAsync(undefined, 'client'),
      queue.pollAsync(undefined, 'client'),
      queue.pollAsync(undefined, 'client'),
      queue.pollAsync(undefined, 'client'),
    ])
    const delivered = concurrent.filter((result) => !result.replay && result.events.length > 0)
    const replays = concurrent.filter((result) => result.replay)
    expect(delivered).toHaveLength(1)
    expect(replays).toHaveLength(3)
    const ids = delivered[0]!.events.map((event) =>
      event.type === 'run.tool' ? Number(event.step.id) : -1,
    )
    expect(ids).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
    // 所有并发响应指向同一个 batchId，确认后推进。
    for (const result of concurrent) expect(result.batchId).toBe(delivered[0]!.batchId)
    queue.push(tool('s1', 'r1', '31'))
    const next = await queue.pollAsync(delivered[0]!.batchId, 'client')
    expect(next.events.map(label)).toEqual(['tool:s1:31'])
    await queue.dispose()
  })

  it('Q36 Renderer 重载期间存在 inflight：旧批次作废、新事件不丢、旧确认不误清新批次', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, spoolPath: tempSpool() })
    queue.push(tool('s1', 'r1', 'before-reload'))
    const old = await queue.pollAsync(undefined, 'client-old')
    expect(old.events.map(label)).toEqual(['tool:s1:before-reload'])
    queue.push(tool('s1', 'r1', 'during-reload'))
    // 新页面无 ack 首次轮询：旧 inflight 作废并计数。
    const fresh = await queue.pollAsync(undefined, 'client-new')
    expect(fresh.events.map(label)).toEqual(['tool:s1:during-reload'])
    expect(queue.statsSnapshot().staleInflightDiscarded).toBe(1)
    queue.push(tool('s1', 'r1', 'after-reload'))
    // 旧页面迟到确认必须被忽略，不能确认新页面 inflight。
    const late = await queue.pollAsync(old.batchId, 'client-old')
    expect(late.staleClient).toBe(true)
    expect(late.events).toHaveLength(0)
    expect(queue.statsSnapshot().inflightEvents).toBe(1)
    // 新页面确认并取到重载之后的全部事件（按顺序）。
    const received: string[] = []
    let ack: number | undefined = fresh.batchId
    for (let i = 0; i < 10; i += 1) {
      const next = await queue.pollAsync(ack, 'client-new')
      ack = next.batchId
      for (const event of next.events) {
        if (event.type === 'run.tool') received.push(event.step.id)
      }
      if (next.events.length === 0) break
    }
    expect(received).toEqual(['after-reload'])
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    await queue.dispose()
  })

  it('Q37 取消与 run.finished 穿插在溢出事件中：终态只在正确位置出现一次', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 1024, spoolPath: tempSpool() })
    const expected: string[] = []
    for (let i = 1; i <= 200; i += 1) {
      const event = tool('s1', 'r1', `w${i}`)
      expected.push(label(event))
      queue.push(event)
      if (i === 100) {
        const cancel = finished('s1', 'r1', 'stopped')
        expected.push(label(cancel))
        queue.push(cancel)
      }
    }
    const received = await drainByPolling(queue)
    const labels = received.map(label)
    expect(labels).toEqual(expected)
    expect(labels.filter((value) => value === 'finished:s1:stopped')).toHaveLength(1)
    await queue.dispose()
  })

  it('Q38 审批与工具事件连续跨多个磁盘分段：顺序与审批语义完整', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 1024, spoolPath: tempSpool() })
    const expected: string[] = []
    let ack: number | undefined
    const received: string[] = []
    let approvals = 0
    for (let i = 1; i <= 120; i += 1) {
      const event = tool('s1', 'r1', `t${i}`)
      expected.push(label(event))
      queue.push(event)
      if (i % 20 === 0) {
        const ask = approval('s1', 'r1', `ap-${i}`)
        expected.push(label(ask))
        approvals += 1
        queue.push(ask)
      }
      if (i % 15 === 0) {
        const result = await queue.pollAsync(ack, 'client')
        ack = result.batchId
        for (const item of result.events) received.push(label(item))
      }
    }
    for (let i = 0; i < 30; i += 1) {
      const result = await queue.pollAsync(ack, 'client')
      ack = result.batchId
      for (const item of result.events) received.push(label(item))
      if (result.events.length === 0) break
    }
    expect(approvals).toBe(6)
    expect(received).toEqual(expected)
    expect(received.filter((value) => value.startsWith('approval:'))).toHaveLength(6)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    await queue.dispose()
  })

  it('Q39 连续十万事件压力：顺序完整、无重复、内存有界', async () => {
    const spoolPath = tempSpool()
    const queue = new RuntimeEventQueue({
      ...PROD,
      limit: 256,
      byteLimit: 64 * 1024,
      maxSpoolBytes: 128 * 1024 * 1024,
      spoolPath,
    })
    const total = 100000
    const received: number[] = []
    let ack: number | undefined
    for (let i = 1; i <= total; i += 1) {
      queue.push(tool('s1', 'r1', `${i}`))
      if (i % 10000 === 0) {
        const result = await queue.pollAsync(ack, 'client')
        ack = result.batchId
        for (const event of result.events) {
          if (event.type === 'run.tool') received.push(Number(event.step.id))
        }
      }
    }
    for (let i = 0; i < 200; i += 1) {
      const result = await queue.pollAsync(ack, 'client')
      ack = result.batchId
      for (const event of result.events) {
        if (event.type === 'run.tool') received.push(Number(event.step.id))
      }
      if (result.events.length === 0) break
    }
    expect(received).toHaveLength(total)
    expect(received[0]).toBe(1)
    expect(received[total - 1]).toBe(total)
    for (let i = 0; i < total; i += 1) {
      if (received[i] !== i + 1) throw new Error(`order mismatch at ${i}: ${received[i]}`)
    }
    const stats = queue.statsSnapshot()
    expect(stats.droppedEvents).toBe(0)
    expect(stats.peakEntries).toBeLessThanOrEqual(256)
    expect(queue.pendingCount()).toBe(0)
    await queue.dispose()
  }, 60000)

  it('Q40 待写缓冲尚未完成时正常退出：清理 spool、释放资源、不再接受写入', async () => {
    const spoolPath = tempSpool()
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 1024, spoolPath })
    for (let i = 1; i <= 300; i += 1) queue.push(tool('s1', 'r1', `${i}`))
    expect(queue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    await queue.dispose()
    expect(existsSync(spoolPath)).toBe(false)
    expect(queue.pendingCount()).toBe(0)
    expect(queue.size()).toBe(0)
    // dispose 之后的写入与轮询被安全忽略，不会重建文件。
    queue.push(tool('s1', 'r1', 'late'))
    const result = await queue.pollAsync(undefined, 'client')
    expect(result.events).toHaveLength(0)
    expect(existsSync(spoolPath)).toBe(false)
    const before = queue.statsSnapshot().inputEvents
    queue.push(tool('s1', 'r1', 'late-2'))
    expect(queue.statsSnapshot().inputEvents).toBe(before)
  })
})

describe('RuntimeEventQueue 批次确认有界（P1，第十六轮）', () => {
  it('十万次批次确认：确认记录有界、重复确认幂等、非法确认不跳数据', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 1024, spoolPath: tempSpool() })
    const rounds = 100000
    let lastBatchId = 0
    let ackedEvents = 0
    for (let i = 0; i < rounds; i += 1) {
      queue.push(tool('s1', 'r1', `k${i}`))
      // 第一次 poll 取到批次，第二次携带 batchId 确认并取下一批（为空）。
      const polled = queue.poll(undefined, 'client')
      if (polled.events.length === 0) throw new Error(`no events at round ${i}`)
      lastBatchId = polled.batchId
      ackedEvents += polled.events.length
      const confirmed = queue.poll(polled.batchId, 'client')
      if (confirmed.events.length !== 0) throw new Error(`unexpected extra events at round ${i}`)
    }
    const state = queue.ackState()
    expect(state.completedBatchCount).toBe(rounds)
    expect(state.retainedBatchIds).toBeLessThanOrEqual(128)
    expect(state.lastCompletedBatchId).toBe(rounds)
    expect(state.inflightBatchId).toBeNull()
    expect(ackedEvents).toBe(rounds)
    expect(queue.statsSnapshot().ackedEvents).toBe(rounds)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)

    // 重复确认旧批次号：幂等，不产生事件也不推进新批次。
    const repeated = queue.poll(lastBatchId, 'client')
    expect(repeated.events).toHaveLength(0)
    expect(queue.ackState().nextBatchId).toBe(state.nextBatchId)

    // 非法确认（未来批次号 / 未确认当前批次）不能跳过 inflight 数据。
    queue.push(tool('s1', 'r1', 'guard-1'))
    const held = queue.poll(undefined, 'client')
    expect(held.events.map(label)).toEqual(['tool:s1:guard-1'])
    queue.push(tool('s1', 'r1', 'guard-2'))
    const illegal = queue.poll(999999, 'client')
    expect(illegal.replay).toBe(true)
    expect(illegal.events.map(label)).toEqual(['tool:s1:guard-1'])
    // 确认当前批次后才推进到下一个事件。
    const advanced = queue.poll(held.batchId, 'client')
    expect(advanced.events.map(label)).toEqual(['tool:s1:guard-2'])
    expect(queue.ackState().retainedBatchIds).toBeLessThanOrEqual(128)
    await queue.dispose()
  })

  it('异步 poll/ack 大批量确认：保留记录恒定、内存不随确认次数增长', async () => {
    const queue = new RuntimeEventQueue({ ...PROD, limit: 8, byteLimit: 1024, spoolPath: tempSpool() })
    const rounds = 3000
    for (let i = 0; i < rounds; i += 1) {
      queue.push(tool('s1', 'r1', `a${i}`))
      const polled = await queue.pollAsync(undefined, 'client')
      expect(polled.events).toHaveLength(1)
      const confirmed = await queue.pollAsync(polled.batchId, 'client')
      expect(confirmed.events).toHaveLength(0)
      if (i === 0) expect(queue.ackState().retainedBatchIds).toBe(1)
    }
    const state = queue.ackState()
    expect(state.completedBatchCount).toBe(rounds)
    expect(state.retainedBatchIds).toBe(128)
    expect(state.inflightBatchId).toBeNull()
    await queue.dispose()
  }, 60000)
})
