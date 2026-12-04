import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseSkillMarkdown, SKILL_STALE_MS, SkillStore, summarizeSkills } from './skill-store'

let tempDir: string | null = null

function makeSkillsDir(): string {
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

  it('returns null without frontmatter or name', () => {
    expect(parseSkillMarkdown('# no frontmatter', '/x')).toBeNull()
    expect(parseSkillMarkdown('---\ndescription: x\n---\nbody', '/x')).toBeNull()
  })
})

describe('SkillStore', () => {
  it('discovers skills sorted by name', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'zeta', 'last', 'z body')
    writeSkill(root, 'alpha', 'first', 'a body')

    const store = new SkillStore(root, join(root, 'usage.jsonl'))
    expect(store.list().map((s) => s.name)).toEqual(['alpha', 'zeta'])
  })

  it('loads a skill body on demand and returns null for unknown', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'demo', 'd', '# Hello\nworld')

    const store = new SkillStore(root, join(root, 'usage.jsonl'))
    expect(store.load('demo')?.body).toBe('# Hello\nworld\n')
    expect(store.load('missing')).toBeNull()
  })

  it('records usage and aggregates count + lastUsed', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'demo', 'd', 'body')
    const usagePath = join(root, 'usage.jsonl')
    const store = new SkillStore(root, usagePath)

    store.recordUsage('demo')
    store.recordUsage('demo')
    store.recordUsage('other')

    const stats = store.usageStats()
    expect(stats.get('demo')?.count).toBe(2)
    expect(stats.get('other')?.count).toBe(1)
    expect(stats.get('demo')?.lastUsed).toBeGreaterThan(0)
  })

  it('returns empty catalog when the skills dir is missing', () => {
    const store = new SkillStore(join(tmpdir(), 'nioma-does-not-exist-xyz'), join(tmpdir(), 'u.jsonl'))
    expect(store.list()).toEqual([])
    expect(store.usageStats().size).toBe(0)
  })

  it('listInfo merges catalog with usage stats', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'demo', 'd', 'body')
    writeSkill(root, 'fresh', 'f', 'body')
    const store = new SkillStore(root, join(root, 'usage.jsonl'))
    store.recordUsage('demo')

    const info = store.listInfo()
    expect(info.map((s) => s.name)).toEqual(['demo', 'fresh'])
    expect(info[0]?.usage?.count).toBe(1)
    expect(info[0]?.stale).toBe(false)
    expect(info[1]?.usage).toBeNull()
    expect(info[1]?.stale).toBe(false)
  })

  it('withProjects discovers project skills and tags origins', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'global-only', 'g', 'global body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'proj-only', 'p', 'project body')

    const store = new SkillStore(root, join(root, 'usage.jsonl')).withProjects([projectRoot])
    const list = store.list()
    expect(list.map((s) => s.name)).toEqual(['global-only', 'proj-only'])
    expect(list.find((s) => s.name === 'global-only')?.origin).toBe('global')
    expect(list.find((s) => s.name === 'proj-only')?.origin).toBe('project')
    expect(store.load('proj-only')?.body).toBe('project body\n')
  })

  it('project skill wins on name collision', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'shared', 'global desc', 'global body')
    const projectRoot = join(root, 'proj')
    writeSkill(join(projectRoot, '.nioma', 'skills'), 'shared', 'project desc', 'project body')

    const store = new SkillStore(root, join(root, 'usage.jsonl')).withProjects([projectRoot])
    const list = store.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('project')
    expect(list[0]?.description).toBe('project desc')
    expect(store.load('shared')?.body).toBe('project body\n')
  })

  it('withProjects shares the usage log and tolerates missing roots', () => {
    const root = makeSkillsDir()
    writeSkill(root, 'demo', 'd', 'body')
    const usagePath = join(root, 'usage.jsonl')
    const base = new SkillStore(root, usagePath)
    const merged = base.withProjects([join(root, 'does-not-exist')])

    merged.recordUsage('demo')
    expect(base.usageStats().get('demo')?.count).toBe(1)
    expect(merged.list().map((s) => s.name)).toEqual(['demo'])
  })
})

describe('summarizeSkills', () => {
  const meta = { name: 'demo', description: 'd', location: '/x/SKILL.md' }
  const now = 1_800_000_000_000

  it('never-used skills are not stale', () => {
    const [info] = summarizeSkills([meta], new Map(), now)
    expect(info?.usage).toBeNull()
    expect(info?.stale).toBe(false)
  })

  it('recently used skills are not stale', () => {
    const stats = new Map([['demo', { count: 3, lastUsed: now - 1000 }]])
    const [info] = summarizeSkills([meta], stats, now)
    expect(info?.usage).toEqual({ count: 3, lastUsed: now - 1000 })
    expect(info?.stale).toBe(false)
  })

  it('marks stale only after the 30-day threshold', () => {
    const atBoundary = new Map([['demo', { count: 1, lastUsed: now - SKILL_STALE_MS }]])
    expect(summarizeSkills([meta], atBoundary, now)[0]?.stale).toBe(false)

    const beyond = new Map([['demo', { count: 1, lastUsed: now - SKILL_STALE_MS - 1 }]])
    expect(summarizeSkills([meta], beyond, now)[0]?.stale).toBe(true)
  })
})