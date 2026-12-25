import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Schedule } from '@nioma/protocol'
import { startScheduledRun, type ScheduledRunDeps } from './schedule-runner'
import { prepareScheduleOutput } from './schedule-output'
import { ensureGeneralWorkspace } from './general-workspace'

vi.mock('./general-workspace', () => ({ ensureGeneralWorkspace: vi.fn() }))
let root: string
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

const task: Schedule = {
  id: 't', title: '新闻', mode: 'chat', projectId: '', prompt: '新闻摘要',
  kind: 'daily', timeOfDay: '08:00', enabled: true, nextRunAt: 1, createdAt: 1, updatedAt: 1, history: [],
}

it('runs general Chat with no project grants and exports only the reply to a picked folder', async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'nioma-news-')))
  let workspace = join(root, 'session')
  let directory = join(root, 'reports')
  mkdirSync(workspace)
  mkdirSync(directory)
  // Windows 上 realpathSync 会把 8.3 短路径展开为长路径，这里按同样口径规范化。
  workspace = realpathSync.native(workspace)
  directory = realpathSync.native(directory)
  vi.mocked(ensureGeneralWorkspace).mockReturnValue(workspace)
  const startRun = vi.fn(async () => ({ runId: 'r' }))
  const createSession = vi.fn(() => ({ id: 's', title: '新闻', scope: 'general', mode: 'agent', projectId: '' }))
  const deps = {
    store: {
      createSession, updateSession: vi.fn(),
      getSession: () => ({ ...createSession(), tools: 'off' }),
      getProject: () => ({ id: 'project', root: workspace }),
    },
    sessionLog: { readSession: () => ({ turns: [] }), appendTurnStart: vi.fn() },
    channelService: { list: () => [{ id: 'c' }], getTarget: () => ({ models: ['model'] }) },
    memoryStore: { list: () => [{ projectId: 'private' }], all: () => [{ projectId: 'private' }] },
    skillStore: { catalogForSession: () => [] }, runtime: { startRun },
  } as unknown as ScheduledRunDeps
  const result = await startScheduledRun(deps, { ...task, output: 'directory', directory, filename: 'news.md' })
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ scope: 'general', projectId: '' }))
  expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
    scope: 'general', tools: 'auto', planApproval: false, context: expect.objectContaining({ memory: [], todos: [], tasks: [] }),
    grants: [{ root: workspace, source: 'general-workspace', mode: 'write' }],
  }))
  expect(result.saveReply?.('first')).toBe(join(directory, 'news.md'))
  expect(result.saveReply?.('second')).toBe(join(directory, 'news-2.md'))
  expect(readFileSync(join(directory, 'news.md'), 'utf8')).toBe('first')
  await startScheduledRun(deps, { ...task, sessionId: 's' })
  expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ tools: 'off', planApproval: false }))
  await startScheduledRun(deps, { ...task, mode: 'agent', projectId: 'project' })
  expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({
    planApproval: true, grants: [{ root: workspace, mode: 'write', source: 'project' }],
  }))
  const save = prepareScheduleOutput({ ...task, output: 'workspace', filename: '新闻-{date}.md' },
    { root: workspace, source: 'general-workspace', mode: 'write', grantedAt: 1 }, new Date(2026, 0, 2))
  expect(save?.('正文')).toBe(join(workspace, '新闻-2026-01-02.md'))
})

it('rejects a project session selected for Chat before any tool can run', async () => {
  const deps = { store: { getSession: () => ({ mode: 'agent', projectId: 'other' }) } } as unknown as ScheduledRunDeps
  await expect(startScheduledRun(deps, { ...task, sessionId: 's' })).rejects.toThrow('不匹配')
})
