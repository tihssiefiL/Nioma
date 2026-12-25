// @vitest-environment jsdom
import { ConfirmHost } from '../ui'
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

it('refreshes a rejected pull and stages the manually edited three-way result', async () => {
  const store = createStore()
  store.set(projectsAtom, [{ id: 'p', root: '/proj' } as ProjectInfo])
  store.set(activeProjectIdAtom, 'p')
  let conflict = false
  const action = vi.fn(async () => ({ message: '已暂存' }))
  vi.stubGlobal('nioma', {
    files: { onChanged: () => () => {} },
    ui: { set: async () => {} },
    git: {
      action,
      pull: async () => { conflict = true; throw new Error('GIT_COMMAND_FAILED: Git 命令执行失败（Auto-merging a.ts CONFLICT）') },
      status: async () => ({
        repo: { isRepo: true, branch: 'main', upstream: 'origin/main', operation: conflict ? 'merge' : undefined },
        files: conflict ? [{ path: 'a.ts', state: 'conflicted', unstaged: true }] : [],
        counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: Number(conflict) },
      }),
      log: async () => [],
      branches: async () => ({ local: [] }),
      prefs: async () => ({ ...DEFAULT_GIT_PREFERENCES, pullStrategy: 'merge' }),
      overview: async () => ({ branch: 'main', head: 'head' }),
      conflict: async () => ({
        revision: 'rev', path: 'a.ts', base: '', ours: 'mine\nend', theirs: 'other\nend',
        working: '<<<<<<< HEAD\nmine\n=======\nother\n>>>>>>> origin/main\nend',
      }),
    },
  })
  render(<><Provider store={store}><GitTab /></Provider><ConfirmHost /></>)
  fireEvent.click(await screen.findByLabelText('拉取'))
  await screen.findByText('合并暂停，1 个文件有冲突。点击文件逐个解决。')
  await screen.findByText(/GIT_COMMAND_FAILED/, { selector: 'details:not([open]) pre' })
  expect(screen.queryByText(/GIT_COMMAND_FAILED/, { selector: '.file-error' })).toBeNull()
  fireEvent.click(await screen.findByText('a.ts'))
  expect(screen.queryByText('正在读取仓库…')).toBeNull()
  const dialog = await screen.findByRole('dialog', { name: '解决冲突' })
  const save = await screen.findByText('确认合并并暂存')
  expect(save.closest('[role="dialog"]')).toBe(dialog)
  expect(save.closest('button')?.disabled).toBe(true)
  fireEvent.click(screen.getByText('采用本地 →'))
  const result = screen.getByLabelText('合并结果 · 冲突 1') as HTMLTextAreaElement
  expect(result.value).toBe('mine')
  fireEvent.change(result, { target: { value: 'edited' } })
  fireEvent.click(save)
  fireEvent.click(await screen.findByText('确认'))
  await vi.waitFor(() => expect(action).toHaveBeenCalledWith('p', {
    kind: 'resolve', path: 'a.ts', revision: 'rev', text: 'edited\nend',
  }, 'head', 'main'))
})
