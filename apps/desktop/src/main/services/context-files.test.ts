import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileService } from './file-service'
import { loadMentionFiles } from './context-files'

let tempDir: string | null = null

function createProject(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-ctx-'))
  mkdirSync(join(tempDir, 'src'))
  writeFileSync(join(tempDir, 'README.md'), '# hello\n')
  writeFileSync(join(tempDir, 'src', 'a.ts'), 'export const a = 1\n')
  return tempDir
}

let generatedDir: string | null = null

/** 会话生成目录：不在项目根内，模拟 `~/.nioma/sessions/<id>/generated`。 */
function createGenerated(): string {
  generatedDir = mkdtempSync(join(tmpdir(), 'nioma-gen-'))
  writeFileSync(join(generatedDir, 'report.md'), '# generated\n')
  return generatedDir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  if (generatedDir) rmSync(generatedDir, { recursive: true, force: true })
  tempDir = null
  generatedDir = null
})

describe('loadMentionFiles: project paths', () => {
  it('loads a text file with content', () => {
    const root = createProject()
    const [file] = loadMentionFiles({ projectRoot: root }, ['README.md'], new FileService())
    expect(file?.kind).toBe('file')
    expect(file?.content).toContain('# hello')
    expect(file?.truncated).toBe(false)
  })

  it('renders a directory as a tree listing', () => {
    const root = createProject()
    const [tree] = loadMentionFiles({ projectRoot: root }, ['src'], new FileService())
    expect(tree?.kind).toBe('dir')
    expect(tree?.content).toContain('a.ts')
  })

  it('dedupes repeated mentions and drops empties', () => {
    const root = createProject()
    const files = loadMentionFiles({ projectRoot: root }, ['README.md', 'README.md', '  '], new FileService())
    expect(files).toHaveLength(1)
  })

  it('degrades missing and out-of-root paths to placeholders instead of throwing', () => {
    const root = createProject()
    const files = loadMentionFiles({ projectRoot: root }, ['missing.txt', '../etc/passwd'], new FileService())
    expect(files).toHaveLength(2)
    expect(files[0]?.content).toContain('文件不存在')
    expect(files[1]?.content).toContain('无法读取该路径')
  })

  it('truncates oversized files and marks them', () => {
    const root = createProject()
    writeFileSync(join(tempDir as string, 'big.txt'), 'x'.repeat(70_000))
    const [file] = loadMentionFiles({ projectRoot: root }, ['big.txt'], new FileService())
    expect(file?.truncated).toBe(true)
    expect((file?.content ?? '').length).toBe(64_000)
  })
})

describe('loadMentionFiles', () => {
  it('resolves bare tokens against the project root', () => {
    const root = createProject()
    const files = loadMentionFiles({ projectRoot: root }, ['README.md'], new FileService())
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ path: 'README.md', kind: 'file' })
    expect(files[0]?.content).toContain('# hello')
  })

  it('resolves gen: tokens against the session generated root and shows the absolute path', () => {
    const root = createProject()
    const generated = createGenerated()
    const [file] = loadMentionFiles(
      { projectRoot: root, generatedRoot: generated },
      ['gen:report.md'],
      new FileService(),
    )
    // 绝对路径是刻意的：agent cwd 是项目根，相对路径会被误读成项目文件。
    expect(file?.path.endsWith('report.md')).toBe(true)
    expect(isAbsolute(file?.path ?? '')).toBe(true)
    expect(file?.content).toContain('# generated')
  })

  it('keeps both roots apart and dedupes per source', () => {
    const root = createProject()
    const generated = createGenerated()
    const files = loadMentionFiles(
      { projectRoot: root, generatedRoot: generated },
      ['README.md', 'gen:report.md', 'gen:report.md'],
      new FileService(),
    )
    expect(files.map((file) => file.path === 'README.md')).toEqual([true, false])
  })

  it('refuses gen: paths that escape the generated root', () => {
    const root = createProject()
    const generated = createGenerated()
    const [file] = loadMentionFiles(
      { projectRoot: root, generatedRoot: generated },
      ['gen:../../etc/passwd'],
      new FileService(),
    )
    expect(file?.content).toContain('无法读取该路径')
    expect(file?.path).toBe('gen:../../etc/passwd')
  })

  it('explains a gen: token when the session has no generated root', () => {
    const root = createProject()
    const [file] = loadMentionFiles({ projectRoot: root }, ['gen:report.md'], new FileService())
    expect(file?.content).toContain('没有可用的生成目录')
  })
})
