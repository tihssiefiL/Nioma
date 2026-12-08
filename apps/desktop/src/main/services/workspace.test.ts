import { mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canCreateSymlink } from '../../testing/symlink'
import { assertInsideGrant, assertWriteGrant, PATH_OUTSIDE_GRANT, type WorkspaceGrant } from './workspace'

let tempDir: string | null = null

function grant(root: string | null, mode: 'read' | 'write' = 'write'): WorkspaceGrant[] {
  if (!root) throw new Error('tempDir is not set')
  return [{ root, mode, source: 'project', grantedAt: Date.now() }]
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('workspace grants', () => {
  it('accepts paths inside the grant root', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-g-'))
    const { rel } = assertInsideGrant(join(tempDir!, 'src/app.ts'), grant(tempDir!))
    expect(rel).toBe(join('src', 'app.ts'))
  })

  it('rejects parent traversal outside the root', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-g-'))
    expect(() =>
      assertInsideGrant(join(tempDir!, '../outside.txt'), grant(tempDir)),
    ).toThrow(PATH_OUTSIDE_GRANT)
  })

  it('rejects an unrelated absolute path', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-g-'))
    expect(() => assertInsideGrant('/etc/passwd', grant(tempDir!))).toThrow(PATH_OUTSIDE_GRANT)
  })

  // Windows 创建 symlink 需要开发者模式/管理员权限，拿不到权限时跳过。
  it.skipIf(!canCreateSymlink())('rejects a symlink that escapes the root', () => {
    const outer = mkdtempSync(join(tmpdir(), 'nioma-outer-'))
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-g-'))
    writeFileSync(join(outer, 'secret.txt'), 'x')
    symlinkSync(join(outer, 'secret.txt'), join(tempDir, 'leak.txt'))

    // resolve is not realpath; escape is caught by resolve-based prefix check
    // only if the link resolves before check. Guard with explicit resolve test.
    expect(() => assertInsideGrant(join(tempDir!, 'leak.txt'), grant(tempDir!))).toThrow(PATH_OUTSIDE_GRANT)

    rmSync(outer, { recursive: true, force: true })
  })

  it('enforces write mode', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-g-'))
    const inside = join(tempDir, 'file.txt')
    expect(() => assertWriteGrant(inside, grant(tempDir, 'read'))).toThrow('GRANT_READ_ONLY')
    expect(() => assertWriteGrant(inside, grant(tempDir, 'write'))).not.toThrow()
  })
})
