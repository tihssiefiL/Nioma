import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SkillMeta } from '@nioma/protocol'
import { canCreateSymlink } from '../../testing/symlink'
import {
  parseSkillMarkdown,
  SKILL_STALE_MS,
  SkillStore,
  summarizeSkills,
  usageKey,
} from './skill-store'

let tempDir: string | null = null

function makeRoot(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-skill-'))
  return tempDir
}

function writeSkill(root: string, name: string, description: string, body: string): void {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
  )
}

function makeStore(root: string, extra: ConstructorParameters<typeof SkillStore>[0] = {}): SkillStore {
  return new SkillStore({
    skillsDir: root,
    usagePath: join(root, 'usage.jsonl'),
    indexPath: join(root, 'index.json'),
    ...extra,
  })
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('parseSkillMarkdown', () => {
  it('extracts name, description and body', () => {
    const parsed = parseSkillMarkdown(
      '---\nname: demo\ndescription: A demo skill\n---\n\n# Steps\n1. do it\n',
      '/skills/demo/SKILL.md',
    )
    expect(parsed?.meta).toEqual({
      name: 'demo',
      description: 'A demo skill',
      location: '/skills/demo/SKILL.md',
    })
    expect(parsed?.body).toBe('# Steps\n1. do it\n')
  })

  it('strips quotes around values and tolerates CRLF', () => {
    const parsed = parseSkillMarkdown(
      '---\r\nname: "quoted"\r\ndescription: \'desc\'\r\n---\r\nbody\r\n',
      '/x/SKILL.md',
    )
    expect(parsed?.meta.name).toBe('quoted')
    expect(parsed?.meta.description).toBe('desc')
  })

  it('parses category and comma-separated tags', () => {
    const parsed = parseSkillMarkdown(
      '---\nname: demo\ndescription: d\ncategory: 文档处理\ntags: pdf, ocr\n---\nbody\n',
      '/x/SKILL.md',
    )
    expect(parsed?.meta.category).toBe('文档处理')
    expect(parsed?.meta.tags).toEqual(['pdf', 'ocr'])
  })

  it('returns null without frontmatter or name', () => {
    expect(parseSkillMarkdown('# no frontmatter', '/x')).toBeNull()
    expect(parseSkillMarkdown('---\ndescription: x\n---\nbody', '/x')).toBeNull()
  })
})

describe('SkillStore library', () => {
  it('discovers user skills sorted by name with source tag', () => {
    const root = makeRoot()
    writeSkill(root, 'zeta', 'last', 'z body')
    writeSkill(root, 'alpha', 'first', 'a body')

    const store = makeStore(root)
    const list = store.list()
    expect(list.map((s) => s.name)).toEqual(['alpha', 'zeta'])
    expect(list.every((s) => s.source === 'user')).toBe(true)
  })

  it('loads a skill body on demand and returns null for unknown', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', '# Hello\nworld')

    const store = makeStore(root)
    expect(store.load('demo')?.body).toBe('# Hello\nworld\n')
    expect(store.load('missing')).toBeNull()
  })

  it('returns empty catalog when the skills dir is missing', () => {
    const root = makeRoot()
    const store = makeStore(join(root, 'does-not-exist'))
    expect(store.list()).toEqual([])
    expect(store.usageStats().size).toBe(0)
  })

  it('scans builtin dir read-only; builtin defaults to off and is toggleable', () => {
    const root = makeRoot()
    const builtinDir = join(root, 'builtin')
    writeSkill(builtinDir, 'built-in', 'b', 'builtin body')
    writeSkill(root, 'user-skill', 'u', 'user body')

    const store = makeStore(root, { builtinDir })
    const list = store.list()
    expect(list.find((s) => s.name === 'built-in')?.source).toBe('builtin')
    // 内置默认不全局启用，但可开关；实体仍只读（不可删/改分类）。
    expect(store.listInfo().find((s) => s.name === 'built-in')?.global).toBe(false)
    expect(() => store.remove('built-in')).toThrow(/SKILL_BUILTIN_RESERVED/)
    store.setGlobal('built-in', true)
    expect(store.listInfo().find((s) => s.name === 'built-in')?.global).toBe(true)
    store.setGlobal('built-in', false)
    expect(store.listInfo().find((s) => s.name === 'built-in')?.global).toBe(false)
  })

  it('withProjects scans legacy project dirs and tags project-legacy', () => {
    const root = makeRoot()
    writeSkill(root, 'global-only', 'g', 'global body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'proj-only', 'p', 'project body')

    const store = makeStore(root).withProjects([projectRoot])
    const list = store.list()
    expect(list.map((s) => s.name)).toEqual(['global-only', 'proj-only'])
    expect(list.find((s) => s.name === 'proj-only')?.source).toBe('project-legacy')
    expect(store.load('proj-only')?.body).toBe('project body\n')
  })
})

describe('SkillStore index', () => {
  it('backfills discovered user skills as global-enabled (legacy behavior)', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const store = makeStore(root)

    const info = store.listInfo()
    expect(info[0]?.global).toBe(true)
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      entries: Array<{ name: string; global: boolean }>
    }
    expect(index.entries[0]?.name).toBe('demo')
    expect(index.entries[0]?.global).toBe(true)
  })

  it('ensureIndex is idempotent and prunes vanished skills', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const store = makeStore(root)
    store.ensureIndex()
    const first = readFileSync(join(root, 'index.json'), 'utf8')
    store.ensureIndex()
    expect(readFileSync(join(root, 'index.json'), 'utf8')).toBe(first)

    rmSync(join(root, 'demo'), { recursive: true, force: true })
    store.ensureIndex()
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      entries: unknown[]
    }
    expect(index.entries).toHaveLength(0)
  })

  it('setGlobal toggles activation; unknown skill throws', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const store = makeStore(root)
    store.listInfo() // 触发补索引

    store.setGlobal('demo', false)
    expect(store.listInfo()[0]?.global).toBe(false)
    store.setGlobal('demo', true)
    expect(store.listInfo()[0]?.global).toBe(true)
    expect(() => store.setGlobal('missing', true)).toThrow(/SKILL_NOT_FOUND/)
  })

  it('remove deletes dir + index entry; legacy skills are not library-managed', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'legacy', 'l', 'body')
    const store = makeStore(root).withProjects([projectRoot])
    store.listInfo()

    store.remove('demo')
    expect(existsSync(join(root, 'demo'))).toBe(false)
    expect(store.list().map((s) => s.name)).toEqual(['legacy'])
    expect(() => store.remove('legacy')).toThrow(/SKILL_NOT_FOUND/)
  })

  it('installUserSkill writes atomically and keeps installedAt on overwrite', () => {
    const root = makeRoot()
    const store = makeStore(root)
    const first = store.installUserSkill('demo', '---\nname: demo\ndescription: d\n---\nbody\n', {
      global: false,
      category: '文档',
    })
    expect(first.global).toBe(false)
    expect(first.category).toBe('文档')
    expect(existsSync(join(root, 'demo', 'SKILL.md'))).toBe(true)
    const readInstalledAt = (): number =>
      (JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
        entries: Array<{ installedAt: number }>
      }).entries[0]?.installedAt ?? 0
    const firstInstalledAt = readInstalledAt()

    const second = store.installUserSkill('demo', '---\nname: demo\ndescription: d2\n---\nnew\n')
    expect(second.description).toBe('d2')
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      entries: Array<{ name: string; installedAt: number }>
    }
    expect(index.entries).toHaveLength(1)
    expect(index.entries[0]?.installedAt).toBe(firstInstalledAt)
  })
})

describe('catalogForSession', () => {
  it('unions global-enabled, project refs and pins; pins first and marked', () => {
    const root = makeRoot()
    writeSkill(root, 'global-on', 'g', 'body')
    writeSkill(root, 'global-off', 'g', 'body')
    writeSkill(root, 'proj-ref', 'p', 'body')
    writeSkill(root, 'pinned', 's', 'body')
    writeSkill(root, 'hidden', 'h', 'body')
    const store = makeStore(root)
    store.listInfo()
    store.setGlobal('global-off', false)
    store.setGlobal('hidden', false)

    const catalog = store.catalogForSession({
      skillRefs: ['proj-ref'],
      skillPins: ['pinned'],
    })
    expect(catalog.map((s) => s.name)).toEqual(['pinned', 'global-on', 'proj-ref'])
    expect(catalog[0]?.pinned).toBe(true)
    expect(catalog.slice(1).every((s) => !s.pinned)).toBe(true)
  })

  it('pinning a non-activated skill temp-activates it for the session', () => {
    const root = makeRoot()
    writeSkill(root, 'solo', 's', 'body')
    const store = makeStore(root)
    store.listInfo()
    store.setGlobal('solo', false)

    expect(store.catalogForSession({})).toEqual([])
    const catalog = store.catalogForSession({ skillPins: ['solo'] })
    expect(catalog.map((s) => s.name)).toEqual(['solo'])
    expect(catalog[0]?.pinned).toBe(true)
  })

  it('skips dangling refs and pins silently', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const store = makeStore(root)
    const catalog = store.catalogForSession({
      skillRefs: ['gone'],
      skillPins: ['also-gone', 'demo'],
    })
    expect(catalog.map((s) => s.name)).toEqual(['demo'])
  })

  it('legacy project skills stay auto-visible during transition', () => {
    const root = makeRoot()
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'legacy', 'l', 'body')
    const store = makeStore(root)

    const catalog = store.catalogForSession({ projectRoot })
    expect(catalog.map((s) => s.name)).toEqual(['legacy'])
    expect(catalog[0]?.source).toBe('project-legacy')
  })

  it('user skill wins over same-name legacy skill', () => {
    const root = makeRoot()
    writeSkill(root, 'shared', 'user desc', 'user body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'shared', 'legacy desc', 'legacy body')
    const store = makeStore(root)

    const catalog = store.catalogForSession({ projectRoot })
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.source).toBe('user')
    expect(catalog[0]?.description).toBe('user desc')
  })

  it('builtin follows the same activation union: off by default, on via global/ref/pin', () => {
    const root = makeRoot()
    const builtinDir = join(root, 'builtin')
    writeSkill(builtinDir, 'built-in', 'b', 'body')
    const store = makeStore(root, { builtinDir })

    // 默认不进会话目录。
    expect(store.catalogForSession({})).toEqual([])
    // 对话指定临时激活。
    expect(store.catalogForSession({ skillPins: ['built-in'] }).map((s) => s.name)).toEqual([
      'built-in',
    ])
    // 项目引用激活。
    expect(store.catalogForSession({ skillRefs: ['built-in'] }).map((s) => s.name)).toEqual([
      'built-in',
    ])
    // 全局开关激活，且选择持久化（重建 store 后仍在）。
    store.setGlobal('built-in', true)
    expect(makeStore(root, { builtinDir }).catalogForSession({}).map((s) => s.name)).toEqual([
      'built-in',
    ])
  })
})

describe('usage stats (source + name)', () => {
  it('records and aggregates by composite key', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const store = makeStore(root)

    store.recordUsage('user', 'demo')
    store.recordUsage('user', 'demo')
    store.recordUsage('builtin', 'demo')

    const stats = store.usageStats()
    expect(stats.get(usageKey('user', 'demo'))?.count).toBe(2)
    expect(stats.get(usageKey('builtin', 'demo'))?.count).toBe(1)
    expect(stats.get(usageKey('user', 'demo'))?.lastUsed).toBeGreaterThan(0)
  })

  it('backfills legacy name-only events from the library', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const usagePath = join(root, 'usage.jsonl')
    writeFileSync(
      usagePath,
      `${JSON.stringify({ name: 'demo', at: 1000 })}\n${JSON.stringify({ name: 'ghost', at: 2000 })}\n`,
    )
    const store = makeStore(root)

    const stats = store.usageStats()
    expect(stats.get(usageKey('user', 'demo'))?.count).toBe(1)
    // 库里查不到的旧名字归 user。
    expect(stats.get(usageKey('user', 'ghost'))?.count).toBe(1)
  })

  it('listInfo merges usage and staleness by composite key', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    writeSkill(root, 'fresh', 'f', 'body')
    const store = makeStore(root)
    store.recordUsage('user', 'demo')

    const info = store.listInfo()
    expect(info.map((s) => s.name)).toEqual(['demo', 'fresh'])
    expect(info[0]?.usage?.count).toBe(1)
    expect(info[0]?.stale).toBe(false)
    expect(info[1]?.usage).toBeNull()
    expect(info[1]?.stale).toBe(false)
  })
})

describe('summarizeSkills', () => {
  const meta: SkillMeta = {
    name: 'demo',
    description: 'd',
    location: '/x/SKILL.md',
    source: 'user',
  }
  const now = 1_800_000_000_000
  const isGlobal = (): boolean => true

  it('never-used skills are not stale', () => {
    const [info] = summarizeSkills([meta], new Map(), isGlobal, now)
    expect(info?.usage).toBeNull()
    expect(info?.stale).toBe(false)
    expect(info?.global).toBe(true)
  })

  it('recently used skills are not stale', () => {
    const stats = new Map([[usageKey('user', 'demo'), { count: 3, lastUsed: now - 1000 }]])
    const [info] = summarizeSkills([meta], stats, isGlobal, now)
    expect(info?.usage).toEqual({ count: 3, lastUsed: now - 1000 })
    expect(info?.stale).toBe(false)
  })

  it('marks stale only after the 30-day threshold', () => {
    const atBoundary = new Map([
      [usageKey('user', 'demo'), { count: 1, lastUsed: now - SKILL_STALE_MS }],
    ])
    expect(summarizeSkills([meta], atBoundary, isGlobal, now)[0]?.stale).toBe(false)

    const beyond = new Map([
      [usageKey('user', 'demo'), { count: 1, lastUsed: now - SKILL_STALE_MS - 1 }],
    ])
    expect(summarizeSkills([meta], beyond, isGlobal, now)[0]?.stale).toBe(true)
  })
})
/* ------------------------------------------------------------------ */
/* P2: 资源读取边界与分类编辑                                          */
/* ------------------------------------------------------------------ */

import { symlinkSync } from 'node:fs'
import { validateResourcePath } from './skill-store'

describe('validateResourcePath', () => {
  it('accepts safe relative paths and rejects traversal', () => {
    expect(validateResourcePath('refs/a.md')).toBe(true)
    expect(validateResourcePath('a.txt')).toBe(true)
    expect(validateResourcePath('../evil')).toBe(false)
    expect(validateResourcePath('a/../../b')).toBe(false)
    expect(validateResourcePath('/etc/passwd')).toBe(false)
    expect(validateResourcePath('C:\\x')).toBe(false)
    expect(validateResourcePath('a\\b')).toBe(false)
    expect(validateResourcePath('')).toBe(false)
    expect(validateResourcePath('./a')).toBe(false)
  })
})

describe('skill resources', () => {
  it('scan lists accompanying files but not the root SKILL.md', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    mkdirSync(join(root, 'demo', 'refs'), { recursive: true })
    writeFileSync(join(root, 'demo', 'refs', 'a.md'), 'a')
    writeFileSync(join(root, 'demo', 'data.csv'), 'x,y')

    const meta = makeStore(root).list()[0]
    expect(meta?.resources).toEqual(['data.csv', 'refs/a.md'])
  })

  it('scan skips build junk so the list only shows real skill content', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    mkdirSync(join(root, 'demo', 'scripts', '__pycache__'), { recursive: true })
    writeFileSync(join(root, 'demo', 'scripts', 'run.py'), 'print(1)')
    writeFileSync(join(root, 'demo', 'scripts', '__pycache__', 'run.cpython-312.pyc'), 'x')
    writeFileSync(join(root, 'demo', 'scripts', 'stray.pyc'), 'x')
    writeFileSync(join(root, 'demo', '.DS_Store'), 'x')

    // 真实技能（例如带 python 脚本的那种）不会把 __pycache__ / .pyc / .DS_Store
    // 当成资源列出来——它们既不该给用户点，也不该进给模型的资源提示。
    expect(makeStore(root).list()[0]?.resources).toEqual(['scripts/run.py'])
  })

  it('detail marks binary resources so the UI never offers a doomed preview', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    writeFileSync(join(root, 'demo', 'note.txt'), '你好')
    // xlsx 的典型头部就带 NUL：正文读不出来，清单必须标清楚。
    writeFileSync(join(root, 'demo', 'template.xlsx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))

    const detail = makeStore(root).detail('demo')
    expect(detail.resources).toEqual([
      { path: 'note.txt', size: 6, binary: false },
      { path: 'template.xlsx', size: 6, binary: true },
    ])
  })

  it('loadResource reads text inside the skill directory', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    writeFileSync(join(root, 'demo', 'note.txt'), '你好')
    const store = makeStore(root)
    expect(store.loadResource('demo', 'note.txt')).toBe('你好')
  })

  it('loadResource rejects traversal, absolute paths and missing files', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret')
    const store = makeStore(root)

    expect(() => store.loadResource('demo', '../outside.txt')).toThrow(/SKILL_RESOURCE_INVALID/)
    expect(() => store.loadResource('demo', outside)).toThrow(/SKILL_RESOURCE_INVALID/)
    expect(() => store.loadResource('demo', 'missing.txt')).toThrow(/SKILL_RESOURCE_NOT_FOUND/)
    expect(() => store.loadResource('ghost', 'note.txt')).toThrow(/SKILL_NOT_FOUND/)
  })

  it('loadResource rejects binary content and oversized files', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    writeFileSync(join(root, 'demo', 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]))
    writeFileSync(join(root, 'demo', 'big.txt'), 'x'.repeat(1024 * 1024 + 1))
    const store = makeStore(root)

    expect(() => store.loadResource('demo', 'bin.dat')).toThrow(/SKILL_RESOURCE_INVALID/)
    expect(() => store.loadResource('demo', 'big.txt')).toThrow(/SKILL_RESOURCE_TOO_LARGE/)
  })

  it('resolveResourcePath returns the real path for binary files too', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    writeFileSync(join(root, 'demo', 'template.xlsx'), Buffer.from([0x50, 0x4b, 0x00, 0x00]))
    const store = makeStore(root)

    // 二进制读不了不代表路径不能解析：交给系统程序打开用的就是它。
    expect(store.resolveResourcePath('demo', 'template.xlsx')).toBe(
      realpathSync(join(root, 'demo', 'template.xlsx')),
    )
  })

  it('resolveResourcePath keeps the same containment rules as the reader', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret')
    const store = makeStore(root)

    expect(() => store.resolveResourcePath('demo', '../outside.txt')).toThrow(/SKILL_RESOURCE_INVALID/)
    expect(() => store.resolveResourcePath('demo', outside)).toThrow(/SKILL_RESOURCE_INVALID/)
    expect(() => store.resolveResourcePath('demo', 'missing.txt')).toThrow(/SKILL_RESOURCE_NOT_FOUND/)
    expect(() => store.resolveResourcePath('ghost', 'outside.txt')).toThrow(/SKILL_NOT_FOUND/)
  })

  // Windows 创建 symlink 需要开发者模式/管理员权限，拿不到权限时跳过。
  it.skipIf(!canCreateSymlink())('loadResource rejects a symlink escaping the skill root', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(root, 'demo', 'link.txt'))
    const store = makeStore(root)

    expect(() => store.loadResource('demo', 'link.txt')).toThrow(/SKILL_RESOURCE_INVALID/)
  })

  it('multi-file install replaces the whole directory; md-only keeps resources', () => {
    const root = makeRoot()
    const store = makeStore(root)
    store.installUserSkill('demo', '---\nname: demo\ndescription: d\n---\nbody\n', {}, [
      { path: 'refs/a.md', data: Buffer.from('a') },
    ])
    expect(existsSync(join(root, 'demo', 'refs', 'a.md'))).toBe(true)

    store.installUserSkill('demo', '---\nname: demo\ndescription: d2\n---\nnew\n')
    expect(existsSync(join(root, 'demo', 'refs', 'a.md'))).toBe(true)

    store.installUserSkill('demo', '---\nname: demo\ndescription: d3\n---\nzip\n', {}, [])
    expect(existsSync(join(root, 'demo', 'refs', 'a.md'))).toBe(false)
    expect(store.list()[0]?.resources).toBeUndefined()
  })

  it('install rejects unsafe resource paths and oversized resource data', () => {
    const root = makeRoot()
    const store = makeStore(root)
    expect(() =>
      store.installUserSkill('demo', '---\nname: demo\ndescription: d\n---\nb\n', {}, [
        { path: '../evil', data: Buffer.from('x') },
      ]),
    ).toThrow(/SKILL_ZIP_UNSAFE/)
    expect(() =>
      store.installUserSkill('demo', '---\nname: demo\ndescription: d\n---\nb\n', {}, [
        { path: 'big.txt', data: Buffer.alloc(1024 * 1024 + 1) },
      ]),
    ).toThrow(/SKILL_ZIP_TOO_LARGE/)
  })

  it('install drops build artifacts instead of writing them to disk', () => {
    const root = makeRoot()
    const store = makeStore(root)
    store.installUserSkill('demo', '---\nname: demo\ndescription: d\n---\nbody\n', {}, [
      { path: 'scripts/run.py', data: Buffer.from('print(1)') },
      { path: 'scripts/__pycache__/run.cpython-312.pyc', data: Buffer.from('x') },
      { path: 'scripts/stray.pyc', data: Buffer.from('x') },
      { path: '.DS_Store', data: Buffer.from('x') },
    ])

    // 不进清单也不进磁盘：否则用户会在目录里看到一堆自己装不到、删不掉的垃圾。
    expect(store.list()[0]?.resources).toEqual(['scripts/run.py'])
    expect(existsSync(join(root, 'demo', 'scripts', 'run.py'))).toBe(true)
    expect(existsSync(join(root, 'demo', 'scripts', '__pycache__'))).toBe(false)
    expect(existsSync(join(root, 'demo', 'scripts', 'stray.pyc'))).toBe(false)
    expect(existsSync(join(root, 'demo', '.DS_Store'))).toBe(false)
  })
})

describe('setMeta', () => {
  it('sets and clears category/tags in the index only', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const store = makeStore(root)
    store.listInfo()

    const updated = store.setMeta('demo', { category: '文档', tags: ['pdf', 'ocr'] })
    expect(updated.category).toBe('文档')
    expect(updated.tags).toEqual(['pdf', 'ocr'])
    // SKILL.md 本体不被修改。
    expect(readFileSync(join(root, 'demo', 'SKILL.md'), 'utf8')).not.toContain('category')

    const cleared = store.setMeta('demo', { category: '', tags: [] })
    expect(cleared.category).toBeUndefined()
    expect(cleared.tags).toBeUndefined()
  })

  it('validates limits and guards builtin/legacy', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body')
    const builtinDir = join(root, 'builtin')
    writeSkill(builtinDir, 'built-in', 'b', 'body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'legacy', 'l', 'body')
    const store = makeStore(root, { builtinDir }).withProjects([projectRoot])
    store.listInfo()

    expect(() => store.setMeta('demo', { category: 'x'.repeat(65) })).toThrow(/分类过长/)
    expect(() =>
      store.setMeta('demo', { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }),
    ).toThrow(/标签不合法/)
    expect(() => store.setMeta('built-in', { category: 'x' })).toThrow(/SKILL_BUILTIN_RESERVED/)
    expect(() => store.setMeta('legacy', { category: 'x' })).toThrow(/SKILL_NOT_FOUND/)
    expect(() => store.setMeta('ghost', { category: 'x' })).toThrow(/SKILL_NOT_FOUND/)
  })
})

describe('detail (read-only audit view)', () => {
  it('returns raw content with frontmatter, resource sizes and info', () => {
    const root = makeRoot()
    writeSkill(root, 'demo', 'd', 'body text')
    writeFileSync(join(root, 'demo', 'note.txt'), '你好')
    const store = makeStore(root)

    const detail = store.detail('demo')
    expect(detail.info.name).toBe('demo')
    expect(detail.content).toContain('name: demo')
    expect(detail.content).toContain('body text')
    // body 为去 frontmatter 的渲染正文。
    expect(detail.body).not.toContain('name: demo')
    expect(detail.body).toContain('body text')
    expect(detail.resources).toEqual([{ path: 'note.txt', size: 6, binary: false }])
  })

  it('missing skill throws; user wins over same-name legacy', () => {
    const root = makeRoot()
    writeSkill(root, 'shared', 'user desc', 'user body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'shared', 'legacy desc', 'legacy body')
    const store = makeStore(root).withProjects([projectRoot])

    expect(() => store.detail('ghost')).toThrow(/SKILL_NOT_FOUND/)
    const detail = store.detail('shared')
    expect(detail.info.source).toBe('user')
    expect(detail.content).toContain('user body')
  })
})
