import { describe, expect, it } from 'vitest'
import { THINKING_CHAR_LIMIT, type RuntimeEvent, type ToolStep } from '@nioma/protocol'
import { RunSnapshotStore } from './run-snapshot'

function started(runId = 'run-1', sessionId = 'sess-a', startedAt = 1_000): RuntimeEvent {
  return { kind: 'event', type: 'run.started', runId, sessionId, startedAt }
}

function delta(
  runId: string,
  text: string,
  type: 'text' | 'thinking' = 'text',
  sessionId = 'sess-a',
): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', runId, sessionId, seq: 0, delta: { type, text } }
}

function tool(id: string, status: ToolStep['status'] = 'running'): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.tool',
    runId: 'run-1',
    sessionId: 'sess-a',
    step: { id, name: 'read', input: { path: `/tmp/${id}` }, status },
  }
}

function finished(runId = 'run-1', sessionId = 'sess-a'): RuntimeEvent {
  return { kind: 'event', type: 'run.finished', runId, sessionId, status: 'done' }
}

function change(path: string, added: number, removed = 0): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.change',
    runId: 'run-1',
    sessionId: 'sess-a',
    changes: [{ path, added, removed }],
  }
}

describe('RunSnapshotStore', () => {
  it('accumulates streamed text, thinking and tool steps for a live run', () => {
    const store = new RunSnapshotStore()
    store.observe(started())
    store.observe(delta('run-1', 'Hel'))
    store.observe(delta('run-1', 'lo'))
    store.observe(delta('run-1', '先读文件', 'thinking'))
    store.observe(tool('s1'))
    store.observe(tool('s1', 'ok'))
    store.observe(tool('s2'))

    const live = store.forSession('sess-a')
    expect(live).toMatchObject({
      runId: 'run-1',
      sessionId: 'sess-a',
      startedAt: 1_000,
      text: 'Hello',
      thinking: '先读文件',
      compacting: false,
    })
    expect(live?.steps.map((step) => `${step.id}:${step.status}`)).toEqual(['s1:ok', 's2:running'])
  })

  it('drops the snapshot when the run finishes', () => {
    const store = new RunSnapshotStore()
    store.observe(started())
    store.observe(delta('run-1', 'partial'))
    store.observe(finished())
    expect(store.forSession('sess-a')).toBeUndefined()
  })

  it('ignores events for runs it never saw start', () => {
    const store = new RunSnapshotStore()
    store.observe(delta('ghost', 'text'))
    store.observe(tool('s1'))
    expect(store.forSession('sess-a')).toBeUndefined()
  })

  it('keeps runs of different sessions apart', () => {
    const store = new RunSnapshotStore()
    store.observe(started('run-1', 'sess-a'))
    store.observe(started('run-2', 'sess-b', 2_000))
    store.observe(delta('run-1', 'A'))
    store.observe(delta('run-2', 'B', 'text', 'sess-b'))
    expect(store.forSession('sess-a')?.text).toBe('A')
    expect(store.forSession('sess-b')?.text).toBe('B')
    store.observe(finished('run-1'))
    expect(store.forSession('sess-a')).toBeUndefined()
    expect(store.forSession('sess-b')?.runId).toBe('run-2')
  })

  it('tracks compaction so a recovered pane keeps the composer locked', () => {
    const store = new RunSnapshotStore()
    store.observe(started())
    store.observe({ kind: 'event', type: 'context.compacting', runId: 'run-1', sessionId: 'sess-a', reason: 'threshold' })
    expect(store.forSession('sess-a')?.compacting).toBe(true)
    store.observe({ kind: 'event', type: 'context.compacted', runId: 'run-1', sessionId: 'sess-a', ok: true })
    expect(store.forSession('sess-a')?.compacting).toBe(false)
  })

  it('accumulates live changes by path for a recovered pane', () => {
    const store = new RunSnapshotStore()
    store.observe(started())
    store.observe(change('src/a.ts', 3, 1))
    store.observe(change('src/b.ts', 0, 4))
    // 同一文件再次写入：快照里只留最新一版，不会长成两行。
    store.observe(change('src/a.ts', 7, 2))

    expect([...store.forSession('sess-a')!.changes.values()]).toEqual([
      { path: 'src/a.ts', added: 7, removed: 2 },
      { path: 'src/b.ts', added: 0, removed: 4 },
    ])
  })

  it('caps accumulated thinking at the protocol limit', () => {
    const store = new RunSnapshotStore()
    store.observe(started())
    store.observe(delta('run-1', 'x'.repeat(THINKING_CHAR_LIMIT + 100), 'thinking'))
    store.observe(delta('run-1', 'more', 'thinking'))
    expect(store.forSession('sess-a')?.thinking.length).toBe(THINKING_CHAR_LIMIT)
  })
})