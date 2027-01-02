import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GIT_IPC } from '@nioma/protocol'
import { GitService } from '../services/git-service'
import { createMemoryIpcRouter } from '../core/ipc-router'
import { registerGitIpc } from './git'

it('非仓库项目可切换引用仓库，暂存隔离且每次重新检查授权', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'git-links-')))
  try {
    const linkedRoots = ['web', 'api', 'docs', 'readonly'].map((id) => {
      const path = join(root, id)
      mkdirSync(path)
      if (id !== 'docs') execFileSync('git', ['init', '-q', path])
      writeFileSync(join(path, 'test.txt'), id)
      return { id, path, kind: 'dir', mode: id === 'readonly' ? 'read' : 'write' }
    })
    const project = { root: join(root, 'empty'), linkedRoots }
    mkdirSync(project.root)
    const store = { getProject: () => project }
    const router = createMemoryIpcRouter()
    registerGitIpc(
      store as never,
      new GitService(),
      {} as never,
      {} as never,
      () => undefined,
      () => false,
      router,
      { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
    )
    const invoke = (channel: string, id: string) => router.invoke(channel, id)
    expect(await invoke(GIT_IPC.REPOSITORIES, 'p')).toEqual(['p/web', 'p/api'])
    await invoke(GIT_IPC.STAGE_ALL, 'p/api')
    expect(((await invoke(GIT_IPC.STATUS, 'p/web')) as { counts: { staged: number } }).counts.staged).toBe(0)
    expect(((await invoke(GIT_IPC.STATUS, 'p/api')) as { counts: { staged: number } }).counts.staged).toBe(1)
    linkedRoots[1]!.mode = 'read'
    expect(() => invoke(GIT_IPC.UNSTAGE_ALL, 'p/api')).toThrow('未授权')
    expect(() => invoke(GIT_IPC.STAGE_ALL, 'p/web/..')).toThrow('无效')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
