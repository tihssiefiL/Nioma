import { describe, expect, it } from 'vitest'
import { buildRemoteSearchResult, type RemoteSearchSession } from './remote-search'

const now = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

function session(overrides: Partial<RemoteSearchSession> & { id: string }): RemoteSearchSession {
  return {
    projectId: 'p1',
    mode: 'agent',
    scope: 'project',
    updatedAt: now - DAY,
    ...overrides,
  }
}

const sessions = new Map<string, RemoteSearchSession>(
  [
    session({ id: 's1' }),
    session({ id: 'g1', projectId: '', scope: 'general' }),
    session({ id: 'g2', projectId: '', scope: 'general', archived: true }),
    session({ id: 'old', updatedAt: now - 40 * DAY }),
    session({ id: 'flow', flow: 'analysis' }),
    session({ id: 'child', origin: 'child' }),
    session({ id: 'limited', childWriteScope: 'readonly' }),
    session({ id: 'worker', workerTaskId: 'wt-1' }),
    session({ id: 'p2', projectId: 'p2' }),
  ].map((item) => [item.id, item]),
)
const projectIds = new Set(['p1', 'p2'])

function hit(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    sessionTitle: `标题-${sessionId}`,
    turnId: `t-${sessionId}`,
    field: 'text',
    snippet: '命中片段\n换行',
    ...overrides,
  }
}

describe('remote session search filtering', () => {
  it('returns only visible project sessions and hides general unless includeGeneral', () => {
    const result = buildRemoteSearchResult({
      hits: ['s1', 'g1', 'flow', 'child', 'limited', 'worker', 'missing'].map((id) => hit(id)),
      sessions,
      projectIds,
      archived: 'all',
      includeGeneral: false,
      offset: 0,
      limit: 20,
      now,
    })
    expect(result.items.map((item) => item.sessionId)).toEqual(['s1'])
    const withGeneral = buildRemoteSearchResult({
      hits: [hit('s1'), hit('g1')],
      sessions,
      projectIds,
      archived: 'all',
      includeGeneral: true,
      offset: 0,
      limit: 20,
      now,
    })
    expect(withGeneral.items.map((item) => item.sessionId)).toEqual(['s1', 'g1'])
    expect(withGeneral.items[1]).toMatchObject({ scope: 'general', projectId: '' })
  })

  it('filters by scope, project and archive state', () => {
    const general = buildRemoteSearchResult({
      hits: [hit('s1'), hit('g1')],
      sessions,
      projectIds,
      scope: 'general',
      archived: 'all',
      includeGeneral: true,
      offset: 0,
      limit: 20,
      now,
    })
    expect(general.items.map((item) => item.sessionId)).toEqual(['g1'])
    const p2 = buildRemoteSearchResult({
      hits: [hit('s1'), hit('p2')],
      sessions,
      projectIds,
      projectId: 'p2',
      archived: 'all',
      includeGeneral: false,
      offset: 0,
      limit: 20,
      now,
    })
    expect(p2.items.map((item) => item.sessionId)).toEqual(['p2'])
    // 默认只看未归档：超过 30 天未活动的会话与手动归档的 Chat 都不在结果里
    const active = buildRemoteSearchResult({
      hits: [hit('s1'), hit('old'), hit('g2')],
      sessions,
      projectIds,
      archived: 'active',
      includeGeneral: true,
      offset: 0,
      limit: 20,
      now,
    })
    expect(active.items.map((item) => item.sessionId)).toEqual(['s1'])
    const archived = buildRemoteSearchResult({
      hits: [hit('s1'), hit('old'), hit('g2')],
      sessions,
      projectIds,
      archived: 'archived',
      includeGeneral: true,
      offset: 0,
      limit: 20,
      now,
    })
    expect(archived.items.map((item) => item.sessionId).sort()).toEqual(['g2', 'old'])
  })

  it('paginates with a cursor and deduplicates identical hits', () => {
    const hits = [hit('s1', { field: 'title' }), hit('s1', { field: 'title' }), hit('s1'), hit('p2')]
    const first = buildRemoteSearchResult({
      hits,
      sessions,
      projectIds,
      archived: 'all',
      includeGeneral: false,
      offset: 0,
      limit: 2,
      now,
    })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).toBe('2')
    const second = buildRemoteSearchResult({
      hits,
      sessions,
      projectIds,
      archived: 'all',
      includeGeneral: false,
      offset: 2,
      limit: 2,
      now,
    })
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeUndefined()
    // 摘要折叠换行并限长
    expect(first.items[0]?.snippet).toBe('命中片段 换行')
  })
})
