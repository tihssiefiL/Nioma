// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { LibraryEntrySummary, SessionInfo, TodoItem } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { libraryInsertRequestAtom, libraryRunRequestAtom } from '../atoms/library-atoms'
import { ConfirmHost } from '../ui'
import { TodoTab } from './TodoTab'

/**
 * 任务库面板的交互基线：待执行列表、提示词列表、插入/执行请求、完成勾选与删除，
 * 全部经由 window.nioma 走通（不直接碰主进程）。
 */

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    projectId: 'p1',
    mode: 'agent',
    scope: 'project',
    title: '会话',
    channelId: 'c1',
    modelId: 'm1',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function summary(overrides: Partial<LibraryEntrySummary> = {}): LibraryEntrySummary {
  return {
    id: 't1',
    kind: 'task',
    scope: 'project',
    projectId: 'p1',
    title: '先跑测试',
    excerpt: '先跑测试再改文档',
    pinned: false,
    rank: 0,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    done: false,
    attachmentCount: 0,
    refCount: 0,
    ...overrides,
  }
}

function installBridge(seed: { tasks?: LibraryEntrySummary[]; templates?: LibraryEntrySummary[]; todos?: TodoItem[] } = {}) {
  const tasks = [...(seed.tasks ?? [])]
  const templates = [...(seed.templates ?? [])]
  const todos = [...(seed.todos ?? [])]
  const calls: string[] = []

  const library = {
    list: vi.fn(async (input: { kind?: string; scope: string }) => {
      calls.push(`list:${input.kind ?? 'all'}:${input.scope}`)
      if (input.kind === 'task') return tasks.map((item) => ({ ...item }))
      if (input.scope === 'global') {
        return templates.filter((item) => item.scope === 'global').map((item) => ({ ...item }))
      }
      return templates.filter((item) => item.scope === 'project').map((item) => ({ ...item }))
    }),
    get: vi.fn(),
    save: vi.fn(async () => {
      calls.push('save')
      return { id: 'new', content: { version: 1, body: '', refs: [], attachments: [], slots: [] } }
    }),
    remove: vi.fn(async (input: { id: string }) => {
      calls.push(`remove:${input.id}`)
      const index = tasks.findIndex((item) => item.id === input.id)
      if (index >= 0) tasks.splice(index, 1)
    }),
    restore: vi.fn(),
    setPinned: vi.fn(async () => {
      calls.push('setPinned')
    }),
    setDone: vi.fn(async (input: { id: string; done: boolean }) => {
      calls.push(`setDone:${input.id}:${input.done}`)
      const target = tasks.find((item) => item.id === input.id)
      if (target) target.done = input.done
      return target ?? summary()
    }),
    reorder: vi.fn(),
    previewAsset: vi.fn(),
    materialize: vi.fn(),
    startRun: vi.fn(),
    finishRun: vi.fn(),
    onChanged: vi.fn(() => () => undefined),
  }

  const todoBridge = {
    list: vi.fn(async () => todos.map((item) => ({ ...item }))),
    add: vi.fn(async (_sessionId: string, text: string) => {
      calls.push(`add:${text}`)
      const created: TodoItem = {
        id: `todo-${todos.length + 1}`,
        text,
        done: false,
        projectId: 'p1',
        createdAt: 2,
        updatedAt: 2,
      }
      todos.push(created)
      // 与真实主进程一致：新增待办也进入任务库列表（旧格式条目）
      tasks.push(
        summary({ id: created.id, title: text, excerpt: '快速待办', legacy: true }),
      )
      return created
    }),
    toggle: vi.fn(async () => todoBridge.list()),
    remove: vi.fn(async () => undefined),
    onChanged: vi.fn(() => () => undefined),
  }

  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { library, session: { todos: todoBridge } },
  })
  return { library, todoBridge, calls, tasks, templates }
}

beforeEach(() => {
  const store = getDefaultStore()
  store.set(sessionsAtom, [session()])
  store.set(activeSessionIdAtom, 's1')
  store.set(modeAtom, 'agent')
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('TodoTab (任务库) interactions', () => {
  it('lists project tasks and adds a plain todo into the project checklist', async () => {
    const { todoBridge } = installBridge({ tasks: [summary()] })
    render(<TodoTab />)

    expect(await screen.findByText('先跑测试')).toBeTruthy()
    expect(screen.getByRole('tab', { name: '待执行' }).getAttribute('aria-selected')).toBe('true')

    const input = screen.getByLabelText('待办内容')
    fireEvent.change(input, { target: { value: '再改文档' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => expect(todoBridge.add).toHaveBeenCalledWith('s1', '再改文档'))
    expect(await screen.findByText('再改文档')).toBeTruthy()
  })

  it('toggles a task done through the library bridge', async () => {
    const { library } = installBridge({ tasks: [summary()] })
    render(<TodoTab />)
    await screen.findByText('先跑测试')

    fireEvent.click(screen.getByRole('checkbox'))

    await waitFor(() => expect(library.setDone).toHaveBeenCalledWith({ projectId: 'p1', id: 't1', done: true }))
  })

  it('deletes a task after confirmation and shows the empty hint again', async () => {
    const { library } = installBridge({ tasks: [summary()] })
    render(
      <>
        <TodoTab />
        <ConfirmHost />
      </>,
    )
    await screen.findByText('先跑测试')

    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]!)
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: '删除' }).length).toBeGreaterThan(1),
    )
    const buttons = screen.getAllByRole('button', { name: '删除' })
    fireEvent.click(buttons[buttons.length - 1]!)

    await waitFor(() => expect(library.remove).toHaveBeenCalledWith({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      id: 't1',
    }))
    expect(await screen.findByText(/当前项目还没有待执行任务/)).toBeTruthy()
  })

  it('sends an insert request for the clicked entry', async () => {
    installBridge({ tasks: [summary()] })
    render(<TodoTab />)
    await screen.findByText('先跑测试')

    fireEvent.click(screen.getByRole('button', { name: '插入' }))

    const request = getDefaultStore().get(libraryInsertRequestAtom)
    expect(request).toMatchObject({ entryId: 't1', kind: 'task', scope: 'project', projectId: 'p1' })
  })

  it('sends a new-session run request for a task with detail content', async () => {
    installBridge({ tasks: [summary()] })
    render(<TodoTab />)
    await screen.findByText('先跑测试')

    fireEvent.click(screen.getByRole('button', { name: '新会话执行' }))

    const request = getDefaultStore().get(libraryRunRequestAtom)
    expect(request).toMatchObject({ taskId: 't1', projectId: 'p1', title: '先跑测试' })
  })

  it('separates global and project templates and respects the scope filter', async () => {
    const { library } = installBridge({
      templates: [
        summary({ id: 'g1', kind: 'template', scope: 'global', title: '全局周报', projectId: undefined }),
        summary({ id: 'p1t', kind: 'template', scope: 'project', title: '项目修复流程' }),
      ],
    })
    render(<TodoTab />)
    fireEvent.click(await screen.findByRole('tab', { name: '提示词' }))

    expect(await screen.findByText('全局周报')).toBeTruthy()
    expect(screen.getByText('项目修复流程')).toBeTruthy()
    expect(library.list).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'template', scope: 'global' }),
    )
  })

  it('keeps the add button disabled until there is text', async () => {
    installBridge()
    render(<TodoTab />)

    const button = (await screen.findByRole('button', { name: '添加' })) as HTMLButtonElement
    expect(button.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: 'x' } })
    await waitFor(() => expect(button.disabled).toBe(false))
  })

  it('shows only global prompts for chat sessions', async () => {
    const store = getDefaultStore()
    store.set(sessionsAtom, [session({ id: 's-chat', mode: 'agent', scope: 'general', projectId: '' })])
    store.set(activeSessionIdAtom, 's-chat')
    store.set(modeAtom, 'chat')
    const { library } = installBridge({
      templates: [summary({ id: 'g1', kind: 'template', scope: 'global', title: '全局周报', projectId: undefined })],
    })
    render(<TodoTab />)

    expect(await screen.findByText('全局周报')).toBeTruthy()
    expect((screen.getByRole('tab', { name: '待执行' }) as HTMLButtonElement).disabled).toBe(true)
    expect(library.list).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }))
  })
})
