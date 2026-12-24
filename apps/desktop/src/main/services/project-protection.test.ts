import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyPathAgainstProjects,
  evaluateWriteProtection,
  looksLikeGitRepository,
  resolveDirectoryGrantVerdict,
  type RegisteredProject,
} from './project-protection'

let base = ''
let project = ''
let other = ''

const projects = (): RegisteredProject[] => [{ id: 'p1', name: 'Demo', root: project }]

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'nioma-protect-'))
  project = join(base, 'proj')
  other = join(base, 'proj-2')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(other, 'src'), { recursive: true })
  writeFileSync(join(project, 'src', 'a.ts'), '1')
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('classifyPathAgainstProjects（B1.1）', () => {
  it('识别项目根、子目录与包含项目的祖先目录', () => {
    const root = classifyPathAgainstProjects(project, projects())
    expect(root[0]?.relation).toBe('root')

    const child = classifyPathAgainstProjects(join(project, 'src', 'a.ts'), projects())
    expect(child[0]?.relation).toBe('child')
    expect(child[0]?.relativePath).toBe('src/a.ts')

    const ancestor = classifyPathAgainstProjects(base, projects())
    expect(ancestor[0]?.relation).toBe('ancestor')
  })

  it('按路径段比较：同名后缀的兄弟目录不算项目子目录', () => {
    expect(classifyPathAgainstProjects(join(other, 'src', 'a.ts'), projects())).toHaveLength(0)
  })

  it('符号链接指进项目时按真实路径判定为项目内', () => {
    const link = join(base, 'link')
    symlinkSync(project, link)
    const hits = classifyPathAgainstProjects(join(link, 'src', 'a.ts'), projects())
    expect(hits[0]?.relation).toBe('child')
  })

  it('归档项目仍然受保护', () => {
    const archived: RegisteredProject[] = [{ id: 'p1', name: 'Demo', root: project, archived: true }]
    expect(classifyPathAgainstProjects(project, archived)[0]?.relation).toBe('root')
  })

  it('不存在的目标按最近存在的祖先归一化后判定', () => {
    const hits = classifyPathAgainstProjects(join(project, 'src', 'new', 'deep', 'b.ts'), projects())
    expect(hits[0]?.relation).toBe('child')
    expect(hits[0]?.relativePath).toBe('src/new/deep/b.ts')
  })
})

describe('resolveDirectoryGrantVerdict（授权时裁决）', () => {
  it('项目根或其子目录申请写入：只授只读并命中项目', () => {
    for (const root of [project, join(project, 'src')]) {
      const verdict = resolveDirectoryGrantVerdict({
        root,
        requestedMode: 'write',
        projects: projects(),
      })
      expect(verdict.mode).toBe('read')
      expect(verdict.protection?.reason).toBe(root === project ? 'project-root' : 'project-child')
      expect(verdict.projects[0]?.id).toBe('p1')
      expect(verdict.protection?.confirmable).toBe(false)
    }
  })

  it('包含项目的父目录申请写入：只授只读并列出受保护子树', () => {
    const verdict = resolveDirectoryGrantVerdict({
      root: base,
      requestedMode: 'write',
      projects: projects(),
    })
    expect(verdict.mode).toBe('read')
    expect(verdict.protection?.reason).toBe('project-ancestor')
    expect(verdict.protection?.message).toContain('Demo')
  })

  it('普通外部目录可以按请求授予读写', () => {
    const outside = mkdtempSync(join(tmpdir(), 'nioma-outside-'))
    try {
      const verdict = resolveDirectoryGrantVerdict({
        root: outside,
        requestedMode: 'write',
        projects: projects(),
      })
      expect(verdict.mode).toBe('write')
      expect(verdict.protection).toBeUndefined()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('只读申请命中项目时直接通过（读取仍需这份授权）', () => {
    const verdict = resolveDirectoryGrantVerdict({
      root: project,
      requestedMode: 'read',
      projects: projects(),
    })
    expect(verdict.mode).toBe('read')
    expect(verdict.protection).toBeUndefined()
  })

  it('未登记 Git 仓库未确认时只授只读，确认后才授写', () => {
    mkdirSync(join(base, 'repo', '.git'), { recursive: true })
    const unconfirmed = resolveDirectoryGrantVerdict({
      root: join(base, 'repo'),
      requestedMode: 'write',
      projects: projects(),
    })
    expect(unconfirmed.mode).toBe('read')
    expect(unconfirmed.protection?.reason).toBe('unregistered-git-repo')
    expect(unconfirmed.protection?.confirmable).toBe(true)

    const confirmed = resolveDirectoryGrantVerdict({
      root: join(base, 'repo'),
      requestedMode: 'write',
      projects: projects(),
      confirmUnregisteredGit: true,
    })
    expect(confirmed.mode).toBe('write')
    expect(confirmed.protection).toBeUndefined()
  })
})

describe('evaluateWriteProtection（写入前复核）', () => {
  it('通用会话（没有 ownProjectId）写入受保护项目被拒', () => {
    const decision = evaluateWriteProtection({
      paths: [join(project, 'src', 'a.ts')],
      operation: 'write',
      projects: projects(),
    })
    expect(decision.allowed).toBe(false)
    expect(decision.message).toContain('Chat 对已登记项目最多只读')
  })

  it('项目会话在自己的项目内可写，写别的项目被拒', () => {
    const own = evaluateWriteProtection({
      paths: [join(project, 'src', 'a.ts')],
      operation: 'write',
      projects: projects(),
      ownProjectId: 'p1',
    })
    expect(own.allowed).toBe(true)

    const other2: RegisteredProject[] = [
      { id: 'p1', name: 'Demo', root: project },
      { id: 'p2', name: 'Other', root: other },
    ]
    const foreign = evaluateWriteProtection({
      paths: [join(other, 'src', 'a.ts')],
      operation: 'edit',
      projects: other2,
      ownProjectId: 'p1',
    })
    expect(foreign.allowed).toBe(false)
  })

  it('删除或移动包含项目的祖先目录永远被拒（即使是自己的项目）', () => {
    const decision = evaluateWriteProtection({
      paths: [base],
      operation: 'delete',
      projects: projects(),
      ownProjectId: 'p1',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.message).toContain('祖先目录')
  })

  it('移动时同时检查源与目标：目标落进项目被拒', () => {
    const outside = mkdtempSync(join(tmpdir(), 'nioma-src-'))
    try {
      const decision = evaluateWriteProtection({
        paths: [join(outside, 'x.txt'), join(project, 'src', 'x.txt')],
        operation: 'move',
        projects: projects(),
      })
      expect(decision.allowed).toBe(false)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('普通外部目录写入不受影响', () => {
    const outside = mkdtempSync(join(tmpdir(), 'nioma-outside-'))
    try {
      const decision = evaluateWriteProtection({
        paths: [join(outside, 'note.md')],
        operation: 'write',
        projects: projects(),
      })
      expect(decision.allowed).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('looksLikeGitRepository 认得 .git 目录与 worktree 的 .git 文件', () => {
    mkdirSync(join(base, 'repo', '.git'), { recursive: true })
    expect(looksLikeGitRepository(join(base, 'repo'))).toBe(true)
    mkdirSync(join(base, 'wt-dir'), { recursive: true })
    writeFileSync(join(base, 'wt-dir', '.git'), 'gitdir: /somewhere')
    expect(looksLikeGitRepository(join(base, 'wt-dir'))).toBe(true)
    mkdirSync(join(base, 'plain'), { recursive: true })
    expect(looksLikeGitRepository(join(base, 'plain'))).toBe(false)
  })
})
