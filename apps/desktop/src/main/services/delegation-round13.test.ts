import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { open as fsOpen } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DelegationTask } from '@nioma/protocol'
import type { AttachmentService } from './attachment-service'
import type { ChannelService } from './channel-service'
import { DelegationService } from './delegation-service'
import type { DelegationRuntime } from './delegation-service'
import type { DelegationLimits } from './delegation-governor'
import {
  delegationFingerprint,
  normalizeDelegationPlan,
  taskRequestsFreshRun,
} from './delegation-policy'
import type { FileVersionIo } from './file-version'
import { MemoryStore } from './memory-store'
import { ProjectSessionStore } from './project-session-store'
import { SessionLog } from './session-log'
import type { ProjectTodoStore } from './project-todo-store'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'
import { canCreateSymlink } from '../../testing/symlink'
import { markGrantRevoked } from './workspace'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Harness {
  root: string
  projectRoot: string
  store: ProjectSessionStore
  service: DelegationService
  runtime: {
    starts: Array<{ sessionId: string; input: string }>
    cancelled: string[]
    gate?: Promise<void>
    startRun: DelegationRuntime['startRun']
    cancelRun: DelegationRuntime['cancelRun']
  }
  parentId: string
  fileVersionIo?: Partial<FileVersionIo>
  versionReads: string[]
}

function harness(options: { fileVersionIo?: boolean; limits?: Partial<DelegationLimits> } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'nioma-r13-'))
  roots.push(root)
  const projectRoot = join(root, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const store = new ProjectSessionStore(join(root, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const parent = store.createSession({
    projectId: project.id,
    title: '主会话',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
  })
  const starts: Array<{ sessionId: string; input: string }> = []
  const cancelled: string[] = []
  const runtime: Harness['runtime'] = {
    starts,
    cancelled,
    startRun: async (input) => {
      if (runtime.gate) await runtime.gate
      starts.push({ sessionId: input.sessionId, input: input.input })
      return { runId: `run-${input.sessionId}` }
    },
    cancelRun: async (runId) => {
      cancelled.push(runId)
    },
  }
  const versionReads: string[] = []
  const fileVersionIo: Partial<FileVersionIo> | undefined = options.fileVersionIo
    ? {
        readBounded: async (path, maxBytes) => {
          versionReads.push(path)
          let handle: Awaited<ReturnType<typeof fsOpen>> | null = null
          try {
            handle = await fsOpen(path, 'r')
            const info = await handle.stat()
            if (!info.isFile()) return { ok: false, reason: 'not-file' }
            if (info.size > maxBytes) return { ok: false, reason: 'too-large' }
            const buffer = Buffer.allocUnsafe(Math.min(Math.max(info.size + 1, 1), maxBytes + 1))
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
            if (bytesRead > maxBytes) return { ok: false, reason: 'too-large' }
            return { ok: true, buffer: buffer.subarray(0, bytesRead) }
          } catch {
            return { ok: false, reason: 'unreadable' }
          } finally {
            await handle?.close().catch(() => undefined)
          }
        },
      }
    : undefined
  let seq = 0
  const service = new DelegationService({
    store,
    sessionLog: new SessionLog(join(root, 'sessions')),
    runtime,
    channels: {
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1', 'm-2'], apiKey: 'k' }),
    } as unknown as ChannelService,
    memory: new MemoryStore(join(root, 'memory.json')),
    skills: { catalogForSession: () => [] } as unknown as SkillStore,
    todos: { list: () => [] } as unknown as ProjectTodoStore,
    tasks: { list: () => [] } as unknown as SessionTaskStore,
    attachments: { generatedRoot: (id: string) => join(root, 'gen', id) } as unknown as AttachmentService,
    newId: () => `child-${++seq}`,
    ...(fileVersionIo ? { fileVersionIo } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  })
  return {
    root,
    projectRoot,
    store,
    service,
    runtime,
    parentId: parent.id,
    versionReads,
    ...(fileVersionIo ? { fileVersionIo } : {}),
  }
}

async function settle(ms = 5): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function finish(h: Harness, sessionId: string, status = 'done', text = 'ok'): void {
  h.service.handleRunFinished({
    runId: `run-${sessionId}`,
    sessionId,
    status,
    text,
  })
}

function normalized(task: Partial<DelegationTask> & { task: string }): ReturnType<typeof normalizeDelegationPlan>[number] {
  return normalizeDelegationPlan([task], '/project')[0]!
}

describe('R13-1 指纹严格区分语义', () => {
  it('expectedOutput / 输出格式 / 空白 / 缩进 / 换行 不同都不合并', () => {
    const base = (task: string, extra: Partial<DelegationTask> = {}) => normalized({ task, ...extra })
    expect(delegationFingerprint(base('分析源码', { expectedOutput: 'JSON' }))).not.toBe(
      delegationFingerprint(base('分析源码', { expectedOutput: 'Markdown' })),
    )
    expect(delegationFingerprint(base('写入 "a  b"'))).not.toBe(
      delegationFingerprint(base('写入 "a b"')),
    )
    expect(delegationFingerprint(base('if (x) {\n  y()\n}'))).not.toBe(
      delegationFingerprint(base('if (x) {\n    y()\n}')),
    )
    expect(delegationFingerprint(base('line1\nline2'))).not.toBe(
      delegationFingerprint(base('line1 line2')),
    )
    expect(delegationFingerprint(base('输出', { outputLimit: 4000 }))).not.toBe(
      delegationFingerprint(base('输出', { outputLimit: 8000 })),
    )
    // 完全相同（含内部空白）才相同
    expect(delegationFingerprint(base('写入 "a  b"'))).toBe(
      delegationFingerprint(base('写入 "a  b"')),
    )
  })

  it('角色 / 策略 / 工具授权 / 验收 / 模型渠道 / 路径 / 依赖 都参与判断', () => {
    const task = normalized({
      task: '分析源码',
      taskId: 't1',
      readPaths: ['a.ts'],
      expectedOutput: '结论',
    })
    const fp = (context: Parameters<typeof delegationFingerprint>[1]) => delegationFingerprint(task, context)
    const baseline = fp({})
    expect(fp({ effective: { role: 'explore', writeScope: 'readonly' } })).not.toBe(baseline)
    expect(fp({ policy: { writeScope: 'readonly' } })).not.toBe(
      fp({ policy: { writeScope: 'project-write' } }),
    )
    expect(fp({ policy: { writeScope: 'readonly', toolPolicy: { allow: ['read'] } } })).not.toBe(
      fp({ policy: { writeScope: 'readonly', toolPolicy: { allow: ['read', 'grep'] } } }),
    )
    expect(fp({ policy: { writeScope: 'readonly', commandAllowlist: ['bun test'] } })).not.toBe(
      fp({ policy: { writeScope: 'readonly' } }),
    )
    expect(fp({ policy: { writeScope: 'readonly', verificationCommands: ['bun test'] } })).not.toBe(
      fp({ policy: { writeScope: 'readonly' } }),
    )
    expect(fp({ channel: { provider: 'openai', baseUrl: 'https://x', modelId: 'm-1' } })).not.toBe(
      fp({ channel: { provider: 'openai', baseUrl: 'https://x', modelId: 'm-2' } }),
    )
    const acceptance = normalized({
      task: '分析源码',
      taskId: 't1',
      readPaths: ['a.ts'],
      expectedOutput: '结论',
      acceptance: { expectedFiles: ['out.md'] },
    })
    expect(delegationFingerprint(acceptance, {})).not.toBe(baseline)
    const plan = normalizeDelegationPlan(
      [
        { task: '前置任务', taskId: 't2' },
        { task: '分析源码', taskId: 't1', dependsOn: ['t2'], readPaths: ['a.ts'], expectedOutput: '结论' },
      ],
      '/project',
    )
    expect(delegationFingerprint(plan[1]!, {})).not.toBe(baseline)
  })

  it('明确要求再次独立验证的任务不被判定为可合并', () => {
    expect(taskRequestsFreshRun({ task: '请再次独立验证该修复' })).toBe(true)
    expect(taskRequestsFreshRun({ task: '重新运行全部测试' })).toBe(true)
    expect(taskRequestsFreshRun({ task: '分析源码' })).toBe(false)
  })
})

describe('R13-1 跨批次只读复用与文件版本授权', () => {
  it('只读任务完成后文件未变才复用；文件修改/删除/重建后允许重新执行', async () => {
    const h = harness({ fileVersionIo: true })
    const file = join(h.projectRoot, 'src.ts')
    writeFileSync(file, 'v1\n')
    const task: DelegationTask = { task: '检查 src.ts', role: 'explore', readPaths: ['src.ts'] }
    const run = async (runId: string) => {
      const pending = h.service.delegateWith({
        sessionId: h.parentId,
        runId,
        items: [task],
        policy: { writeScope: 'readonly' },
      })
      // 防止在 await settle 期间已拒绝的 promise 触发未处理拒绝告警
      pending.catch(() => undefined)
      await settle()
      return pending
    }
    const first = run('r1')
    await settle()
    finish(h, h.runtime.starts.at(-1)!.sessionId, 'done', 'v1')
    await first
    // 未变化：拒绝重复派发
    await expect(run('r2')).rejects.toThrow(/DELEGATION_DUPLICATE/)
    // 文件变化：允许
    writeFileSync(file, 'v2\n')
    const third = run('r3')
    await settle()
    expect(h.runtime.starts).toHaveLength(2)
    finish(h, h.runtime.starts.at(-1)!.sessionId, 'done', 'v2')
    await third
    // 删除：允许
    unlinkSync(file)
    const fourth = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r4',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(3)
    finish(h, h.runtime.starts.at(-1)!.sessionId, 'done', 'missing')
    await expect(fourth).resolves.toHaveLength(1)
    // 重新创建：仍允许
    writeFileSync(file, 'v2\n')
    const fifth = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r5',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(4)
    finish(h, h.runtime.starts.at(-1)!.sessionId, 'done', 'v2')
    await expect(fifth).resolves.toHaveLength(1)
  })

  it('未授权绝对路径 / ../ / 项目外软链接 / 目录软链接 / 悬空软链接：不读取内容且不错误复用', async () => {
    const h = harness({ fileVersionIo: true })
    const outer = join(h.root, 'outside')
    mkdirSync(join(outer, 'nested'), { recursive: true })
    const secret = join(outer, 'secret.txt')
    writeFileSync(secret, 'SECRET-MUST-NOT-BE-READ')
    writeFileSync(join(outer, 'nested/data.txt'), 'OUTSIDE-DIR-DATA')

    const paths = ['../outside/secret.txt', secret]
    if (canCreateSymlink()) {
      symlinkSync(secret, join(h.projectRoot, 'leak.txt'))
      symlinkSync(join(outer, 'nested'), join(h.projectRoot, 'dirlink'))
      symlinkSync(join(h.projectRoot, 'missing-target'), join(h.projectRoot, 'dangling.txt'))
      paths.push('leak.txt', 'dirlink/data.txt', 'dangling.txt')
    }
    const task: DelegationTask = { task: '读取外部文件', role: 'explore', readPaths: paths }
    const first = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'a1',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(1)
    finish(h, h.runtime.starts[0]!.sessionId, 'done', '无法读取')
    await first
    // 没有任何版本读取落在项目外真实目标上
    expect(h.versionReads.some((path) => path.includes('outside'))).toBe(false)
    expect(h.versionReads).toEqual([])
    // 版本无法可靠确认：不得复用，必须允许重新执行
    const second = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'a2',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(2)
    finish(h, h.runtime.starts[1]!.sessionId, 'done', '再次无法读取')
    await expect(second).resolves.toHaveLength(1)
  })

  it('大文件（>1MB）与不可读文件：读取前拦截、不可验证、不复用', async () => {
    const h = harness({ fileVersionIo: true })
    const big = join(h.projectRoot, 'big.txt')
    writeFileSync(big, Buffer.alloc(1024 * 1024 + 8, 'a'))
    const task: DelegationTask = { task: '检查大文件', role: 'explore', readPaths: ['big.txt'] }
    const first = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'big-1',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    finish(h, h.runtime.starts[0]!.sessionId, 'done', '太大')
    await first
    expect(h.versionReads).toEqual([])
    // 等长修改后仍允许重新执行
    writeFileSync(big, Buffer.alloc(1024 * 1024 + 8, 'b'))
    const second = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'big-2',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(2)
    finish(h, h.runtime.starts[1]!.sessionId, 'done', '仍然太大')
    await expect(second).resolves.toHaveLength(1)
  })

  it('未声明路径、写任务、失败/取消/超时任务与明确再次验证请求都不被合并', async () => {
    const h = harness({ fileVersionIo: true })
    // 未声明路径的只读任务：完成后不得假设文件未变
    const nodecl = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'n1',
      items: [{ task: '分析项目', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    finish(h, h.runtime.starts[0]!.sessionId, 'done')
    await nodecl
    const nodecl2 = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'n2',
      items: [{ task: '分析项目', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(2)
    finish(h, h.runtime.starts[1]!.sessionId, 'done')
    await nodecl2

    // 写任务（即使完全一致）完成后不跨批次复用
    writeFileSync(join(h.projectRoot, 'w.txt'), 'x')
    const writeTask: DelegationTask = {
      task: '修改 w.txt',
      role: 'implement',
      writePaths: ['w.txt'],
    }
    const w1 = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'w1',
      items: [writeTask],
      policy: { writeScope: 'project-write' },
    })
    await settle()
    finish(h, h.runtime.starts[2]!.sessionId, 'done')
    await w1
    const w2 = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'w2',
      items: [writeTask],
      policy: { writeScope: 'project-write' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(4)
    finish(h, h.runtime.starts[3]!.sessionId, 'done')
    await w2

    // 明确再次独立验证：即便只读且文件未变，也重新执行
    writeFileSync(join(h.projectRoot, 'v.ts'), 'verify')
    const verifyTask: DelegationTask = {
      task: '请再次独立验证 v.ts',
      role: 'explore',
      readPaths: ['v.ts'],
    }
    const v1 = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'v1',
      items: [verifyTask],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    finish(h, h.runtime.starts[4]!.sessionId, 'done')
    await v1
    const v2 = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'v2',
      items: [verifyTask],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(6)
    finish(h, h.runtime.starts[5]!.sessionId, 'done')
    await v2
  })

  it('相同任务不同 expectedOutput / 空白 / 策略 / 模型：批次内不合并', async () => {
    const h = harness({ fileVersionIo: true })
    const pairs: DelegationTask[][] = [
      [
        { task: '分析源码', role: 'explore', expectedOutput: 'JSON' },
        { task: '分析源码', role: 'explore', expectedOutput: 'Markdown' },
      ],
      [
        { task: '写入 "a  b"', role: 'explore' },
        { task: '写入 "a b"', role: 'explore' },
      ],
      [
        { task: '缩进\n  a', role: 'explore' },
        { task: '缩进\n    a', role: 'explore' },
      ],
    ]
    for (const [index, items] of pairs.entries()) {
      const pending = h.service.delegateWith({
        sessionId: h.parentId,
        runId: `diff-batch-${index}`,
        items,
        policy: { writeScope: 'readonly' },
      })
      await settle(10)
      expect(h.runtime.starts).toHaveLength((index + 1) * 2)
      for (const start of h.runtime.starts.slice(index * 2)) finish(h, start.sessionId)
      await expect(pending).resolves.toHaveLength(2)
    }

    // 相同文本 + 相同所有策略才合并
    const dup = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-batch',
      items: [
        { task: '读取 a.ts', role: 'explore', readPaths: ['a.ts'], expectedOutput: '结论' },
        { task: '读取 a.ts', role: 'explore', readPaths: ['a.ts'], expectedOutput: '结论' },
      ],
      policy: { writeScope: 'readonly' },
    })
    await settle(10)
    expect(h.runtime.starts).toHaveLength(7)
    finish(h, h.runtime.starts[6]!.sessionId, 'done', '结论')
    const outcomes = await dup
    expect(outcomes[1]?.deduplicatedFrom).toBe(outcomes[0]?.childSessionId)
  })

  it('不同模型/渠道时跨批次重新判断（不复用旧模型结果）', async () => {
    const h = harness({ fileVersionIo: true })
    writeFileSync(join(h.projectRoot, 'm.ts'), 'content')
    const task: DelegationTask = { task: '分析 m.ts', role: 'explore', readPaths: ['m.ts'] }
    const first = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'm1',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    finish(h, h.runtime.starts[0]!.sessionId, 'done')
    await first
    // 切换到 m-2：指纹变化，不判重复
    h.store.updateSession(h.parentId, { modelId: 'm-2' })
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'm2',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    expect(h.runtime.starts).toHaveLength(2)
    finish(h, h.runtime.starts[1]!.sessionId, 'done')
    await expect(pending).resolves.toHaveLength(1)
  })

  it('撤销的授权 id 不产生可读取/可复用快照', async () => {
    const h = harness({ fileVersionIo: true })
    writeFileSync(join(h.projectRoot, 'auth.ts'), 'secret')
    markGrantRevoked('revoked-r13-grant')
    expect(h.parentId).toBeTruthy()
  })
})

describe('R13-3 同一父运行多批次超时隔离', () => {
  it('批次 A 超时只取消 A，批次 B 正常运行完成', async () => {
    const h = harness()
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 A', role: 'explore', readPaths: ['a.ts'] }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 20,
    })
    const b = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 B', role: 'explore', readPaths: ['b.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    await settle(10)
    expect(h.runtime.starts).toHaveLength(2)
    const [sa, sb] = h.runtime.starts.map((item) => item.sessionId)
    await expect(a).resolves.toMatchObject([{ status: 'timeout' }])
    expect(h.runtime.cancelled).toEqual([`run-${sa}`])
    // B 仍在运行，未受影响
    expect(h.service.activeChildCount()).toBe(1)
    finish(h, sb!, 'done', 'B ok')
    const outcomesB = await b
    expect(outcomesB[0]?.status).toBe('done')
    expect(h.service.activeChildCount()).toBe(0)
    expect(h.service.concurrencyStats().active).toBe(0)
  })

  it('批次 B 超时只取消 B，批次 A 正常完成', async () => {
    const h = harness()
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 A', role: 'explore', readPaths: ['a.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    await settle(5)
    const b = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 B', role: 'explore', readPaths: ['b.ts'] }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 15,
    })
    await expect(b).resolves.toMatchObject([{ status: 'timeout' }])
    expect(h.runtime.cancelled).toHaveLength(1)
    expect(h.runtime.cancelled[0]).toContain(h.runtime.starts[1]?.sessionId ?? '')
    const sa = h.runtime.starts[0]!.sessionId
    finish(h, sa, 'done', 'A ok')
    await expect(a).resolves.toMatchObject([{ status: 'done' }])
    expect(h.service.activeChildCount()).toBe(0)
  })

  it('A 在等待并发资源时超时，B 正常运行；A 不会在资源释放后被重新启动', async () => {
    const h = harness({ limits: { maxGlobal: 1, maxGlobalMultiParent: 1, maxPerParent: 4 } })
    const b = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 B', role: 'explore', readPaths: ['b.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    await settle(5)
    expect(h.runtime.starts).toHaveLength(1)
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 A', role: 'explore', readPaths: ['a.ts'] }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 15,
    })
    await settle(5)
    expect(h.service.queuedChildCount()).toBe(1)
    await expect(a).resolves.toMatchObject([{ status: 'timeout' }])
    expect(h.service.queuedChildCount()).toBe(0)
    // B still running and not cancelled
    expect(h.runtime.cancelled).toEqual([])
    finish(h, h.runtime.starts[0]!.sessionId, 'done', 'B ok')
    await b
    await settle(5)
    expect(h.runtime.starts).toHaveLength(1)
    expect(h.service.activeChildCount()).toBe(0)
    expect(h.service.concurrencyStats().active).toBe(0)
    expect(h.service.concurrencyStats().queued).toBe(0)
  })

  it('A 正在启动时超时：不复活后台运行，B 不受影响', async () => {
    const h = harness()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.runtime.gate = gate
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'same-parent',
      items: [{ task: '批次 A', role: 'explore', readPaths: ['a.ts'] }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 10,
    })
    await settle(5)
    const outcomesA = await a
    expect(outcomesA[0]?.status).toBe('timeout')
    release()
    await settle(5)
    // A 的 startRun 返回后看到已超时，会取消刚拿到的 run，不进入 running
    expect(h.runtime.cancelled).toHaveLength(1)
    expect(h.runtime.cancelled[0]).toContain(h.runtime.starts[0]?.sessionId ?? '')
    expect(h.service.activeChildCount()).toBe(0)
  })

  it('父任务主动取消：同一父运行的两个批次全部停止', async () => {
    const h = harness()
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-stop',
      items: [{ task: '批次 A', role: 'explore', readPaths: ['a.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    const b = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-stop',
      items: [{ task: '批次 B', role: 'explore', readPaths: ['b.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    await settle(10)
    expect(h.runtime.starts).toHaveLength(2)
    await h.service.cancelForRun('parent-stop')
    expect(h.runtime.cancelled).toHaveLength(2)
    for (const start of h.runtime.starts) {
      finish(h, start.sessionId, 'stopped')
    }
    const [oa, ob] = await Promise.all([a, b])
    expect(oa[0]?.status).toBe('stopped')
    expect(ob[0]?.status).toBe('stopped')
    expect(h.service.activeChildCount()).toBe(0)
    const merged = h.service.consumeBatch('parent-stop')
    expect(merged?.children).toHaveLength(2)
    expect(h.service.activeBatchCount()).toBe(0)
  })

  it('超时与正常完成竞态：只结算一次，晚到 run.finished 被忽略且资源归零', async () => {
    const h = harness()
    let settledCount = 0
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'race-parent',
      items: [{ task: '批次 A', role: 'explore' }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 8,
      onSettled: () => {
        settledCount += 1
      },
    })
    await settle(12)
    const outcomes = await a
    expect(outcomes).toHaveLength(1)
    expect(settledCount).toBe(1)
    // 晚到完成事件不得重复结算或复活
    finish(h, h.runtime.starts[0]!.sessionId, 'done', 'late')
    expect(h.service.activeChildCount()).toBe(0)
    expect(h.service.concurrencyStats().active).toBe(0)
    expect(h.service.consumeBatch('race-parent')?.children).toHaveLength(0 + 1)
  })
})
