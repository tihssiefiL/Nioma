import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import {
  FileAccessTracker,
  FileWriteCoordinator,
  atomicWriteFile,
  createFileCoordination,
} from './file-coordination'
import { createGrantedReadTool } from './granted-tools'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
  hashContent,
} from './granted-write-tools'
import { describeToolFailureRecovery } from './tool-recovery'
import type { WorkspaceGrant } from './workspace'

const dirs: string[] = []
function temp(prefix = 'nioma-fc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function grant(root: string, mode: 'read' | 'write' = 'write'): WorkspaceGrant {
  return { root, mode, source: 'project', grantedAt: 0 }
}

type Callable = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<unknown>
}

function toolsFor(root: string, coordination: ReturnType<typeof createFileCoordination>) {
  const read = createGrantedReadTool([grant(root)], pi, coordination.tracker) as unknown as Callable
  const write = createGrantedWriteTool(
    [grant(root)],
    new ChangeCollector(),
    pi,
    undefined,
    coordination,
  ) as unknown as Callable
  const edit = createGrantedEditTool(
    [grant(root)],
    new ChangeCollector(),
    pi,
    undefined,
    coordination,
  ) as unknown as Callable
  return { read, write, edit }
}

describe('多 Agent 并发文件冲突保护', () => {
  it('F1/F2：两个子 Agent 都读取旧版本后分别写入，后写者冲突且不静默覆盖', async () => {
    const root = temp()
    const file = join(root, 'a.txt')
    writeFileSync(file, 'base\n')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    const b = toolsFor(root, createFileCoordination('run-b', coordinator))

    await a.read.execute('r1', { path: file })
    await b.read.execute('r2', { path: file })
    await a.write.execute('w1', { path: file, content: 'A-change\n' })
    await expect(b.write.execute('w2', { path: file, content: 'B-change\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(file, 'utf8')).toBe('A-change\n')
  })

  it('F3：父 Agent 与子 Agent 同时修改同一文件，基于旧版本的整文件覆盖被拒绝', async () => {
    const root = temp()
    const file = join(root, 'a.txt')
    writeFileSync(file, 'base\n')
    const coordinator = new FileWriteCoordinator()
    const parent = toolsFor(root, createFileCoordination('parent-run', coordinator))
    const child = toolsFor(root, createFileCoordination('child-run', coordinator))
    await parent.read.execute('r1', { path: file })
    await child.read.execute('r2', { path: file })
    await child.write.execute('w1', { path: file, content: 'child\n' })
    await expect(parent.write.execute('w2', { path: file, content: 'parent\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(file, 'utf8')).toBe('child\n')
  })

  it('F4：两个子 Agent 修改同一文件的不同行都成功（按路径串行化，不丢修改）', async () => {
    const root = temp()
    const file = join(root, 'lines.txt')
    writeFileSync(file, 'line1\nline2\nline3\nline4\n')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    const b = toolsFor(root, createFileCoordination('run-b', coordinator))
    await Promise.all([
      a.edit.execute('e1', { path: file, edits: [{ oldText: 'line1', newText: 'LINE1' }] }),
      b.edit.execute('e2', { path: file, edits: [{ oldText: 'line4', newText: 'LINE4' }] }),
    ])
    expect(readFileSync(file, 'utf8')).toBe('LINE1\nline2\nline3\nLINE4\n')
  })

  it('F5：两个子 Agent 修改同一文件的相同区域，后者失败而不是静默覆盖', async () => {
    const root = temp()
    const file = join(root, 'same.txt')
    writeFileSync(file, 'value = 1\n')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    const b = toolsFor(root, createFileCoordination('run-b', coordinator))
    const results = await Promise.allSettled([
      a.edit.execute('e1', { path: file, edits: [{ oldText: 'value = 1', newText: 'value = 2' }] }),
      b.edit.execute('e2', { path: file, edits: [{ oldText: 'value = 1', newText: 'value = 3' }] }),
    ])
    const fulfilled = results.filter((item) => item.status === 'fulfilled')
    const rejected = results.filter((item) => item.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    // 只保留一个合法结果，绝不同时丢失成混合内容。
    expect(['value = 2\n', 'value = 3\n']).toContain(readFileSync(file, 'utf8'))
  })

  it('F6：write 整文件覆盖与 edit 并发时不会静默覆盖对方已完成的修改', async () => {
    const root = temp()
    const file = join(root, 'mix.txt')
    writeFileSync(file, 'alpha\nbeta\n')
    const coordinator = new FileWriteCoordinator()
    const writer = createFileCoordination('writer-run', coordinator)
    const editor = createFileCoordination('editor-run', coordinator)
    const w = toolsFor(root, writer)
    const e = toolsFor(root, editor)
    // writer 在 edit 之前启动（没有 read）：edit 完成后 writer 的旧内容覆盖必须被拒绝。
    await new Promise((resolve) => setTimeout(resolve, 5))
    await e.edit.execute('e1', { path: file, edits: [{ oldText: 'alpha', newText: 'ALPHA' }] })
    await expect(w.write.execute('w1', { path: file, content: 'rewritten\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(file, 'utf8')).toBe('ALPHA\nbeta\n')
  })

  it('F7：多个子 Agent 同时创建同一文件，只有一方成功，其他冲突', async () => {
    const root = temp()
    const file = join(root, 'new.txt')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    const b = toolsFor(root, createFileCoordination('run-b', coordinator))
    const results = await Promise.allSettled([
      a.write.execute('w1', { path: file, content: 'from-a\n' }),
      b.write.execute('w2', { path: file, content: 'from-b\n' }),
    ])
    const fulfilled = results.filter((item) => item.status === 'fulfilled')
    const rejected = results.filter((item) => item.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(['from-a\n', 'from-b\n']).toContain(readFileSync(file, 'utf8'))
  })

  it('F8：读取后被外部编辑器修改，写回旧内容被拒绝', async () => {
    const root = temp()
    const file = join(root, 'external.txt')
    writeFileSync(file, 'v1\n')
    const coordinator = new FileWriteCoordinator()
    const run = toolsFor(root, createFileCoordination('run-a', coordinator))
    await run.read.execute('r1', { path: file })
    writeFileSync(file, 'v2-external\n')
    await expect(run.write.execute('w1', { path: file, content: 'v1\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(file, 'utf8')).toBe('v2-external\n')
  })

  it('F9：文件读取后删除或重命名，继续写入被拒绝', async () => {
    const root = temp()
    const file = join(root, 'gone.txt')
    writeFileSync(file, 'x\n')
    const coordinator = new FileWriteCoordinator()
    const run = toolsFor(root, createFileCoordination('run-a', coordinator))
    await run.read.execute('r1', { path: file })
    unlinkSync(file)
    await expect(run.write.execute('w1', { path: file, content: 'back\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
  })

  it('F10：同一文件通过软链接与真实路径访问使用同一协调键', async () => {
    const root = temp()
    const file = join(root, 'real.txt')
    const link = join(root, 'link.txt')
    writeFileSync(file, 'v1\n')
    symlinkSync(file, link)
    const coordinator = new FileWriteCoordinator()
    const b = toolsFor(root, createFileCoordination('run-b', coordinator))
    // 通过软链接读取（协调键应归一到真实路径）
    await b.read.execute('r1', { path: link })
    // 通过真实路径被外部修改
    writeFileSync(file, 'v2\n')
    await expect(b.write.execute('w1', { path: link, content: 'v1\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(file, 'utf8')).toBe('v2\n')
  })

  it('F11：取消/异常后释放锁，排队与取消不会泄漏', async () => {
    const coordinator = new FileWriteCoordinator()
    const key = '/tmp/nioma-fake-lock-path'
    const controller = new AbortController()
    let release!: () => void
    const hold = coordinator.withFileLock([key], undefined, () => new Promise<void>((resolve) => {
      release = resolve
    }))
    const queued = coordinator.withFileLock([key], controller.signal, async () => 'never')
    controller.abort()
    await expect(queued).rejects.toThrow()
    release()
    await hold
    expect(coordinator.activeLockCount()).toBe(0)
    // 异常后也释放
    await expect(
      coordinator.withFileLock([key], undefined, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(coordinator.activeLockCount()).toBe(0)
  })

  it('F12：独立文件并发执行不被全局锁串行化；协调状态有界', async () => {
    const coordinator = new FileWriteCoordinator({ maxLastWrites: 2 })
    const started: number[] = []
    const task = (path: string, ms: number) =>
      coordinator.withFileLock([path], undefined, async () => {
        started.push(Date.now())
        await new Promise((resolve) => setTimeout(resolve, ms))
      })
    const t0 = Date.now()
    await Promise.all([task('/tmp/fc-a', 80), task('/tmp/fc-b', 80)])
    const elapsed = Date.now() - t0
    // 并行应显著小于串行 160ms（放宽阈值避免 CI 抖动）。
    expect(elapsed).toBeLessThan(150)
    const now = Date.now()
    coordinator.recordWrite('/tmp/fc-a', 'r1', now)
    coordinator.recordWrite('/tmp/fc-b', 'r1', now)
    coordinator.recordWrite('/tmp/fc-c', 'r1', now)
    expect(coordinator.lastWrite('/tmp/fc-a')).toBeUndefined()
    expect(coordinator.lastWrite('/tmp/fc-c')).toBeDefined()

    const tracker = new FileAccessTracker({ maxEntries: 2 })
    tracker.observe('/a', '1')
    tracker.observe('/b', '2')
    tracker.observe('/c', '3')
    expect(tracker.observedVersion('/a')).toBeUndefined()
    expect(tracker.observedVersion('/c')).toBe('3')
  })

  it('冲突错误是可恢复的结构化错误，不自动覆盖且指引重新读取', async () => {
    const root = temp()
    const file = join(root, 'a.txt')
    writeFileSync(file, 'v1\n')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    await a.read.execute('r1', { path: file })
    writeFileSync(file, 'v2\n')
    await expect(a.write.execute('w1', { path: file, content: 'v1\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    const recovery = describeToolFailureRecovery(
      'write',
      'FILE_WRITE_CONFLICT: 文件已被其他会话或外部修改，已拒绝覆盖；请重新读取最新内容后再修改',
    )
    expect(recovery).toMatchObject({ recoverable: true, kind: 'recoverable-retry-after-refresh' })
    expect(recovery.hint).toContain('重新读取')
    expect(readFileSync(file, 'utf8')).toBe('v2\n')
  })

  it('写入内容与磁盘一致时视为无变化，不误报冲突', async () => {
    const root = temp()
    const file = join(root, 'same.txt')
    writeFileSync(file, 'same\n')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    await a.read.execute('r1', { path: file })
    // 外部改成一致内容不会发生，这里模拟其他运行写入相同内容后的再次写同内容。
    writeFileSync(file, 'other\n')
    await a.write.execute('w1', { path: file, content: 'other\n' })
    expect(readFileSync(file, 'utf8')).toBe('other\n')
  })

  it('原子写入成功且不留下临时文件', async () => {
    const root = temp()
    const file = join(root, 'atomic.txt')
    writeFileSync(file, 'old\n')
    await atomicWriteFile(file, 'new\n')
    expect(readFileSync(file, 'utf8')).toBe('new\n')
    const names = readdirSync(root)
    expect(names).toEqual(['atomic.txt'])
    expect(hashContent('new\n')).toBeTruthy()
  })
})
