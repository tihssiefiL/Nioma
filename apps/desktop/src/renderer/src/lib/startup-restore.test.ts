import { describe, expect, it } from 'vitest'
import type { ProjectInfo, SelectionRestore, SessionInfo, SessionMode } from '@nioma/protocol'
import { resolveRestoredProject, resolveRestoredSession } from './startup-restore'

function project(id: string, overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return { id, name: id, root: `/proj/${id}`, createdAt: 0, updatedAt: 0, ...overrides }
}

function session(
  id: string,
  overrides: Partial<SessionInfo> & { mode?: SessionMode; projectId?: string } = {},
): SessionInfo {
  return {
    id,
    projectId: 'p1',
    mode: 'agent',
    title: id,
    channelId: 'c1',
    modelId: 'm1',
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function selection(overrides: Partial<SelectionRestore> = {}): SelectionRestore {
  return { mode: 'agent', projectId: 'p1', sessionId: 's1', ...overrides }
}

describe('resolveRestoredProject', () => {
  it('restores the remembered project', () => {
    expect(resolveRestoredProject(selection(), [project('p1'), project('p2')])).toBe('p1')
  })

  it('restores an archived project — archiving is not closing', () => {
    expect(resolveRestoredProject(selection(), [project('p1', { archived: true })])).toBe('p1')
  })

  it('falls back when the project is gone', () => {
    expect(resolveRestoredProject(selection(), [project('p2')])).toBeNull()
  })

  it('returns null without a memory or without a project on record', () => {
    expect(resolveRestoredProject(null, [project('p1')])).toBeNull()
    expect(
      resolveRestoredProject({ mode: 'chat', projectId: null, sessionId: null }, [project('p1')]),
    ).toBeNull()
    expect(resolveRestoredProject(selection(), [])).toBeNull()
  })
})

describe('resolveRestoredSession', () => {
  it('restores the remembered session inside its project', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 's2' }),
        sessions: [session('s1'), session('s2')],
        scope: { mode: 'agent', projectId: 'p1' },
      }),
    ).toBe('s2')
  })

  it('restores a general session in the Chat 标签 even when its projectId is empty', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ mode: 'chat', sessionId: 'g1', projectId: null }),
        sessions: [session('g1', { scope: 'general', projectId: '' }), session('c1', { mode: 'chat', projectId: '' })],
        scope: { mode: 'chat', projectId: null },
      }),
    ).toBe('g1')
  })

  it('每个标签各自记住会话：优先 sessionByMode[当前标签]', () => {
    expect(
      resolveRestoredSession({
        selection: selection({
          mode: 'chat',
          sessionId: 'g1',
          projectId: null,
          sessionByMode: { agent: 's2', chat: 'g1' },
        }),
        sessions: [session('s2')],
        scope: { mode: 'agent', projectId: 'p1' },
      }),
    ).toBe('s2')
  })

  it('ignores a remembered session from another project', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 's1', projectId: 'p1' }),
        sessions: [session('s1', { projectId: 'p2' })],
        scope: { mode: 'agent', projectId: 'p1' },
      }),
    ).toBeNull()
  })

  it('ignores a remembered session from the other mode', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 'c1' }),
        sessions: [session('c1', { mode: 'chat', projectId: '' })],
        scope: { mode: 'chat', projectId: null },
      }),
    ).toBe('c1')
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 'c1' }),
        sessions: [session('c1', { mode: 'agent' })],
        scope: { mode: 'chat', projectId: null },
      }),
    ).toBeNull()
  })

  it('uses the project lastSessionId when there is no memory', () => {
    expect(
      resolveRestoredSession({
        selection: null,
        sessions: [session('s1'), session('s2')],
        scope: { mode: 'agent', projectId: 'p1' },
        lastSessionId: 's2',
      }),
    ).toBe('s2')
  })

  it('prefers the remembered session over lastSessionId', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 's1' }),
        sessions: [session('s1'), session('s2')],
        scope: { mode: 'agent', projectId: 'p1' },
        lastSessionId: 's2',
      }),
    ).toBe('s1')
  })

  it('falls through to lastSessionId when the remembered session was deleted', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 'gone' }),
        sessions: [session('s2')],
        scope: { mode: 'agent', projectId: 'p1' },
        lastSessionId: 's2',
      }),
    ).toBe('s2')
  })

  it('returns null when neither candidate is in the current scope', () => {
    expect(
      resolveRestoredSession({
        selection: selection({ sessionId: 'gone' }),
        sessions: [session('s3')],
        scope: { mode: 'agent', projectId: 'p1' },
        lastSessionId: 'also-gone',
      }),
    ).toBeNull()
  })
})
