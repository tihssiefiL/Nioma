// @vitest-environment jsdom
import { StrictMode } from 'react'
import { Provider, createStore, useAtomValue } from 'jotai'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DEFAULT_GIT_PREFERENCES, type ProjectInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { sidePanelTabAtom } from '../atoms/ui-atoms'
import { ChangesTab } from './ChangesTab'
import { GitTab } from './GitTab'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Panel() {
  return useAtomValue(sidePanelTabAtom) === 'git' ? <GitTab /> : <ChangesTab />
}

it.each(['Git 审阅', '在 Git 中审阅本会话'])('filters the current Git diff via %s without staging', async (label) => {
  const store = createStore()
  store.set(projectsAtom, [{ id: 'p', root: '/proj' } as ProjectInfo])
  store.set(activeProjectIdAtom, 'p')
  store.set(activeSessionIdAtom, 's')
  store.set(sidePanelTabAtom, 'changes')
  const stage = vi.fn()
  vi.stubGlobal('nioma', {
    session: { changeHistory: async () => [{
      hidden: false,
      turn: { id: 't', input: 'test', finishedAt: 1, changes: [
        { path: '/proj/a.ts', added: 1, removed: 0 },
        { path: '/proj/b.ts', added: 1, removed: 0, reverted: true },
      ] },
    }] },
    agent: { poll: async () => [] },
    attachments: { generatedRoot: async () => null },
    files: { onChanged: () => () => {} },
    ui: { set: async () => {} },
    git: {
      stage,
      status: async () => ({
        repo: { isRepo: true, branch: 'main' },
        files: ['a.ts', 'b.ts'].map((path) => ({ path, state: 'modified', unstaged: true })),
        counts: { staged: 0, unstaged: 2, untracked: 0, conflicted: 0 },
      }),
      log: async () => [],
      branches: async () => ({ local: [] }),
      prefs: async () => DEFAULT_GIT_PREFERENCES,
    },
  })
  render(<StrictMode><Provider store={store}><Panel /></Provider></StrictMode>)
  fireEvent.click(await screen.findByText(label))
  await screen.findByText('a.ts')
  expect(screen.queryByText('b.ts')).toBeNull()
  expect(screen.queryByLabelText('提交信息')).toBeNull()
  fireEvent.click(screen.getByText(/查看全部改动/))
  await screen.findByText('b.ts')
  expect(screen.getByLabelText('提交信息')).toBeTruthy()
  expect(stage).not.toHaveBeenCalled()
})
