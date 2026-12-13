import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSessionStore } from './project-session-store'
import { removeSessionWithChildren, type SessionRemovalDeps } from './session-removal'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

/** 一个项目 + 一个需求分析主会话，便于各用例按需挂子会话。 */
function fixture(): {
  store: ProjectSessionStore
  projectId: string
  analysisId: string
  addChild: (parentId: string, title?: string) => string
} {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-removal-'))
  const projectRoot = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
  const store = new ProjectSessionStore(join(tempDir, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const analysis = store.createSession({
    projectId: project.id,
    title: '需求分析',
    channelId: 'ch-1',
    modelId: 'model-1',
    flow: 'analysis',
  })
  return {
    store,
    projectId: project.id,
    analysisId: analysis.id,
    addChild: (parentId, title) => {
      const child = store.createSession({
        projectId: project.id,
        title: title ?? '子会话',
        channelId: 'ch-1',
        modelId: 'model-1',
        parentSessionId: parentId,
        origin: 'child',
      })
      return child.id
    },
  }
}

function deps(store: ProjectSessionStore, patch: Partial<SessionRemovalDeps> = {}): SessionRemovalDeps {
  return { store, ...patch }
}

describe('removeSessionWithChildren', () => {
  it('removes the analysis session and every child session under it', () => {
    const { store, analysisId, addChild } = fixture()
    const expert = addChild(analysisId, '专家评估')
    const task = addChild(analysisId, '任务执行')

    const result = removeSessionWithChildren(deps(store), analysisId)

    // 顺序跟会话列表给入的顺序走，这里只断言范围：主会话 + 它名下两个子会话。
    expect(result.removed[0]).toBe(analysisId)
    expect(new Set(result.removed)).toEqual(new Set([analysisId, expert, task]))
    expect(store.getSession(analysisId)).toBeUndefined()
    expect(store.getSession(expert)).toBeUndefined()
    expect(store.getSession(task)).toBeUndefined()
  })

  it('does not touch forks or unrelated sessions', () => {
    const { store, projectId, analysisId } = fixture()
    const fork = store.createSession({
      projectId,
      title: '分叉',
      channelId: 'ch-1',
      modelId: 'model-1',
      parentSessionId: analysisId,
      origin: 'fork',
    })
    const other = store.createSession({
      projectId,
      title: '另一个会话',
      channelId: 'ch-1',
      modelId: 'model-1',
    })

    removeSessionWithChildren(deps(store), analysisId)

    expect(store.getSession(fork.id)).toBeDefined()
    expect(store.getSession(other.id)).toBeDefined()
  })

  it('cleans up every removed session once', () => {
    const { store, analysisId, addChild } = fixture()
    const child = addChild(analysisId)
    const cleaned: string[] = []

    removeSessionWithChildren(deps(store, { cleanup: (id) => cleaned.push(id) }), analysisId)

    expect(new Set(cleaned)).toEqual(new Set([analysisId, child]))
    expect(cleaned).toHaveLength(2)
  })

  it('refuses to cascade while a session in the tree is still running', () => {
    const { store, analysisId, addChild } = fixture()
    const child = addChild(analysisId)
    const running = (id: string): boolean => id === child

    expect(() => removeSessionWithChildren(deps(store, { isRunning: running }), analysisId)).toThrow(
      '还有 1 个会话在运行',
    )
    // 拒绝时整棵树必须原样保留，不能删一半。
    expect(store.getSession(analysisId)).toBeDefined()
    expect(store.getSession(child)).toBeDefined()
  })

  it('refuses while the analysis is still generating or dispatching', () => {
    const { store, analysisId, addChild } = fixture()
    addChild(analysisId)

    expect(() =>
      removeSessionWithChildren(deps(store, { analysisBusy: () => true }), analysisId),
    ).toThrow('这次需求分析还在生成或派发中')
    expect(store.getSession(analysisId)).toBeDefined()
  })

  it('still removes a single session while it is running (old behaviour)', () => {
    const { store, projectId } = fixture()
    const plain = store.createSession({
      projectId,
      title: '普通会话',
      channelId: 'ch-1',
      modelId: 'model-1',
    })

    const result = removeSessionWithChildren(deps(store, { isRunning: () => true }), plain.id)

    expect(result.removed).toEqual([plain.id])
    expect(store.getSession(plain.id)).toBeUndefined()
  })

  it('reports an empty removal for a session that is already gone', () => {
    const { store } = fixture()
    expect(removeSessionWithChildren(deps(store), 'missing')).toEqual({ removed: [] })
  })
})
