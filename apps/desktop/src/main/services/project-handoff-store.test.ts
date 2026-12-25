import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ProjectHandoffStore,
  resolveRegisteredProject,
  type HandoffRegistryProject,
} from './project-handoff-store'
import type { ProjectHandoff } from '@nioma/protocol'

const previousHome = process.env.NIOMA_HOME
let home = ''
let repoRoot = ''
let subRoot = ''
let outsideRoot = ''

function hostFile(sessionId = 's1'): string {
  return join(home, 'sessions', sessionId, 'handoffs.json')
}

function legacyFile(sessionId = 's1'): string {
  return join(home, 'workspaces', 'general', sessionId, 'handoffs.json')
}

function makeStore(
  list: () => HandoffRegistryProject[] = () => [
    { id: 'proj-nioma', name: 'Nioma', root: repoRoot },
    { id: 'proj-remote', name: 'Nioma-Remote', root: join(home, 'repo', 'nioma-remote') },
  ],
  extra: { isRootAuthorized?: (sessionId: string, realRoot: string) => boolean } = {},
) {
  return new ProjectHandoffStore({ listProjects: list, now: () => 1234, ...extra })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nioma-handoff-home-'))
  process.env.NIOMA_HOME = home
  repoRoot = join(home, 'repo', 'nioma')
  subRoot = join(repoRoot, 'sub')
  outsideRoot = join(home, 'plain-dir')
  mkdirSync(subRoot, { recursive: true })
  mkdirSync(outsideRoot, { recursive: true })
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.NIOMA_HOME
  else process.env.NIOMA_HOME = previousHome
})

describe('resolveRegisteredProject（嵌套项目归属）', () => {
  const parent = (): HandoffRegistryProject => ({ id: 'parent', name: 'MyCompany', root: repoRoot })
  const child = (): HandoffRegistryProject => ({ id: 'child', name: 'backend', root: subRoot })

  it('精确根目录优先；嵌套时选最深层包含项目，且与登记顺序无关', () => {
    for (const projects of [
      [parent(), child()],
      [child(), parent()],
    ]) {
      expect(resolveRegisteredProject(projects, realpathSync.native(subRoot))?.id).toBe('child')
      expect(resolveRegisteredProject(projects, realpathSync.native(repoRoot))?.id).toBe('parent')
    }
  })

  it('目标在父项目的其他子目录时归父项目；完全不在任何项目下返回 undefined', () => {
    const projects = [parent(), child()]
    const otherChild = join(repoRoot, 'frontend')
    mkdirSync(otherChild, { recursive: true })
    expect(resolveRegisteredProject(projects, realpathSync.native(otherChild))?.id).toBe('parent')
    expect(resolveRegisteredProject(projects, realpathSync.native(outsideRoot))).toBeUndefined()
  })
})

describe('ProjectHandoffStore', () => {
  it('已登记项目：主进程按项目登记表补全项目 ID 与名称（模型只给 path）', () => {
    const store = makeStore()
    const handoff = store.record('s1', {
      projectRoot: repoRoot,
      title: '依赖漏洞排查：命中 lodash',
      summary: 'lodash 4.17.20 命中 CVE-2021-23337，建议升级到 4.17.21',
      evidence: ['package-lock.json：lodash 4.17.20（间接，express → lodash）'],
      suggestions: ['升级 lodash 到 4.17.21 后重新扫描'],
      source: 'dependency-vulnerability-review',
    })

    expect(handoff.projectId).toBe('proj-nioma')
    expect(handoff.projectName).toBe('Nioma')
    expect(handoff.projectRoot).toBe(realpathSync.native(repoRoot))
    expect(handoff.sourceSessionId).toBe('s1')
    expect(handoff.createdAt).toBe(1234)
    expect(handoff.evidence).toEqual(['package-lock.json：lodash 4.17.20（间接，express → lodash）'])
    expect(handoff.suggestions).toEqual(['升级 lodash 到 4.17.21 后重新扫描'])

    const listed = store.list('s1')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.projectId).toBe('proj-nioma')
    // 写进宿主管理的会话目录，不在 Agent 可写的通用工作目录里。
    expect(existsSync(hostFile())).toBe(true)
    expect(existsSync(legacyFile())).toBe(false)
  })

  it('父子嵌套项目分别记录：子项目不会被认成父项目，也不覆盖父项目记录', () => {
    const registry: HandoffRegistryProject[] = [
      { id: 'parent', name: 'MyCompany', root: repoRoot },
      { id: 'child', name: 'backend', root: subRoot },
    ]
    const store = makeStore(() => registry)
    store.record('s1', { projectRoot: repoRoot, title: '父项目分析', summary: '父项目摘要' })
    const childHandoff = store.record('s1', {
      projectRoot: subRoot,
      title: '子项目分析',
      summary: '子项目摘要',
    })
    expect(childHandoff.projectId).toBe('child')
    expect(childHandoff.projectName).toBe('backend')

    const listed = store.list('s1')
    expect(listed).toHaveLength(2)
    expect(listed.find((item) => item.projectId === 'parent')?.title).toBe('父项目分析')
    expect(listed.find((item) => item.projectId === 'child')?.title).toBe('子项目分析')
  })

  it('登记顺序颠倒（子项目在前）结果一致', () => {
    const registry: HandoffRegistryProject[] = [
      { id: 'child', name: 'backend', root: subRoot },
      { id: 'parent', name: 'MyCompany', root: repoRoot },
    ]
    const store = makeStore(() => registry)
    expect(store.record('s1', { projectRoot: subRoot, title: 't', summary: 's' }).projectId).toBe('child')
  })

  it('同名项目按真实路径区分，不会串到同名项目 ID', () => {
    const secondRoot = join(home, 'repo', 'other', 'nioma')
    mkdirSync(secondRoot, { recursive: true })
    const registry: HandoffRegistryProject[] = [
      { id: 'proj-a', name: 'Nioma', root: repoRoot },
      { id: 'proj-b', name: 'Nioma', root: secondRoot },
    ]
    const store = makeStore(() => registry)
    const a = store.record('s1', { projectRoot: repoRoot, title: 'A', summary: 'A' })
    const b = store.record('s1', { projectRoot: secondRoot, title: 'B', summary: 'B' })
    expect(a.projectId).toBe('proj-a')
    expect(b.projectId).toBe('proj-b')
    expect(store.list('s1')).toHaveLength(2)
  })

  it('项目重命名后再次记录：同一 ID 覆盖最新内容与名称', () => {
    let name = 'Nioma'
    const store = makeStore(() => [{ id: 'proj-nioma', name, root: repoRoot }])
    const first = store.record('s1', { projectRoot: repoRoot, title: '旧', summary: '旧摘要' })
    expect(first.projectName).toBe('Nioma')
    name = 'Nioma 主库'
    const second = store.record('s1', { projectRoot: repoRoot, title: '新', summary: '新摘要' })
    expect(second.projectId).toBe('proj-nioma')
    expect(second.projectName).toBe('Nioma 主库')
    const listed = store.list('s1')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.title).toBe('新')
  })

  it('目录授权失效 / 不在授权范围内时拒绝记录', () => {
    const store = makeStore(undefined, { isRootAuthorized: () => false })
    expect(() => store.record('s1', { projectRoot: repoRoot, title: 't', summary: 's' })).toThrow(
      'HANDOFF_INVALID',
    )
    expect(store.list('s1')).toEqual([])

    const allowed = makeStore(undefined, {
      isRootAuthorized: (_sessionId, root) => root === realpathSync.native(repoRoot),
    })
    expect(allowed.record('s1', { projectRoot: repoRoot, title: 't', summary: 's' }).projectId).toBe(
      'proj-nioma',
    )
  })

  it('未登记目录（临时授权）：不编造项目 ID，按真实路径与目录名记录', () => {
    const store = makeStore()
    const handoff = store.record('s1', {
      projectRoot: outsideRoot,
      title: '依赖排查',
      summary: '无锁文件，仅声明范围',
    })
    expect(handoff.projectId).toBeUndefined()
    expect(handoff.projectRoot).toBe(realpathSync.native(outsideRoot))
    expect(handoff.projectName).toBe('plain-dir')
  })

  it('同一项目再次记录时覆盖旧记录，不同项目并存', () => {
    const store = makeStore()
    const remoteRoot = join(home, 'repo', 'nioma-remote')
    mkdirSync(remoteRoot, { recursive: true })
    store.record('s1', { projectRoot: repoRoot, title: '第一版', summary: '旧摘要' })
    store.record('s1', { projectRoot: remoteRoot, title: '远程仓库', summary: '另一个项目' })
    store.record('s1', { projectRoot: repoRoot, title: '第二版', summary: '新摘要' })

    const listed = store.list('s1')
    expect(listed).toHaveLength(2)
    const nioma = listed.find((item) => item.projectId === 'proj-nioma')
    expect(nioma?.title).toBe('第二版')
    expect(nioma?.summary).toBe('新摘要')
    expect(listed.some((item) => item.projectId === 'proj-remote')).toBe(true)
  })

  it('主进程重新读取文件后记录仍在；会话之间互相隔离', () => {
    const store = makeStore()
    store.record('s1', { projectRoot: repoRoot, title: '标题', summary: '摘要' })
    const again = new ProjectHandoffStore({ listProjects: () => [] })
    expect(again.list('s1')).toHaveLength(1)
    expect(again.list('s2')).toEqual([])
  })

  it('兼容旧位置的记录：读取仍能看到，写入后迁移到宿主目录并删除旧文件', () => {
    const legacy: ProjectHandoff[] = [
      {
        projectId: 'proj-nioma',
        projectRoot: realpathSync.native(repoRoot),
        projectName: 'Nioma',
        title: '旧记录',
        summary: '旧摘要',
        evidence: [],
        suggestions: [],
        sourceSessionId: 's1',
        createdAt: 1,
      },
    ]
    mkdirSync(join(home, 'workspaces', 'general', 's1'), { recursive: true })
    writeFileSync(legacyFile(), JSON.stringify(legacy), 'utf8')

    const store = makeStore()
    expect(store.list('s1')).toHaveLength(1)
    expect(store.list('s1')[0]?.title).toBe('旧记录')

    store.record('s1', { projectRoot: repoRoot, title: '新记录', summary: '新摘要' })
    expect(existsSync(hostFile())).toBe(true)
    expect(existsSync(legacyFile())).toBe(false)
    const listed = store.list('s1')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.title).toBe('新记录')
  })

  it('非法输入拒绝：缺标题/摘要、相对路径', () => {
    const store = makeStore()
    expect(() => store.record('s1', { projectRoot: repoRoot, title: '', summary: 'x' })).toThrow('HANDOFF_INVALID')
    expect(() => store.record('s1', { projectRoot: repoRoot, title: 'x', summary: '  ' })).toThrow('HANDOFF_INVALID')
    expect(() => store.record('s1', { projectRoot: 'relative/dir', title: 'x', summary: 'y' })).toThrow(
      'HANDOFF_INVALID',
    )
  })

  it('损坏的存储文件按空处理，不抛错', () => {
    const store = makeStore()
    store.record('s1', { projectRoot: repoRoot, title: '标题', summary: '摘要' })
    writeFileSync(hostFile(), '{bad json', 'utf8')
    expect(store.list('s1')).toEqual([])
  })
})

describe('旧位置 handoffs.json 的一次性严格迁移', () => {
  function writeLegacy(content: unknown, sessionId = 's1'): void {
    mkdirSync(join(home, 'workspaces', 'general', sessionId), { recursive: true })
    writeFileSync(legacyFile(sessionId), typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
  }

  function legacyRecord(patch: Partial<ProjectHandoff> = {}): ProjectHandoff {
    return {
      projectId: 'proj-nioma',
      projectRoot: realpathSync.native(repoRoot),
      projectName: 'Nioma',
      title: '历史记录',
      summary: '历史摘要',
      evidence: [],
      suggestions: [],
      sourceSessionId: 's1',
      createdAt: 1,
      ...patch,
    }
  }

  it('旧位置同名普通用户文件：不是历史转交记录，必须原样保留', () => {
    const content = JSON.stringify({ notes: 'ordinary user file' })
    writeLegacy(content)
    const store = makeStore()
    expect(store.list('s1')).toEqual([])

    store.record('s1', { projectRoot: repoRoot, title: '新记录', summary: '新摘要' })
    expect(readFileSync(legacyFile(), 'utf8')).toBe(content)
    expect(store.list('s1')).toHaveLength(1)
    expect(existsSync(hostFile())).toBe(true)
  })

  it('旧位置损坏的 JSON：视为普通文件保留，不抛错', () => {
    writeLegacy('{bad json')
    const store = makeStore()
    expect(store.list('s1')).toEqual([])
    store.record('s1', { projectRoot: repoRoot, title: '新记录', summary: '新摘要' })
    expect(readFileSync(legacyFile(), 'utf8')).toBe('{bad json')
  })

  it('旧位置来源会话不一致的记录：不算本会话的历史数据，不迁移也不删除', () => {
    const content = JSON.stringify([legacyRecord({ sourceSessionId: 'other-session' })])
    writeLegacy(content)
    const store = makeStore()
    expect(store.list('s1')).toEqual([])
    store.record('s1', { projectRoot: repoRoot, title: '新记录', summary: '新摘要' })
    expect(readFileSync(legacyFile(), 'utf8')).toBe(content)
  })

  it('旧位置数组里混有非法条目：不当作历史数据，原样保留', () => {
    const content = JSON.stringify([legacyRecord(), { junk: true }])
    writeLegacy(content)
    const store = makeStore()
    expect(store.list('s1')).toEqual([])
    store.record('s1', { projectRoot: repoRoot, title: '新记录', summary: '新摘要' })
    expect(readFileSync(legacyFile(), 'utf8')).toBe(content)
  })

  it('迁移完成后重新出现在旧位置的同名文件，后续保存不再触碰', () => {
    writeLegacy([legacyRecord()])
    const store = makeStore()
    store.record('s1', { projectRoot: repoRoot, title: '第一次', summary: '摘要' })
    expect(existsSync(legacyFile())).toBe(false)

    const reappeared = JSON.stringify({ notes: 'someone put it back' })
    writeLegacy(reappeared)
    store.record('s1', { projectRoot: repoRoot, title: '第二次', summary: '摘要' })
    expect(readFileSync(legacyFile(), 'utf8')).toBe(reappeared)
  })

  it('旧记录里的项目 ID 不被信任：迁移时按项目根从登记表重新解析', () => {
    // 旧文件（Agent 可写目录）被改成指向另一个项目 ID，但 root 仍是 Nioma 的。
    writeLegacy([legacyRecord({ projectId: 'proj-remote', projectName: '伪造名' })])
    const store = makeStore()
    const listed = store.list('s1')
    expect(listed[0]?.projectId).toBe('proj-nioma')
    expect(listed[0]?.projectName).toBe('Nioma')

    const recorded = store.record('s1', { projectRoot: repoRoot, title: '新记录', summary: '新摘要' })
    expect(recorded.projectId).toBe('proj-nioma')
    const stored = JSON.parse(readFileSync(hostFile(), 'utf8')) as ProjectHandoff[]
    expect(stored.every((item) => item.projectId === 'proj-nioma')).toBe(true)
  })
})
