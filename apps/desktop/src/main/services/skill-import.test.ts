import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SkillStore } from './skill-store'
import {
  installSkillImport,
  parseSkillImport,
  SKILL_FILE_MAX_BYTES,
  validateSkillName,
} from './skill-import'

let tempDir: string | null = null

function setup(): { root: string; store: SkillStore; incoming: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-skillimport-'))
  const root = join(tempDir, 'skills')
  const incoming = join(tempDir, 'incoming')
  mkdirSync(root, { recursive: true })
  mkdirSync(incoming, { recursive: true })
  const store = new SkillStore({
    skillsDir: root,
    usagePath: join(tempDir, 'usage.jsonl'),
    indexPath: join(tempDir, 'index.json'),
  })
  return { root, store, incoming }
}

function writeIncoming(incoming: string, filename: string, content: string): string {
  const path = join(incoming, filename)
  writeFileSync(path, content)
  return path
}

function skillFile(name: string, description = 'd', body = '# Steps\ndo it'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('validateSkillName', () => {
  it('accepts filesystem-safe slugs', () => {
    expect(validateSkillName('pdf')).toBeNull()
    expect(validateSkillName('my-skill_2')).toBeNull()
    expect(validateSkillName('a'.repeat(64))).toBeNull()
  })

  it('rejects path tricks, spaces, leading punctuation and overlong names', () => {
    expect(validateSkillName('../evil')).toBe('SKILL_NAME_INVALID')
    expect(validateSkillName('a/b')).toBe('SKILL_NAME_INVALID')
    expect(validateSkillName('bad name')).toBe('SKILL_NAME_INVALID')
    expect(validateSkillName('-lead')).toBe('SKILL_NAME_INVALID')
    expect(validateSkillName('')).toBe('SKILL_NAME_INVALID')
    expect(validateSkillName('a'.repeat(65))).toBe('SKILL_NAME_INVALID')
    expect(validateSkillName('中文')).toBe('SKILL_NAME_INVALID')
  })
})

describe('parseSkillImport', () => {
  it('returns a preview without writing anything', () => {
    const { store, incoming, root } = setup()
    const path = writeIncoming(incoming, 'demo.md', skillFile('demo', 'A demo'))

    const preview = parseSkillImport(path, store)
    expect(preview).toMatchObject({
      name: 'demo',
      description: 'A demo',
      sourcePath: path,
      conflict: 'none',
    })
    expect(preview.body).toContain('# Steps')
    expect(store.list()).toEqual([])
    expect(readFileSync(path, 'utf8')).toContain('name: demo')
    expect(root).toBeTruthy()
  })

  it('rejects files without frontmatter or description', () => {
    const { store, incoming } = setup()
    const noFm = writeIncoming(incoming, 'a.md', '# just markdown')
    expect(() => parseSkillImport(noFm, store)).toThrow(/SKILL_IMPORT_PARSE/)

    const noDesc = writeIncoming(incoming, 'b.md', '---\nname: demo\n---\nbody')
    expect(() => parseSkillImport(noDesc, store)).toThrow(/SKILL_IMPORT_PARSE/)
  })

  it('rejects invalid names and non-md files', () => {
    const { store, incoming } = setup()
    const badName = writeIncoming(incoming, 'bad.md', skillFile('bad name'))
    expect(() => parseSkillImport(badName, store)).toThrow(/SKILL_NAME_INVALID/)

    const notMd = writeIncoming(incoming, 'skill.txt', skillFile('demo'))
    expect(() => parseSkillImport(notMd, store)).toThrow(/SKILL_IMPORT_PARSE/)
  })

  it('rejects oversized files', () => {
    const { store, incoming } = setup()
    const big = writeIncoming(
      incoming,
      'big.md',
      skillFile('demo', 'd', 'x'.repeat(SKILL_FILE_MAX_BYTES)),
    )
    expect(() => parseSkillImport(big, store)).toThrow(/SKILL_TOO_LARGE/)
  })

  it('flags user and builtin name conflicts', () => {
    const { store, incoming } = setup()
    store.installUserSkill('taken', skillFile('taken'))
    const userConflict = writeIncoming(incoming, 'u.md', skillFile('taken'))
    expect(parseSkillImport(userConflict, store).conflict).toBe('user')

    const builtinDir = join(tempDir as string, 'builtin')
    mkdirSync(join(builtinDir, 'reserved'), { recursive: true })
    writeFileSync(join(builtinDir, 'reserved', 'SKILL.md'), skillFile('reserved'))
    const withBuiltin = new SkillStore({
      skillsDir: join(tempDir as string, 'skills'),
      usagePath: join(tempDir as string, 'usage.jsonl'),
      indexPath: join(tempDir as string, 'index.json'),
      builtinDir,
    })
    const builtinConflict = writeIncoming(incoming, 'b.md', skillFile('reserved'))
    expect(parseSkillImport(builtinConflict, withBuiltin).conflict).toBe('builtin')
  })
})

describe('installSkillImport', () => {
  it('installs fresh with global default true and returns SkillInfo', () => {
    const { store, incoming, root } = setup()
    const path = writeIncoming(incoming, 'demo.md', skillFile('demo', 'A demo'))

    const info = installSkillImport({ path }, store)
    expect(info.name).toBe('demo')
    expect(info.source).toBe('user')
    expect(info.global).toBe(true)
    expect(readFileSync(join(root, 'demo', 'SKILL.md'), 'utf8')).toContain('# Steps')
  })

  it('honors global=false and category/tags', () => {
    const { store, incoming } = setup()
    const path = writeIncoming(incoming, 'demo.md', skillFile('demo'))
    const info = installSkillImport(
      { path, global: false, category: '文档', tags: ['pdf'] },
      store,
    )
    expect(info.global).toBe(false)
    expect(info.category).toBe('文档')
    expect(info.tags).toEqual(['pdf'])
  })

  it('requires an explicit policy on user conflict; rename keeps the original', () => {
    const { store, incoming, root } = setup()
    store.installUserSkill('demo', skillFile('demo', 'original'))
    const path = writeIncoming(incoming, 'demo.md', skillFile('demo', 'incoming'))

    expect(() => installSkillImport({ path }, store)).toThrow(/SKILL_NAME_CONFLICT/)

    const renamed = installSkillImport({ path, conflict: 'rename', newName: 'demo-2' }, store)
    expect(renamed.name).toBe('demo-2')
    expect(readFileSync(join(root, 'demo', 'SKILL.md'), 'utf8')).toContain('original')
    const renamedContent = readFileSync(join(root, 'demo-2', 'SKILL.md'), 'utf8')
    expect(renamedContent).toContain('name: demo-2')
    expect(renamedContent).toContain('# Steps')

    const overwritten = installSkillImport({ path, conflict: 'overwrite' }, store)
    expect(overwritten.description).toBe('incoming')
    expect(store.list().filter((s) => s.name === 'demo')).toHaveLength(1)
  })

  it('builtin names can only be taken by renaming', () => {
    const { store, incoming } = setup()
    const builtinDir = join(tempDir as string, 'builtin')
    mkdirSync(join(builtinDir, 'reserved'), { recursive: true })
    writeFileSync(join(builtinDir, 'reserved', 'SKILL.md'), skillFile('reserved'))
    const withBuiltin = new SkillStore({
      skillsDir: join(tempDir as string, 'skills'),
      usagePath: join(tempDir as string, 'usage.jsonl'),
      indexPath: join(tempDir as string, 'index.json'),
      builtinDir,
    })
    const path = writeIncoming(incoming, 'r.md', skillFile('reserved'))

    expect(() => installSkillImport({ path }, withBuiltin)).toThrow(/SKILL_BUILTIN_RESERVED/)
    expect(() =>
      installSkillImport({ path, conflict: 'overwrite' }, withBuiltin),
    ).toThrow(/SKILL_BUILTIN_RESERVED/)

    const info = installSkillImport(
      { path, conflict: 'rename', newName: 'my-reserved' },
      withBuiltin,
    )
    expect(info.name).toBe('my-reserved')
  })

  it('re-checks the rename target against existing names', () => {
    const { store, incoming } = setup()
    store.installUserSkill('other', skillFile('other'))
    const path = writeIncoming(incoming, 'demo.md', skillFile('demo'))

    expect(() =>
      installSkillImport({ path, conflict: 'rename', newName: 'other' }, store),
    ).toThrow(/SKILL_NAME_CONFLICT/)
    expect(() =>
      installSkillImport({ path, conflict: 'rename', newName: 'bad name' }, store),
    ).toThrow(/SKILL_NAME_INVALID/)
  })

  it('re-reads and re-validates at install time (no trusted renderer body)', () => {
    const { store, incoming } = setup()
    const path = writeIncoming(incoming, 'demo.md', skillFile('demo'))
    parseSkillImport(path, store)
    // 预览之后文件被换成了非法内容：安装必须拒绝。
    writeFileSync(path, '# not a skill anymore')
    expect(() => installSkillImport({ path }, store)).toThrow(/SKILL_IMPORT_PARSE/)
    expect(store.list()).toEqual([])
  })
})
/* ------------------------------------------------------------------ */
/* P2: zip 导入                                                        */
/* ------------------------------------------------------------------ */

import { zipSync, strToU8 } from 'fflate'
import { randomBytes } from 'node:crypto'
import {
  SKILL_ZIP_MAX_ENTRIES,
  readZipImport,
} from './skill-import'

function writeZip(
  incoming: string,
  filename: string,
  files: Record<string, string | Uint8Array>,
): string {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(files)) {
    entries[name] = typeof content === 'string' ? strToU8(content) : content
  }
  const path = join(incoming, filename)
  writeFileSync(path, zipSync(entries))
  return path
}

describe('zip import', () => {
  it('previews SKILL.md plus resource listing without writing', () => {
    const { store, incoming } = setup()
    const path = writeZip(incoming, 'demo.zip', {
      'SKILL.md': skillFile('demo', 'A demo'),
      'refs/guide.md': '# guide',
      'data.csv': 'a,b',
    })

    const preview = parseSkillImport(path, store)
    expect(preview.name).toBe('demo')
    expect(preview.conflict).toBe('none')
    expect(preview.resources).toEqual([
      { path: 'data.csv', size: 3 },
      { path: 'refs/guide.md', size: 7 },
    ])
    expect(store.list()).toEqual([])
  })

  it('strips a single top-level wrapper directory', () => {
    const { store, incoming } = setup()
    const path = writeZip(incoming, 'wrapped.zip', {
      'demo/SKILL.md': skillFile('demo'),
      'demo/refs/a.md': 'a',
    })
    const preview = parseSkillImport(path, store)
    expect(preview.name).toBe('demo')
    expect(preview.resources).toEqual([{ path: 'refs/a.md', size: 1 }])
  })

  it('installs the whole directory atomically and exposes resources', () => {
    const { store, incoming, root } = setup()
    const path = writeZip(incoming, 'demo.zip', {
      'SKILL.md': skillFile('demo'),
      'refs/guide.md': '# guide',
    })

    const info = installSkillImport({ path }, store)
    expect(info.name).toBe('demo')
    expect(info.resources).toEqual(['refs/guide.md'])
    expect(readFileSync(join(root, 'demo', 'refs', 'guide.md'), 'utf8')).toBe('# guide')
    expect(store.loadResource('demo', 'refs/guide.md')).toBe('# guide')
  })

  it('rejects zip-slip and absolute paths', () => {
    const { store, incoming } = setup()
    const slip = writeZip(incoming, 'slip.zip', {
      'SKILL.md': skillFile('demo'),
      '../evil.md': 'x',
    })
    expect(() => parseSkillImport(slip, store)).toThrow(/SKILL_ZIP_UNSAFE/)

    const absolute = writeZip(incoming, 'abs.zip', {
      'SKILL.md': skillFile('demo'),
      '/etc/passwd': 'x',
    })
    expect(() => parseSkillImport(absolute, store)).toThrow(/SKILL_ZIP_UNSAFE/)
  })

  it('drops build artifacts before they reach preview or disk', () => {
    const { store, incoming, root } = setup()
    const path = writeZip(incoming, 'demo.zip', {
      'SKILL.md': skillFile('demo'),
      'scripts/generate.py': 'print(1)',
      'scripts/__pycache__/generate.cpython-312.pyc': 'x',
      'scripts/stale.pyc': 'x',
      '.DS_Store': 'x',
    })

    // 预览清单就是安装后的清单：不能預览里没有、磁盘上却有。
    const preview = parseSkillImport(path, store)
    expect(preview.resources).toEqual([{ path: 'scripts/generate.py', size: 8 }])

    installSkillImport({ path }, store)
    expect(existsSync(join(root, 'demo', 'scripts', 'generate.py'))).toBe(true)
    expect(existsSync(join(root, 'demo', 'scripts', '__pycache__'))).toBe(false)
    expect(existsSync(join(root, 'demo', 'scripts', 'stale.pyc'))).toBe(false)
    expect(existsSync(join(root, 'demo', '.DS_Store'))).toBe(false)
  })

  it('requires exactly one root SKILL.md', () => {
    const { store, incoming } = setup()
    const noSkill = writeZip(incoming, 'empty.zip', { 'readme.txt': 'hi' })
    expect(() => parseSkillImport(noSkill, store)).toThrow(/SKILL_ZIP_INVALID/)

    const nestedOnly = writeZip(incoming, 'nested.zip', { 'sub/SKILL.md': skillFile('demo') })
    // 单顶层目录剥离后 sub/SKILL.md 成为根 → 合法。
    expect(parseSkillImport(nestedOnly, store).name).toBe('demo')
  })

  it('enforces per-file, total and entry-count caps before decompression', () => {
    const { store, incoming } = setup()
    const bigFile = writeZip(incoming, 'big.zip', {
      'SKILL.md': skillFile('demo'),
      'blob.txt': 'x'.repeat(SKILL_FILE_MAX_BYTES + 1),
    })
    expect(() => parseSkillImport(bigFile, store)).toThrow(/SKILL_ZIP_TOO_LARGE/)

    const manyEntries: Record<string, string> = { 'SKILL.md': skillFile('demo') }
    for (let i = 0; i < SKILL_ZIP_MAX_ENTRIES; i += 1) manyEntries[`f${i}.txt`] = 'x'
    const many = writeZip(incoming, 'many.zip', manyEntries)
    expect(() => parseSkillImport(many, store)).toThrow(/SKILL_ZIP_TOO_LARGE/)

    const heavy: Record<string, string> = { 'SKILL.md': skillFile('demo') }
    for (let i = 0; i < 11; i += 1) heavy[`h${i}.txt`] = 'x'.repeat(SKILL_FILE_MAX_BYTES)
    const total = writeZip(incoming, 'total.zip', heavy)
    expect(() => parseSkillImport(total, store)).toThrow(/SKILL_ZIP_TOO_LARGE/)
  })

  it('rejects oversized containers and corrupted archives', () => {
    const { store, incoming } = setup()
    const container = join(incoming, 'huge.zip')
    writeFileSync(container, randomBytes(6 * 1024 * 1024))
    expect(() => parseSkillImport(container, store)).toThrow(/SKILL_ZIP_TOO_LARGE/)

    const corrupt = join(incoming, 'corrupt.zip')
    writeFileSync(corrupt, randomBytes(1024))
    expect(() => parseSkillImport(corrupt, store)).toThrow(/SKILL_ZIP_INVALID/)
  })

  it('rename keeps resources and rewrites frontmatter; overwrite replaces the dir', () => {
    const { store, incoming, root } = setup()
    store.installUserSkill('demo', skillFile('demo', 'original'), {}, [
      { path: 'old.md', data: strToU8('old') },
    ])
    const path = writeZip(incoming, 'demo.zip', {
      'SKILL.md': skillFile('demo', 'incoming'),
      'new.md': 'new',
    })

    const renamed = installSkillImport({ path, conflict: 'rename', newName: 'demo-2' }, store)
    expect(renamed.name).toBe('demo-2')
    expect(readFileSync(join(root, 'demo-2', 'SKILL.md'), 'utf8')).toContain('name: demo-2')
    expect(readFileSync(join(root, 'demo-2', 'new.md'), 'utf8')).toBe('new')
    expect(readFileSync(join(root, 'demo', 'old.md'), 'utf8')).toBe('old')

    installSkillImport({ path, conflict: 'overwrite' }, store)
    expect(readFileSync(join(root, 'demo', 'new.md'), 'utf8')).toBe('new')
    expect(() => readFileSync(join(root, 'demo', 'old.md'), 'utf8')).toThrow()
  })

  it('single md install keeps existing resources of a multi-file skill', () => {
    const { store, incoming, root } = setup()
    store.installUserSkill('demo', skillFile('demo'), {}, [
      { path: 'keep.md', data: strToU8('keep') },
    ])
    const md = writeIncoming(incoming, 'demo.md', skillFile('demo', 'updated'))
    installSkillImport({ path: md, conflict: 'overwrite' }, store)
    expect(readFileSync(join(root, 'demo', 'keep.md'), 'utf8')).toBe('keep')
    expect(store.load('demo')?.description).toBe('updated')
  })

  it('re-validates the zip at install time', () => {
    const { store, incoming } = setup()
    const path = writeZip(incoming, 'demo.zip', { 'SKILL.md': skillFile('demo') })
    parseSkillImport(path, store)
    writeFileSync(path, randomBytes(512))
    expect(() => installSkillImport({ path }, store)).toThrow(/SKILL_ZIP_INVALID/)
    expect(store.list()).toEqual([])
  })

  it('readZipImport returns raw resource bytes', () => {
    const { incoming } = setup()
    const path = writeZip(incoming, 'raw.zip', {
      'SKILL.md': skillFile('demo'),
      'note.txt': '你好',
    })
    const zip = readZipImport(path)
    expect(Buffer.from(zip.resources[0]?.data as Uint8Array).toString('utf8')).toBe('你好')
  })
})
