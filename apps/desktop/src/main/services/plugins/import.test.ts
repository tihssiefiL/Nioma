import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import {
  compareSemver,
  determineImportConflict,
  installPluginFiles,
  readPluginSource,
} from './import'

const roots: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nioma-plugin-import-'))
  roots.push(root)
  return root
}

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    id: 'com.example.demo',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'A demo plugin',
    ...overrides,
  })
}

function skillMd(name = 'alpha'): string {
  return `---\nname: ${name}\ndescription: Demo skill\n---\n\nSteps\n`
}

type ZipEntry = string | Uint8Array | [Uint8Array, { os?: number; attrs?: number }]

function writeZip(name: string, files: Record<string, ZipEntry>): string {
  const entries: Record<string, Uint8Array | [Uint8Array, { os?: number; attrs?: number }]> = {}
  for (const [rel, content] of Object.entries(files)) {
    entries[rel] = typeof content === 'string' ? strToU8(content) : content
  }
  const root = roots[0] ?? makeRoot()
  const path = join(root, name)
  writeFileSync(path, zipSync(entries))
  return path
}

function writeDir(name: string, files: Record<string, string | Uint8Array>): string {
  const root = roots[0] ?? makeRoot()
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

describe('zip import', () => {
  it('reads .nioma-plugin and .zip archives and reports source kind', () => {
    makeRoot()
    const main = writeZip('demo.nioma-plugin', {
      'plugin.json': manifestJson({
        contributes: { skills: ['skills/alpha'] },
      }),
      'skills/alpha/SKILL.md': skillMd(),
      'README.md': '# Demo',
    })
    const read = readPluginSource(main)
    expect(read.sourceKind).toBe('file')
    expect(read.sourcePath).toBe(main)
    expect(read.package.manifest.id).toBe('com.example.demo')
    expect(read.package.capabilities.skills).toEqual([
      { name: 'alpha', namespaced: 'com.example.demo/alpha', description: 'Demo skill' },
    ])
    expect(read.package.fileCount).toBe(3)

    const zip = writeZip('demo.zip', { 'plugin.json': manifestJson() })
    expect(readPluginSource(zip).sourceKind).toBe('file')
  })

  it('strips a single top-level wrapper directory', () => {
    makeRoot()
    const wrapped = writeZip('wrapped.nioma-plugin', {
      'my-plugin/plugin.json': manifestJson(),
      'my-plugin/README.md': '# wrapped',
      'my-plugin/skills/alpha/SKILL.md': skillMd(),
    })
    const { package: pkg } = readPluginSource(wrapped)
    expect([...pkg.files.keys()]).toEqual([
      'plugin.json',
      'README.md',
      'skills/alpha/SKILL.md',
    ])
    expect(pkg.fileCount).toBe(3)
  })

  it('skips system junk before wrapper detection and preserves unrelated entries', () => {
    makeRoot()
    const path = writeZip('with-junk.nioma-plugin', {
      'my-plugin/plugin.json': manifestJson(),
      'my-plugin/README.md': '# demo',
      'my-plugin/.DS_Store': 'junk',
      '__MACOSX/my-plugin/._plugin.json': 'junk',
      'my-plugin/screenshots/shot.png': new Uint8Array([1, 2, 3]),
    })
    const { package: pkg } = readPluginSource(path)
    expect([...pkg.files.keys()].sort()).toEqual([
      'README.md',
      'plugin.json',
      'screenshots/shot.png',
    ])
    expect(pkg.fileCount).toBe(3)
    expect(pkg.capabilities).toEqual({ skills: [], commands: [], mcpServers: [] })

    const rootZip = writeZip('root-with-junk.nioma-plugin', {
      'plugin.json': manifestJson(),
      '.DS_Store': 'junk',
      'notes/extra.txt': 'kept',
    })
    const rootPkg = readPluginSource(rootZip).package
    expect(rootPkg.files.has('notes/extra.txt')).toBe(true)
    expect(rootPkg.fileCount).toBe(2)
  })

  it('rejects archives without a root plugin.json', () => {
    makeRoot()
    const flat = writeZip('flat.nioma-plugin', { 'README.md': 'hi' })
    expect(() => readPluginSource(flat)).toThrow(/PLUGIN_ZIP_INVALID/)

    // 两个顶层条目不会剥离包装，根仍缺 plugin.json
    const ambiguous = writeZip('ambiguous.nioma-plugin', {
      'a/plugin.json': manifestJson(),
      'b.txt': 'x',
    })
    expect(() => readPluginSource(ambiguous)).toThrow(/PLUGIN_ZIP_INVALID/)

    const empty = join(roots[0] as string, 'empty.nioma-plugin')
    writeFileSync(empty, zipSync({}))
    expect(() => readPluginSource(empty)).toThrow(/PLUGIN_ZIP_INVALID/)
  })

  it('rejects zip-slip paths, absolute paths, backslashes and symlink entries', () => {
    makeRoot()
    const slip = writeZip('slip.nioma-plugin', {
      'plugin.json': manifestJson(),
      '../evil.txt': 'x',
    })
    expect(() => readPluginSource(slip)).toThrow(/PLUGIN_ZIP_UNSAFE/)

    const absolute = writeZip('abs.nioma-plugin', {
      'plugin.json': manifestJson(),
      '/etc/passwd': 'x',
    })
    expect(() => readPluginSource(absolute)).toThrow(/PLUGIN_ZIP_UNSAFE/)

    const backslash = writeZip('bs.nioma-plugin', {
      'plugin.json': manifestJson(),
      'a\\b.txt': 'x',
    })
    expect(() => readPluginSource(backslash)).toThrow(/PLUGIN_ZIP_UNSAFE/)

    const symlink = writeZip('symlink.nioma-plugin', {
      'plugin.json': manifestJson(),
      link: [strToU8('/etc/passwd'), { os: 3, attrs: (0o120777 << 16) >>> 0 }],
    })
    expect(() => readPluginSource(symlink)).toThrow(/PLUGIN_ZIP_UNSAFE/)
  })

  it('accepts regular-file attrs without treating them as symlinks', () => {
    makeRoot()
    const path = writeZip('attrs.nioma-plugin', {
      'plugin.json': [strToU8(manifestJson()), { os: 3, attrs: (0o100644 << 16) >>> 0 }],
      'notes.md': [strToU8('hello'), { os: 3, attrs: (0o100644 << 16) >>> 0 }],
    })
    const pkg = readPluginSource(path).package
    expect(pkg.files.has('notes.md')).toBe(true)
  })

  it('enforces entry count, per-file, total and container caps', () => {
    makeRoot()
    const many: Record<string, string> = { 'plugin.json': manifestJson() }
    for (let index = 0; index < 300; index += 1) many[`f${index}.txt`] = 'x'
    expect(() => readPluginSource(writeZip('many.nioma-plugin', many))).toThrow(
      /PLUGIN_ZIP_TOO_LARGE/,
    )

    const hugeFile = writeZip('huge-file.nioma-plugin', {
      'plugin.json': manifestJson(),
      'blob.bin': 'x'.repeat(2 * 1024 * 1024 + 1),
    })
    expect(() => readPluginSource(hugeFile)).toThrow(/PLUGIN_ZIP_TOO_LARGE/)

    const heavy: Record<string, string> = { 'plugin.json': manifestJson() }
    for (let index = 0; index < 6; index += 1) heavy[`h${index}.dat`] = 'x'.repeat(2 * 1024 * 1024)
    expect(() => readPluginSource(writeZip('heavy.nioma-plugin', heavy))).toThrow(
      /PLUGIN_ZIP_TOO_LARGE/,
    )

    const container = join(roots[0] as string, 'container.nioma-plugin')
    writeFileSync(container, randomBytes(5 * 1024 * 1024 + 1))
    expect(() => readPluginSource(container)).toThrow(/PLUGIN_ZIP_TOO_LARGE/)
  })

  it('rejects corrupt archives and unsupported / missing sources', () => {
    makeRoot()
    const corrupt = join(roots[0] as string, 'corrupt.nioma-plugin')
    writeFileSync(corrupt, randomBytes(1024))
    expect(() => readPluginSource(corrupt)).toThrow(/PLUGIN_ZIP_INVALID/)

    const txt = join(roots[0] as string, 'plugin.txt')
    writeFileSync(txt, 'hello')
    expect(() => readPluginSource(txt)).toThrow(/PLUGIN_IMPORT_READ/)

    expect(() => readPluginSource(join(roots[0] as string, 'missing.nioma-plugin'))).toThrow(
      /PLUGIN_IMPORT_READ/,
    )
    expect(() => readPluginSource('')).toThrow(/PLUGIN_IMPORT_READ/)
  })
})

describe('directory import', () => {
  it('reads real directories and skips build/system artifacts', () => {
    makeRoot()
    const dir = writeDir('plugin', {
      'plugin.json': manifestJson({ contributes: { skills: ['skills/alpha'] } }),
      'skills/alpha/SKILL.md': skillMd(),
      '.DS_Store': 'junk',
      'Thumbs.db': 'junk',
      '.git/config': 'junk',
      'node_modules/pkg/index.js': 'junk',
      'skills/alpha/__pycache__/x.pyc': 'junk',
      'skills/alpha/scripts/gen.py': 'print(1)',
    })
    const { package: pkg, sourceKind } = readPluginSource(dir)
    expect(sourceKind).toBe('directory')
    expect([...pkg.files.keys()].sort()).toEqual([
      'plugin.json',
      'skills/alpha/SKILL.md',
      'skills/alpha/scripts/gen.py',
    ])
    expect(pkg.fileCount).toBe(3)
  })

  it('rejects missing plugin.json and non-plugin files', () => {
    makeRoot()
    const empty = writeDir('empty', { 'README.md': 'hi' })
    expect(() => readPluginSource(empty)).toThrow(/PLUGIN_ZIP_INVALID/)

    const notDir = join(roots[0] as string, 'file.txt')
    writeFileSync(notDir, 'x')
    expect(() => readPluginSource(notDir)).toThrow(/PLUGIN_IMPORT_READ/)
  })

  it('enforces file count, per-file size, total size and depth caps', () => {
    makeRoot()
    const many: Record<string, string> = { 'plugin.json': manifestJson() }
    for (let index = 0; index < 300; index += 1) many[`f${index}.txt`] = 'x'
    expect(() => readPluginSource(writeDir('many', many))).toThrow(/PLUGIN_ZIP_TOO_LARGE/)

    expect(() =>
      readPluginSource(
        writeDir('big', {
          'plugin.json': manifestJson(),
          'blob.bin': new Uint8Array(2 * 1024 * 1024 + 1),
        }),
      ),
    ).toThrow(/PLUGIN_ZIP_TOO_LARGE/)

    const heavy: Record<string, string> = { 'plugin.json': manifestJson() }
    for (let index = 0; index < 6; index += 1) heavy[`h${index}.dat`] = 'x'.repeat(2 * 1024 * 1024)
    expect(() => readPluginSource(writeDir('heavy', heavy))).toThrow(/PLUGIN_ZIP_TOO_LARGE/)

    const deep: Record<string, string> = { 'plugin.json': manifestJson() }
    deep['d1/d2/d3/d4/d5/d6/d7/d8/d9/leaf.txt'] = 'x'
    expect(() => readPluginSource(writeDir('deep', deep))).toThrow(/PLUGIN_ZIP_TOO_LARGE/)
  })
})

describe('compareSemver', () => {
  it('orders release and prerelease versions', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0)
    expect(compareSemver('1.1.0', '1.0.0')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0', '2.0.0')).toBeLessThan(0)
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-beta.2', '1.0.0-beta.1')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0)
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha')).toBeGreaterThan(0)
  })
})

describe('determineImportConflict', () => {
  it('classifies none / upgrade / downgrade / same / builtin', () => {
    expect(determineImportConflict('1.0.0', {})).toEqual({ conflict: 'none' })
    expect(determineImportConflict('1.1.0', { activeVersion: '1.0.0' })).toEqual({
      conflict: 'upgrade',
      installedVersion: '1.0.0',
    })
    expect(determineImportConflict('1.0.0', { activeVersion: '1.1.0' })).toEqual({
      conflict: 'downgrade',
      installedVersion: '1.1.0',
    })
    expect(determineImportConflict('1.0.0', { activeVersion: '1.0.0' })).toEqual({
      conflict: 'same',
      installedVersion: '1.0.0',
    })
    expect(determineImportConflict('1.0.0', { builtinVersion: '1.0.0' })).toEqual({
      conflict: 'builtin',
      installedVersion: '1.0.0',
    })
    expect(determineImportConflict('1.0.0', { builtinVersion: '' })).toEqual({
      conflict: 'builtin',
    })
  })
})

describe('installPluginFiles', () => {
  it('writes files through staging and replaces the same version atomically', () => {
    const root = makeRoot()
    const pluginsDir = join(root, 'plugins')
    const files = new Map<string, Uint8Array>([
      ['plugin.json', strToU8(manifestJson())],
      ['skills/alpha/SKILL.md', strToU8(skillMd())],
      ['old.txt', strToU8('old')],
    ])
    const target = installPluginFiles(pluginsDir, 'com.example.demo', '1.0.0', files)
    expect(target).toBe(join(pluginsDir, 'installed', 'com.example.demo', '1.0.0'))
    expect(readFileSync(join(target, 'old.txt'), 'utf8')).toBe('old')
    expect(readdirSync(join(pluginsDir, 'staging'))).toEqual([])

    const replacement = new Map<string, Uint8Array>([
      ['plugin.json', strToU8(manifestJson({ description: 'updated' }))],
      ['new.txt', strToU8('new')],
    ])
    installPluginFiles(pluginsDir, 'com.example.demo', '1.0.0', replacement)
    expect(existsSync(join(target, 'old.txt'))).toBe(false)
    expect(readFileSync(join(target, 'new.txt'), 'utf8')).toBe('new')
    expect(readFileSync(join(target, 'plugin.json'), 'utf8')).toContain('updated')
    expect(readdirSync(join(pluginsDir, 'staging'))).toEqual([])

    // 其它版本目录不受影响
    installPluginFiles(pluginsDir, 'com.example.demo', '1.1.0', replacement)
    expect(existsSync(join(target, 'new.txt'))).toBe(true)
    expect(existsSync(join(pluginsDir, 'installed', 'com.example.demo', '1.1.0', 'new.txt'))).toBe(
      true,
    )
  })

  it('rejects unsafe paths and invalid ids without leaving partial installs', () => {
    const root = makeRoot()
    const pluginsDir = join(root, 'plugins')
    expect(() =>
      installPluginFiles(
        pluginsDir,
        'com.example.demo',
        '1.0.0',
        new Map([['../evil.txt', strToU8('x')]]),
      ),
    ).toThrow(/PLUGIN_PATH_INVALID/)
    expect(existsSync(join(pluginsDir, 'installed', 'com.example.demo', '1.0.0'))).toBe(false)
    expect(readdirSync(join(pluginsDir, 'staging'))).toEqual([])

    expect(() =>
      installPluginFiles(pluginsDir, '../evil', '1.0.0', new Map([['plugin.json', strToU8('{}')]])),
    ).toThrow(/PLUGIN_PATH_INVALID/)
    expect(() =>
      installPluginFiles(
        pluginsDir,
        'com.example.demo',
        '../1.0.0',
        new Map([['plugin.json', strToU8('{}')]]),
      ),
    ).toThrow(/PLUGIN_PATH_INVALID/)
  })
})
