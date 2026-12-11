// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ProjectInfo } from '@nioma/protocol'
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
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      platform: 'win32',
      projects: {
        // 侧栏挂载时会重拉列表：不提供 list 会走进 catch，把预置的项目清空。
        list: vi.fn(async () => [project]),
        openInFileManager,
        defaultParent: vi.fn(async () => 'C:\\Users\\demo\\.nioma\\projects'),
      },
    },
  })
  return { openInFileManager }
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

    fireEvent.click(screen.getByRole('button', { name: /项目文件夹：Demo/ }))

    await waitFor(() => expect(openInFileManager).toHaveBeenCalledWith('p1'))
  })

  it('reports a failure instead of failing silently', async () => {
    const { openInFileManager } = installBridge()
    openInFileManager.mockRejectedValueOnce(new Error('目标已不存在，可能已被删除或移动'))
    render(<ProjectList />)

    fireEvent.click(screen.getByRole('button', { name: /项目文件夹：Demo/ }))

    const store = getDefaultStore()
    await waitFor(() =>
      expect(store.get(notificationsAtom).some((item) => item.title === '打开项目文件夹失败')).toBe(
        true,
      ),
    )
  })
})
