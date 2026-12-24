import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSessionStore } from './project-session-store'

let tempDir: string | null = null

function createStore(): ProjectSessionStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-scope-'))
  return new ProjectSessionStore(join(tempDir, 'projects.json'))
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function baseInput() {
  return { title: '新会话', channelId: 'ch-1', modelId: 'm-1' }
}

describe('会话范围（SessionScope）的存储语义', () => {
  it('显式 general + agent：无项目也允许，默认工具 auto', () => {
    const store = createStore()
    const session = store.createSession({
      ...baseInput(),
      projectId: '',
      mode: 'agent',
      scope: 'general',
    })
    expect(session.projectId).toBe('')
    expect(session.scope).toBe('general')
    expect(session.mode).toBe('agent')
    expect(session.tools).toBe('auto')
    // 通用会话不会写进任何项目的 lastSessionId
    expect(store.listProjects()).toHaveLength(0)
  })

  it('显式 general + chat：scope 为 general，工具开关缺省（等价 off）', () => {
    const store = createStore()
    const session = store.createSession({
      ...baseInput(),
      projectId: '',
      mode: 'chat',
      scope: 'general',
    })
    expect(session.scope).toBe('general')
    expect(session.tools).toBeUndefined()
    expect(session.mcp).toEqual({ mode: 'off' })
  })

  it('通用会话绑定项目、或纯对话绑项目都是矛盾组合', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-scope-proj-'))
    const project = store.createProject({ name: 'Demo', root })

    expect(() =>
      store.createSession({ ...baseInput(), projectId: project.id, mode: 'agent', scope: 'general' }),
    ).toThrow('SCOPE_INVALID')

    expect(() =>
      store.createSession({ ...baseInput(), projectId: project.id, mode: 'chat', scope: 'project' }),
    ).toThrow('SCOPE_INVALID')

    rmSync(root, { recursive: true, force: true })
  })

  it('省略 scope 的旧调用保留原行为：agent → project，chat → general', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-scope-legacy-'))
    const project = store.createProject({ name: 'Demo', root })

    const agentSession = store.createSession({
      ...baseInput(),
      projectId: project.id,
      title: '旧 agent',
    })
    expect(agentSession.scope).toBe('project')
    expect(agentSession.tools).toBeUndefined()

    const chatSession = store.createSession({
      ...baseInput(),
      projectId: '',
      mode: 'chat',
      title: '旧 chat',
    })
    expect(chatSession.scope).toBe('general')

    rmSync(root, { recursive: true, force: true })
  })

  it('工具开关持久化：updateSession({ tools: off }) 后重新加载仍是 off，消息与 ID 不变', () => {
    const store = createStore()
    const session = store.createSession({
      ...baseInput(),
      projectId: '',
      mode: 'agent',
      scope: 'general',
    })
    store.updateSession(session.id, { tools: 'off' })

    const reloaded = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
    const restored = reloaded.getSession(session.id)
    expect(restored?.id).toBe(session.id)
    expect(restored?.tools).toBe('off')
    expect(restored?.scope).toBe('general')
  })

  it('兼容读取旧记录（幂等，不重写历史）：老 chat → general+chat，老 agent → project', () => {
    const dir = createStorePath()
    writeFileSync(
      join(dir, 'projects.json'),
      JSON.stringify({
        version: 1,
        legacyMigrated: true,
        projects: [],
        sessions: [
          {
            id: 'old-chat',
            projectId: '',
            mode: 'chat',
            title: '旧 chat',
            channelId: 'ch',
            modelId: 'm',
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: 'old-agent',
            projectId: 'p-missing',
            mode: 'agent',
            title: '旧 agent（项目已缺失）',
            channelId: 'ch',
            modelId: 'm',
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    )
    const store = new ProjectSessionStore(join(dir, 'projects.json'))
    const chat = store.getSession('old-chat')
    const agent = store.getSession('old-agent')
    expect(chat?.scope).toBe('general')
    expect(chat?.tools).toBeUndefined()
    // 项目缺失的旧 agent 仍是 project，不自动转成通用助手
    expect(agent?.scope).toBe('project')
    expect(agent?.mode).toBe('agent')
    // 兼容读取不写回磁盘
    const raw = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8')) as {
      sessions: Array<{ scope?: string }>
    }
    expect(raw.sessions.every((item) => item.scope === undefined)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })
})

function createStorePath(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-scope-file-'))
  return tempDir
}
