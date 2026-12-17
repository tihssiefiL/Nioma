// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { FileNode, ProjectInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { FilesTab } from './FilesTab'

/**
 * FilesTab 的交互基线：目录展开/折叠。
 *
 * 这正是 SSR 测不到的部分——初始渲染只证明「树容器在」，点开才证明「展开逻辑在」。
 */

const project: ProjectInfo = {
  id: 'p1',
  name: 'Demo',
  root: '/tmp/demo',
  createdAt: 1,
  updatedAt: 1,
}

function tree(): FileNode[] {
  return [
    {
      name: 'src',
      path: 'src',
      type: 'dir',
      children: [
        { name: 'main.ts', path: 'src/main.ts', type: 'file' },
        { name: 'app.ts', path: 'src/app.ts', type: 'file' },
      ],
    },
    { name: 'README.md', path: 'README.md', type: 'file' },
  ] as FileNode[]
}

function installBridge() {
  const bridge = {
    tree: vi.fn(async () => tree()),
    onChanged: vi.fn(() => () => undefined),
    getPathForFile: vi.fn(() => ''),
    create: vi.fn(async (_projectId: string, path: string) => ({ name: 'note.md', path, type: 'file' })),
  }
  // 只替换被测部分：真实 bridge 有十几个方法，测试不该为它们造桩。
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      files: bridge,
      projects: { setContextFiles: vi.fn(async () => project), openInFileManager: vi.fn(async () => true) },
      skills: { list: vi.fn(async () => []) },
      attachments: { importProjectFile: vi.fn(async () => []) },
      agent: { poll: async () => [], send: vi.fn(async () => ({ runId: 'r1' })) },
    },
  })
  return bridge
}

beforeEach(() => {
  const store = getDefaultStore()
  store.set(projectsAtom, [project])
  store.set(activeProjectIdAtom, 'p1')
  store.set(activeSessionIdAtom, 's1')
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('FilesTab interactions', () => {
  it('renders the tree root and expands a directory on click', async () => {
    installBridge()
    render(<FilesTab />)

    // 顶层条目先出现，子节点此时不在 DOM 里。
    expect(await screen.findByText('README.md')).toBeTruthy()
    expect(screen.getByText('src')).toBeTruthy()
    expect(screen.queryByText('main.ts')).toBeNull()

    fireEvent.click(screen.getByText('src'))

    expect(await screen.findByText('main.ts')).toBeTruthy()
    expect(screen.getByText('app.ts')).toBeTruthy()

    // 再点一次收起：折叠必须真的生效，否则长目录没法用。
    fireEvent.click(screen.getByText('src'))
    await vi.waitFor(() => expect(screen.queryByText('main.ts')).toBeNull())
  })

  it('shows the empty state when the project has no files', async () => {
    const bridge = installBridge()
    bridge.tree.mockResolvedValueOnce([])
    render(<FilesTab />)

    expect(await screen.findByText('项目为空')).toBeTruthy()
  })

  it('opens the project root in the system file manager from the header', async () => {
    installBridge()
    render(<FilesTab />)

    // 入口在「项目文件」标题行：目录树里能定位文件，但项目根目录本身没有行可点。
    const button = await screen.findByRole('button', { name: /项目文件夹：Demo/ })
    fireEvent.click(button)

    await vi.waitFor(() =>
      expect(vi.mocked(window.nioma.projects.openInFileManager)).toHaveBeenCalledWith('p1'),
    )
  })

  it('unfolds the ancestors of a file created in a nested directory', async () => {
    const bridge = installBridge()
    // 创建后重新拉取树时才把新文件放进 src/：复现真实顺序（先建、再刷新）。
    bridge.create.mockImplementation(async (_projectId: string, path: string) => {
      bridge.tree.mockResolvedValue([
        {
          name: 'src',
          path: 'src',
          type: 'dir',
          children: [
            { name: 'main.ts', path: 'src/main.ts', type: 'file' },
            { name: 'app.ts', path: 'src/app.ts', type: 'file' },
            { name: 'note.md', path, type: 'file' },
          ],
        },
        { name: 'README.md', path: 'README.md', type: 'file' },
      ] as FileNode[])
      return { name: 'note.md', path, type: 'file' }
    })

    render(<FilesTab />)
    await screen.findByText('README.md')
    // 新建之前 src 是折叠的，子节点不在 DOM 里。
    expect(screen.queryByText('main.ts')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /新建文件/ }))
    fireEvent.change(screen.getByLabelText('项目内文件路径'), {
      target: { value: 'src/note.md' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    // 祖先目录必须自己展开：只开预览标签、树里找不到新文件，等于没建。
    expect(await screen.findByText('note.md')).toBeTruthy()
    expect(screen.getByText('main.ts')).toBeTruthy()
  })
})
