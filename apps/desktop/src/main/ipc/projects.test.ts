import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PROJECT_IPC } from '@nioma/protocol'
import { ProjectSessionStore } from '../services/project-session-store'
import { registerProjectIpc } from './projects'

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }))
vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [] },
}))

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
  handle.mockClear()
})

it('notifies the search index of the sessions removed with a project', async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-ipc-projects-'))
  mkdirSync(join(tempDir, 'a'), { recursive: true })
  mkdirSync(join(tempDir, 'b'), { recursive: true })
  const store = new ProjectSessionStore(join(tempDir, 'projects.json'))
  const projectA = store.createProject({ name: 'A', root: join(tempDir, 'a') })
  const projectB = store.createProject({ name: 'B', root: join(tempDir, 'b') })
  const a1 = store.createSession({ projectId: projectA.id, title: 'a1', channelId: 'ch-1', modelId: 'm-1' })
  const a2 = store.createSession({ projectId: projectA.id, title: 'a2', channelId: 'ch-1', modelId: 'm-1' })
  const b1 = store.createSession({ projectId: projectB.id, title: 'b1', channelId: 'ch-1', modelId: 'm-1' })

  const removed: string[][] = []
  handle.mockClear()
  registerProjectIpc(store, undefined, undefined, (sessionIds) => {
    removed.push([...sessionIds])
  })
  const remove = handle.mock.calls.find(([channel]) => channel === PROJECT_IPC.REMOVE)![1] as (
    event: unknown,
    id: unknown,
  ) => Promise<{ removed: boolean }>

  await expect(remove(null, projectA.id)).resolves.toMatchObject({ removed: true })

  expect(removed).toHaveLength(1)
  expect(removed[0]).toHaveLength(2)
  expect(removed[0]).toEqual(expect.arrayContaining([a1.id, a2.id]))
  expect(removed[0]).not.toContain(b1.id)
  // 项目与名下会话一并移除；其他项目会话不受影响。
  expect(store.getProject(projectA.id)).toBeUndefined()
  expect(store.listAllSessions().map((session) => session.id)).toEqual([b1.id])
})
