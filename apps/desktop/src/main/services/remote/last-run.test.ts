import { describe, expect, it } from 'vitest'
import { hydrateLastRuns } from './last-run'

describe('hydrateLastRuns（重启后从会话日志恢复最后轮次）', () => {
  it('restores the latest visible turn id and status for every session', () => {
    const turns: Record<string, Array<{ id: string; status: 'done' | 'failed' | 'interrupted' }>> = {
      s1: [
        { id: 'r1', status: 'done' },
        { id: 'r2', status: 'failed' },
      ],
      s2: [{ id: 'r3', status: 'done' }],
      empty: [],
    }
    const restored = hydrateLastRuns({
      sessionIds: ['s1', 's2', 'empty'],
      readTurns: (id) => turns[id] ?? [],
    })
    expect(restored.get('s1')).toEqual({ id: 'r2', status: 'failed' })
    expect(restored.get('s2')).toEqual({ id: 'r3', status: 'done' })
    expect(restored.has('empty')).toBe(false)
  })

  it('keeps a crashed run as interrupted and skips unreadable sessions', () => {
    const restored = hydrateLastRuns({
      sessionIds: ['crash', 'broken', 'ok'],
      readTurns: (id) => {
        if (id === 'broken') throw new Error('corrupt')
        if (id === 'crash') return [{ id: 'r9', status: 'interrupted' }]
        return [{ id: 'r10', status: 'done' }]
      },
    })
    expect(restored.get('crash')).toEqual({ id: 'r9', status: 'interrupted' })
    expect(restored.get('ok')).toEqual({ id: 'r10', status: 'done' })
    expect(restored.has('broken')).toBe(false)
  })

  it('prefers the cached last-run path and keeps readTurns when no fast path is provided', () => {
    const restored = hydrateLastRuns({
      sessionIds: ['cached', 'empty', 'failed'],
      readTurns: () => [],
      readLastRun: (id) => {
        if (id === 'cached') return { id: 'r7', status: 'stopped' }
        if (id === 'empty') return undefined
        throw new Error('unreadable')
      },
    })
    expect(restored.get('cached')).toEqual({ id: 'r7', status: 'stopped' })
    expect(restored.has('empty')).toBe(false)
    expect(restored.has('failed')).toBe(false)

    const viaTurns = hydrateLastRuns({
      sessionIds: ['turns', 'none'],
      readTurns: (id) => (id === 'turns' ? [{ id: 'r1', status: 'done' }] : []),
    })
    expect(viaTurns.get('turns')).toEqual({ id: 'r1', status: 'done' })
    expect(viaTurns.has('none')).toBe(false)
  })
})
