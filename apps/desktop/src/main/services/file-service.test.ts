import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileService } from './file-service'

let tempDir: string | null = null

function createProject(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-files-'))
  mkdirSync(join(tempDir, 'src'))
  mkdirSync(join(tempDir, 'node_modules'))
  writeFileSync(join(tempDir, 'README.md'), '# hello\n')
  writeFileSync(join(tempDir, 'src', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(tempDir, 'node_modules', 'ignored.js'), 'nope\n')
  writeFileSync(join(tempDir, 'image.bin'), Buffer.from([0, 1, 2, 3]))
  return tempDir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('FileService', () => {
  it('lists a tree and ignores node_modules', () => {
    const root = createProject()
    const tree = new FileService().list(root)
    const names = JSON.stringify(tree)

    expect(names).toContain('README.md')
    expect(names).toContain('src')
    expect(names).not.toContain('node_modules')
  })

  it('reads text files', () => {
    const root = createProject()
    const preview = new FileService().read(root, 'src/a.ts')
    expect(preview.binary).toBe(false)
    expect(preview.content).toContain('export const a = 1')
  })

  it('flags binary files instead of dumping bytes', () => {
    const root = createProject()
    const preview = new FileService().read(root, 'image.bin')
    expect(preview.binary).toBe(true)
    expect(preview.content).toBe('')
  })

  it('rejects paths outside the project root', () => {
    const root = createProject()
    expect(() => new FileService().read(root, '../etc/passwd')).toThrow()
  })
})
