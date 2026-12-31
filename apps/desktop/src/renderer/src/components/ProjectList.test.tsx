// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ProjectInfo, SessionInfo } from '@nioma/protocol'
import { notificationsAtom } from '../ui'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { sessionsAtom } from '../atoms/session-atoms'
import { ProjectList } from './ProjectList'

/**
 * 项目行的目录入口。
 *
 * 托管项目（不选位置创建）默认落在 `~/.nioma/projects`，没有这个按钮用户就得
 * 自己去翻应用数据目录，所以这条交互值得单独测。
 */

const project: ProjectInfo = {
  id: 'p1',
  name: 'Demo',
  root: 'C:\\Users\\demo\\.nioma\\projects\\Demo',
  createdAt: 1,
  updatedAt: 1,
}

function installBridge() {
  const openInFileManager = vi.fn(async () => true)
  // 侧栏会订阅手机端改名推送；测试里只记录订阅，不触发。
  const onRenamed = vi.fn((_listener: (project: ProjectInfo) => void) => () => undefined)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      platform: 'win32',
      projects: {
        // 侧栏挂载时会重拉列表：不提供 list 会走进 catch，把预置的项目清空。
        list: vi.fn(async () => [project]),
        openInFileManager,
        onRenamed,
        defaultParent: vi.fn(async () => 'C:\\Users\\demo\\.nioma\\projects'),
      },
    },
  })
  return { openInFileManager, onRenamed }
}

beforeEach(() => {
  const store = getDefaultStore()
  store.set(projectsAtom, [project])
  store.set(activeProjectIdAtom, 'p1')
  store.set(sessionsAtom, [])
  store.set(notificationsAtom, [])
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('ProjectList', () => {
  it('opens the project root in the system file manager', async () => {
    const { openInFileManager } = installBridge()
    render(<ProjectList />)

    fireEvent.click(screen.getByRole('button', { name: '项目更多操作：Demo' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /在.*中打开/ }))

    await waitFor(() => expect(openInFileManager).toHaveBeenCalledWith('p1'))
  })

  it('reports a failure instead of failing silently', async () => {
    const { openInFileManager } = installBridge()
    openInFileManager.mockRejectedValueOnce(new Error('目标已不存在，可能已被删除或移动'))
    render(<ProjectList />)

    fireEvent.click(screen.getByRole('button', { name: '项目更多操作：Demo' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /在.*中打开/ }))

    const store = getDefaultStore()
    await waitFor(() =>
      expect(store.get(notificationsAtom).some((item) => item.title === '打开项目文件夹失败')).toBe(
        true,
      ),
    )
  })

  it('点击头部 ＋ 弹出新建项目气泡，两个入口都带说明', () => {
    installBridge()
    render(<ProjectList />)

    fireEvent.click(screen.getByRole('button', { name: '新建项目' }))
    expect(screen.getByRole('dialog', { name: '新建项目' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^创建空白项目/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^从已有文件夹创建/ })).toBeTruthy()
  })
})

describe('ProjectList · 归档视图', () => {
  const archivedProject: ProjectInfo = {
    ...project,
    id: 'p2',
    name: 'Old',
    archived: true,
  }

  function installArchiveBridge() {
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        platform: 'win32',
        projects: {
          list: vi.fn(async () => [project, archivedProject]),
          onRenamed: vi.fn(() => () => undefined),
        },
      },
    })
  }

  beforeEach(() => {
    const store = getDefaultStore()
    store.set(projectsAtom, [project, archivedProject])
    store.set(activeProjectIdAtom, 'p1')
    store.set(sessionsAtom, [])
    store.set(notificationsAtom, [])
    installArchiveBridge()
  })

  it('底部入口进入归档视图，Esc 返回最近列表', async () => {
    render(<ProjectList />)

    // 归档项目默认不可见：它收在独立视图里。
    expect(screen.queryByText('Old')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /已归档项目 · 1/ }))
    expect(screen.getByText('Old')).toBeTruthy()
    expect(screen.getByRole('button', { name: /返回/ })).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByText('Old')).toBeNull())
    expect(screen.getByText('Demo')).toBeTruthy()
  })
})

describe('ProjectList · 项目行加号', () => {
  it('creates a project session bound to that row, not the active project', async () => {
    const second: ProjectInfo = { ...project, id: 'p2', name: 'Beta' }
    const created: SessionInfo = {
      id: 's-p2',
      projectId: 'p2',
      mode: 'agent',
      scope: 'project',
      title: '新会话',
      channelId: 'c1',
      modelId: 'm1',
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
    }
    const create = vi.fn(async () => created)
    const list = vi.fn(async () => [created])
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        platform: 'win32',
        projects: {
          list: vi.fn(async () => [project, second]),
          onRenamed: vi.fn(() => () => undefined),
        },
        session: {
          create,
          list,
          onUpdated: vi.fn(() => () => undefined),
          onRemoved: vi.fn(() => () => undefined),
        },
      },
    })
    const store = getDefaultStore()
    store.set(projectsAtom, [project, second])
    store.set(activeProjectIdAtom, 'p1')
    store.set(sessionsAtom, [])
    store.set(notificationsAtom, [])

    render(<ProjectList />)
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作：Beta' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '新建项目会话' }))

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'agent', scope: 'project', projectId: 'p2' }),
      ),
    )
    await waitFor(() => expect(store.get(activeProjectIdAtom)).toBe('p2'))
    await waitFor(() => expect(store.get(sessionsAtom).map((item) => item.id)).toContain('s-p2'))
  })
})

describe('ProjectList · 归档动作', () => {
  it('归档最近项目：行离开列表，顶部出现可撤销的提示', async () => {
    let listed: ProjectInfo[] = [project]
    const setArchived = vi.fn(async (id: string, archived: boolean) => {
      listed = listed.map((item) => (item.id === id ? { ...item, archived } : item))
    })
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        platform: 'win32',
        projects: {
          list: vi.fn(async () => listed),
          setArchived,
          onRenamed: vi.fn(() => () => undefined),
        },
      },
    })

    const store = getDefaultStore()
    store.set(projectsAtom, [project])
    store.set(activeProjectIdAtom, 'p1')
    store.set(sessionsAtom, [])
    store.set(notificationsAtom, [])

    render(<ProjectList />)

    const row = screen.getByText('Demo').closest('.project-item')
    if (!row) throw new Error('project row not found')
    expect(screen.queryByRole('menuitem')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作：Demo' }))
    expect(screen.getAllByRole('menuitem').at(-1)?.textContent).toBe('移除项目')
    fireEvent.click(screen.getByRole('menuitem', { name: '归档' }))

    await waitFor(() => expect(setArchived).toHaveBeenCalledWith('p1', true))
    // 行离开最近列表，底部入口出现，顶部提示告知去向并提供撤销。
    await waitFor(() => expect(screen.queryByText('Demo')).toBeNull())
    expect(screen.getByRole('button', { name: /已归档项目 · 1/ })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('已归档「Demo」')
    expect(screen.getByRole('button', { name: '撤销' })).toBeTruthy()
  })
})
