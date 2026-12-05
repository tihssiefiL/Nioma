import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectSessionStore, deriveSessionTitle } from './project-session-store'

let tempDir: string | null = null

function createStore(): ProjectSessionStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-store-'))
  return new ProjectSessionStore(join(tempDir, 'projects.json'))
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('ProjectSessionStore', () => {
  it('creates a project and reuses it for the same root', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))

    const project = store.createProject({ name: 'Demo', root })
    expect(store.listProjects()).toHaveLength(1)

    const again = store.createProject({ name: 'Other', root })
    expect(again.id).toBe(project.id)
    expect(store.listProjects()).toHaveLength(1)

    rmSync(root, { recursive: true, force: true })
  })

  it('creates sessions under a project and keeps the last session pointer', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
    const project = store.createProject({ name: 'Demo', root })

    const session = store.createSession({
      projectId: project.id,
      title: '任务一',
      channelId: 'ch-1',
      modelId: 'deepseek-chat',
    })

    expect(store.listSessions(project.id)).toHaveLength(1)
    expect(store.getProject(project.id)?.lastSessionId).toBe(session.id)

    rmSync(root, { recursive: true, force: true })
  })

  it('removes a project but never touches the project directory', async () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
    const project = store.createProject({ name: 'Demo', root })
    store.createSession({
      projectId: project.id,
      title: '任务一',
      channelId: 'ch-1',
      modelId: 'deepseek-chat',
    })

    store.removeProject(project.id)

    expect(store.listProjects()).toHaveLength(0)
    expect(store.listSessions(project.id)).toHaveLength(0)
    // Directory still exists on disk.
    const fs = await import('node:fs')
    expect(fs.existsSync(root)).toBe(true)

    rmSync(root, { recursive: true, force: true })
  })

  it('lists all sessions newest-first and supports a fixed migration id', () => {
    const store = createStore()
    const legacy = store.createSession({
      id: 'default',
      projectId: '',
      title: '默认会话',
      channelId: '',
      modelId: '',
    })
    expect(legacy.id).toBe('default')

    // Idempotent: creating the same fixed id returns the existing record.
    const again = store.createSession({
      id: 'default',
      projectId: '',
      title: '别的标题',
      channelId: '',
      modelId: '',
    })
    expect(again.title).toBe('默认会话')

    const newer = store.createSession({
      projectId: '',
      title: '新会话',
      channelId: '',
      modelId: '',
    })
    const all = store.listAllSessions()
    expect(all.map((s) => s.id)).toEqual([newer.id, 'default'])
  })

  it('rejects unknown projects but allows project-less sessions', () => {
    const store = createStore()
    expect(() =>
      store.createSession({ projectId: 'missing', title: 'x', channelId: '', modelId: '' }),
    ).toThrow('项目不存在')
    expect(store.createSession({ projectId: '', title: 'x', channelId: '', modelId: '' }).id).toBeTruthy()
  })

  it('stores session mode and migrates mode-less legacy records to agent', () => {
    const store = createStore()
    const chat = store.createSession({
      projectId: '',
      title: '闲聊',
      channelId: '',
      modelId: '',
      mode: 'chat',
    })
    expect(chat.mode).toBe('chat')
    const agent = store.createSession({ projectId: '', title: '干活', channelId: '', modelId: '' })
    expect(agent.mode).toBe('agent')

    // Legacy projects.json written before mode switching existed.
    const storePath = join(tempDir as string, 'projects.json')
    const legacy = JSON.parse(readFileSync(storePath, 'utf8')) as {
      sessions: Array<Record<string, unknown>>
    }
    legacy.sessions = legacy.sessions.map(({ mode: _mode, ...rest }) => rest)
    writeFileSync(storePath, JSON.stringify(legacy))
    const reopened = new ProjectSessionStore(storePath)
    expect(reopened.listAllSessions().every((session) => session.mode === 'agent')).toBe(true)
  })

  it('refreshes updatedAt on every update, even with an empty patch', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const store = createStore()
      const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
      const project = store.createProject({ name: 'Demo', root })
      const session = store.createSession({
        projectId: project.id,
        title: '任务一',
        channelId: '',
        modelId: '',
      })

      vi.setSystemTime(1_700_000_000_000 + 5_000)
      const bumped = store.updateSession(session.id, {})
      expect(bumped.title).toBe('任务一')
      expect(bumped.updatedAt).toBe(1_700_000_005_000)

      vi.setSystemTime(1_700_000_000_000 + 6_000)
      const retitled = store.updateSession(session.id, { title: '改名' })
      expect(retitled).toMatchObject({ title: '改名', updatedAt: 1_700_000_006_000 })

      rmSync(root, { recursive: true, force: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists a per-session channel and model binding', () => {
    const store = createStore()
    const session = store.createSession({
      projectId: '',
      title: '闲聊',
      channelId: 'ch-old',
      modelId: 'old-model',
      mode: 'chat',
    })

    const updated = store.updateSession(session.id, {
      channelId: 'ch-new',
      modelId: 'new-model',
    })
    expect(updated).toMatchObject({ channelId: 'ch-new', modelId: 'new-model' })

    const reopened = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
    expect(reopened.getSession(session.id)).toMatchObject({
      channelId: 'ch-new',
      modelId: 'new-model',
    })
  })

  it('latches the legacy migration persistently so default never resurrects', () => {
    const store = createStore()
    expect(store.isLegacyMigrated()).toBe(false)

    store.markLegacyMigrated()
    store.markLegacyMigrated() // idempotent
    expect(store.isLegacyMigrated()).toBe(true)

    const reopened = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
    expect(reopened.isLegacyMigrated()).toBe(true)
  })

  it('loads pre-latch projects.json as not migrated (upgrade path)', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
    const project = store.createProject({ name: 'Demo', root })
    store.createSession({ projectId: project.id, title: 'x', channelId: '', modelId: '' })

    // Rewrite the store exactly like a file written before the latch existed.
    const storePath = join(tempDir as string, 'projects.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as Record<string, unknown>
    delete raw.legacyMigrated
    writeFileSync(storePath, JSON.stringify(raw))

    const reopened = new ProjectSessionStore(storePath)
    expect(reopened.isLegacyMigrated()).toBe(false)
    expect(reopened.listAllSessions()).toHaveLength(1)

    rmSync(root, { recursive: true, force: true })
  })
})

describe('deriveSessionTitle', () => {
  it('titles fresh sessions from the first input', () => {
    expect(deriveSessionTitle('新会话', '  帮我修复   登录 bug ')).toBe('帮我修复 登录 bug')
    expect(deriveSessionTitle('默认会话', 'x'.repeat(50))).toBe(`${'x'.repeat(30)}…`)
  })

  it('keeps custom titles and ignores empty input', () => {
    expect(deriveSessionTitle('我的任务', '别的输入')).toBeNull()
    expect(deriveSessionTitle('新会话', '   ')).toBeNull()
  })
})
