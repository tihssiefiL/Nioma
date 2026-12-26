import { describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { coalesceRuntimeEvents } from './agent-events'

function delta(sessionId: string, runId: string, text: string, type: 'text' | 'thinking' = 'text'): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId, seq: 0, delta: { type, text } }
}

describe('coalesceRuntimeEvents', () => {
  it('合并相邻同轮同类型流式增量并保留拼接顺序', () => {
    const merged = coalesceRuntimeEvents([
      delta('s1', 'r1', '你'),
      delta('s1', 'r1', '好'),
      delta('s1', 'r1', '！'),
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ type: 'run.delta', delta: { type: 'text', text: '你好！' } })
  })

  it('不跨会话/轮次/类型合并，也不越过工具等事件合并', () => {
    const merged = coalesceRuntimeEvents([
      delta('s1', 'r1', 'a'),
      delta('s1', 'r1', 'b'),
      delta('s2', 'r1', 'c'),
      delta('s1', 'r2', 'd'),
      delta('s1', 'r2', 'e', 'thinking'),
      delta('s1', 'r2', 'f'),
      {
        kind: 'event',
        type: 'run.tool',
        runId: 'r2',
        sessionId: 's1',
        step: { id: 't1', name: 'read', input: {}, status: 'ok' },
      },
      delta('s1', 'r2', 'g'),
    ])
    expect(merged.map((event) => (event.type === 'run.delta' ? event.delta.text : event.type))).toEqual([
      'ab',
      'c',
      'd',
      'e',
      'f',
      'run.tool',
      'g',
    ])
  })

  it('不丢失任何文本字符', () => {
    const chunks = Array.from({ length: 500 }, (_, i) => `片段${i}-`)
    const merged = coalesceRuntimeEvents(chunks.map((text) => delta('s1', 'r1', text)))
    const joined = merged.map((event) => (event.type === 'run.delta' ? event.delta.text : '')).join('')
    expect(joined).toBe(chunks.join(''))
  })
})
