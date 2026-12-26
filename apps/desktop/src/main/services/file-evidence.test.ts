import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectEvidenceProbePaths,
  createAuthorizedEvidenceSnapshot,
  type FileEvidenceIo,
} from './file-evidence'
import { summarizeTurnOutcome } from './completion-outcome'
import type { WorkspaceGrant } from './workspace'

const dirs: string[] = []
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function grant(root: string, overrides: Partial<WorkspaceGrant> = {}): WorkspaceGrant {
  return { root, mode: 'write', source: 'project', grantedAt: 0, ...overrides }
}

/** 用真实 fs 包装出可计数的 IO，证明未授权目标不会被读取。 */
function countingIo(): { io: Partial<FileEvidenceIo>; readCalls: string[] } {
  const readCalls: string[] = []
  const io: Partial<FileEvidenceIo> = {
    readText: async (path, maxBytes) => {
      readCalls.push(path)
      const { readFile } = await import('node:fs/promises')
      try {
        const info = await import('node:fs/promises').then((mod) => mod.stat(path))
        if (!info.isFile() || info.size > maxBytes) return null
        const buffer = await readFile(path)
        if (buffer.subarray(0, 4096).includes(0)) return null
        return buffer.toString('utf8')
      } catch {
        return null
      }
    },
  }
  return { io, readCalls }
}

describe('createAuthorizedEvidenceSnapshot（结果验收授权边界）', () => {
  it('相对路径基于任务工作目录解析，不使用进程 cwd', async () => {
    const project = temp('nioma-proj-')
    writeFileSync(join(project, 'a.txt'), 'in-project\n')
    const outside = temp('nioma-other-')
    writeFileSync(join(outside, 'a.txt'), 'outside\n')
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: project,
      paths: ['a.txt'],
    })
    expect(snapshot.probe.readFile(join(project, 'a.txt'))).toBe('in-project\n')
    expect(snapshot.probe.readFile(join(outside, 'a.txt'))).toBeNull()
    expect(snapshot.readPaths).toEqual([realpathSync(join(project, 'a.txt'))])
  })

  it('项目内绝对路径可读，授权仍以 grant 为准', async () => {
    const project = temp('nioma-proj-')
    const target = join(project, 'nested', 'b.txt')
    mkdirSync(join(project, 'nested'))
    writeFileSync(target, 'b\n')
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: '/tmp',
      paths: [target],
    })
    expect(snapshot.probe.readFile(target)).toBe('b\n')
  })

  it('../ 越出项目与未授权绝对路径都不会触发读取', async () => {
    const project = temp('nioma-proj-')
    const outside = temp('nioma-other-')
    const secret = join(outside, 'secret.txt')
    writeFileSync(secret, 'top-secret\n')
    const { io, readCalls } = countingIo()
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: project,
      paths: ['../' + outside.split('/').pop() + '/secret.txt', secret],
      io,
    })
    expect(readCalls).toEqual([])
    expect(snapshot.probe.readFile(secret)).toBeNull()
    expect(snapshot.skipped.every((item) => item.reason === 'outside')).toBe(true)
  })

  it('指向项目外的软链接不会被读取', async () => {
    const project = temp('nioma-proj-')
    const outside = temp('nioma-other-')
    const secret = join(outside, 'secret.txt')
    writeFileSync(secret, 'top-secret\n')
    symlinkSync(secret, join(project, 'link.txt'))
    const { io, readCalls } = countingIo()
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: project,
      paths: ['link.txt'],
      io,
    })
    expect(readCalls).toEqual([])
    expect(snapshot.probe.readFile(join(project, 'link.txt'))).toBeNull()
  })

  it('支持多个 WorkspaceGrant，只读授权也能读取', async () => {
    const p1 = temp('nioma-p1-')
    const p2 = temp('nioma-p2-')
    writeFileSync(join(p1, 'a.txt'), 'A\n')
    writeFileSync(join(p2, 'b.txt'), 'B\n')
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(p1, { mode: 'read' }), grant(p2)],
      cwd: p1,
      paths: ['a.txt', join(p2, 'b.txt')],
    })
    expect(snapshot.probe.readFile(join(p1, 'a.txt'))).toBe('A\n')
    expect(snapshot.probe.readFile(join(p2, 'b.txt'))).toBe('B\n')
  })

  it('已撤销 / 过期授权的路径不读取', async () => {
    const project = temp('nioma-proj-')
    writeFileSync(join(project, 'a.txt'), 'A\n')
    const { io, readCalls } = countingIo()
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project, { expiresAt: Date.now() - 1000 })],
      cwd: project,
      paths: ['a.txt'],
      io,
    })
    expect(readCalls).toEqual([])
    expect(snapshot.skipped[0]?.reason).toBe('expired')
  })

  it('超大文件与二进制文件不提供内容；已删除 / 不可读文件返回 null', async () => {
    const project = temp('nioma-proj-')
    writeFileSync(join(project, 'big.txt'), 'x'.repeat(2048))
    writeFileSync(join(project, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: project,
      paths: ['big.txt', 'bin.dat', 'missing.txt', 'folder'],
      maxBytes: 128,
    })
    expect(snapshot.probe.readFile(join(project, 'big.txt'))).toBeNull()
    expect(snapshot.probe.readFile(join(project, 'bin.dat'))).toBeNull()
    expect(snapshot.probe.readFile(join(project, 'missing.txt'))).toBeNull()
    expect(snapshot.probe.readFile(join(project, 'folder'))).toBeNull()
  })

  it('无法读取的文件（权限/IO 失败）返回 null 而不抛错', async () => {
    const project = temp('nioma-proj-')
    writeFileSync(join(project, 'a.txt'), 'A\n')
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: project,
      paths: ['a.txt'],
      io: {
        readText: async () => {
          throw new Error('EACCES: permission denied')
        },
      },
    })
    expect(snapshot.probe.readFile(join(project, 'a.txt'))).toBeNull()
  })

  it('被审批 / 授权拒绝的文件路径不会在 outcome 汇总阶段被读取', async () => {
    const project = temp('nioma-proj-')
    const outside = temp('nioma-other-')
    const target = join(outside, 'secret.txt')
    writeFileSync(target, 'top-secret\n')
    const steps = [
      {
        name: 'edit',
        status: 'error',
        input: { path: target, edits: [{ oldText: 'old', newText: 'top-secret' }] },
        output: 'PATH_OUTSIDE_GRANT: 路径超出授权目录，拒绝访问',
      },
    ]
    // 不先看 input 读文件：只按步骤收集候选路径并建立受限快照。
    const { io, readCalls } = countingIo()
    const snapshot = await createAuthorizedEvidenceSnapshot({
      grants: [grant(project)],
      cwd: project,
      paths: collectEvidenceProbePaths(steps),
      io,
    })
    expect(readCalls).toEqual([])
    const outcome = summarizeTurnOutcome(steps, { cwd: project, probe: snapshot.probe })
    // 磁盘上确实存在 newText，但未授权文件既不能被读取也不能因此判为已恢复。
    expect(readFileSync(target, 'utf8')).toContain('top-secret')
    expect(outcome.unresolvedFailures).toBe(1)
  })
})
