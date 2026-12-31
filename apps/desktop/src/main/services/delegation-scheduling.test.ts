import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DelegationTask } from '@nioma/protocol'
import type { AttachmentService } from './attachment-service'
import type { ChannelService } from './channel-service'
import { DelegationService, MAX_CHILDREN_PER_PARENT } from './delegation-service'
import { decideDelegation } from './delegation-policy'
import type { DelegationLimits } from './delegation-governor'
import { MemoryStore } from './memory-store'
import { ProjectSessionStore } from './project-session-store'
import { SessionLog } from './session-log'
import type { ProjectTodoStore } from './project-todo-store'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function harness(options: { limits?: Partial<DelegationLimits>; projects?: number; parentsPerProject?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nioma-sched-'))
  roots.push(root)
  const store = new ProjectSessionStore(join(root, 'projects.json'))
  const starts: Array<{ sessionId: string; runId: string; input: string }> = []
  const cancelled: string[] = []
  let seq = 0
  const runtime = {
    startRun: async (input: { sessionId: string; input: string }) => {
      const runId = `run-${input.sessionId}`
      starts.push({ sessionId: input.sessionId, runId, input: input.input })
      return { runId }
    },
    cancelRun: async (runId: string) => {
      cancelled.push(runId)
    },
  }
  const service = new DelegationService({
    store,
    sessionLog: new SessionLog(join(root, 'sessions')),
    runtime,
    channels: {
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
    } as unknown as ChannelService,
    memory: new MemoryStore(join(root, 'memory.json')),
    skills: { catalogForSession: () => [] } as unknown as SkillStore,
    todos: { list: () => [] } as unknown as ProjectTodoStore,
    tasks: { list: () => [] } as unknown as SessionTaskStore,
    attachments: { generatedRoot: (id: string) => join(root, 'gen', id) } as unknown as AttachmentService,
    newId: () => `child-${++seq}`,
    ...(options.limits ? { limits: options.limits } : {}),
  })
  const projects: Array<{ id: string; root: string }> = []
  const parents: Array<{ projectId: string; parentId: string }> = []
  const projectCount = options.projects ?? 1
  for (let p = 0; p < projectCount; p += 1) {
    const projectRoot = join(root, `project-${p}`)
    mkdirSync(projectRoot, { recursive: true })
    const project = store.createProject({ name: `Demo-${p}`, root: projectRoot })
    projects.push({ id: project.id, root: projectRoot })
    const parentsPerProject = options.parentsPerProject ?? 1
    for (let i = 0; i < parentsPerProject; i += 1) {
      const parent = store.createSession({
        projectId: project.id,
        title: `主会话-${p}-${i}`,
        channelId: 'ch-1',
        modelId: 'm-1',
        mode: 'agent',
      })
      parents.push({ projectId: project.id, parentId: parent.id })
    }
  }
  return {
    root,
    store,
    service,
    runtime,
    starts,
    cancelled,
    projects,
    parents,
    parentId: parents[0]!.parentId,
    projectRoot: projects[0]!.root,
  }
}

async function settle(ms = 5): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function tick(): Promise<void> {
  await settle(0)
  await settle(0)
}

// 只读任务会先异步读取入口版本基线，启动时机受磁盘 I/O 影响，不能靠固定 tick 断言。
async function waitForStarts(h: ReturnType<typeof harness>, count: number): Promise<void> {
  await vi.waitFor(() => expect(h.starts).toHaveLength(count), { interval: 10, timeout: 5_000 })
}

function finish(h: ReturnType<typeof harness>, childSessionId: string, status = 'done', text = 'ok') {
  h.service.handleRunFinished({
    runId: `run-${childSessionId}`,
    sessionId: childSessionId,
    status,
    text,
  })
}

async function finishAllRunning(h: ReturnType<typeof harness>): Promise<void> {
  const active = new Set<string>()
  for (const start of h.starts) active.add(start.sessionId)
  for (const id of active) {
    if (!h.service.concurrencyStats().activeByParent) continue
    finish(h, id)
  }
  await tick()
}

describe('D4a/D4b 确定性委派决策', () => {
  it('简单单任务/小修改默认给出 single 软建议，不硬拒绝合法委派', async () => {
    const singleRead = decideDelegation({ taskCount: 1, taskRoles: ['explore'] })
    expect(singleRead.decision).toBe('single')
    const singleWrite = decideDelegation({ taskCount: 1, taskRoles: ['implement'] })
    expect(singleWrite.decision).toBe('single')
    const explicit = decideDelegation({ taskCount: 1, taskRoles: ['explore'], userRequestedDelegation: true })
    expect(explicit.decision).toBe('delegate')
    // 运行时仍允许显式单任务委派（软引导不拒绝）
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p1',
      items: [{ task: '读取 a.txt' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    expect(h.starts).toHaveLength(1)
    expect(h.service.peekBatch('p1')?.decision).toBe('single')
    finish(h, h.starts[0]!.sessionId)
    await expect(pending).resolves.toHaveLength(1)
  })

  it('子会话递归委派被决策层与运行层同时拒绝；资源/预算不足返回 limited/blocked', () => {
    expect(decideDelegation({ taskCount: 1, parentIsChild: true }).decision).toBe('blocked')
    expect(decideDelegation({ taskCount: 3, budgetExhausted: true }).decision).toBe('blocked')
    expect(decideDelegation({ taskCount: 3, activeGlobal: 3, maxGlobal: 4 }).decision).toBe('limited')
    expect(decideDelegation({ taskCount: 3, hasDependencies: true }).decision).toBe('sequential')
  })

  it('独立任务给出 parallel；存在同文件写入冲突时给出 sequential', () => {
    const parallel = decideDelegation({ taskCount: 3, taskRoles: ['explore', 'explore', 'explore'] })
    expect(parallel.decision).toBe('parallel')
    expect(parallel.concurrency).toBe(3)
    const sequential = decideDelegation({ taskCount: 2, hasPathConflict: true })
    expect(sequential.decision).toBe('sequential')
  })
})

describe('D4c/D4d/D4g 独立任务并发与只读共享', () => {
  it('三个独立只读分析任务并行启动，决策记录为 parallel', async () => {
    const h = harness()
    const tasks: DelegationTask[] = ['a.ts', 'b.ts', 'c.ts'].map((file) => ({
      task: `分析 ${file}`,
      role: 'explore',
      readPaths: [file],
    }))
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-c',
      items: tasks,
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 3)
    expect(h.service.peekBatch('p-c')?.decision).toBe('parallel')
    expect(h.service.concurrencyStats().maxObservedActive).toBe(3)
    for (const start of h.starts) finish(h, start.sessionId)
    await expect(pending).resolves.toHaveLength(3)
    expect(h.service.concurrencyStats().active).toBe(0)
  })

  it('三个独立模块修改（不同写入路径）并行执行', async () => {
    const h = harness()
    const tasks: DelegationTask[] = ['src/a.ts', 'src/b.ts', 'src/c.ts'].map((file) => ({
      task: `修改 ${file}`,
      role: 'implement',
      writePaths: [file],
    }))
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-d',
      items: tasks,
      policy: { writeScope: 'project-write' },
    })
    await tick()
    expect(h.starts).toHaveLength(3)
    for (const start of h.starts) finish(h, start.sessionId)
    await expect(pending).resolves.toHaveLength(3)
  })

  it('多个任务只读同一文件可以并行；一读一写则串行', async () => {
    const h = harness()
    const reads = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-g',
      items: [
        { task: '读取一', role: 'explore', readPaths: ['shared.txt'] },
        { task: '读取二', role: 'explore', readPaths: ['shared.txt'] },
      ],
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 2)
    for (const start of h.starts) finish(h, start.sessionId)
    await reads
    await tick()

    const h2 = harness()
    const mixed = h2.service.delegateWith({
      sessionId: h2.parentId,
      runId: 'p-g2',
      items: [
        { task: '写入', role: 'implement', writePaths: ['shared.txt'] },
        { task: '读取', role: 'explore', readPaths: ['shared.txt'] },
      ],
      policy: { writeScope: 'project-write' },
    })
    await waitForStarts(h2, 1)
    expect(h2.service.queuedChildCount()).toBe(1)
    finish(h2, h2.starts[0]!.sessionId)
    await waitForStarts(h2, 2)
    finish(h2, h2.starts[1]!.sessionId)
    await mixed
  })
})

describe('D4e 任务依赖调度', () => {
  it('单链依赖：A 完成后 B 才启动，B 完成后 C 才启动', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-e',
      items: [
        { task: '分析', taskId: 'A', role: 'explore', readPaths: ['a.ts'] },
        { task: '实现', taskId: 'B', dependsOn: ['A'], role: 'implement', writePaths: ['a.ts'] },
        { task: '验证', taskId: 'C', dependsOn: ['B'], role: 'verify' },
      ],
      policy: { writeScope: 'project-write' },
    })
    await waitForStarts(h, 1)
    expect(h.service.peekBatch('p-e')?.children.map((child) => child.status)).toEqual([
      'running',
      'queued',
      'queued',
    ])
    finish(h, h.starts[0]!.sessionId)
    await waitForStarts(h, 2)
    finish(h, h.starts[1]!.sessionId)
    await waitForStarts(h, 3)
    finish(h, h.starts[2]!.sessionId)
    const outcomes = await pending
    expect(outcomes.map((item) => item.status)).toEqual(['done', 'done', 'done'])
    expect(outcomes.map((item) => item.taskId)).toEqual(['A', 'B', 'C'])
    expect(h.service.concurrencyStats().active).toBe(0)
  })

  it('多任务汇合 + 部分提前完成：A/B 独立，C 等 A+B，D 只等 A（A 完成即启动 D）', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-join',
      items: [
        { task: 'A', taskId: 'A', role: 'explore', readPaths: ['a.ts'] },
        { task: 'B', taskId: 'B', role: 'explore', readPaths: ['b.ts'] },
        { task: 'C 汇合', taskId: 'C', dependsOn: ['A', 'B'], role: 'implement' },
        { task: 'D 只等 A', taskId: 'D', dependsOn: ['A'], role: 'implement' },
      ],
      policy: { writeScope: 'project-write' },
    })
    await waitForStarts(h, 2)
    const taskInput = new Map(h.starts.map((start) => [start.input, start.sessionId]))
    const startOf = (marker: string) => [...taskInput.entries()].find(([input]) => input.includes(`【任务】\n${marker}`))?.[1]
    const childA = startOf('A')!
    const childB = startOf('B')!
    finish(h, childA)
    await waitForStarts(h, 3)
    // A 完成后 D 启动；C 仍在等 B。
    const taskCStarted = h.starts.some((start) => start.input.includes('【任务】\nC 汇合'))
    const taskDStarted = h.starts.some((start) => start.input.includes('【任务】\nD 只等 A'))
    expect(taskDStarted).toBe(true)
    expect(taskCStarted).toBe(false)
    finish(h, childB)
    await waitForStarts(h, 4)
    finish(h, h.starts[2]!.sessionId)
    finish(h, h.starts[3]!.sessionId)
    const outcomes = await pending
    expect(outcomes.every((item) => item.status === 'done')).toBe(true)
  })

  it('D4q/D4r 前置失败：依赖任务 blocked 不启动，无关任务继续完成', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-q',
      items: [
        { task: 'A 前置', taskId: 'A', role: 'explore' },
        { task: 'B 依赖 A', taskId: 'B', dependsOn: ['A'], role: 'implement' },
        { task: 'C 独立', taskId: 'C', role: 'explore' },
      ],
      policy: { writeScope: 'project-write' },
    })
    await tick()
    expect(h.starts).toHaveLength(2)
    const childA = h.starts.find((start) => start.input.includes('A 前置'))!.sessionId
    const childC = h.starts.find((start) => start.input.includes('C 独立'))!.sessionId
    finish(h, childA, 'failed', '失败')
    await tick()
    // B 从未启动；C 正常完成
    expect(h.starts.some((start) => start.input.includes('B 依赖 A'))).toBe(false)
    finish(h, childC)
    const outcomes = await pending
    expect(outcomes[0]?.status).toBe('failed')
    expect(outcomes[1]?.status).toBe('blocked')
    expect(outcomes[1]?.delivery?.status).toBe('blocked')
    expect(outcomes[1]?.blockedReason ?? outcomes[1]?.diagnostic).toContain('前置任务 A')
    expect(outcomes[2]?.status).toBe('done')
    expect(h.service.concurrencyStats().active).toBe(0)
  })

  it('D4p 循环依赖、缺失依赖、重复 taskId 在启动前拒绝', async () => {
    const h = harness()
    const cases: DelegationTask[][] = [
      [
        { task: 'A', taskId: 'A', dependsOn: ['B'] },
        { task: 'B', taskId: 'B', dependsOn: ['A'] },
      ],
      [{ task: 'A', taskId: 'A', dependsOn: ['missing'] }],
      [
        { task: 'A', taskId: 'dup' },
        { task: 'B', taskId: 'dup' },
      ],
      [{ task: 'A', taskId: 'self', dependsOn: ['self'] }],
    ]
    for (const [index, items] of cases.entries()) {
      await expect(
        h.service.delegateWith({
          sessionId: h.parentId,
          runId: `p-bad-${index}`,
          items,
          policy: { writeScope: 'readonly' },
        }),
      ).rejects.toThrow(/DELEGATION_PLAN_INVALID/)
    }
    expect(h.starts).toHaveLength(0)
    expect(h.service.activeChildCount()).toBe(0)
  })
})

describe('D4f/D4i/D4j/D4k/D4m 文件冲突与并发行列治理', () => {
  it('D4f 同一文件写入冲突：不会同时启动，前者完成后后者才启动', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'p-f',
      items: [
        { task: '修改一', taskId: 'W1', role: 'implement', writePaths: ['src/shared.ts'] },
        { task: '修改二', taskId: 'W2', role: 'implement', writePaths: ['src/shared.ts'] },
      ],
      policy: { writeScope: 'project-write' },
    })
    await tick()
    expect(h.starts).toHaveLength(1)
    const batch = h.service.peekBatch('p-f')
    expect(batch?.children.find((child) => child.status === 'queued')?.queueReason).toBe('file-write-conflict')
    expect(h.service.peekBatch('p-f')?.decision).toBe('sequential')
    finish(h, h.starts[0]!.sessionId)
    await tick()
    expect(h.starts).toHaveLength(2)
    finish(h, h.starts[1]!.sessionId)
    const outcomes = await pending
    expect(outcomes.map((item) => item.status)).toEqual(['done', 'done'])
    expect(outcomes[1]?.queueWaitMs).toBeGreaterThanOrEqual(0)
  })

  it('D4h/D4i/D4t 两个父任务超过全局上限：有界排队、两父都获得调度、总活跃不超过上限', async () => {
    const h = harness({ limits: { maxGlobal: 4, maxGlobalMultiParent: 3, maxPerProject: 4 } })
    const p1 = h.parents[0]!.parentId
    const p2 = h.store.createSession({
      projectId: h.projects[0]!.id,
      title: '第二父会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const first = h.service.delegateWith({
      sessionId: p1,
      runId: 'run-p1',
      items: Array.from({ length: MAX_CHILDREN_PER_PARENT }, (_, i) => ({
        task: `父1任务${i}`,
        taskId: `p1-${i}`,
        role: 'explore',
        readPaths: [`p1-${i}.ts`],
      })),
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 4) // 单父可占满全局 4 个子任务槽位（运行时另留 2 个前台槽位）
    const second = h.service.delegateWith({
      sessionId: p2,
      runId: 'run-p2',
      items: Array.from({ length: 3 }, (_, i) => ({
        task: `父2任务${i}`,
        taskId: `p2-${i}`,
        role: 'explore',
        readPaths: [`p2-${i}.ts`],
      })),
      policy: { writeScope: 'readonly' },
    })
    await tick()
    // 全局上限为 3（两个活跃父任务），第二父暂时排队
    expect(h.starts.length).toBeLessThanOrEqual(4)
    expect(h.service.concurrencyStats().active).toBeLessThanOrEqual(4)
    expect(h.service.queuedChildCount()).toBeGreaterThan(0)
    // 完成一个运行中子任务后，公平性应让排队中的第二父获得槽位
    const runningP1 = h.starts.find((start) => start.input.includes('父1任务'))!.sessionId
    finish(h, runningP1)
    await tick()
    expect(h.service.concurrencyStats().active).toBeLessThanOrEqual(4)
    expect(h.service.concurrencyStats().activeByParent[p2] ?? 0).toBeGreaterThanOrEqual(1)
    // 逐步完成所有任务
    for (let round = 0; round < 20; round += 1) {
      const activeSessions = [...new Set(h.starts.map((start) => start.sessionId))].filter((id) => {
        const child = h.service.peekBatch('run-p1')?.children.find((c) => c.childSessionId === id) ??
          h.service.peekBatch('run-p2')?.children.find((c) => c.childSessionId === id)
        return child?.status === 'running'
      })
      if (activeSessions.length === 0) break
      for (const id of activeSessions) finish(h, id)
      await tick()
    }
    const outcomes1 = await first
    const outcomes2 = await second
    expect(outcomes1.every((item) => item.status === 'done')).toBe(true)
    expect(outcomes2.every((item) => item.status === 'done')).toBe(true)
    expect(h.service.concurrencyStats().active).toBe(0)
    expect(h.service.concurrencyStats().maxObservedActive).toBeLessThanOrEqual(4)
  })

  it('D4j/D4k 取消父任务：排队任务被取消后不会在资源释放时重新启动，运行中任务被取消', async () => {
    const h = harness({ limits: { maxGlobal: 1, maxGlobalMultiParent: 1 } })
    const p2 = h.store.createSession({
      projectId: h.projects[0]!.id,
      title: '第二父会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const first = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'run-one',
      items: [{ task: '占位任务', taskId: 'X', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    expect(h.starts).toHaveLength(1)
    const second = h.service.delegateWith({
      sessionId: p2,
      runId: 'run-two',
      items: [
        { task: '排队任务1', taskId: 'Y1', role: 'explore' },
        { task: '排队任务2', taskId: 'Y2', role: 'explore' },
      ],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    expect(h.service.queuedChildCount()).toBe(2)
    await h.service.cancelForRun('run-two')
    const outcomes2 = await second
    expect(outcomes2.map((item) => item.status)).toEqual(['stopped', 'stopped'])
    expect(h.service.queuedChildCount()).toBe(0)
    // 释放第一个槽位后，被取消的排队任务绝不能重新启动
    const beforeCount = h.starts.length
    finish(h, h.starts[0]!.sessionId)
    await tick()
    expect(h.starts.length).toBe(beforeCount)
    await expect(first).resolves.toHaveLength(1)
    expect(h.service.concurrencyStats().active).toBe(0)

    // 运行中任务取消
    const h2 = harness()
    const running = h2.service.delegateWith({
      sessionId: h2.parentId,
      runId: 'run-k',
      items: [{ task: '运行中', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    await h2.service.cancelForRun('run-k')
    expect(h2.cancelled).toHaveLength(1)
    finish(h2, h2.starts[0]!.sessionId, 'stopped')
    const outcomes = await running
    expect(outcomes[0]?.status).toBe('stopped')
    expect(h2.service.concurrencyStats().active).toBe(0)
  })

  it('D4m 子任务超时后释放资源，下一批次可正常启动', async () => {
    const h = harness()
    const timedOut = await h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'run-timeout',
      items: [{ task: '超时任务', role: 'explore' }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 10,
    })
    expect(timedOut[0]?.status).toBe('timeout')
    expect(h.cancelled).toHaveLength(1)
    expect(h.service.concurrencyStats().active).toBe(0)
    expect(h.service.activeChildCount()).toBe(0)
    const next = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'run-after-timeout',
      items: [{ task: '后续任务', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    expect(h.starts).toHaveLength(2)
    finish(h, h.starts[1]!.sessionId)
    await expect(next).resolves.toHaveLength(1)
  })

  it('D4s 运行时异常清理：resetRuntimeState 回收占用与队列，后续可重新启动', async () => {
    const h = harness({ limits: { maxGlobal: 1, maxGlobalMultiParent: 1 } })
    const p2 = h.store.createSession({
      projectId: h.projects[0]!.id,
      title: '第二父',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const first = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r1',
      items: [{ task: '占用', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    const second = h.service.delegateWith({
      sessionId: p2,
      runId: 'r2',
      items: [{ task: '排队', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    expect(h.service.concurrencyStats().active + h.service.concurrencyStats().queued).toBe(2)
    h.service.resetRuntimeState()
    const [o1, o2] = await Promise.all([first, second])
    expect(o1.every((item) => item.status === 'failed')).toBe(true)
    expect(o2.every((item) => item.status === 'failed')).toBe(true)
    expect(h.service.concurrencyStats().active).toBe(0)
    expect(h.service.concurrencyStats().queued).toBe(0)
    expect(h.service.activeChildCount()).toBe(0)
  })
})

describe('D4n/D4o 重复委派治理与文件版本变化', () => {
  it('同批次完全重复任务只执行一次，结果复用并标注来源', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'run-dup-batch',
      items: [
        { task: '读取 src/a.ts', role: 'explore', readPaths: ['src/a.ts'], writePaths: [] },
        { task: '读取 src/a.ts', role: 'explore', readPaths: ['src/a.ts'], writePaths: [] },
      ],
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 1)
    finish(h, h.starts[0]!.sessionId, 'done', '内容 A')
    const outcomes = await pending
    expect(outcomes).toHaveLength(2)
    expect(outcomes[0]?.status).toBe('done')
    expect(outcomes[1]?.status).toBe('done')
    expect(outcomes[1]?.deduplicatedFrom).toBe(outcomes[0]?.childSessionId)
    expect(outcomes[1]?.output).toBe('内容 A')
  })

  it('运行中等价任务重复派发被拒绝；完成后文件未变拒绝，文件变化后允许重新执行', async () => {
    const h = harness()
    writeFileSync(join(h.projectRoot, 'src.ts'), 'v1\n')
    const task = { task: '检查 src.ts', role: 'explore' as const, readPaths: ['src.ts'] }
    const first = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r-dup-1',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 1)
    const expectDuplicate = async (runId: string): Promise<void> => {
      let duplicateError: unknown
      try {
        await h.service.delegateWith({
          sessionId: h.parentId,
          runId,
          items: [task],
          policy: { writeScope: 'readonly' },
        })
      } catch (error) {
        duplicateError = error
      }
      expect(duplicateError).toBeInstanceOf(Error)
      expect((duplicateError as Error).message).toMatch(/DELEGATION_DUPLICATE/)
    }
    await expectDuplicate('r-dup-2')
    finish(h, h.starts[0]!.sessionId, 'done', 'v1')
    await first
    await expectDuplicate('r-dup-3')
    // 文件版本变化后允许重新委派
    writeFileSync(join(h.projectRoot, 'src.ts'), 'v2\n')
    const retry = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r-dup-4',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 2)
    finish(h, h.starts[1]!.sessionId, 'done', 'v2')
    await expect(retry).resolves.toHaveLength(1)
  })

  it('失败/取消后的等价任务允许重新执行；不同任务文本不误判为重复', async () => {
    const h = harness()
    const failFirst = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r-fail-1',
      items: [{ task: '检查 A', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    finish(h, h.starts[0]!.sessionId, 'failed', 'error')
    await failFirst
    const retry = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r-fail-2',
      items: [{ task: '检查 A', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    expect(h.starts).toHaveLength(2)
    finish(h, h.starts[1]!.sessionId, 'done', 'ok')
    await retry

    // 语义相近但文本不同（且路径不同）不会被误判重复
    const a = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r-diff-1',
      items: [{ task: '读取 A 文件', role: 'explore', readPaths: ['a.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    await tick()
    const b = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'r-diff-2',
      items: [{ task: '读取 B 文件', role: 'explore', readPaths: ['b.ts'] }],
      policy: { writeScope: 'readonly' },
    })
    await waitForStarts(h, 4)
    finish(h, h.starts[2]!.sessionId)
    finish(h, h.starts[3]!.sessionId)
    await Promise.all([a, b])
  })
})
