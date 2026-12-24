import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChannelPublic, InteractionRequest } from '@nioma/protocol'
import { ProjectSessionStore } from './project-session-store'
import { sessionModelLockedReason, setSessionModel } from './session-model'
import type { ChannelService } from './channel-service'
import type { InteractionBroker } from './interaction-broker'

let tempDir: string | null = null

function createStore(): ProjectSessionStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-session-model-'))
  return new ProjectSessionStore(join(tempDir, 'projects.json'))
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function channels(): ChannelPublic[] {
  return [
    {
      id: 'ch-1',
      provider: 'openai',
      label: '渠道甲',
      baseUrl: 'https://api.example.com',
      models: ['gpt-x'],
      hasApiKey: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'ch-2',
      provider: 'deepseek',
      label: '渠道乙',
      baseUrl: 'https://api.example.com',
      models: ['gpt-x', 'gpt-y'],
      hasApiKey: true,
      createdAt: 1,
      updatedAt: 1,
    },
  ]
}

function deps(store: ProjectSessionStore, overrides: {
  interactions?: InteractionRequest[]
  isRunning?: (sessionId: string) => boolean
  hasQueued?: (sessionId: string) => boolean
} = {}) {
  const pending = overrides.interactions ?? []
  const interactions = {
    listPending: () => pending,
  } as unknown as InteractionBroker
  return {
    store,
    channelService: { list: () => channels() } as unknown as Pick<ChannelService, 'list'>,
    interactions,
    ...(overrides.isRunning ? { isRunning: overrides.isRunning } : {}),
    ...(overrides.hasQueued ? { hasQueued: overrides.hasQueued } : {}),
  }
}

function baseInput() {
  return {
    projectId: '',
    mode: 'agent' as const,
    scope: 'general' as const,
    title: '会话',
    channelId: 'ch-1',
    modelId: 'gpt-x',
  }
}

describe('session model switch validation (shared by desktop IPC and remote)', () => {
  it('switches the model when the session is idle and updates only that session', () => {
    const store = createStore()
    const session = store.createSession(baseInput())
    const other = store.createSession(baseInput())
    const updated = setSessionModel(deps(store), session.id, { channelId: 'ch-2', modelId: 'gpt-y' })
    expect(updated.channelId).toBe('ch-2')
    expect(updated.modelId).toBe('gpt-y')
    // 只改指定会话：另一个会话不动
    expect(store.getSession(other.id)?.modelId).toBe('gpt-x')
  })

  it('rejects switching while running, pending approval or queued (including paused queue)', () => {
    const store = createStore()
    const session = store.createSession(baseInput())
    const reasonOf = (options: Parameters<typeof deps>[1]) =>
      sessionModelLockedReason(deps(store, options), session.id)

    expect(reasonOf({ isRunning: () => true })).toBe('running')
    expect(
      reasonOf({
        interactions: [
          {
            interactionId: 'i1',
            kind: 'ask_user',
            askUser: { sessionId: session.id, runId: 'r1', questions: [], timeoutMs: 1, expiresAt: 1 },
          },
        ],
      }),
    ).toBe('pending')
    // 已暂停但仍有排队消息：同样锁定
    expect(reasonOf({ hasQueued: () => true })).toBe('queued')
    expect(reasonOf({})).toBeUndefined()

    expect(() =>
      setSessionModel(deps(store, { isRunning: () => true }), session.id, {
        channelId: 'ch-2',
        modelId: 'gpt-y',
      }),
    ).toThrow('SESSION_BUSY')
    expect(() =>
      setSessionModel(deps(store, { hasQueued: () => true }), session.id, {
        channelId: 'ch-2',
        modelId: 'gpt-y',
      }),
    ).toThrow('SESSION_BUSY')
    expect(store.getSession(session.id)?.channelId).toBe('ch-1')
  })

  it('rejects expected-value conflicts and strict unknown models without writing', () => {
    const store = createStore()
    const session = store.createSession(baseInput())
    expect(() =>
      setSessionModel(deps(store), session.id, {
        channelId: 'ch-2',
        modelId: 'gpt-x',
        expectedChannelId: 'ch-1',
        expectedModelId: 'gpt-other',
      }),
    ).toThrow('REMOTE_STATE_CHANGED')
    expect(() =>
      setSessionModel(deps(store), session.id, {
        channelId: 'ch-2',
        modelId: 'not-in-channel',
        strict: true,
      }),
    ).toThrow('REMOTE_STATE_CHANGED')
    expect(store.getSession(session.id)?.channelId).toBe('ch-1')
    // 非严格模式（桌面选择器）仍回退到渠道首个模型
    const fallback = setSessionModel(deps(store), session.id, {
      channelId: 'ch-2',
      modelId: 'removed-model',
    })
    expect(fallback.channelId).toBe('ch-2')
    expect(fallback.modelId).toBe('gpt-x')
  })
})
