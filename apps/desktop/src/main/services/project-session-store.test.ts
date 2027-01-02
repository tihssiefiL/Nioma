import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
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

  it('refuses a filesystem root as the project root', () => {
    const store = createStore()
    // 盘符根/文件系统根当项目：整盘扫描会撞上读不了的系统目录，整盘写授权也超出项目边界。
    expect(() => store.createProject({ name: 'Root', root: parse(tmpdir()).root })).toThrow(
      '不能把盘符根或文件系统根直接作为项目',
    )
    expect(store.listProjects()).toHaveLength(0)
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

  // 新项目还没有会话时，输入框里就能选顾问：选择必须随创建请求落盘，
  // 否则那一下点击没有归处，用户发出去才会发现专家没生效。
  it('keeps the expert picked before the first message', () => {
    const store = createStore()
    const agent = store.createSession({
      projectId: '',
      title: '新会话',
      channelId: 'ch-1',
      modelId: 'm',
      expertId: 'expert-linux',
    })
    expect(agent.expertId).toBe('expert-linux')
    expect(store.getSession(agent.id)?.expertId).toBe('expert-linux')

    // Chat 会话没有工具，顾问无从工作：传了也不存。
    const chat = store.createSession({
      projectId: '',
      title: '闲聊',
      channelId: '',
      modelId: '',
      mode: 'chat',
      expertId: 'expert-linux',
    })
    expect(chat.expertId).toBeUndefined()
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

  it('keeps fork lineage, and reads records without it as ordinary sessions', () => {
    const store = createStore()
    const parent = store.createSession({
      projectId: '',
      title: '原对话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'chat',
    })
    const fork = store.createSession({
      id: 'copy-1',
      projectId: '',
      title: '原对话 · 分支',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'chat',
      parentSessionId: parent.id,
      origin: 'fork',
      forkedFromTurnId: 't2',
    })
    expect(fork).toMatchObject({
      parentSessionId: parent.id,
      origin: 'fork',
      forkedFromTurnId: 't2',
    })

    // Records written before forking existed carry no lineage fields; a dirty
    // value must not turn into a phantom branch in the sidebar.
    const storePath = join(tempDir as string, 'projects.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as {
      sessions: Array<Record<string, unknown>>
    }
    raw.sessions = raw.sessions.map((session) => ({
      ...session,
      mode: 'chat',
      origin: 'something-else',
      parentSessionId: 42,
    }))
    writeFileSync(storePath, JSON.stringify(raw))

    const reopened = new ProjectSessionStore(storePath)
    for (const session of reopened.listAllSessions()) {
      expect(session.origin).toBeUndefined()
      expect(session.parentSessionId).toBeUndefined()
    }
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

  it('bumps the owning project when a session changes', () => {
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

      // 项目侧的时间要跟着会话活动走：默认选中哪个项目靠它（见 pickActiveProject）。
      vi.setSystemTime(1_700_000_000_000 + 30_000)
      store.updateSession(session.id, { title: '改名' })
      expect(store.getProject(project.id)?.updatedAt).toBe(1_700_000_030_000)

      // chat 会话不绑项目，谁的时间都不该被动到。
      const chat = store.createSession({
        projectId: '',
        title: '闲聊',
        channelId: '',
        modelId: '',
        mode: 'chat',
      })
      vi.setSystemTime(1_700_000_060_000)
      store.updateSession(chat.id, { title: '闲聊二' })
      expect(store.getProject(project.id)?.updatedAt).toBe(1_700_000_030_000)

      // 重开后能读到同一个时间（否则重启后默认项目会跳回最早那个）。
      const reopened = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
      expect(reopened.getProject(project.id)?.updatedAt).toBe(1_700_000_030_000)

      rmSync(root, { recursive: true, force: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('archives by hand without touching the last-activity stamp', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const store = createStore()
      const session = store.createSession({
        projectId: '',
        title: '闲聊',
        channelId: '',
        modelId: '',
        mode: 'chat',
      })

      // 归档是用户操作，不是对话活动：updatedAt 必须停在最后一轮。
      vi.setSystemTime(1_700_000_000_000 + 60_000)
      const archived = store.setSessionArchived(session.id, true)
      expect(archived.archived).toBe(true)
      expect(archived.updatedAt).toBe(1_700_000_000_000)

      const reopened = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
      expect(reopened.getSession(session.id)?.archived).toBe(true)

      // 取消归档写成显式 false（而不是删字段），否则旧会话会被 30 天规则
      // 在下一帧重新收回去。
      const restored = reopened.setSessionArchived(session.id, false)
      expect(restored.archived).toBe(false)
      expect(new ProjectSessionStore(join(tempDir as string, 'projects.json')).getSession(session.id)?.archived).toBe(
        false,
      )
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

  it('archives a project by hand without touching its updatedAt', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const store = createStore()
      const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
      const project = store.createProject({ name: 'Demo', root })

      // 归档是用户操作，不是项目活动：updatedAt 必须停在上一次真实活动。
      vi.setSystemTime(1_700_000_000_000 + 60_000)
      const archived = store.setProjectArchived(project.id, true)
      expect(archived.archived).toBe(true)
      expect(archived.updatedAt).toBe(1_700_000_000_000)

      const reopened = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
      expect(reopened.getProject(project.id)?.archived).toBe(true)
      // 归档不解除绑定：项目仍在列表里，目录也还在。
      expect(reopened.listProjects()).toHaveLength(1)
      expect(existsSync(root)).toBe(true)

      const restored = reopened.setProjectArchived(project.id, false)
      expect(restored.archived).toBe(false)

      expect(() => reopened.setProjectArchived('missing', true)).toThrow('项目不存在')

      rmSync(root, { recursive: true, force: true })
    } finally {
      vi.useRealTimers()
    }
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

describe('星标标记', () => {
  function setupChatSession(store: ProjectSessionStore, title: string): string {
    return store.createSession({
      projectId: '',
      title,
      channelId: '',
      modelId: '',
      mode: 'chat',
    }).id
  }

  it('星标只翻标记：不碰 updatedAt、不动归档', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const store = createStore()
      const id = setupChatSession(store, '一')

      vi.setSystemTime(1_700_000_000_000 + 5_000)
      const starred = store.setSessionStarred(id, true)
      expect(starred.starred).toBe(true)
      expect(starred.archived).toBeUndefined()
      // 点标记不算对话活动，时间戳必须停在创建时刻。
      expect(starred.updatedAt).toBe(1_700_000_000_000)

      const unstarred = store.setSessionStarred(id, false)
      expect(unstarred.starred).toBe(false)
      expect(unstarred.updatedAt).toBe(1_700_000_000_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('归档保留星标标记，列表顺序仍由 updatedAt 决定', () => {
    const store = createStore()
    const id = setupChatSession(store, '一')
    store.setSessionStarred(id, true)

    const archived = store.setSessionArchived(id, true)
    expect(archived).toMatchObject({ archived: true, starred: true })
    // 归档不刷时间：侧栏时间记的是最后一轮对话，不是最后一次点按钮。
    expect(archived.updatedAt).toBe(store.getSession(id)?.updatedAt)
  })

  it('星标不会把会话顶到列表最前', () => {
    const store = createStore()
    const older = setupChatSession(store, 'older')
    const newer = setupChatSession(store, 'newer')
    store.setSessionStarred(older, true)

    // 主进程顺序（决定默认选中）永远是最近活动在前，与星标无关。
    expect(store.listAllSessions().map((item) => item.id)).toEqual([newer, older])
  })

  it('旧记录的脏值被收口，早期版本的 order 键被丢弃', () => {
    const store = createStore()
    const id = setupChatSession(store, 'a')
    const storePath = join(tempDir as string, 'projects.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as {
      sessions: Array<Record<string, unknown>>
    }
    const target = raw.sessions[0]
    if (!target) throw new Error('missing session')
    target.starred = 'yes'
    // 手动排序已移除：旧文件里的 order 不该继续存在。
    target.order = -1
    writeFileSync(storePath, JSON.stringify(raw))

    const reopened = new ProjectSessionStore(storePath)
    const session = reopened.getSession(id)
    expect(session?.starred).toBeUndefined()

    // 再写一次盘，order 键就从文件里消失了。
    reopened.setSessionStarred(id, true)
    const after = JSON.parse(readFileSync(storePath, 'utf8')) as {
      sessions: Array<Record<string, unknown>>
    }
    expect(after.sessions[0]).not.toHaveProperty('order')
  })
})

describe('会话与项目改名', () => {
  it('只改会话标题：不动 updatedAt，也不动项目侧的活动时间', () => {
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

      vi.setSystemTime(1_700_000_000_000 + 60_000)
      const renamed = store.renameSession(session.id, '  修好的  名字  ')
      expect(renamed.title).toBe('修好的 名字')
      // 改名不是对话活动：时间与项目侧的时间都停在原处，排序也不会跳。
      expect(renamed.updatedAt).toBe(session.updatedAt)
      expect(store.getProject(project.id)?.updatedAt).toBe(project.updatedAt)

      rmSync(root, { recursive: true, force: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('拒绝空 / 过长会话名称与不存在的会话', () => {
    const store = createStore()
    const id = store.createSession({
      projectId: '',
      title: '一',
      channelId: '',
      modelId: '',
      mode: 'chat',
    }).id
    expect(() => store.renameSession(id, '   ')).toThrow('会话名称不能为空')
    expect(() => store.renameSession(id, 'x'.repeat(61))).toThrow('会话名称不能超过 60 个字符')
    expect(() => store.renameSession('missing', '新名字')).toThrow('会话不存在')
    // 失败的改名不落盘：名字还是原来的。
    expect(store.getSession(id)?.title).toBe('一')
  })

  it('改项目名只换 display 名：root 与 updatedAt 不变，重开后仍是新名字', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const store = createStore()
      const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
      const project = store.createProject({ name: 'Demo', root })

      vi.setSystemTime(1_700_000_000_000 + 60_000)
      const renamed = store.renameProject(project.id, '  Nioma  文档 ')
      expect(renamed).toMatchObject({ id: project.id, name: 'Nioma 文档', root })
      // 改名不算项目活动：默认选中项目的判断不能被改名影响。
      expect(renamed.updatedAt).toBe(project.updatedAt)

      const reopened = new ProjectSessionStore(join(tempDir as string, 'projects.json'))
      expect(reopened.getProject(project.id)?.name).toBe('Nioma 文档')

      expect(() => store.renameProject(project.id, ' ')).toThrow('项目名称不能为空')
      expect(() => store.renameProject(project.id, 'x'.repeat(61))).toThrow('项目名称不能超过 60 个字符')
      expect(() => store.renameProject('missing', 'X')).toThrow('项目不存在')

      rmSync(root, { recursive: true, force: true })
    } finally {
      vi.useRealTimers()
    }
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

describe('ProjectSessionStore corruption recovery', () => {
  it('keeps the corrupt file intact, blocks writes, and restores the last good backup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-store-corrupt-'))
    try {
      const file = join(dir, 'projects.json')
      const seed = new ProjectSessionStore(file)
      const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
      seed.createProject({ name: 'First', root })
      // 第二次写入前会把第一个版本复制成 .bak。
      seed.createProject({ name: 'Second', root: mkdtempSync(join(tmpdir(), 'nioma-proj-')) })

      const broken = '{"version":1,"projects":[{"id":"p1"'
      writeFileSync(file, broken, 'utf8')
      const store = new ProjectSessionStore(file)

      expect(store.isCorrupt()).toBe(true)
      expect(readFileSync(file, 'utf8')).toBe(broken)
      expect(store.getRecoveryStatus().health).toBe('corrupt')
      expect(store.getRecoveryStatus().corruptPath).toBeTruthy()
      expect(existsSync(store.getRecoveryStatus().corruptPath!)).toBe(true)
      expect(() => store.createProject({ name: 'Blocked', root })).toThrow('项目索引已损坏')

      const restored = store.restoreFromBackup()
      expect(restored.health).toBe('ok')
      expect(store.isCorrupt()).toBe(false)
      expect(store.listProjects().map((project) => project.name)).toEqual(['First'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rebuilds projects and sessions from logs and the Pi transcript cwd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-store-rebuild-'))
    try {
      const file = join(dir, 'projects.json')
      writeFileSync(file, 'not json', 'utf8')
      const sessionsDir = join(dir, 'sessions')
      const root = mkdtempSync(join(tmpdir(), 'nioma-proj-rebuild-'))

      const s1 = join(sessionsDir, 's1')
      mkdirSync(join(s1, 'pi'), { recursive: true })
      writeFileSync(
        join(s1, 'events.jsonl'),
        `${JSON.stringify({ type: 'turn/start', turnId: 't1', input: '整理周报内容', at: 100 })}\n` +
          `${JSON.stringify({ type: 'turn/end', turnId: 't1', modelId: 'm1', at: 200 })}\n`,
      )
      writeFileSync(
        join(s1, 'pi', 'current.json'),
        JSON.stringify({ path: join(s1, 'pi', 'chat.jsonl') }),
      )
      writeFileSync(
        join(s1, 'pi', 'chat.jsonl'),
        `${JSON.stringify({ type: 'session', cwd: root })}\n`,
      )

      const s2 = join(sessionsDir, 's2')
      mkdirSync(s2, { recursive: true })
      writeFileSync(
        join(s2, 'events.jsonl'),
        `${JSON.stringify({ type: 'turn/start', turnId: 't1', input: '没有 transcript', at: 300 })}\n`,
      )

      const store = new ProjectSessionStore(file, { sessionsDir })
      const candidate = store.previewRebuild()
      expect(candidate.projects).toHaveLength(1)
      expect(candidate.projects[0]?.root).toBe(root)
      expect(candidate.sessions).toHaveLength(2)
      const rebuilt1 = candidate.sessions.find((session) => session.id === 's1')
      expect(rebuilt1).toMatchObject({ projectId: candidate.projects[0]?.id, title: '整理周报内容' })
      expect(candidate.unresolvedSessionIds).toEqual(['s2'])

      const applied = store.applyRebuild(candidate)
      expect(applied.health).toBe('ok')
      expect(store.listProjects()).toHaveLength(1)
      expect(store.listAllSessions()).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ProjectSessionStore 索引与列表缓存（O11）', () => {
  it('getSession/getProject 使用索引并在更新、删除后同步失效', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
    const project = store.createProject({ name: 'Demo', root })
    const session = store.createSession({
      projectId: project.id,
      title: '任务一',
      channelId: 'ch-1',
      modelId: 'deepseek-chat',
    })
    expect(store.getSession(session.id)?.title).toBe('任务一')
    expect(store.getProject(project.id)?.name).toBe('Demo')

    const updated = store.updateSession(session.id, { title: '改名' })
    expect(updated.title).toBe('改名')
    expect(store.getSession(session.id)?.title).toBe('改名')

    store.removeSessions([session.id])
    expect(store.getSession(session.id)).toBeUndefined()
    expect(store.listSessions(project.id)).toEqual([])

    store.removeProject(project.id)
    expect(store.getProject(project.id)).toBeUndefined()
    rmSync(root, { recursive: true, force: true })
  })

  it('listAllSessions 复用排序结果且对返回数组副本做隔离', () => {
    vi.useFakeTimers()
    try {
      const store = createStore()
      const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
      const project = store.createProject({ name: 'Demo', root })
      const ids: string[] = []
      let now = 1000
      for (const title of ['a', 'b', 'c']) {
        now += 1000
        vi.setSystemTime(now)
        ids.push(
          store.createSession({
            projectId: project.id,
            title,
            channelId: 'ch-1',
            modelId: 'deepseek-chat',
          }).id,
        )
      }
      const first = store.listAllSessions()
      expect(first.map((item) => item.title)).toEqual(['c', 'b', 'a'])

      // 调用方修改返回数组（排序/删除/追加）不得影响后续查询或内部数据。
      first.reverse()
      first.pop()
      first.push({ ...first[0]!, id: 'injected' })
      const second = store.listAllSessions()
      expect(second.map((item) => item.title)).toEqual(['c', 'b', 'a'])

      // 更新会话后缓存失效并重新排序。
      vi.setSystemTime(now + 1000)
      store.updateSession(ids[0]!, { title: 'a2' })
      expect(store.listAllSessions().map((item) => item.title)).toEqual(['a2', 'c', 'b'])

      // listSessions 同样返回副本，不污染索引。
      const byProject = store.listSessions(project.id)
      byProject.length = 0
      expect(store.listSessions(project.id)).toHaveLength(3)
      rmSync(root, { recursive: true, force: true })
    } finally {
      vi.useRealTimers()
    }
  })
})
