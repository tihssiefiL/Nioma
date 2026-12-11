import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 复现 Windows 盘符根下的目录树：`C:\$Recycle.Bin` 能列出来，
 * 但它的子目录 `S-1-5-18` 自身 scandir 时直接 EPERM。
 * 这里用 mock 把某个子目录替换成“读不了”，让 macOS/Linux 也能覆盖同一条代码路径。
 */
const BLOCKED = 'blocked-dir'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readdirSyncMock = ((...args: Parameters<typeof actual.readdirSync>) => {
    if (String(args[0]).endsWith(BLOCKED)) {
      throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${args[0]}'`), {
        code: 'EPERM',
      })
    }
    return actual.readdirSync(...args)
  }) as typeof actual.readdirSync
  return { ...actual, readdirSync: readdirSyncMock }
})

// FileService 在模块初始化时绑定 readdirSync，必须放在 vi.mock 之后引入。
import { FileService } from './file-service'

let tempDir: string | null = null

function createProject(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-files-blocked-'))
  mkdirSync(join(tempDir, BLOCKED))
  writeFileSync(join(tempDir, 'note.md'), '# hi\n')
  return tempDir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('FileService 遇到读不了的子目录', () => {
  it('目录树保留其余节点，读不了的目录降级为空目录', () => {
    const root = createProject()

    const tree = new FileService().list(root)

    expect(tree.map((node) => node.name)).toEqual([BLOCKED, 'note.md'])
    expect(tree[0]).toMatchObject({ name: BLOCKED, type: 'dir', children: [] })
  })

  it('根目录本身读不了时给出可读的中文提示', () => {
    const root = createProject()

    expect(() => new FileService().list(join(root, BLOCKED))).toThrow('无法读取项目目录')
  })

  it('导入侧同样给出可读提示，而不是把 EPERM 原文抛给界面', () => {
    const root = createProject()

    expect(() => new FileService().importFolders(root, [join(root, BLOCKED)])).toThrow(
      '无法读取文件夹',
    )
  })
})
