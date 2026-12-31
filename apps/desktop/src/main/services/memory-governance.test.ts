/**
 * 第十九轮 P0：记忆作用域矩阵（M1–M20）与冲突/更新/失效治理。
 *
 * 组合使用真实 MemoryStore / ProjectSessionStore / memory-host / memory-retrieval /
 * memory-inference，不 mock 存储实现；全部在临时目录运行。
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryItem } from '@nioma/protocol'
import { MemoryStore } from './memory-store'
import { ProjectSessionStore } from './project-session-store'
import {
  contextMemories,
  selectMemoriesForInjection,
  memoryTokens,
} from './memory-retrieval'
import {
  createMemoryHostHandler,
  type MemoryToolRequest,
} from './memory-host'
import { recordInferredMemories } from './memory-inference'
import {
  isActiveMemory,
  isVisibleToModel,
  panelMemories,
  viewerOfSession,
  visibleMemories,
  type MemoryViewer,
} from './memory-scope'
import { reconcileConflicts, extractTopicValue } from './memory-conflict'
import { MemoryTurnScopes, deriveTurnMemoryCeiling } from './memory-turn-policy'

const tempDirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeStore(dir = tempDir('nioma-r19-mem-')): { store: MemoryStore; path: string; dir: string } {
  const path = join(dir, 'memory.json')
  return { store: new MemoryStore(path), path, dir }
}

function makeProjectStore(): { store: ProjectSessionStore; root: string } {
  const dir = tempDir('nioma-r19-proj-')
  const root = join(dir, 'projects.json')
  return { store: new ProjectSessionStore(root), root: dir }
}
function mkdirProject(name: string): string {
  const dir = join(tempDir('nioma-r19-roots-'), name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function texts(items: readonly MemoryItem[]): string[] {
  return items.map((item) => item.text)
}

describe('记忆作用域矩阵 M1–M20', () => {
  it('M1：同一项目不同会话共享允许的项目记忆', () => {
    const { store } = makeStore()
    const a = store.add({ text: '本项目使用 Bun 运行测试', projectId: 'p1' })
    store.add({ text: '仅会话 A 私有', sessionId: 's1' })
    const fromB = selectMemoriesForInjection(store.all(), { sessionId: 's2', projectId: 'p1' }, '怎么跑测试').items
    expect(texts(fromB)).toContain(a.text)
    expect(texts(fromB)).not.toContain('仅会话 A 私有')
  })

  it('M2：不同项目之间不串用项目记忆', () => {
    const { store } = makeStore()
    store.add({ text: '项目 A 使用 npm', projectId: 'pA' })
    store.add({ text: '项目 B 使用 pnpm', projectId: 'pB' })
    const a = texts(visibleMemories(store.all(), { sessionId: 'sa', projectId: 'pA' }))
    const b = texts(visibleMemories(store.all(), { sessionId: 'sb', projectId: 'pB' }))
    expect(a).toEqual(['项目 A 使用 npm'])
    expect(b).toEqual(['项目 B 使用 pnpm'])
  })

  it('M3：全局用户偏好正常生效（所有作用域可见）', () => {
    const { store } = makeStore()
    store.add({ text: '始终使用中文回复' })
    expect(texts(visibleMemories(store.all(), { sessionId: 's1', projectId: 'p1' }))).toContain('始终使用中文回复')
    expect(texts(visibleMemories(store.all(), { sessionId: 'chat-1' }))).toContain('始终使用中文回复')
  })

  it('M4：会话临时信息不自动成为长期偏好/全局记忆', () => {
    const { store } = makeStore()
    const result = recordInferredMemories(store, '记住：仅本会话，不要使用自动格式化', {
      sessionId: 's1',
      projectId: 'p1',
    })
    expect(result.added).toHaveLength(1)
    expect(result.added[0]?.sessionId).toBe('s1')
    expect(result.added[0]?.projectId).toBeUndefined()
    expect(texts(visibleMemories(store.all(), { sessionId: 's2', projectId: 'p1' }))).toEqual([])
    // 本轮临时要求不落长期记忆
    const temp = recordInferredMemories(store, '记住：本轮只用中文回答', { sessionId: 's1', projectId: 'p1' })
    expect(temp.added).toHaveLength(0)
  })

  it('M5：Chat 会话与项目 Agent 会话记忆边界隔离', () => {
    const { store } = makeStore()
    const host = createMemoryHostHandler({
      memory: store,
      session: (id) =>
        id === 'agent-1'
          ? { id, mode: 'agent', projectId: 'p1' }
          : { id, mode: 'chat', scope: 'general' },
      notify: () => undefined,
    })
    const agent = host({ method: 'memoryAdd', payload: { sessionId: 'agent-1', text: '项目规则 A' } } as MemoryToolRequest)
    const chatList = host({ method: 'memoryList', payload: { sessionId: 'chat-1' } } as MemoryToolRequest) as { items: MemoryItem[] }
    expect((agent as { item: MemoryItem }).item.projectId).toBe('p1')
    expect(texts(chatList.items)).toEqual([])
    const chat = host({ method: 'memoryAdd', payload: { sessionId: 'chat-1', text: '聊天偏好' } } as MemoryToolRequest)
    expect((chat as { item: MemoryItem }).item.sessionId).toBe('chat-1')
    expect((chat as { item: MemoryItem }).item.projectId).toBeUndefined()
    expect(texts(visibleMemories(store.all(), { sessionId: 'agent-1', projectId: 'p1' }))).not.toContain('聊天偏好')
  })

  it('M6：项目切换后只能看到当前绑定项目的记忆', () => {
    const { store } = makeStore()
    store.add({ text: '项目 A 规则', projectId: 'pA' })
    store.add({ text: '项目 B 规则', projectId: 'pB' })
    const viewerA: MemoryViewer = { sessionId: 'sA', projectId: 'pA' }
    const viewerB: MemoryViewer = { sessionId: 'sB', projectId: 'pB' }
    expect(texts(visibleMemories(store.all(), viewerA))).toEqual(['项目 A 规则'])
    expect(texts(visibleMemories(store.all(), viewerB))).toEqual(['项目 B 规则'])
  })

  it('M7/M8/M18：项目改名、目录重新绑定、项目 ID 与路径变化不导致错误绑定', () => {
    const { store: projects } = makeProjectStore()
    const rootA = mkdirProject('proj-a')
    const rootB = mkdirProject('proj-b')
    const project = projects.createProject({ name: '旧名字', root: rootA })
    const session = projects.createSession({
      projectId: project.id,
      title: '会话',
      channelId: 'c1',
      modelId: 'm1',
    })
    const mem = makeStore()
    mem.store.add({ text: '项目 A 的约定', projectId: project.id })

    // 改名：ID 不变 → 记忆仍可见；同名新项目（不同 ID）不共享。
    projects.renameProject(project.id, '新名字')
    expect(viewerOfSession(session).projectId).toBe(project.id)
    expect(texts(visibleMemories(mem.store.all(), viewerOfSession(session)))).toEqual(['项目 A 的约定'])

    const sameNameOther = projects.createProject({ name: '新名字', root: rootB })
    expect(sameNameOther.id).not.toBe(project.id)
    expect(texts(visibleMemories(mem.store.all(), { sessionId: 'other', projectId: sameNameOther.id }))).toEqual([])

    // 目录重新绑定到另一路径：projectId 不变，记忆仍跟随项目；不按路径串项目。
    const rebound = projects.rebindWorkspace(project.id, { root: rootB, mode: 'write' })
    expect(rebound.id).toBe(project.id)
    expect(rebound.root.endsWith(basename(rootB))).toBe(true)
    expect(texts(visibleMemories(mem.store.all(), { sessionId: session.id, projectId: rebound.id }))).toEqual([
      '项目 A 的约定',
    ])
    // 同一路径上的另一个项目 ID 不会继承 A 的记忆。
    const otherAtOldRoot = projects.createProject({ name: '借用旧目录', root: rootA })
    expect(otherAtOldRoot.id).not.toBe(project.id)
    expect(texts(visibleMemories(mem.store.all(), { sessionId: 'x', projectId: otherAtOldRoot.id }))).toEqual([])
  })

  it('M9：项目归档与恢复后记忆仍按原项目作用域读取', () => {
    const { store: projects } = makeProjectStore()
    const root = mkdirProject('archive')
    const project = projects.createProject({ name: '归档项目', root })
    const archived = projects.setProjectArchived(project.id, true)
    expect(archived.archived).toBe(true)
    const mem = makeStore()
    mem.store.add({ text: '归档前约定', projectId: project.id })
    // 归档不是删除：恢复后仍按项目 ID 可见。
    projects.setProjectArchived(project.id, false)
    expect(texts(visibleMemories(mem.store.all(), { sessionId: 's', projectId: project.id }))).toEqual([
      '归档前约定',
    ])
  })

  it('M10：会话分叉后新会话不继承旧会话私有记忆，仍可见项目/全局记忆', () => {
    const { store: projects } = makeProjectStore()
    const root = mkdirProject('fork')
    const project = projects.createProject({ name: '分叉项目', root })
    const parent = projects.createSession({
      projectId: project.id,
      title: '父会话',
      channelId: 'c',
      modelId: 'm',
      id: 'parent-session',
    })
    const child = projects.createSession({
      projectId: project.id,
      title: '分叉会话',
      channelId: 'c',
      modelId: 'm',
      id: 'fork-session',
      parentSessionId: parent.id,
      origin: 'fork',
      forkedFromTurnId: 't1',
    })
    const mem = makeStore()
    mem.store.add({ text: '项目共享约定', projectId: project.id })
    mem.store.add({ text: '父会话私有', sessionId: parent.id })
    mem.store.add({ text: '全局偏好' })
    const forkVisible = texts(visibleMemories(mem.store.all(), viewerOfSession(child)))
    expect(forkVisible).toContain('项目共享约定')
    expect(forkVisible).toContain('全局偏好')
    expect(forkVisible).not.toContain('父会话私有')
  })

  it('M11/M12：子 Agent 可见范围不能扩大父会话权限，父会话记忆隔离', () => {
    const { store } = makeStore()
    store.add({ text: '全局记忆' })
    store.add({ text: '项目记忆', projectId: 'p1' })
    store.add({ text: '父会话私有', sessionId: 'parent' })
    const childViewer: MemoryViewer = { sessionId: 'child', projectId: 'p1' }
    const childVisible = texts(visibleMemories(store.all(), childViewer))
    expect(childVisible).toEqual(expect.arrayContaining(['全局记忆', '项目记忆']))
    expect(childVisible).not.toContain('父会话私有')
    const parentVisible = texts(visibleMemories(store.all(), { sessionId: 'parent', projectId: 'p1' }))
    expect(parentVisible).toContain('父会话私有') // 父会话自己可见
    expect(texts(visibleMemories(store.all(), { sessionId: 'child', projectId: undefined }))).not.toContain('项目记忆')
  })

  it('M13：多个 Agent/运行同时更新同一记忆不丢更新且版本递增', async () => {
    const { store, path } = makeStore()
    const item = store.add({ text: '项目使用 npm', projectId: 'p1', source: 'inferred' })
    const scopes = new MemoryTurnScopes()
    scopes.register('s1', 'run-1', 'project')
    scopes.register('s2', 'run-2', 'project')
    const hostA = createMemoryHostHandler({
      memory: store,
      session: (id) => ({ id, mode: 'agent', projectId: 'p1' }),
      notify: () => undefined,
      resolveRun: (sid, rid) => scopes.resolve(sid, rid),
    })
    const hostB = createMemoryHostHandler({
      memory: store,
      session: (id) => ({ id, mode: 'agent', projectId: 'p1' }),
      notify: () => undefined,
      resolveRun: (sid, rid) => scopes.resolve(sid, rid),
    })
    await Promise.all([
      Promise.resolve().then(() =>
        hostA({
          method: 'memoryUpdate',
          payload: { sessionId: 's1', runId: 'run-1', id: item.id, text: '项目使用 Bun' },
        } as MemoryToolRequest),
      ),
      Promise.resolve().then(() =>
        hostB({
          method: 'memoryUpdate',
          payload: { sessionId: 's2', runId: 'run-2', id: item.id, text: '项目使用 Bun 且用 bun test' },
        } as MemoryToolRequest),
      ),
    ])
    const reloaded = new MemoryStore(path).all()
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0]!.version).toBe(3)
    expect(reloaded[0]!.text).toContain('Bun')
  })

  it('M14：应用重启后记忆读取一致（含作用域与治理字段）', () => {
    const { store, path } = makeStore()
    const item = store.add({ text: '项目规则', projectId: 'p1' })
    store.update(item.id, { disabled: true })
    const reloaded = new MemoryStore(path)
    expect(reloaded.all()).toHaveLength(1)
    expect(reloaded.all()[0]).toMatchObject({ text: '项目规则', projectId: 'p1', disabled: true })
    expect(isActiveMemory(reloaded.all()[0]!)).toBe(false)
  })

  it('M15：用户删除记忆后不再注入，也不出现在模型可见列表', () => {
    const { store } = makeStore()
    const item = store.add({ text: '已删除规则', projectId: 'p1' })
    store.remove(item.id)
    const result = selectMemoriesForInjection(store.all(), { sessionId: 's', projectId: 'p1' }, '规则')
    expect(result.items).toEqual([])
    expect(visibleMemories(store.all(), { sessionId: 's', projectId: 'p1' })).toEqual([])
  })

  it('M16：用户禁用记忆后停止注入与后台写入', () => {
    const { store } = makeStore()
    store.add({ text: '项目规则', projectId: 'p1' })
    store.setEnabled(false)
    expect(store.isEnabled()).toBe(false)
    const ctx = contextMemories(store, { sessionId: 's', projectId: 'p1' }, '规则')
    expect(ctx.items).toEqual([])
    const inferred = recordInferredMemories(store, '记住：项目使用 Rust', { sessionId: 's', projectId: 'p1' })
    expect(inferred.added).toEqual([])
    const host = createMemoryHostHandler({
      memory: store,
      session: (id) => ({ id, mode: 'agent', projectId: 'p1' }),
      notify: () => undefined,
    })
    expect(() =>
      host({ method: 'memoryAdd', payload: { sessionId: 's', text: '新增' } } as MemoryToolRequest),
    ).toThrow('长期记忆功能已禁用')
    expect(host({ method: 'memoryList', payload: { sessionId: 's' } } as MemoryToolRequest)).toEqual({ items: [] })
    // 重新启用后恢复注入；禁用期间没有新增条目。
    store.setEnabled(true)
    expect(store.all().map((i) => i.text)).toEqual(['项目规则'])
    expect(contextMemories(store, { sessionId: 's', projectId: 'p1' }, '规则').items).toHaveLength(1)
  })

  it('M17：跨安装恢复后的记忆作用域仍按原 projectId/sessionId 生效', () => {
    const { store, path, dir } = makeStore()
    store.add({ text: '项目 A 约定', projectId: 'pA' })
    store.add({ text: '会话私有', sessionId: 's1' })
    store.add({ text: '全局规则' })
    const restoredDir = tempDir('nioma-r19-restore-')
    const restoredPath = join(restoredDir, 'memory.json')
    copyFileSync(path, restoredPath)
    const restored = new MemoryStore(restoredPath)
    expect(texts(visibleMemories(restored.all(), { sessionId: 's1', projectId: 'pA' }))).toEqual(
      expect.arrayContaining(['项目 A 约定', '会话私有', '全局规则']),
    )
    expect(texts(visibleMemories(restored.all(), { sessionId: 's2', projectId: 'pB' }))).toEqual(['全局规则'])
    expect(dir).toBeTruthy()
  })

  it('M19：多端/多会话并发请求相互隔离（项目 A/B 同时读取不串数据）', async () => {
    const { store } = makeStore()
    store.add({ text: '项目 A 记忆', projectId: 'pA' })
    store.add({ text: '项目 B 记忆', projectId: 'pB' })
    store.add({ text: '会话 A 私有', sessionId: 'sA' })
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        Promise.resolve(
          selectMemoriesForInjection(
            store.all(),
            i % 2 === 0 ? { sessionId: 'sA', projectId: 'pA' } : { sessionId: 'sB', projectId: 'pB' },
            '项目',
          ),
        ),
      ),
    )
    for (let i = 0; i < results.length; i += 1) {
      const list = texts(results[i]!.items)
      if (i % 2 === 0) {
        expect(list).toContain('项目 A 记忆')
        expect(list).not.toContain('项目 B 记忆')
      } else {
        expect(list).toContain('项目 B 记忆')
        expect(list).not.toContain('项目 A 记忆')
      }
    }
  })

  it('M20：旧版本 1.x 记忆兼容：旧推断条目待确认、用户条目照常可用', () => {
    const dir = tempDir('nioma-r19-legacy-')
    const path = join(dir, 'memory.json')
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        items: [
          { id: 'u1', text: '用户确认的全局规则', source: 'user', confidence: 1, createdAt: 1, updatedAt: 1, version: 1 },
          { id: 'i1', text: '旧版自动推断无作用域', source: 'inferred', confidence: 0.6, createdAt: 2, updatedAt: 2, version: 1 },
        ],
      }),
    )
    const store = new MemoryStore(path)
    const modelVisible = visibleMemories(store.all(), { sessionId: 's', projectId: 'p' })
    expect(texts(modelVisible)).toEqual(['用户确认的全局规则'])
    const panel = panelMemories(store.all(), { sessionId: 's', projectId: 'p' })
    expect(texts(panel)).toContain('旧版自动推断无作用域')
    expect(panel.find((item) => item.id === 'i1')?.legacyInferred).toBe(true)
  })
})

describe('记忆冲突、更新与失效治理', () => {
  it('项目从 npm 迁移到 Bun：旧规则被更新/失效，不与其他冲突条目同时注入', () => {
    const { store } = makeStore()
    recordInferredMemories(store, '记住：本项目使用 npm 运行测试', { sessionId: 's', projectId: 'p1' })
    expect(texts(visibleMemories(store.all(), { sessionId: 's', projectId: 'p1' }))).toEqual([
      '本项目使用 npm 运行测试',
    ])
    // 用户明确纠正「npm 不要再使用，改为 Bun」由推断层原地改写同作用域旧条目。
    recordInferredMemories(store, '不对，本项目改成 Bun 运行测试，不再用 npm', {
      sessionId: 's',
      projectId: 'p1',
    })
    const active = visibleMemories(store.all(), { sessionId: 's', projectId: 'p1' })
    expect(texts(active)).toHaveLength(1)
    expect(active[0]!.text).toContain('Bun')
    expect(store.all().some((i) => i.text.includes('npm'))).toBe(false)
  })

  it('回答风格从详细改为简洁：新用户指令替代旧条目，旧条目保留为已失效不注入', () => {
    const { store } = makeStore()
    const detailed = store.add({ text: '回答风格要详细', source: 'user' })
    const concise = store.add({ text: '回答风格要简洁', source: 'user' })
    const all = store.all()
    const old = all.find((i) => i.id === detailed.id)!
    const current = all.find((i) => i.id === concise.id)!
    expect(old.invalidatedAt).toBeDefined()
    expect(old.supersededBy).toBe(concise.id)
    expect(current.invalidatedAt).toBeUndefined()
    expect(texts(visibleMemories(all, { sessionId: 's' }))).toEqual(['回答风格要简洁'])
    // 原始记忆保留在存储与面板中，可审计。
    expect(texts(panelMemories(all, { sessionId: 's' }))).toContain('回答风格要详细')
  })

  it('技术方案 A 迁移到 B、旧项目约定失效：旧内容不再作为有效依据', () => {
    const { store } = makeStore()
    const a = store.add({ text: '项目数据库采用 MySQL', projectId: 'p1' })
    const b = store.add({ text: '项目数据库采用 PostgreSQL', projectId: 'p1' })
    const active = visibleMemories(store.all(), { sessionId: 's', projectId: 'p1' })
    expect(texts(active)).toEqual(['项目数据库采用 PostgreSQL'])
    expect(store.all().find((i) => i.id === a.id)?.supersededBy).toBe(b.id)
    // 另一项目的相同主题不受影响。
    store.add({ text: '项目数据库采用 MySQL', projectId: 'p2' })
    expect(texts(visibleMemories(store.all(), { sessionId: 's2', projectId: 'p2' }))).toEqual([
      '项目数据库采用 MySQL',
    ])
  })

  it('用户明确纠正模型记错的信息：memory_update 原地改写后旧文本不再存在', () => {
    const { store } = makeStore()
    const wrong = store.add({ text: '项目使用 webpack 构建', projectId: 'p1', source: 'inferred' })
    const host = createMemoryHostHandler({
      memory: store,
      session: (id) => ({ id, mode: 'agent', projectId: 'p1' }),
      notify: () => undefined,
    })
    host({
      method: 'memoryUpdate',
      payload: { sessionId: 's', id: wrong.id, text: '项目使用 Vite 构建' },
    } as MemoryToolRequest)
    const active = visibleMemories(store.all(), { sessionId: 's', projectId: 'p1' })
    expect(texts(active)).toEqual(['项目使用 Vite 构建'])
    expect(store.all()[0]!.text).not.toContain('webpack')
    expect(store.all()[0]!.confirmedAt).toBeDefined()
  })

  it('无法客观确认的冲突（两条同来源推断）保留待确认，不注入也不删除', () => {
    const { store } = makeStore()
    const first = store.add({ text: '项目使用 Rollup 打包', projectId: 'p1', source: 'inferred', confidence: 0.6 })
    const second = store.add({ text: '项目使用 esbuild 打包', projectId: 'p1', source: 'inferred', confidence: 0.6 })
    const all = store.all()
    expect(all).toHaveLength(2)
    expect(all.every((i) => i.needsConfirmation === true)).toBe(true)
    expect(visibleMemories(all, { sessionId: 's', projectId: 'p1' })).toEqual([])
    expect(panelMemories(all, { sessionId: 's', projectId: 'p1' })).toHaveLength(2)
    expect([first.id, second.id].every((id) => all.some((i) => i.id === id))).toBe(true)
    // 用户确认其中一条后，另一条仍保留待确认，确认条恢复注入。
    store.update(second.id, { needsConfirmation: false, confirmed: true, source: 'user' })
    const after = store.all()
    const active = visibleMemories(after, { sessionId: 's', projectId: 'p1' })
    expect(active.map((i) => i.id)).toContain(second.id)
    expect(after.length).toBe(2)
  })

  it('当前用户指令优先于较旧偏好：旧推断冲突条目失效，新确认条目生效', () => {
    const { store } = makeStore()
    const oldPref = store.add({ text: '汇报风格要详细', projectId: 'p1', source: 'inferred', confidence: 0.6 })
    const current = store.add({ text: '汇报风格要简洁', projectId: 'p1', source: 'user' })
    const all = store.all()
    expect(all.find((i) => i.id === oldPref.id)?.invalidatedAt).toBeDefined()
    expect(all.find((i) => i.id === current.id)?.invalidatedAt).toBeUndefined()
  })

  it('重复保存同一信息不产生重复条目（同作用域去重）', () => {
    const { store } = makeStore()
    const host = createMemoryHostHandler({
      memory: store,
      session: (id) => ({ id, mode: 'agent', projectId: 'p1' }),
      notify: () => undefined,
    })
    const first = host({
      method: 'memoryAdd',
      payload: { sessionId: 's', text: '项目使用 Bun' },
    } as MemoryToolRequest) as { item: MemoryItem }
    const second = host({
      method: 'memoryAdd',
      payload: { sessionId: 's', text: '项目使用 Bun' },
    } as MemoryToolRequest) as { item: MemoryItem; duplicated?: boolean }
    expect(second.duplicated).toBe(true)
    expect(second.item.id).toBe(first.item.id)
    expect(store.all()).toHaveLength(1)
  })

  it('仅凭模型推测不会创建用户偏好；一次性任务要求不保存', () => {
    const { store } = makeStore()
    expect(recordInferredMemories(store, '这个文件先不用改，等我确认', { sessionId: 's', projectId: 'p1' }).added).toHaveLength(0)
    expect(recordInferredMemories(store, '这次任务用表格输出即可', { sessionId: 's', projectId: 'p1' }).added).toHaveLength(0)
    expect(store.all()).toEqual([])
  })

  it('提取主题/取值与冲突对判定是确定性的', () => {
    expect(extractTopicValue('项目使用 npm')).toEqual({ topic: '项目', value: 'npm' })
    expect(extractTopicValue('回答要详细')).toEqual({ topic: '回答', value: '详细' })
    expect(extractTopicValue('使用 Bun 运行测试并生成覆盖率报告')).toBeNull() // 多子句不自动判冲突
    const base: MemoryItem = {
      id: 'a',
      text: '项目使用 npm',
      source: 'user',
      confidence: 1,
      projectId: 'p1',
      confirmedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      version: 1,
    }
    const other: MemoryItem = { ...base, id: 'b', text: '项目使用 Bun', confirmedAt: 2 }
    const resolved = reconcileConflicts([base, other], 'b', 100)
    expect(resolved.superseded).toEqual([{ id: 'a', by: 'b' }])
    expect(resolved.items.find((i) => i.id === 'a')?.invalidatedAt).toBe(100)
  })
})
