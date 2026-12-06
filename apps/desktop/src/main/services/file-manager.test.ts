import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const shellMock = vi.hoisted(() => ({
  showItemInFolder: vi.fn(),
  openPath: vi.fn(async (_path: string): Promise<string> => ''),
}))

vi.mock('electron', () => ({ shell: shellMock }))

import { openInFileManager } from './file-manager'

let tempDir: string | null = null

function fixture(): { root: string; file: string; dir: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-file-manager-'))
  const dir = join(tempDir, 'docs')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'note.md')
  writeFileSync(file, '# note\n')
  return { root: tempDir, file, dir }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
  vi.clearAllMocks()
})

describe('openInFileManager', () => {
  it('reveals a file by selecting it in its parent folder', async () => {
    const { file } = fixture()

    await openInFileManager(file)

    expect(shellMock.showItemInFolder).toHaveBeenCalledWith(file)
    // 文件只定位，不打开：否则会用默认程序把文件跑起来。
    expect(shellMock.openPath).not.toHaveBeenCalled()
  })

  it('opens a directory instead of revealing its parent', async () => {
    const { dir } = fixture()

    await openInFileManager(dir)

    expect(shellMock.openPath).toHaveBeenCalledWith(dir)
    expect(shellMock.showItemInFolder).not.toHaveBeenCalled()
  })

  it('reports a missing target with a stable code', async () => {
    const { root } = fixture()

    await expect(openInFileManager(join(root, 'gone.md'))).rejects.toThrow(
      'REVEAL_TARGET_MISSING: 目标已不存在，可能已被删除或移动',
    )
    expect(shellMock.showItemInFolder).not.toHaveBeenCalled()
    expect(shellMock.openPath).not.toHaveBeenCalled()
  })

  it('reports a shell failure when the directory cannot be opened', async () => {
    const { dir } = fixture()
    shellMock.openPath.mockResolvedValueOnce('Failed to open path')

    await expect(openInFileManager(dir)).rejects.toThrow(
      'REVEAL_FAILED: 系统文件管理器没能打开该路径',
    )
  })
})
