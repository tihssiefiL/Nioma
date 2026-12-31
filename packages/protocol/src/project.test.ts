import { describe, expect, it } from 'vitest'
import { collectChildSessionIds, inTaskCenterScope, type SessionInfo } from './project'

function session(id: string, patch: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    projectId: 'p-1',
    mode: 'agent',
    title: id,
    channelId: 'ch-1',
    modelId: 'model-1',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

function child(id: string, parentSessionId: string): SessionInfo {
  return session(id, { origin: 'child', parentSessionId })
}

describe('collectChildSessionIds', () => {
  it('collects direct children of the parent', () => {
    const sessions = [session('p'), child('a', 'p'), child('b', 'p'), child('other', 'q')]
    expect(collectChildSessionIds(sessions, 'p')).toEqual(['a', 'b'])
  })

  it('walks deeper levels so a child of a child is removed too', () => {
    const sessions = [session('p'), child('a', 'p'), child('a1', 'a')]
    expect(collectChildSessionIds(sessions, 'p')).toEqual(['a', 'a1'])
  })

  it('leaves forks alone: they carry parentSessionId but are independent talks', () => {
    const sessions = [
      session('p'),
      session('fork', { origin: 'fork', parentSessionId: 'p' }),
      child('c', 'p'),
    ]
    expect(collectChildSessionIds(sessions, 'p')).toEqual(['c'])
  })

  it('returns nothing for a session without children', () => {
    expect(collectChildSessionIds([session('p'), child('c', 'q')], 'p')).toEqual([])
  })

  it('stops on a cycle instead of expanding forever', () => {
    const sessions = [child('a', 'b'), child('b', 'a')]
    expect(collectChildSessionIds(sessions, 'a')).toEqual(['b'])
  })
})

it('isolates task centers by explicit scope before considering legacy project IDs', () => {
  const general = session('g', { scope: 'general' })
  const project = session('p')
  expect(inTaskCenterScope(general, null)).toBe(true)
  expect(inTaskCenterScope(general, 'p-1')).toBe(false)
  expect(inTaskCenterScope(project, null)).toBe(false)
  expect(inTaskCenterScope(project, 'p-1')).toBe(true)
  expect(inTaskCenterScope(project, 'p-2')).toBe(false)
  expect(inTaskCenterScope(session('legacy', { mode: 'chat' }), null)).toBe(true)
  expect(inTaskCenterScope(session('empty', { projectId: '' }), '')).toBe(false)
})
