/**
 * 第二十六轮 P0：工作区授权矩阵回归。
 *
 * 覆盖 requires-rebind / read / write / 外部引用只读 / 可写 / 待授权 / 已撤销 /
 * 项目移动 / 目录不存在 / 异步操作前复核，并验证终端、定时任务输出、撤销在
 * 只读授权下无法产生工作区写入。
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  addLinkedRoots,
  resolveWorkspacePath,
  setLinkedRootMode,
  workspaceGrants,
} from '../services/project-workspace'
import {
  assertWorkspaceReadable,
  assertWorkspaceWritable,
  canReadWorkspace,
  canWriteWorkspace,
  isWorkspacePathAllowed,
  linkedRootAuthorizationState,
  workspaceAuthorization,
} from '../services/workspace-authorization'
import {
  isReadOnlyProjectGrants,
  projectScopeToolPolicy,
  READONLY_CHILD_TOOL_DENY,
} from '../services/child-session-policy'
import { prepareScheduleOutput } from '../services/schedule-output'
import { TerminalService, type TerminalRuntime } from '../services/terminal-service'
import type { ProjectLinkedRoot, ScheduleInput } from '@nioma/protocol'
import type { WorkspaceGrant } from '../services/workspace'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const now = 1_700_000_000_000

function baseProject(root: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    name: '矩阵项目',
    root,
    createdAt: now,
    updatedAt: now,
    linkedRoots: [] as ProjectLinkedRoot[],
    workspaceBinding: {
      status: 'active' as const,
      installationId: 'install-1',
      boundRoot: root,
      rootMode: 'read' as const,
      boundAt: now,
      originalRoot: root,
    },
    ...overrides,
  }
}

describe('round26 workspace authorization matrix', () => {
  it('distinguishes requires-rebind / read / write / missing directory consistently', () => {
    const root = tempDir('nioma-r26-matrix-root-')
    const readProject = baseProject(root)
    expect(workspaceAuthorization(readProject)).toMatchObject({
      bound: true,
      pending: false,
      readable: true,
      writable: false,
      rootMode: 'read',
    })
    expect(() => assertWorkspaceReadable(readProject, '读取')).not.toThrow()
    expect(() => assertWorkspaceWritable(readProject, '写入')).toThrow(/WORKSPACE_READ_ONLY/)
    expect(workspaceGrants(readProject).map((g) => [g.mode, g.source])).toEqual([['read', 'project']])

    const writeProject = baseProject(root, {
      workspaceBinding: { ...readProject.workspaceBinding, rootMode: 'write' },
    })
    expect(canReadWorkspace(writeProject)).toBe(true)
    expect(canWriteWorkspace(writeProject)).toBe(true)
    expect(() => assertWorkspaceWritable(writeProject, '写入')).not.toThrow()
    expect(workspaceGrants(writeProject)[0]!.mode).toBe('write')

    const pendingProject = baseProject(root, {
      workspaceBinding: {
        status: 'requires-rebind',
        installationId: 'install-2',
        originalRoot: root,
        boundRoot: undefined,
      },
    })
    expect(workspaceAuthorization(pendingProject)).toMatchObject({
      bound: false,
      pending: true,
      readable: false,
      writable: false,
    })
    expect(workspaceGrants(pendingProject)).toEqual([])
    expect(() => assertWorkspaceReadable(pendingProject, '读取')).toThrow(/WORKSPACE_REAUTH_REQUIRED/)
    expect(() => assertWorkspaceWritable(pendingProject, '写入')).toThrow(/WORKSPACE_REAUTH_REQUIRED/)

    // 项目已移动/目录不存在：活动授权也不再可读可写，提示重新绑定。
    const movedProject = baseProject(join(root, 'moved-away'))
    expect(workspaceAuthorization(movedProject)).toMatchObject({
      bound: true,
      readable: false,
      writable: false,
      rootAvailable: false,
    })
    expect(() => assertWorkspaceReadable(movedProject, '读取')).toThrow(/WORKSPACE_DIR_MISSING/)
    expect(() => resolveWorkspacePath(movedProject, 'a.txt', 'read')).toThrow()
  })

  it('handles external linkedRoots read/write/pending/revoked authorization independently', () => {
    const root = tempDir('nioma-r26-link-root-')
    const linkDir = tempDir('nioma-r26-link-ext-')
    const readLinkDir = tempDir('nioma-r26-link-read-')
    writeFileSync(join(linkDir, 'a.txt'), 'a')

    const project = baseProject(root, {
      workspaceBinding: {
        status: 'active',
        installationId: 'install-1',
        boundRoot: root,
        rootMode: 'read',
        boundAt: now,
        originalRoot: root,
      },
    })
    let links = addLinkedRoots(project, [linkDir], 'write')
    project.linkedRoots = links
    const writeLink = links[0]!
    expect(linkedRootAuthorizationState(project, writeLink.id)).toBe('authorized-write')
    expect(isWorkspacePathAllowed(project, join(linkDir, 'a.txt'), 'read')).toBe(true)
    expect(isWorkspacePathAllowed(project, join(linkDir, 'a.txt'), 'write')).toBe(true)
    // 项目根只读仍不可写，外部可写引用不等于项目根可写。
    expect(isWorkspacePathAllowed(project, join(root, 'x.txt'), 'write')).toBe(false)

    // 只读引用：读可以、写拒绝。
    links = addLinkedRoots(project, [readLinkDir], 'read')
    project.linkedRoots = links
    const readLink = links[1]!
    expect(isWorkspacePathAllowed(project, join(readLinkDir, 'b.txt'), 'read')).toBe(true)
    expect(isWorkspacePathAllowed(project, join(readLinkDir, 'b.txt'), 'write')).toBe(false)

    // 待授权：不得读写。
    project.linkedRoots = links.map((link) =>
      link.id === readLink.id ? { ...link, authorizationPending: true } : link,
    )
    expect(linkedRootAuthorizationState(project, readLink.id)).toBe('pending')
    expect(isWorkspacePathAllowed(project, join(readLinkDir, 'b.txt'), 'read')).toBe(false)
    expect(workspaceGrants(project).some((g) => g.root.includes('link-read'))).toBe(false)

    // 重新授权为写；随后收回为只读（revoked write 状态）。
    project.linkedRoots = links.map((link) =>
      link.id === readLink.id ? { ...link, authorizationPending: false, mode: 'write' } : link,
    )
    expect(isWorkspacePathAllowed(project, join(readLinkDir, 'b.txt'), 'write')).toBe(true)
    project.linkedRoots = setLinkedRootMode(project.linkedRoots, readLink.id, 'read')
    expect(isWorkspacePathAllowed(project, join(readLinkDir, 'b.txt'), 'write')).toBe(false)
    expect(linkedRootAuthorizationState(project, 'missing-link')).toBe('missing')

    // 移除引用后不再授权。
    project.linkedRoots = project.linkedRoots.filter((link) => link.id !== readLink.id)
    expect(isWorkspacePathAllowed(project, join(readLinkDir, 'b.txt'), 'read')).toBe(false)
  })

  it('enforces read-only semantics in terminal, schedule output and runtime tool policy', async () => {
    const root = realpathSync(tempDir('nioma-r26-terminal-root-'))
    mkdirSync(join(root, 'sub'))
    let current = baseProject(root)
    const store = { getProject: () => current }
    const runtime: TerminalRuntime = {
      isRunning: () => false,
      async start() {},
      async stop() {},
      async request() {
        return { accepted: true, pid: 1 }
      },
      onEvent() {},
      onExit() {},
    }
    const service = new TerminalService({
      store: store as never,
      runtime,
      deliver() {},
      profilesEnv: {
        platform: 'darwin',
        accountShell: '/bin/zsh',
        isExecutable: () => true,
        systemRoot: 'C:\\Windows',
        programFiles: 'C:\\Program Files',
      },
      snapshotEnv: () => ({ TERM: 'xterm-256color', PATH: '/usr/bin:/bin' }),
    })
    // 只读项目根：默认目录（project.root）也不能打开终端。
    expect(() =>
      service.create(1, {
        requestId: 'ro-1',
        projectId: 'p1',
        profileId: 'login',
        cols: 80,
        rows: 24,
      }),
    ).toThrow(/WORKSPACE_READ_ONLY/)
    expect(() =>
      service.create(1, {
        requestId: 'ro-2',
        projectId: 'p1',
        profileId: 'login',
        cols: 80,
        rows: 24,
        cwdRel: 'sub',
      }),
    ).toThrow(/WORKSPACE_READ_ONLY/)

    current = baseProject(root, {
      workspaceBinding: {
        status: 'active',
        installationId: 'install-1',
        boundRoot: root,
        rootMode: 'write',
        boundAt: now,
        originalRoot: root,
      },
    })
    const created = service.create(1, {
      requestId: 'rw-1',
      projectId: 'p1',
      profileId: 'login',
      cols: 80,
      rows: 24,
    })
    expect(created.projectId).toBe('p1')

    // 只有项目只读 grant 时，运行时统一移除写/命令工具（bash/terminal 无法绕过 grant.mode）。
    const readGrants: WorkspaceGrant[] = [
      { root, mode: 'read', source: 'project', grantedAt: now },
      { root: join(root, 'uploads'), mode: 'write', source: 'session-attachment', grantedAt: now },
    ]
    expect(isReadOnlyProjectGrants(readGrants)).toBe(true)
    const policy = projectScopeToolPolicy(readGrants)
    for (const tool of ['write', 'edit', 'bash', 'bash_background', 'shell_run', 'shell_reset']) {
      expect(policy?.deny).toContain(tool)
    }
    expect(policy?.deny).toEqual(expect.arrayContaining([...READONLY_CHILD_TOOL_DENY]))
    const writeGrants: WorkspaceGrant[] = [
      { root, mode: 'write', source: 'project', grantedAt: now },
    ]
    expect(isReadOnlyProjectGrants(writeGrants)).toBe(false)
    expect(projectScopeToolPolicy(writeGrants)).toBeUndefined()

    // 定时任务把最终回复保存到只读项目工作区必须被拒绝。
    const schedule = {
      output: 'workspace',
      filename: 'reply.md',
    } as unknown as ScheduleInput
    const saveReadonly = prepareScheduleOutput(schedule, readGrants[0]!)
    expect(() => saveReadonly!('hello')).toThrow(/GRANT_READ_ONLY/)
    expect(existsSync(join(root, 'reply.md'))).toBe(false)
    const save = prepareScheduleOutput(
      { output: 'workspace', filename: 'reply-{date}.md' } as unknown as ScheduleInput,
      writeGrants[0]!,
    )
    const savedPath = save!('hello')
    expect(savedPath).toBeTruthy()
    expect(existsSync(savedPath!)).toBe(true)
    expect(savedPath!).toMatch(/reply-\d{4}-\d{2}-\d{2}\.md$/)
  })
})
