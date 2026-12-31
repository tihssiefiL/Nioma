// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ProjectInfo, SessionCreateInput, SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  activeSessionIdAtom,
  expandedSessionParentsAtom,
  modeAtom,
  sessionHintAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import { SessionList } from './SessionList'

// 必须贴近真实时钟：90 天前的会话会按 30 天规则自动进归档组。
const NOW = Date.now()

function session(patch: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    projectId: '',
    mode: 'agent',
    title: patch.id,
    channelId: '',
    modelId: '',
    status: 'idle',
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  }
}

function installBridge(initial: SessionInfo[] = []): {
  create: ReturnType<typeof vi.fn>
} {
  let sessions = [...initial]
  let seq = 0
  const create = vi.fn(async (input: SessionCreateInput): Promise<SessionInfo> => {
    seq += 1
    const created: SessionInfo = {
      id: `s-${seq}`,
      projectId: input.mode === 'agent' && input.scope === 'project' ? (input.projectId ?? '') : '',
      mode: input.mode,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.mode === 'agent' && input.scope === 'general' ? { tools: 'auto' as const } : {}),
      title: '新会话',
      channelId: '',
      modelId: '',
      status: 'idle',
      createdAt: NOW + seq,
      updatedAt: NOW + seq,
    }
    sessions = [created, ...sessions]
    return created
  })
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      projects: { list: vi.fn(async () => [] as ProjectInfo[]) },
      session: {
        list: vi.fn(async () => [...sessions]),
        create,
        // 侧栏订阅会话更新与移除；测试里不推送。
        onUpdated: vi.fn(() => () => undefined),
        onRemoved: vi.fn(() => () => undefined),
      },
      analysis: { onChanged: vi.fn(() => () => undefined) },
      agent: { poll: vi.fn(async () => []) },
    },
  })
  return { create }
}

beforeEach(() => {
  window.localStorage.clear()
  const store = getDefaultStore()
  store.set(sessionsAtom, [])
  store.set(activeSessionIdAtom, null)
  store.set(projectsAtom, [])
  store.set(activeProjectIdAtom, null)
  store.set(modeAtom, 'agent')
  store.set(sessionHintAtom, null)
  store.set(expandedSessionParentsAtom, [])
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('SessionList · 标签与范围（A3）', () => {
  it('Chat 标签下没有项目也能新建通用助手（general + agent + 工具自动）', async () => {
    const { create } = installBridge()
    const store = getDefaultStore()
    act(() => {
      store.set(modeAtom, 'chat')
    })
    render(<SessionList />)

    expect(await screen.findByText(/还没有会话/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'agent', scope: 'general' }))
    const input = create.mock.calls[0]?.[0] as SessionCreateInput
    expect(input.projectId).toBeUndefined()
    await waitFor(() => expect(store.get(activeSessionIdAtom)).toBe('s-1'))
    expect(store.get(sessionsAtom).map((item) => item.id)).toContain('s-1')
    expect(store.get(sessionHintAtom)).toBeNull()
    expect(await screen.findByText('通用会话')).toBeTruthy()
  })

  it('Agent 标签没有有效项目时不静默新建，给出切到 Chat 的入口', async () => {
    const { create } = installBridge()
    const store = getDefaultStore()
    render(<SessionList />)

    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    await waitFor(() => expect(store.get(sessionHintAtom)).toBeTruthy())
    expect(create).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '切到 Chat' })).toBeTruthy()
  })

  it('标签按范围分流：Chat 列通用会话，Agent 列当前项目会话', async () => {
    const general = session({
      id: 'g1',
      scope: 'general',
      projectId: '',
      tools: 'auto',
      title: '通用问答',
      updatedAt: NOW,
    })
    const projectSession = session({
      id: 'p1s',
      projectId: 'p1',
      scope: 'project',
      title: '项目任务',
      updatedAt: NOW - 10,
    })
    const demo: ProjectInfo = {
      id: 'p1',
      name: 'Demo',
      root: '/tmp/demo',
      createdAt: 1,
      updatedAt: 1,
    }
    installBridge([general, projectSession])
    const store = getDefaultStore()
    act(() => {
      store.set(projectsAtom, [demo])
      store.set(activeProjectIdAtom, 'p1')
      store.set(sessionsAtom, [general, projectSession])
      store.set(activeSessionIdAtom, 'g1')
      store.set(modeAtom, 'chat')
    })

    render(<SessionList />)

    expect(await screen.findByText('通用问答')).toBeTruthy()
    expect(screen.queryByText('项目任务')).toBeNull()
    expect(screen.getByText('通用会话')).toBeTruthy()

    act(() => {
      store.set(modeAtom, 'agent')
    })
    await waitFor(() => expect(screen.queryByText('通用问答')).toBeNull())
    expect(screen.getByText('项目任务')).toBeTruthy()
    expect(screen.getByText('项目 · Demo')).toBeTruthy()
  })

  it('worker 会话标签显示外部控制端自报名，未自报回退「外部」', async () => {
    const labeled = session({
      id: 'w1',
      projectId: 'p1',
      scope: 'project',
      title: 'codex 任务',
      workerTaskId: 'wt-1',
      workerLabel: 'codex',
    })
    const plain = session({
      id: 'w2',
      projectId: 'p1',
      scope: 'project',
      title: '无标签任务',
      workerTaskId: 'wt-2',
      updatedAt: NOW - 10,
    })
    const demo: ProjectInfo = {
      id: 'p1',
      name: 'Demo',
      root: '/tmp/demo',
      createdAt: 1,
      updatedAt: 1,
    }
    installBridge([labeled, plain])
    const store = getDefaultStore()
    act(() => {
      store.set(projectsAtom, [demo])
      store.set(activeProjectIdAtom, 'p1')
      store.set(sessionsAtom, [labeled, plain])
      store.set(modeAtom, 'agent')
    })
    render(<SessionList />)

    expect(await screen.findByText('codex 任务')).toBeTruthy()
    expect(screen.getByText('codex')).toBeTruthy()
    expect(screen.getByText('外部')).toBeTruthy()
  })
})

describe('SessionList · 父子层级（树线与分组）', () => {
  const demo: ProjectInfo = {
    id: 'p1',
    name: 'Demo',
    root: '/tmp/demo',
    createdAt: 1,
    updatedAt: 1,
  }

  function projectSession(patch: Partial<SessionInfo> & { id: string }): SessionInfo {
    return session({ projectId: 'p1', scope: 'project', ...patch })
  }

  it('shows all nine archived children when their parent remains in recent conversations', async () => {
    const parent = projectSession({ id: 'parent', archived: false })
    const children = Array.from({ length: 9 }, (_, index) => projectSession({
      id: `child-${index}`, origin: 'child', parentSessionId: parent.id, archived: true,
    }))
    const list = [parent, ...children]
    installBridge(list)
    const store = getDefaultStore()
    store.set(projectsAtom, [demo])
    store.set(activeProjectIdAtom, demo.id)
    store.set(sessionsAtom, list)
    store.set(activeSessionIdAtom, parent.id)
    const { container } = render(<SessionList />)
    expect(screen.queryByRole('button', { name: /展开子会话/ })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '已归档对话 · 9' }))
    expect(container.querySelectorAll('.session-groups .project-item')).toHaveLength(9)
    for (const child of children) expect(screen.getByText(child.title)).toBeTruthy()
  })

  function renderTree() {
    const parent = projectSession({ id: 'parent', title: '父会话', updatedAt: NOW })
    const childA = projectSession({
      id: 'child-a',
      title: '子会话一',
      origin: 'child',
      parentSessionId: 'parent',
      childWriteScope: 'project-write',
      updatedAt: NOW - 1,
    })
    const childB = projectSession({
      id: 'child-b',
      title: '子会话二',
      origin: 'child',
      parentSessionId: 'parent',
      childWriteScope: 'project-write',
      updatedAt: NOW - 2,
    })
    const plain = projectSession({ id: 'plain', title: '普通会话', updatedAt: NOW - 3 })
    const fork = projectSession({
      id: 'fork',
      title: '分叉会话',
      origin: 'fork',
      parentSessionId: 'parent',
      updatedAt: NOW - 4,
    })
    installBridge([parent, childA, childB, plain, fork])
    const store = getDefaultStore()
    act(() => {
      store.set(projectsAtom, [demo])
      store.set(activeProjectIdAtom, 'p1')
      store.set(modeAtom, 'agent')
      store.set(sessionsAtom, [parent, childA, childB, plain, fork])
      store.set(activeSessionIdAtom, 'plain')
      store.set(expandedSessionParentsAtom, [])
    })
    return { ...render(<SessionList />), parent, childA, childB, plain, fork }
  }

  it('collapses children and puts the group divider under the parent row', async () => {
    renderTree()
    expect(await screen.findByText('父会话')).toBeTruthy()
    expect(screen.queryByText('子会话一')).toBeNull()
    expect(screen.queryByText('子会话二')).toBeNull()

    const caret = screen.getByRole('button', { name: /展开子会话/ })
    expect(caret.getAttribute('aria-expanded')).toBe('false')

    const parentRow = screen.getByText('父会话').closest('li')!
    expect(parentRow.className).toContain('group-last')
    expect(parentRow.querySelector('.session-group-divider')).toBeTruthy()
    // 普通行与分叉会话不增加横线，也不挂入任何组的树线。
    expect(screen.getByText('普通会话').closest('li')!.className).not.toContain('group-last')
    expect(screen.getByText('分叉会话').closest('li')!.className).not.toContain('tree-child')
  })

  it('draws one continuous tree for expanded children and ends on the last child', async () => {
    const { container } = renderTree()
    const caret = await screen.findByRole('button', { name: /展开子会话/ })
    fireEvent.click(caret)

    const childARow = (await screen.findByText('子会话一')).closest('li')!
    const childBRow = screen.getByText('子会话二').closest('li')!
    const parentRow = screen.getByText('父会话').closest('li')!

    expect(caret.getAttribute('aria-expanded')).toBe('true')
    expect(childARow.className).toContain('is-child')
    expect(childARow.className).toContain('tree-child')
    expect(childARow.className).not.toContain('is-last-child')
    expect(childBRow.className).toContain('tree-child')
    expect(childBRow.className).toContain('is-last-child')
    // 组尾在最后一个可见子项下方：父行不再是组尾，分割线只有一条。
    expect(parentRow.className).not.toContain('group-last')
    expect(childBRow.className).toContain('group-last')
    expect(childBRow.querySelector('.session-group-divider')).toBeTruthy()
    expect(parentRow.querySelector('.session-group-divider')).toBeNull()
    expect(container.querySelectorAll('.session-group-divider')).toHaveLength(1)

    // 收起后回到主行下方的分割线。
    fireEvent.click(caret)
    await waitFor(() => expect(screen.queryByText('子会话一')).toBeNull())
    expect(screen.getByText('父会话').closest('li')!.className).toContain('group-last')
    expect(screen.getByRole('button', { name: /展开子会话/ }).getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps the child source jump working from an expanded child row', async () => {
    renderTree()
    fireEvent.click(await screen.findByRole('button', { name: /展开子会话/ }))
    await screen.findByText('子会话一')
    fireEvent.click(
      screen.getAllByRole('button', { name: '子会话，来源「父会话」，回到主会话' })[0]!,
    )
    expect(getDefaultStore().get(activeSessionIdAtom)).toBe('parent')
  })

  it('leaves an orphan child unconnected instead of crossing groups', async () => {
    const orphan = projectSession({
      id: 'orphan',
      title: '孤立子项',
      origin: 'child',
      parentSessionId: 'missing',
      updatedAt: NOW,
    })
    installBridge([orphan])
    const store = getDefaultStore()
    act(() => {
      store.set(projectsAtom, [demo])
      store.set(activeProjectIdAtom, 'p1')
      store.set(modeAtom, 'agent')
      store.set(sessionsAtom, [orphan])
      store.set(activeSessionIdAtom, 'orphan')
    })
    render(<SessionList />)

    const row = (await screen.findByText('孤立子项')).closest('li')!
    expect(row.className).toContain('is-child')
    expect(row.className).not.toContain('tree-child')
    expect(row.className).not.toContain('group-last')
    expect(row.querySelector('.session-group-divider')).toBeNull()
  })
})


describe('SessionList · 大量会话虚拟化（第十五轮）', () => {
  it('1000 个会话只挂载视口附近的行，滚动后可定位到后面的会话', async () => {
    const many = Array.from({ length: 1000 }, (_, index) =>
      session({
        id: `bulk-${index}`,
        title: `批量会话 ${index}`,
        mode: 'agent',
        scope: 'general',
        updatedAt: NOW - index * 1000,
        createdAt: NOW - index * 1000,
      }),
    )
    installBridge(many)
    const store = getDefaultStore()
    store.set(modeAtom, 'chat')
    const { container } = render(<SessionList />)
    await waitFor(() => expect(container.querySelectorAll('.project-list > li').length).toBeGreaterThan(0))
    const mounted = container.querySelectorAll('.project-list > li')
    expect(mounted.length).toBeLessThanOrEqual(60)
    expect(container.textContent).toContain('批量会话 0')
    expect(container.textContent).not.toContain('批量会话 500')
    const scroller = container.querySelector('.session-groups') as HTMLDivElement
    scroller.scrollTop = 46 * 500
    fireEvent.scroll(scroller)
    await waitFor(() => expect(container.textContent).toContain('批量会话 500'))
    expect(container.querySelectorAll('.project-list > li').length).toBeLessThanOrEqual(60)
  })
})
