import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canCreateSymlink } from '../../testing/symlink'
import { FileService } from './file-service'

let tempDir: string | null = null
const extraDirs: string[] = []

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

function createSource(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-import-src-'))
  extraDirs.push(dir)
  return dir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
  while (extraDirs.length > 0) {
    rmSync(extraDirs.pop()!, { recursive: true, force: true })
  }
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

  it('reads only the preview prefix of huge files and trims split UTF-8 sequences', () => {
    const root = createProject()
    const files = new FileService()

    // 第 1,000,000 字节落在「中」的三字节序列中间：截断后不能留下 U+FFFD。
    writeFileSync(join(root, 'huge.txt'), 'a'.repeat(999_998) + '中'.repeat(10))
    const preview = files.read(root, 'huge.txt')
    expect(preview.truncated).toBe(true)
    expect(preview.binary).toBe(false)
    expect(preview.content).toBe('a'.repeat(999_998))
    expect(preview.content.includes('\uFFFD')).toBe(false)

    writeFileSync(
      join(root, 'huge.bin'),
      Buffer.concat([Buffer.from([0, 1, 2]), Buffer.alloc(4 * 1024 * 1024, 7)]),
    )
    const binary = files.read(root, 'huge.bin')
    expect(binary).toMatchObject({ truncated: true, binary: true, content: '' })
  })

  it('rejects paths outside the project root', () => {
    const root = createProject()
    expect(() => new FileService().read(root, '../etc/passwd')).toThrow()
  })

  it('reports a missing file plainly instead of a raw lstat error', () => {
    const root = createProject()
    const files = new FileService()
    writeFileSync(join(root, 'gone.txt'), 'bye')
    const removed = join(root, 'gone.txt')
    rmSync(removed)

    // The list can be stale (revert/agent delete), so the read must not surface
    // "ENOENT: no such file or directory, lstat …".
    expect(() => files.read(root, 'gone.txt')).toThrow('文件不存在，可能已被删除或撤销')
    try {
      files.read(root, 'gone.txt')
    } catch (error) {
      expect((error as Error).message).not.toContain('ENOENT')
    }
  })

  it('creates nested files without overwriting or escaping the project', () => {
    const root = createProject()
    const files = new FileService()
    const created = files.create(root, 'docs/new/note.md')
    expect(created.path).toBe('docs/new/note.md')
    expect(readFileSync(join(root, 'docs/new/note.md'), 'utf8')).toBe('')
    expect(() => files.create(root, 'docs/new/note.md')).toThrow('文件已存在')
    expect(() => files.create(root, '../outside.txt')).toThrow()
  })

  it('imports files with unique names and never overwrites existing content', () => {
    const root = createProject()
    mkdirSync(join(root, 'incoming'))
    writeFileSync(join(root, 'incoming/report.txt'), 'imported\n')
    writeFileSync(join(root, 'report.txt'), 'original\n')
    const files = new FileService()

    expect(files.importPaths(root, [join(root, 'incoming/report.txt')])).toEqual(['report-1.txt'])
    expect(files.importPaths(root, [join(root, 'incoming/report.txt')])).toEqual(['report-2.txt'])
    expect(readFileSync(join(root, 'report.txt'), 'utf8')).toBe('original\n')
    expect(readFileSync(join(root, 'report-1.txt'), 'utf8')).toBe('imported\n')
    expect(readFileSync(join(root, 'report-2.txt'), 'utf8')).toBe('imported\n')
  })

  it('imports folders recursively and skips ignored dirs and .DS_Store', () => {
    const root = createProject()
    const source = createSource()
    const bundle = join(source, 'bundle')
    mkdirSync(join(bundle, 'nested'), { recursive: true })
    mkdirSync(join(bundle, 'node_modules'))
    mkdirSync(join(bundle, '.git'))
    writeFileSync(join(bundle, 'top.txt'), 'top\n')
    writeFileSync(join(bundle, 'nested', 'deep.txt'), 'deep\n')
    writeFileSync(join(bundle, 'node_modules', 'junk.js'), 'junk\n')
    writeFileSync(join(bundle, '.git', 'config'), 'junk\n')
    writeFileSync(join(bundle, '.DS_Store'), 'junk')

    const imported = new FileService().importFolders(root, [bundle])
    expect(imported).toEqual(['bundle'])
    expect(readFileSync(join(root, 'bundle', 'top.txt'), 'utf8')).toBe('top\n')
    expect(readFileSync(join(root, 'bundle', 'nested', 'deep.txt'), 'utf8')).toBe('deep\n')
    expect(existsSync(join(root, 'bundle', 'node_modules'))).toBe(false)
    expect(existsSync(join(root, 'bundle', '.git'))).toBe(false)
    expect(existsSync(join(root, 'bundle', '.DS_Store'))).toBe(false)
  })

  // Windows 创建 symlink 需要开发者模式/管理员权限，拿不到权限时跳过。
  it.skipIf(!canCreateSymlink())('skips symlinked files and directories when importing', () => {
    const root = createProject()
    const source = createSource()
    const bundle = join(source, 'bundle')
    mkdirSync(bundle, { recursive: true })
    writeFileSync(join(bundle, 'top.txt'), 'top\n')
    symlinkSync(join(root, 'README.md'), join(bundle, 'link.md'))
    symlinkSync(join(root, 'src'), join(bundle, 'linked-dir'))

    const imported = new FileService().importFolders(root, [bundle])
    expect(imported).toEqual(['bundle'])
    expect(readFileSync(join(root, 'bundle', 'top.txt'), 'utf8')).toBe('top\n')
    expect(existsSync(join(root, 'bundle', 'link.md'))).toBe(false)
    expect(existsSync(join(root, 'bundle', 'linked-dir'))).toBe(false)
  })

  it('numbers folder name collisions and never overwrites existing content', () => {
    const root = createProject()
    const source = createSource()
    const bundle = join(source, 'bundle')
    mkdirSync(bundle)
    writeFileSync(join(bundle, 'data.txt'), 'imported\n')
    mkdirSync(join(root, 'bundle'))
    writeFileSync(join(root, 'bundle', 'data.txt'), 'original\n')
    const files = new FileService()

    expect(files.importFolders(root, [bundle])).toEqual(['bundle-1'])
    expect(files.importFolders(root, [bundle])).toEqual(['bundle-2'])
    expect(readFileSync(join(root, 'bundle', 'data.txt'), 'utf8')).toBe('original\n')
    expect(readFileSync(join(root, 'bundle-1', 'data.txt'), 'utf8')).toBe('imported\n')
    expect(readFileSync(join(root, 'bundle-2', 'data.txt'), 'utf8')).toBe('imported\n')
  })

  it('rejects non-folder selections and folders without importable files', () => {
    const root = createProject()
    const source = createSource()
    writeFileSync(join(source, 'plain.txt'), 'x\n')
    const empty = join(source, 'empty')
    mkdirSync(join(empty, 'node_modules'), { recursive: true })
    writeFileSync(join(empty, 'node_modules', 'junk.js'), 'junk\n')
    const files = new FileService()

    expect(() => files.importFolders(root, [join(source, 'plain.txt')])).toThrow('只能选择文件夹')
    expect(() => files.importFolders(root, [empty])).toThrow('没有可导入的文件')
    expect(existsSync(join(root, 'empty'))).toBe(false)
  })

  it('enforces per-file and total file-count limits for folder imports', () => {
    const root = createProject()
    const source = createSource()
    const big = join(source, 'big')
    mkdirSync(big)
    writeFileSync(join(big, 'huge.bin'), Buffer.alloc(20 * 1024 * 1024 + 1))
    const many = join(source, 'many')
    mkdirSync(many)
    for (let index = 0; index < 201; index += 1) {
      writeFileSync(join(many, `f${index}.txt`), 'x')
    }
    const files = new FileService()

    expect(() => files.importFolders(root, [big])).toThrow('20MB')
    expect(() => files.importFolders(root, [many])).toThrow('200 个')
    expect(existsSync(join(root, 'big'))).toBe(false)
    expect(existsSync(join(root, 'many'))).toBe(false)
  })

  it('imports a mixed drop of files and folders in one call', () => {
    const root = createProject()
    const source = createSource()
    const bundle = join(source, 'bundle')
    mkdirSync(bundle)
    writeFileSync(join(bundle, 'inner.txt'), 'inner\n')
    writeFileSync(join(source, 'loose.txt'), 'loose\n')
    const files = new FileService()

    expect(files.importDropped(root, [])).toEqual([])
    expect(files.importDropped(root, [join(source, 'loose.txt'), bundle])).toEqual([
      'bundle',
      'loose.txt',
    ])
    expect(readFileSync(join(root, 'bundle', 'inner.txt'), 'utf8')).toBe('inner\n')
    expect(readFileSync(join(root, 'loose.txt'), 'utf8')).toBe('loose\n')
  })

  it('rejects oversized or invalid drops before writing anything', () => {
    const root = createProject()
    const source = createSource()
    const tooMany = Array.from({ length: 21 }, (_, index) => {
      const path = join(source, `f${index}.txt`)
      writeFileSync(path, 'x')
      return path
    })
    const files = new FileService()

    expect(() => files.importDropped(root, tooMany)).toThrow('20 个文件')
    expect(() => files.importDropped(root, [...tooMany, source, source, source, source, source])).toThrow(
      '一次最多拖入',
    )
    expect(() => files.importDropped(root, [join(source, 'missing.txt')])).toThrow()
    expect(existsSync(join(root, 'f0.txt'))).toBe(false)
  })
})

describe('FileService.move', () => {
  it('renames in place and returns the new relative path', () => {
    const root = createProject()
    const files = new FileService()

    const next = files.move(root, 'README.md', 'GUIDE.md')

    expect(next).toBe('GUIDE.md')
    expect(existsSync(join(root, 'README.md'))).toBe(false)
    expect(readFileSync(join(root, 'GUIDE.md'), 'utf8')).toBe('# hello\n')
  })

  it('moves into an existing folder', () => {
    const root = createProject()
    const files = new FileService()

    const next = files.move(root, 'README.md', 'src/README.md')

    expect(next).toBe('src/README.md')
    expect(readFileSync(join(root, 'src', 'README.md'), 'utf8')).toBe('# hello\n')
  })

  it('refuses to overwrite an existing file at the target', () => {
    const root = createProject()
    const files = new FileService()

    expect(() => files.move(root, 'README.md', 'src/a.ts')).toThrow('同名文件')
    expect(existsSync(join(root, 'README.md'))).toBe(true)
  })

  it('refuses a target folder that does not exist', () => {
    const root = createProject()
    const files = new FileService()

    expect(() => files.move(root, 'README.md', 'nope/README.md')).toThrow('目标文件夹不存在')
    expect(existsSync(join(root, 'README.md'))).toBe(true)
  })

  it('rejects escaping the project root and moving directories', () => {
    const root = createProject()
    const files = new FileService()

    expect(() => files.move(root, 'README.md', '../escape.md')).toThrow()
    expect(() => files.move(root, 'README.md', '/tmp/escape.md')).toThrow('相对文件路径')
    expect(() => files.move(root, 'src', 'src2')).toThrow('不能对目录操作')
    expect(existsSync(join(root, 'README.md'))).toBe(true)
  })
  it('writes existing text files atomically and returns the updated preview', () => {
    const root = createProject()
    const files = new FileService()
    const preview = files.write(root, 'README.md', '# updated\n')
    expect(preview).toMatchObject({ path: 'README.md', content: '# updated\n', truncated: false, binary: false })
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('# updated\n')
    expect(readdirSync(root).filter((name) => name.includes('.nioma-write-'))).toEqual([])
  })

  it('rejects writing missing files, directories, oversized content and paths outside the root', () => {
    const root = createProject()
    const files = new FileService()
    expect(() => files.write(root, 'missing.md', 'x')).toThrow('文件不存在')
    expect(() => files.write(root, 'src', 'x')).toThrow('只能写入文件')
    expect(() => files.write(root, 'README.md', 'x'.repeat(2 * 1024 * 1024 + 1))).toThrow('文件内容过大')
    expect(() => files.write(root, '../outside.md', 'x')).toThrow()
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('# hello\n')
  })

  it('supports optimistic concurrency with sha256 on write', () => {
    const root = createProject()
    const files = new FileService()
    const before = files.stat(root, 'README.md')
    expect(before.sha256).toMatch(/^[0-9a-f]{64}$/)
    const updated = files.write(root, 'README.md', '# v2\n', { expectedSha256: before.sha256 })
    expect(updated.content).toBe('# v2\n')
    expect(() => files.write(root, 'README.md', '# stale\n', { expectedSha256: before.sha256 }))
      .toThrow('FILE_WRITE_CONFLICT')
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('# v2\n')
    expect(() => files.write(root, 'README.md', '# bad\n', { expectedSha256: 'not-a-hash' }))
      .toThrow('expectedSha256')
  })

})
