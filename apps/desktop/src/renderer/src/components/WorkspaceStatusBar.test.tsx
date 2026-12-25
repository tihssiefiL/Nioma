// @vitest-environment jsdom
import { StrictMode } from 'react'
import { Provider, createStore, useAtomValue } from 'jotai'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_GIT_PREFERENCES, type ProjectInfo, type ServicesSnapshot, type ShellCommandPush } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activePreviewIdAtom } from '../atoms/preview-atoms'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
import { sidePanelCollapsedAtom, sidePanelTabAtom } from '../atoms/ui-atoms'
import { version } from '../../../../package.json'
import { appViewAtom, settingsSectionAtom } from '../atoms/app-view-atoms'
import { checkUpdateOnOpenAtom } from '../atoms/update-atoms'
import { GitTab } from './GitTab'
import { WorkspaceStatusBar } from './WorkspaceStatusBar'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Panel() {
  const tab = useAtomValue(sidePanelTabAtom)
  const collapsed = useAtomValue(sidePanelCollapsedAtom)
  return !collapsed && tab === 'git' ? <GitTab /> : null
}

function setup(isRepo = true) {
  const store = createStore()
  store.set(projectsAtom, [{ id: 'p', root: '/proj' } as ProjectInfo])
  store.set(activeProjectIdAtom, 'p')
  store.set(activeSessionIdAtom, 's')
  store.set(modeAtom, 'agent')
  store.set(sidePanelCollapsedAtom, true)
  store.set(sidePanelTabAtom, 'files')
  const fetch = vi.fn(async () => ({ ok: true, message: '已获取', output: '' }))
  const branches = vi.fn(async () => ({ local: [{ name: 'dev', current: true }, { name: 'other' }] }))
  const list = vi.fn(async () => [{ done: true }, { done: false }])
  const servicesList = vi.fn(async (): Promise<ServicesSnapshot> => ({ services: [], partial: false, scannedAt: 0 }))
  const servicesStop = vi.fn(async (input: { pid: number }) => ({ pid: input.pid, stopped: true }))
  let change!: (event: { sessionId: string }) => void
  let command!: (event: ShellCommandPush) => void
  vi.stubGlobal('nioma', {
    session: { todos: { list, onChanged: (fn: typeof change) => { change = fn; return () => {} } } },
    shell: {
      history: async () => ({ entries: [{ id: 'a', status: 'running' }] }),
      onCommand: (fn: typeof command) => { command = fn; return () => {} },
    },
    services: { list: servicesList, stop: servicesStop },
    files: { onChanged: () => () => {} },
    ui: { set: async () => {} },
    git: {
      fetch, branches,
      status: async () => ({
        repo: { isRepo, branch: 'dev', upstream: 'origin/dev', ahead: 2, behind: 1, hasRemote: true },
        files: [], counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
      }),
      log: async () => [],
      prefs: async () => DEFAULT_GIT_PREFERENCES,
    },
  })
  render(<StrictMode><Provider store={store}><Panel /><WorkspaceStatusBar /></Provider></StrictMode>)
  return { store, fetch, branches, list, servicesList, servicesStop, change, command }
}

it('toggles panels without a Git repository, clears previews', async () => {
  const { store } = setup(false)
  await screen.findByText('1')
  expect(screen.queryByLabelText('Git 同步')).toBeNull()
  for (const [label, tab] of [['文件', 'files'], ['会话改动', 'changes'], ['待办', 'todos'], ['执行记录', 'shell'], ['页面', 'page']] as const) {
    const button = screen.getByLabelText(label)
    fireEvent.click(button)
    expect(store.get(sidePanelTabAtom)).toBe(tab)
    expect(button.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button)
    expect(store.get(sidePanelCollapsedAtom)).toBe(true)
  }
  act(() => {
    store.set(sidePanelCollapsedAtom, false)
    store.set(activePreviewIdAtom, 'preview')
  })
  fireEvent.click(screen.getByLabelText('页面'))
  expect(store.get(activePreviewIdAtom)).toBeNull()
  expect(store.get(sidePanelCollapsedAtom)).toBe(false)
})

it('keeps Chat shortcuts usable without exposing Agent controls', async () => {
  const { store } = setup()
  await screen.findByLabelText('Git 同步')
  act(() => store.set(modeAtom, 'chat'))
  for (const label of ['Git 同步', '终端', '执行记录']) {
    expect(screen.queryByLabelText(label)).toBeNull()
  }
  for (const [label, tab] of [['文件', 'files'], ['会话改动', 'changes'], ['记忆', 'memory'], ['待办', 'todos'], ['页面', 'page']] as const) {
    const button = screen.getByLabelText(label)
    fireEvent.click(button)
    expect(store.get(sidePanelTabAtom)).toBe(tab)
    expect(store.get(sidePanelCollapsedAtom)).toBe(false)
    fireEvent.click(button)
    expect(store.get(sidePanelCollapsedAtom)).toBe(true)
  }
})

it('updates pending and running indicators for the active session only', async () => {
  const { list, command, change } = setup()
  await screen.findByText('1')
  const shell = screen.getByLabelText('执行记录')
  expect(shell.querySelector('.shell-running-dot')).toBeTruthy()
  list.mockResolvedValue([])
  act(() => {
    change({ sessionId: 'other' })
    command({ sessionId: 's', kind: 'end', entry: { id: 'a' } } as ShellCommandPush)
  })
  expect(shell.querySelector('.shell-running-dot')).toBeNull()
  expect(screen.getByText('1')).toBeTruthy()
  act(() => change({ sessionId: 's' }))
  await waitFor(() => expect(screen.queryByText('1')).toBeNull())
})

it('collapses and reopens the Git workspace from the status bar', async () => {
  const { store } = setup()
  fireEvent.click(await screen.findByLabelText('打开 Git 面板'))
  fireEvent.click(await screen.findByLabelText('收起 Git 面板'))
  expect(store.get(sidePanelCollapsedAtom)).toBe(true)
  fireEvent.click(screen.getByLabelText('打开 Git 面板'))
  await screen.findByLabelText('提交信息')
  expect(store.get(sidePanelCollapsedAtom)).toBe(false)
  expect(screen.getByLabelText('收起 Git 面板').getAttribute('aria-pressed')).toBe('true')
})

it('shows a services entry only when Nioma-launched listeners exist and opens their session on select', async () => {
  const { store, servicesList } = setup()
  await screen.findByText('1')
  // 没有服务时不渲染入口。
  expect(screen.queryByLabelText(/正在运行的服务/)).toBeNull()

  servicesList.mockResolvedValue({
    partial: false,
    scannedAt: 1_700_000_000_000,
    services: [
      {
        id: '10:3000',
        ports: [3000],
        address: '127.0.0.1',
        command: 'node',
        kind: 'Vite',
        commandLine: 'node node_modules/vite/bin/vite.js',
        pid: 10,
        firstSeenAt: 1,
        owner: { kind: 'session', sessionId: 'other', title: '调试', label: 'npm run dev' },
      },
    ],
  })
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  const trigger = await screen.findByLabelText('正在运行的服务 · 1 个')
  expect(trigger.textContent).toContain('服务 1')
  fireEvent.click(trigger)
  const item = await screen.findByRole('button', { name: /打开 端口 3000 · Vite · Agent · 会话「调试」/ })
  fireEvent.click(item)
  await waitFor(() => expect(store.get(activeSessionIdAtom)).toBe('other'))
})

it('loads branches on keyboard open and runs a selected sync action once', async () => {
  const { branches, fetch, store } = setup()
  const trigger = await screen.findByLabelText('切换 Git 分支')
  expect(branches).not.toHaveBeenCalled()
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  await screen.findByRole('menuitem', { name: 'other' })
  expect(branches).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  fireEvent.click(screen.getByLabelText('Git 同步'))
  fireEvent.click(await screen.findByRole('menuitem', { name: '获取' }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  expect(store.get(sidePanelTabAtom)).toBe('git')
  expect(store.get(sidePanelCollapsedAtom)).toBe(false)
})

it('opens About and requests an update check from the last toolbar item', async () => {
  const { store } = setup(false)
  await screen.findByText('1')
  const button = screen.getByRole('button', { name: /查看更新/ })
  expect(button.textContent).toBe(`v${version}`)
  expect(button.closest('.git-statusbar')?.lastElementChild?.contains(button)).toBe(true)
  fireEvent.click(button)
  expect(store.get(appViewAtom)).toBe('settings')
  expect(store.get(settingsSectionAtom)).toBe('about')
  expect(store.get(checkUpdateOnOpenAtom)).toBe(true)
})
