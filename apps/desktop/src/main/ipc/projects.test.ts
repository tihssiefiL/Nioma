import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { PROJECT_IPC } from '@nioma/protocol'
import { ProjectSessionStore } from '../services/project-session-store'
import { createMemoryIpcRouter } from '../core/ipc-router'
import { registerProjectIpc } from './projects'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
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
  const router = createMemoryIpcRouter()
  registerProjectIpc(
    store,
    router,
    { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
    { openPath: async () => '', showItemInFolder: () => undefined, openExternal: async () => undefined, trashItem: async () => undefined },
    undefined,
    undefined,
    (sessionIds: string[]) => {
      removed.push([...sessionIds])
    },
  )

  await expect(router.invoke(PROJECT_IPC.REMOVE, projectA.id)).resolves.toMatchObject({ removed: true })

  expect(removed).toHaveLength(1)
  expect(removed[0]).toHaveLength(2)
  expect(removed[0]).toEqual(expect.arrayContaining([a1.id, a2.id]))
  expect(removed[0]).not.toContain(b1.id)
  // 项目与名下会话一并移除；其他项目会话不受影响。
  expect(store.getProject(projectA.id)).toBeUndefined()
  expect(store.listAllSessions().map((session) => session.id)).toEqual([b1.id])
})
