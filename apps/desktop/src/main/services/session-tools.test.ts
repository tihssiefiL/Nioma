import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { InteractionRequest, SessionInfo } from '@nioma/protocol'
import { ProjectSessionStore } from './project-session-store'
import { currentToolsOf, setGeneralTools } from './session-tools'
import type { InteractionBroker } from './interaction-broker'
import type { SessionDirGrantService } from './session-dir-grants'

let tempDir: string | null = null

function createStore(): ProjectSessionStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-tools-'))
  return new ProjectSessionStore(join(tempDir, 'projects.json'))
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function baseInput() {
  return { title: '新会话', channelId: 'ch-1', modelId: 'm-1' }
}

function fakeInteractions(pending: InteractionRequest[] = []) {
  const cleared: string[] = []
  const broker = {
    listPending: () => pending,
    clearSession: (sessionId: string) => {
      cleared.push(sessionId)
    },
  } as unknown as InteractionBroker
  return { broker, cleared, pending }
}

function fakeGrants() {
  const revoked: string[] = []
  return {
    service: { revokeSession: (sessionId: string) => revoked.push(sessionId) } as unknown as SessionDirGrantService,
    revoked,
  }
}

describe('general tools toggle (shared by desktop IPC and remote)', () => {
  it('switches a general session between auto and off and broadcasts the change', () => {
    const store = createStore()
    const session = store.createSession({ ...baseInput(), projectId: '', mode: 'agent', scope: 'general' })
    const { broker } = fakeInteractions()
    const grants = fakeGrants()
    const updated: SessionInfo[] = []

    const next = setGeneralTools(
      { store, interactions: broker, sessionDirGrants: grants.service, onUpdated: (item) => updated.push(item) },
      session.id,
      'off',
    )
    expect(next.tools).toBe('off')
    expect(updated.map((item) => item.tools)).toEqual(['off'])

    const back = setGeneralTools({ store, interactions: broker, sessionDirGrants: grants.service }, session.id, 'auto')
    expect(back.tools).toBe('auto')
    expect(store.getSession(session.id)?.tools).toBe('auto')
  })

  it('is idempotent: setting the value already in effect writes nothing', () => {
    const store = createStore()
    const session = store.createSession({ ...baseInput(), projectId: '', mode: 'agent', scope: 'general' })
    const grants = fakeGrants()
    let pushes = 0
    const result = setGeneralTools(
      { store, sessionDirGrants: grants.service, onUpdated: () => (pushes += 1) },
      session.id,
      'auto',
    )
    expect(result.id).toBe(session.id)
    expect(pushes).toBe(0)
    expect(grants.revoked).toHaveLength(0)
  })

  it('rejects switching while running or waiting for an interaction', () => {
    const store = createStore()
    const session = store.createSession({ ...baseInput(), projectId: '', mode: 'agent', scope: 'general' })
    expect(() =>
      setGeneralTools({ store, isRunning: () => true }, session.id, 'off'),
    ).toThrow('SESSION_BUSY')

    const { broker } = fakeInteractions([
      {
        interactionId: 'i1',
        kind: 'ask_user',
        askUser: { sessionId: session.id, runId: 'r1', questions: [], timeoutMs: 1, expiresAt: 1 },
      },
    ])
    expect(() => setGeneralTools({ store, interactions: broker }, session.id, 'off')).toThrow('SESSION_BUSY')
    expect(store.getSession(session.id)?.tools).toBe('auto')
  })

  it('rejects switching while the queue still has pending messages (paused included)', () => {
    const store = createStore()
    const session = store.createSession({ ...baseInput(), projectId: '', mode: 'agent', scope: 'general' })
    expect(() => setGeneralTools({ store, hasQueued: () => true }, session.id, 'off')).toThrow('SESSION_BUSY')
    expect(store.getSession(session.id)?.tools).toBe('auto')
    // 队列清空后可以切换
    const next = setGeneralTools({ store, hasQueued: () => false }, session.id, 'off')
    expect(next.tools).toBe('off')
  })

  it('turning tools off revokes temporary directory grants and does not restore them on', () => {
    const store = createStore()
    const session = store.createSession({ ...baseInput(), projectId: '', mode: 'agent', scope: 'general' })
    const { broker, cleared } = fakeInteractions()
    const grants = fakeGrants()
    setGeneralTools({ store, interactions: broker, sessionDirGrants: grants.service }, session.id, 'off')
    expect(cleared).toEqual([session.id])
    expect(grants.revoked).toEqual([session.id])
    setGeneralTools({ store, interactions: broker, sessionDirGrants: grants.service }, session.id, 'auto')
    // 重新开启不重新授权，也不会再次撤销
    expect(cleared).toEqual([session.id])
    expect(grants.revoked).toEqual([session.id])
  })

  it('upgrades an old pure chat session to general agent when tools are turned on', () => {
    const store = createStore()
    const session = store.createSession({ ...baseInput(), projectId: '', mode: 'chat', scope: 'general' })
    expect(currentToolsOf(session)).toBe('off')
    const next = setGeneralTools({ store }, session.id, 'auto')
    expect(next.mode).toBe('agent')
    expect(next.tools).toBe('auto')
    expect(store.getSession(session.id)?.mode).toBe('agent')
  })

  it('refuses project sessions and validates the expected tools value', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-tools-proj-'))
    const project = store.createProject({ name: 'Demo', root })
    const projectSession = store.createSession({ ...baseInput(), projectId: project.id, mode: 'agent' })
    expect(() => setGeneralTools({ store }, projectSession.id, 'off')).toThrow('CAPABILITY_UNAVAILABLE')
    rmSync(root, { recursive: true, force: true })

    const general = store.createSession({ ...baseInput(), projectId: '', mode: 'agent', scope: 'general' })
    expect(() => setGeneralTools({ store }, general.id, 'maybe')).toThrow('SCOPE_INVALID')
    expect(() => setGeneralTools({ store }, general.id, 'off', { expectedTools: 'off' })).toThrow(
      'REMOTE_STATE_CHANGED',
    )
    expect(store.getSession(general.id)?.tools).toBe('auto')
  })
})
