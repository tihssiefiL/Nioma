/**
 * 第二十轮 E131–E140：多 Agent 并发文件冲突、调度并发、取消/异常恢复、
 * 子上下文成本、重复委派治理、批次汇总与端到端交付验收。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AgentGrant, DelegationOutcome } from '@nioma/protocol'
import { DelegationService, type DelegationRuntime } from '../../../apps/desktop/src/main/services/delegation-service'
import { DelegationConcurrencyGovernor } from '../../../apps/desktop/src/main/services/delegation-governor'
import { FileWriteCoordinator, createFileCoordination } from '../../../apps/desktop/src/main/services/file-coordination'
import { createGrantedReadTool } from '../../../apps/desktop/src/main/services/granted-tools'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
} from '../../../apps/desktop/src/main/services/granted-write-tools'
import { MemoryStore } from '../../../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../../../apps/desktop/src/main/services/project-session-store'
import { SessionLog } from '../../../apps/desktop/src/main/services/session-log'
import { readonlyChildToolPolicy } from '../../../apps/desktop/src/main/services/child-session-policy'
import {
  trimChildMemories,
  trimChildSkills,
  trimChildTodos,
} from '../../../apps/desktop/src/main/services/child-context'
import type { ChannelService } from '../../../apps/desktop/src/main/services/channel-service'
import type { SkillStore } from '../../../apps/desktop/src/main/services/skill-store'
import type { ProjectTodoStore } from '../../../apps/desktop/src/main/services/project-todo-store'
import type { SessionTaskStore } from '../../../apps/desktop/src/main/services/session-task-store'
import type { AttachmentService } from '../../../apps/desktop/src/main/services/attachment-service'
import type { Round20ScenarioResult } from './round20-resume-memory-scenarios'

const temps: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

export function cleanupRound20MultiAgentTemps(): void {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
}

function scenario(
  id: string,
  title: string,
  checks: Array<{ id: string; passed: boolean; detail: string }>,
  notes: string[] = [],
): Round20ScenarioResult {
  return {
    id,
    title,
    category: 'product-mechanism',
    status: checks.every((c) => c.passed) ? 'passed' : 'failed',
    checks,
    notes,
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

type Callable = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<unknown>
}

function grant(root: string, mode: 'read' | 'write' = 'write'): AgentGrant {
  return { root, mode, source: 'project', grantedAt: 0 }
}

function toolsFor(root: string, coordination: ReturnType<typeof createFileCoordination>) {
  const read = createGrantedReadTool([grant(root)], pi, coordination.tracker) as unknown as Callable
  const write = createGrantedWriteTool([grant(root)], new ChangeCollector(), pi, undefined, coordination) as unknown as Callable
  const edit = createGrantedEditTool([grant(root)], new ChangeCollector(), pi, undefined, coordination) as unknown as Callable
  return { read, write, edit }
}

interface StartCall {
  sessionId: string
  input: string
}

interface FakeRuntime extends DelegationRuntime {
  starts: StartCall[]
  cancelled: string[]
}

function makeDelegation(limits?: Partial<import('../../../apps/desktop/src/main/services/delegation-governor').DelegationLimits>) {
  const root = tempDir('nioma-r20-ma-')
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
  const runtime: FakeRuntime = {
    starts: [],
    cancelled: [],
    startRun: async (input) => {
      runtime.starts.push({ sessionId: input.sessionId, input: input.input })
      return { runId: `run-${input.sessionId}` }
    },
    cancelRun: async (runId) => {
      runtime.cancelled.push(runId)
    },
  }
  let seq = 0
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
    ...(limits ? { limits } : {}),
  })
  return { root, projectRoot, store, service, runtime, parentId: parent.id }
}

export const round20MultiAgentRunners: Array<() => Promise<Round20ScenarioResult>> = [
  async () => {
    const root = tempDir('nioma-r20-file-')
    const file = join(root, 'shared.ts')
    const other = join(root, 'independent.ts')
    writeFileSync(file, 'base\n')
    writeFileSync(other, 'other\n')
    const coordinator = new FileWriteCoordinator()
    const a = toolsFor(root, createFileCoordination('run-a', coordinator))
    const b = toolsFor(root, createFileCoordination('run-b', coordinator))
    await a.read.execute('r1', { path: file })
    await b.read.execute('r2', { path: file })
    await a.write.execute('w1', { path: file, content: 'A\n' })
    let conflict = false
    try {
      await b.write.execute('w2', { path: file, content: 'B\n' })
    } catch (error) {
      conflict = /FILE_WRITE_CONFLICT/.test(String(error))
    }
    // 独立文件并发写互不阻塞
    const independent = await Promise.allSettled([
      a.edit.execute('e1', { path: other, edits: [{ oldText: 'other', newText: 'OTHER-A' }] }),
      b.read.execute('r3', { path: other }),
    ])
    return scenario('E131', '并发文件冲突保护：旧版本整文件覆盖被拒，独立文件可并行', [
      { id: 'E131-conflict', passed: conflict && readFileSync(file, 'utf8') === 'A\n', detail: `conflict=${conflict} content=${readFileSync(file, 'utf8').trim()}` },
      { id: 'E131-independent', passed: independent.every((item) => item.status === 'fulfilled'), detail: independent.map((i) => i.status).join(',') },
      { id: 'E131-lock-released', passed: coordinator.activeLockCount() === 0, detail: `locks=${coordinator.activeLockCount()}` },
    ])
  },
  async () => {
    const governor = new DelegationConcurrencyGovernor({
      maxGlobal: 2,
      maxGlobalMultiParent: 2,
      maxPerParent: 2,
      maxPerProject: 2,
    })
    const d = (childId: string, parent: string, extra: Record<string, unknown> = {}) => ({
      childId,
      parentRunId: `run-${parent}`,
      parentSessionId: parent,
      projectId: 'p1',
      ...extra,
    })
    await governor.acquire(d('c1', 'pa'))
    await governor.acquire(d('c2', 'pa'))
    let c3Started = false
    const c3 = governor.acquire(d('c3', 'pb')).then(() => {
      c3Started = true
    })
    await settle()
    const queuedBefore = governor.queuedCount()
    const queuedWhileFull = queuedBefore === 1 && !c3Started
    governor.release('c1')
    await c3
    const maxObserved = governor.stats().maxObservedActive
    governor.release('c2')
    governor.release('c3')
    // 写路径冲突：同一文件声明写路径的两任务不得并行
    await governor.acquire(d('hold', 'pc', { writePaths: ['src/a.ts'] }))
    let conflictReason: string | undefined
    const blocked = governor.acquire(d('dup', 'pd', { writePaths: ['src/a.ts'] }), {
      onQueued: (reason) => {
        conflictReason = reason
      },
    })
    await settle()
    governor.cancelQueued('dup')
    await blocked.catch(() => undefined)
    governor.release('hold')
    governor.reset()
    return scenario('E132', '调度并发边界：有界准入、排队与写路径冲突不并行', [
      { id: 'E132-queued', passed: queuedWhileFull, detail: `queued=${queuedBefore}` },
      { id: 'E132-admitted-after-release', passed: c3Started && maxObserved <= 2, detail: `c3=${c3Started} max=${maxObserved}` },
      { id: 'E132-write-conflict-reason', passed: conflictReason === 'file-write-conflict', detail: String(conflictReason) },
      { id: 'E132-reset', passed: governor.activeCount() === 0 && governor.queuedCount() === 0, detail: `active=${governor.activeCount()}` },
    ])
  },
  async () => {
    const h = makeDelegation({ maxGlobal: 1, maxGlobalMultiParent: 1, maxPerParent: 4, maxPerProject: 4 })
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '任务一' }, { task: '任务二' }],
    })
    await settle()
    const startedBefore = h.runtime.starts.length
    await h.service.cancelForRun('parent-run')
    // 已启动的子任务被运行时取消后回报 stopped
    const runningStart = h.runtime.starts[0]
    if (runningStart) {
      h.service.handleRunFinished({
        runId: `run-${runningStart.sessionId}`,
        sessionId: runningStart.sessionId,
        status: 'stopped',
        text: '',
      })
    }
    const outcomes = await pending
    await settle()
    return scenario('E133', '父子任务取消：排队任务不复活、运行中任务被取消', [
      { id: 'E133-only-one-started', passed: startedBefore === 1, detail: `started=${startedBefore}` },
      { id: 'E133-cancelled-run', passed: h.runtime.cancelled.length === 1, detail: `cancelled=${h.runtime.cancelled.length}` },
      { id: 'E133-both-stopped', passed: outcomes.every((o) => o.status === 'stopped'), detail: outcomes.map((o) => o.status).join(',') },
      { id: 'E133-no-revive', passed: h.runtime.starts.length === 1 && h.service.activeChildCount() === 0, detail: `starts=${h.runtime.starts.length}` },
    ])
  },
  async () => {
    const h = makeDelegation({ maxGlobal: 1, maxGlobalMultiParent: 1, maxPerParent: 4, maxPerProject: 4 })
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-timeout',
      items: [{ task: '任务一' }, { task: '任务二' }],
      timeoutMs: 5,
    })
    const outcomes = await pending
    const afterTimeout = {
      active: h.service.activeChildCount(),
      queued: h.service.queuedChildCount(),
    }
    // 异常退出清理后仍可重新派发
    h.service.resetRuntimeState()
    const next = h.service.delegate({ sessionId: h.parentId, runId: 'parent-next', items: [{ task: '任务三' }] })
    await settle()
    const startedNext = h.runtime.starts.length
    const child = h.runtime.starts[startedNext - 1]
    if (child) {
      h.service.handleRunFinished({ runId: `run-${child.sessionId}`, sessionId: child.sessionId, status: 'done', text: 'ok' })
    }
    const nextOutcomes = await next
    return scenario('E134', '超时与异常恢复：资源释放后可继续派发', [
      { id: 'E134-timeout-settles', passed: outcomes.some((o) => o.status === 'timeout' || o.status === 'stopped'), detail: outcomes.map((o) => o.status).join(',') },
      { id: 'E134-released', passed: afterTimeout.active === 0 && afterTimeout.queued === 0, detail: JSON.stringify(afterTimeout) },
      { id: 'E134-after-reset', passed: startedNext === 2 && nextOutcomes.every((o) => o.status === 'done'), detail: `starts=${startedNext} next=${nextOutcomes.map((o) => o.status).join(',')}` },
    ])
  },
  async () => {
    const items = [
      { text: '项目规则 B', projectId: 'p1', updatedAt: 1 },
      { text: '项目规则 A', projectId: 'p1', updatedAt: 2 },
      { text: '全局规则', updatedAt: 3 },
      { text: '   ', updatedAt: 9 },
    ]
    const kept = trimChildMemories(items, { maxEntries: 5, maxChars: 60 })
    const bounded = trimChildMemories([{ text: 'x'.repeat(200), projectId: 'p1' }], { maxChars: 32 })
    const todos = trimChildTodos([
      { text: 'done', done: true },
      { text: 'open-1', done: false },
      { text: 'open-2', done: false },
    ], 1)
    const skills = trimChildSkills([{ name: 's', description: 'd'.repeat(400) }])
    const description = (skills[0] as { description?: string }).description ?? ''
    return scenario('E135', '子 Agent 上下文成本：项目优先、预算有界、只保留未完成待办、技能描述截断', [
      { id: 'E135-project-first', passed: kept[0]?.projectId === 'p1' && kept[1]?.projectId === 'p1' && kept[2]?.text === '全局规则', detail: kept.map((k) => k.text).join('|') },
      { id: 'E135-empty-dropped', passed: !kept.some((k) => k.text.trim().length === 0), detail: `count=${kept.length}` },
      { id: 'E135-budget', passed: bounded.length === 0, detail: `bounded=${bounded.length}` },
      { id: 'E135-todos-skills', passed: todos.length === 1 && todos[0]?.text === 'open-1' && description.length <= 201 && description.endsWith('…'), detail: `${todos.map((t) => t.text).join(',')}; desc=${description.length}` },
    ])
  },
  async () => {
    const policy = readonlyChildToolPolicy({ deny: ['custom'] })
    const deny = policy.deny ?? []
    return scenario('E136', '只读子 Agent 工具策略：写与记忆写工具禁用，memory_list 保留', [
      { id: 'E136-write-denied', passed: deny.includes('write') && deny.includes('edit') && deny.includes('bash'), detail: deny.join(',') },
      { id: 'E136-memory-deny', passed: deny.includes('memory_add') && deny.includes('memory_update') && deny.includes('memory_delete'), detail: deny.join(',') },
      { id: 'E136-memory-list-kept', passed: !deny.includes('memory_list'), detail: deny.join(',') },
      { id: 'E136-caller-append', passed: deny.includes('custom'), detail: deny.join(',') },
    ])
  },
  async () => {
    const h = makeDelegation()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-dup',
      items: [{ task: '统计文件数' }, { task: '统计文件数' }],
    })
    await settle()
    const started = h.runtime.starts.length
    const child = h.runtime.starts[0]
    if (child) {
      h.service.handleRunFinished({ runId: `run-${child.sessionId}`, sessionId: child.sessionId, status: 'done', text: '42' })
    }
    const outcomes = await pending
    return scenario('E137', '重复委派治理：同批次等价任务只执行一次并标注复用', [
      { id: 'E137-single-start', passed: started === 1, detail: `starts=${started}` },
      { id: 'E137-reused', passed: outcomes.length === 2 && outcomes[0]?.childSessionId === outcomes[1]?.childSessionId && !!outcomes[1]?.deduplicatedFrom, detail: JSON.stringify(outcomes.map((o) => o.deduplicatedFrom ?? null)) },
      { id: 'E137-output', passed: outcomes.every((o) => o.output === '42'), detail: outcomes.map((o) => o.output).join('|') },
    ])
  },
  async () => {
    const root = tempDir('nioma-r20-mem-')
    const store = new MemoryStore(join(root, 'memory.json'))
    const removed = store.add({ text: '删除前的项目约定', source: 'user', projectId: 'p1' })
    const disabled = store.add({ text: '失效的全局偏好', source: 'user', confirmedAt: 1 })
    store.remove(removed.id)
    store.invalidate(disabled.id)
    const active = store.add({ text: '保留的项目约定', source: 'user', projectId: 'p1' })
    const result = (await import('../../../apps/desktop/src/main/services/memory-retrieval')).selectMemoriesForInjection(
      store.all(),
      { sessionId: 'child', projectId: 'p1' },
      '',
      { scopeOnly: true },
    )
    const texts = result.items.map((i) => i.text)
    return scenario('E138', '记忆删除/失效后不再注入（含子 Agent 作用域继承）', [
      { id: 'E138-removed', passed: !texts.includes('删除前的项目约定'), detail: texts.join('|') },
      { id: 'E138-invalidated', passed: !texts.includes('失效的全局偏好'), detail: texts.join('|') },
      { id: 'E138-active', passed: texts.includes(active.text), detail: texts.join('|') },
    ])
  },
  async () => {
    const h = makeDelegation()
    const outcomesPromise = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-batch',
      items: [
        { task: '修改 A 文件', acceptance: { changedFiles: ['src/a.ts'] } },
        { task: '修改 B 文件', acceptance: { changedFiles: ['src/b.ts'] } },
      ],
    })
    await settle()
    for (const start of [...h.runtime.starts]) {
      const isA = start.input.includes('A 文件')
      h.service.handleRunFinished({
        runId: `run-${start.sessionId}`,
        sessionId: start.sessionId,
        status: 'done',
        text: isA ? 'A 完成' : 'B 完成',
        outcome: {
          toolFailureCount: 0,
          unresolvedFailures: isA ? 0 : 1,
          unresolvedTools: isA ? [] : ['edit'],
          unresolvedDetails: [],
          verification: 'not-run',
        },
        changes: [{ path: isA ? 'src/a.ts' : 'src/b.ts' }],
      })
    }
    const outcomes = await outcomesPromise
    const meta = h.service.consumeBatch('parent-batch') as { children: Array<{ status: string; delivery?: { status: string } }> } | null
    const childStatuses = (meta?.children ?? []).map((child) => `${child.status}/${child.delivery?.status ?? 'none'}`)
    return scenario('E139', '父子任务结果一致性：未解决失败不得按成功完成交付', [
      { id: 'E139-outcome-status', passed: outcomes[1]?.status === 'failed', detail: outcomes.map((o) => o.status).join(',') },
      { id: 'E139-delivery', passed: outcomes[0]?.delivery?.status === 'verified' && outcomes[1]?.delivery?.status !== 'verified', detail: outcomes.map((o) => o.delivery?.status ?? 'none').join(',') },
      { id: 'E139-batch-consistent', passed: childStatuses.length === 2 && childStatuses[1]?.startsWith('failed'), detail: childStatuses.join('|') },
    ])
  },
  async () => {
    const h = makeDelegation()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-e2e',
      items: [
        { task: '实现模块 A', writePaths: ['src/a.ts'], acceptance: { changedFiles: ['src/a.ts'] } },
        { task: '实现模块 B', writePaths: ['src/b.ts'], acceptance: { changedFiles: ['src/b.ts'] } },
      ],
    })
    await settle()
    const started = h.runtime.starts.length
    // 两个子任务都在运行中时同时结算（模拟并行完成）
    for (const start of [...h.runtime.starts]) {
      const isA = start.input.includes('模块 A')
      h.service.handleRunFinished({
        runId: `run-${start.sessionId}`,
        sessionId: start.sessionId,
        status: 'done',
        text: isA ? '模块 A 已实现' : '模块 B 已实现',
        outcome: { toolFailureCount: 0, unresolvedFailures: 0, unresolvedTools: [], unresolvedDetails: [], verification: 'not-run' },
        changes: [{ path: isA ? 'src/a.ts' : 'src/b.ts' }],
      })
    }
    const outcomes: DelegationOutcome[] = await pending
    const verified = outcomes.filter((item) => item.delivery?.status === 'verified').length
    const stats = h.service.concurrencyStats()
    return scenario('E140', '端到端多 Agent：并行实现不同文件、交付验收与汇总一致', [
      { id: 'E140-parallel', passed: started === 2, detail: `starts=${started}` },
      { id: 'E140-verified', passed: verified === 2, detail: outcomes.map((o) => o.delivery?.status ?? 'none').join(',') },
      { id: 'E140-files', passed: outcomes.every((o) => (o.delivery?.changedFiles.length ?? 0) === 1), detail: outcomes.map((o) => o.delivery?.changedFiles.join('+') ?? '').join(',') },
      { id: 'E140-stats', passed: stats.active === 0 && stats.queued === 0 && stats.started === 2, detail: JSON.stringify(stats) },
    ])
  },
]
