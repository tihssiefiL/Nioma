import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DirectoryGrantAnswer } from '@nioma/protocol'
import {
  SessionDirGrantService,
  type DirectoryGrantEvent,
} from './session-dir-grants'
import type { RegisteredProject } from './project-protection'

let base = ''
let project = ''
let outside = ''

const projects = (): RegisteredProject[] => [{ id: 'p1', name: 'Demo', root: project }]

function makeService(list: () => RegisteredProject[] = projects) {
  const events: DirectoryGrantEvent[] = []
  const revokedInRuntime: Array<{ sessionId: string; ids: string[] }> = []
  const svc = new SessionDirGrantService({
    listProjects: () => list().map((project) => ({ id: project.id, name: project.name, root: project.root })),
    emit: (event) => events.push(event),
    revokeInRuntime: (sessionId, ids) => revokedInRuntime.push({ sessionId, ids }),
  })
  return { svc, events, revokedInRuntime }
}

/** 发起请求并在同一 tick 里由用户答复；返回最终结果。 */
function requestAndRespond(
  svc: SessionDirGrantService,
  events: DirectoryGrantEvent[],
  options: { mode?: 'read' | 'write'; scope?: 'turn' | 'session'; files?: string[] },
  answer: Omit<DirectoryGrantAnswer, 'decision'>,
) {
  const pending = svc.request({
    sessionId: 's1',
    runId: 'r1',
    purpose: '检查依赖',
    mode: options.mode ?? 'write',
    scope: options.scope ?? 'session',
    ...(options.files ? { files: options.files } : {}),
  })
  const requested = events.find((event) => event.type === 'requested')
  if (!requested || requested.type !== 'requested') throw new Error('没有发出 requested 事件')
  svc.respond(requested.request.id, {
    decision: 'approved',
    ...answer,
  })
  return pending
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'nioma-grant-'))
  project = join(base, 'proj')
  outside = join(base, 'outside')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('SessionDirGrantService · 项目保护（B1.1）', () => {
  it('项目根申请写入：只授只读，并在结果里说明原因', async () => {
    const { svc, events } = makeService()
    const result = await requestAndRespond(svc, events, { mode: 'write' }, { roots: [project], mode: 'write' })

    expect(result.decision).toBe('approved')
    expect(result.grants).toHaveLength(1)
    expect(result.grants[0]?.mode).toBe('read')
    expect(result.grants[0]?.protection?.reason).toBe('project-root')
    expect(result.message).toContain('最多只读')
    expect(svc.list('s1')[0]?.mode).toBe('read')
  })

  it('项目子目录申请写入：同样降为只读', async () => {
    const { svc, events } = makeService()
    const result = await requestAndRespond(
      svc,
      events,
      { mode: 'write' },
      { roots: [join(project, 'src')], mode: 'write' },
    )
    expect(result.grants[0]?.mode).toBe('read')
    expect(result.grants[0]?.protection?.reason).toBe('project-child')
  })

  it('包含项目的父目录：只授只读并提示受保护项目', async () => {
    const { svc, events } = makeService()
    const result = await requestAndRespond(svc, events, { mode: 'write' }, { roots: [base], mode: 'write' })
    expect(result.grants[0]?.mode).toBe('read')
    expect(result.grants[0]?.protection?.reason).toBe('project-ancestor')
    expect(result.message).toContain('受保护项目')
  })

  it('普通外部目录保持用户申请的写入权限', async () => {
    const { svc, events } = makeService()
    const result = await requestAndRespond(svc, events, { mode: 'write' }, { roots: [outside], mode: 'write' })
    expect(result.grants[0]?.mode).toBe('write')
    expect(result.grants[0]?.protection).toBeUndefined()
  })

  it('未登记 Git 仓库：未确认只读，确认后才可写', async () => {
    const repo = join(base, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })

    const first = makeService()
    const unconfirmed = await requestAndRespond(
      first.svc,
      first.events,
      { mode: 'write' },
      { roots: [repo], mode: 'write' },
    )
    expect(unconfirmed.grants[0]?.mode).toBe('read')
    expect(unconfirmed.grants[0]?.protection?.reason).toBe('unregistered-git-repo')
    expect(unconfirmed.grants[0]?.protection?.confirmable).toBe(true)

    const second = makeService()
    const confirmed = await requestAndRespond(
      second.svc,
      second.events,
      { mode: 'write' },
      { roots: [repo], mode: 'write', confirmUnregisteredGit: true },
    )
    expect(confirmed.grants[0]?.mode).toBe('write')
  })

  it('目录先获写授权、之后才被导入为项目：写入前复核会拒绝', async () => {
    // 模拟「授权时还不是项目」
    let registered: RegisteredProject[] = []
    const { svc, events } = makeService(() => registered)
    const result = await requestAndRespond(
      svc,
      events,
      { mode: 'write' },
      { roots: [outside], mode: 'write' },
    )
    expect(result.grants[0]?.mode).toBe('write')
    writeFileSync(join(outside, 'a.txt'), '1')

    // 写入前仍是普通目录：放行
    expect(
      svc.checkWriteProtection({ paths: [join(outside, 'a.txt')], operation: 'write' }).allowed,
    ).toBe(true)

    // 现在把这个目录登记为项目（最新登记表变了）：旧授权不能继续写入
    registered = [{ id: 'p9', name: 'Imported', root: outside }]
    const after = svc.checkWriteProtection({ paths: [join(outside, 'a.txt')], operation: 'write' })
    expect(after.allowed).toBe(false)
    expect(after.message).toContain('最多只读')

    // 项目会话绑定这个项目自身时可以写自己的项目
    expect(
      svc.checkWriteProtection({
        paths: [join(outside, 'a.txt')],
        operation: 'write',
        ownProjectId: 'p9',
      }).allowed,
    ).toBe(true)
  })

  it('授权前预览与实际裁决一致：项目根只读、普通目录可写、未确认的 Git 仓库只读', () => {
    const repo = join(base, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    const { svc } = makeService()
    const items = svc.previewVerdicts({ roots: [project, outside, repo], mode: 'write' })
    expect(items[0]?.mode).toBe('read')
    expect(items[0]?.protection?.reason).toBe('project-root')
    expect(items[1]?.mode).toBe('write')
    expect(items[1]?.protection).toBeUndefined()
    expect(items[2]?.mode).toBe('read')
    expect(items[2]?.protection?.confirmable).toBe(true)

    const confirmed = svc.previewVerdicts({ roots: [repo], mode: 'write', confirmUnregisteredGit: true })
    expect(confirmed[0]?.mode).toBe('write')
  })

  it('限定文件集合的授权只能是只读（即使答复里写了 write）', async () => {
    const { svc, events } = makeService()
    const result = await requestAndRespond(
      svc,
      events,
      { mode: 'write', scope: 'session', files: ['package.json', 'bun.lock'] },
      { roots: [outside], mode: 'write' },
    )
    expect(result.grants[0]?.mode).toBe('read')
    expect(result.grants[0]?.files).toEqual(['package.json', 'bun.lock'])
    expect(svc.list('s1')[0]?.mode).toBe('read')
  })

  it('限定文件清单全部无效时直接拒绝请求，不发 pending 也不退化成整目录', async () => {
    const { svc, events } = makeService()
    const result = await svc.request({
      sessionId: 's1',
      runId: 'r1',
      purpose: '检查依赖',
      mode: 'write',
      scope: 'session',
      files: ['/etc/passwd', '../escape'],
    })
    expect(result.decision).toBe('denied')
    expect(result.grants).toHaveLength(0)
    expect(result.message).toContain('GRANT_INVALID')
    expect(events.some((event) => event.type === 'requested')).toBe(false)
    expect(svc.list('s1')).toHaveLength(0)
  })

  it('答复里把限定文件清单改成无效时拒绝授权，不退化为整目录', async () => {
    const { svc, events } = makeService()
    const pending = svc.request({
      sessionId: 's1',
      runId: 'r1',
      purpose: '检查依赖',
      mode: 'read',
      scope: 'session',
      files: ['package.json'],
    })
    const requested = events.find((event) => event.type === 'requested')
    if (!requested || requested.type !== 'requested') throw new Error('没有发出 requested 事件')
    expect(requested.request.files).toEqual(['package.json'])
    svc.respond(requested.request.id, {
      decision: 'approved',
      roots: [outside],
      mode: 'read',
      files: ['../escape', '/abs/path'],
    })
    const result = await pending
    expect(result.decision).toBe('denied')
    expect(result.grants).toHaveLength(0)
    expect(svc.list('s1')).toHaveLength(0)
    expect(svc.allowsPath('s1', join(outside, 'a.txt'))).toBe(false)
  })

  it('空数组等同于没有要求限定文件：按目录级授权处理', async () => {
    const { svc, events } = makeService()
    const result = await requestAndRespond(
      svc,
      events,
      { mode: 'read', scope: 'session', files: [] },
      { roots: [outside], mode: 'read' },
    )
    expect(result.decision).toBe('approved')
    expect(result.grants[0]?.files).toBeUndefined()
    expect(result.grants[0]?.mode).toBe('read')
  })

  it('撤销授权立即失效，且通知运行时', async () => {
    const { svc, events, revokedInRuntime } = makeService()
    const result = await requestAndRespond(
      svc,
      events,
      { mode: 'read' },
      { roots: [outside], mode: 'read' },
    )
    const grant = result.grants[0]!
    expect(svc.allowsPath('s1', join(outside, 'a.txt'))).toBe(true)
    expect(svc.revoke('s1', grant.id)).toBe(true)
    expect(svc.allowsPath('s1', join(outside, 'a.txt'))).toBe(false)
    expect(revokedInRuntime[0]?.ids).toContain(grant.id)
  })
})
