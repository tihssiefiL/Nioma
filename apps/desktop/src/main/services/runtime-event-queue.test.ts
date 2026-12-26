import { describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from './runtime-event-queue'

function delta(sessionId: string, runId: string, text: string, type: 'text' | 'thinking' = 'text'): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId, seq: 1, delta: { type, text } }
}

describe('RuntimeEventQueue', () => {
  it('合并相邻同轮同类型增量且不丢字', () => {
    const queue = new RuntimeEventQueue()
    const chunks = Array.from({ length: 5000 }, (_, i) => `c${i}`)
    for (const text of chunks) queue.push(delta('s1', 'r1', text))
    expect(queue.size()).toBe(1)
    const events = queue.drain()
    expect(events).toHaveLength(1)
    const only = events[0]
    expect(only?.type).toBe('run.delta')
    if (only?.type === 'run.delta') expect(only.delta.text).toBe(chunks.join(''))
    expect(queue.droppedCount()).toBe(0)
  })

  it('保留工具/审批/错误等事件顺序，不跨会话或类型合并', () => {
    const queue = new RuntimeEventQueue()
    queue.push(delta('s1', 'r1', 'a'))
    queue.push({ kind: 'event', type: 'run.tool', runId: 'r1', sessionId: 's1', step: { id: 't', name: 'read', input: {}, status: 'running' } })
    queue.push(delta('s1', 'r1', 'b'))
    queue.push(delta('s2', 'r1', 'c'))
    queue.push(delta('s1', 'r1', 'd', 'thinking'))
    queue.push({ kind: 'event', type: 'run.finished', runId: 'r1', sessionId: 's1', status: 'done' })
    const texts = queue.drain().map((event) => (event.type === 'run.delta' ? `${event.sessionId}:${event.delta.text}` : event.type))
    expect(texts).toEqual(['s1:a', 'run.tool', 's1:b', 's2:c', 's1:d', 'run.finished'])
  })
})
