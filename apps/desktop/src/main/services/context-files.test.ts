import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileService } from './file-service'
import { loadContextFiles } from './context-files'

let tempDir: string | null = null

function createProject(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-ctx-'))
  mkdirSync(join(tempDir, 'src'))
  writeFileSync(join(tempDir, 'README.md'), '# hello\n')
  writeFileSync(join(tempDir, 'src', 'a.ts'), 'export const a = 1\n')
  return tempDir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('loadContextFiles', () => {
  it('loads a text file with content', () => {
    const root = createProject()
    const [file] = loadContextFiles(root, ['README.md'], new FileService())
    expect(file?.kind).toBe('file')
    expect(file?.content).toContain('# hello')
    expect(file?.truncated).toBe(false)
  })

  it('renders a directory as a tree listing', () => {
    const root = createProject()
    const [tree] = loadContextFiles(root, ['src'], new FileService())
    expect(tree?.kind).toBe('dir')
    expect(tree?.content).toContain('a.ts')
  })

  it('dedupes repeated mentions and drops empties', () => {
    const root = createProject()
    const files = loadContextFiles(root, ['README.md', 'README.md', '  '], new FileService())
    expect(files).toHaveLength(1)
  })

  it('degrades missing and out-of-root paths to placeholders instead of throwing', () => {
    const root = createProject()
    const files = loadContextFiles(root, ['missing.txt', '../etc/passwd'], new FileService())
    expect(files).toHaveLength(2)
    expect(files[0]?.content).toContain('文件不存在')
    expect(files[1]?.content).toContain('无法读取该路径')
  })

  it('truncates oversized files and marks them', () => {
    const root = createProject()
    writeFileSync(join(tempDir as string, 'big.txt'), 'x'.repeat(70_000))
    const [file] = loadContextFiles(root, ['big.txt'], new FileService())
    expect(file?.truncated).toBe(true)
    expect((file?.content ?? '').length).toBe(64_000)
  })
})
