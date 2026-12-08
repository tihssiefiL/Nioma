// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'jotai'
import type { ProjectInfo } from '@nioma/protocol'
import {
  activeProjectIdAtom,
  addProjectAtom,
  projectsAtom,
  refreshProjectsAtom,
} from './project-atoms'

/**
 * 回归：首次引导里导入项目后，侧栏必须立刻看到它。
 *
 * 引导界面出现时侧栏已经挂载过（那时列表为空），`projectsAtom` 又没有推送通道，
 * 所以导入动作必须自己把列表与选中项写回原子；否则用户得切一次 chat 再切回
 * agent，靠侧栏重新挂载才能看见项目。
 */

function project(overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    id: 'p1',
    name: 'proj',
    root: '/work/proj',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function stubProjects(state: {
  added?: ProjectInfo | null
  list?: ProjectInfo[]
  listFails?: boolean
}): { add: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> } {
  const add = vi.fn(async () => state.added ?? null)
  const list = vi.fn(async () => {
    if (state.listFails) throw new Error('disk unavailable')
    return state.list ?? []
  })
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    value: { projects: { add, list } },
  })
  return { add, list }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('addProjectAtom', () => {
  it('writes the new list into the sidebar atom and selects the imported project', async () => {
    const created = project({ id: 'p9', name: 'fresh' })
    stubProjects({ added: created, list: [created] })
    const store = createStore()

    const result = await store.set(addProjectAtom)

    expect(result).toEqual(created)
    expect(store.get(projectsAtom)).toEqual([created])
    expect(store.get(activeProjectIdAtom)).toBe('p9')
  })

  it('leaves list and selection untouched when the native dialog is cancelled', async () => {
    const existing = project({ id: 'p1' })
    const { list } = stubProjects({ added: null, list: [existing] })
    const store = createStore()
    store.set(projectsAtom, [existing])
    store.set(activeProjectIdAtom, 'p1')

    const result = await store.set(addProjectAtom)

    expect(result).toBeNull()
    expect(store.get(projectsAtom)).toEqual([existing])
    expect(store.get(activeProjectIdAtom)).toBe('p1')
    // 取消不该产生多余的列表请求。
    expect(list).not.toHaveBeenCalled()
  })
})

describe('refreshProjectsAtom', () => {
  it('replaces the atom with what the host reports', async () => {
    const list = [project({ id: 'a' }), project({ id: 'b' })]
    stubProjects({ list })
    const store = createStore()

    expect(await store.set(refreshProjectsAtom)).toEqual(list)
    expect(store.get(projectsAtom)).toEqual(list)
  })

  it('empties the list instead of throwing when the host read fails', async () => {
    stubProjects({ listFails: true })
    const store = createStore()
    store.set(projectsAtom, [project()])

    expect(await store.set(refreshProjectsAtom)).toEqual([])
    expect(store.get(projectsAtom)).toEqual([])
  })
})
