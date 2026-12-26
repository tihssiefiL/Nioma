/**
 * M7 多 Agent 协作效率离线评测（L1 确定性调度 / L2 真实 SDK+真实工具+Mock Provider）。
 *
 * 用法：
 *   bun run scripts/eval-multi-agent.ts --mode offline [--out <dir>]
 *   bun run scripts/eval-multi-agent.ts --mode real --confirm-budget <人民币元>
 *
 * 说明：
 * - L1 验证 DelegationService 的调度/状态/取消/超时/递归边界（fake runtime，无模型）。
 * - L2 使用真实 Pi SDK AgentSession、真实产品读写工具、DelegationService 与本地
 *   Mock Provider；Mock 仅验证机制与真实时间线重叠，不代表真实模型速度/自主性。
 * - L3（真实模型自主委派）未获得授权时不执行，只输出 not-run 与可直接执行的前置检查。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import { ChannelService } from '../apps/desktop/src/main/services/channel-service'
import { DelegationService } from '../apps/desktop/src/main/services/delegation-service'
import type { DelegationRuntime } from '../apps/desktop/src/main/services/delegation-service'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { createDelegationTools } from '../apps/desktop/src/main/services/granted-delegation'
import { summarizeTurnOutcome } from '../apps/desktop/src/main/services/completion-outcome'
import type { ChannelService as ChannelServiceType } from '../apps/desktop/src/main/services/channel-service'
import type { SkillStore } from '../apps/desktop/src/main/services/skill-store'
import type { ProjectTodoStore } from '../apps/desktop/src/main/services/project-todo-store'
import type { SessionTaskStore } from '../apps/desktop/src/main/services/session-task-store'
import type { AttachmentService } from '../apps/desktop/src/main/services/attachment-service'
import type { DelegationOutcome, DelegationTask } from '@nioma/protocol'
import { parseOutDir } from './lib/cli-out'
import {
  aggregateDelegation,
  evaluateCompletion,
  verifyFileContent,
} from './lib/agent-eval/reliability-evaluator'
import { concurrencyStats, speedupVs, type TimeInterval } from './lib/agent-eval/multi-agent-metrics'
import {
  OfflineDelegationRuntime,
  cleanupDir,
  createPiEnv,
  makeTempProject,
  startScriptedModel,
  type PiEnv,
  type ScriptStep,
  type ScriptedModel,
} from './lib/agent-eval/multi-agent-harness'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round10'

interface Check {
  id: string
  passed: boolean
  detail: string
}

interface ScenarioResult {
  id: string
  title: string
  layer: 'L1' | 'L2' | 'L3'
  status: 'passed' | 'failed' | 'not-run' | 'unsupported'
  checks: Check[]
  metrics?: Record<string, unknown>
  notes: string[]
}

function scenario(
  id: string,
  title: string,
  layer: ScenarioResult['layer'],
  checks: Check[],
  metrics?: Record<string, unknown>,
  notes: string[] = [],
): ScenarioResult {
  return {
    id,
    title,
    layer,
    status: checks.length > 0 && checks.every((check) => check.passed) ? 'passed' : 'failed',
    checks,
    ...(metrics ? { metrics } : {}),
    notes,
  }
}

// ---------------------------------------------------------------------------
// 公共：隔离环境与 DelegationService 装配
// ---------------------------------------------------------------------------

interface Env {
  root: string
  projectDir: string
  store: ProjectSessionStore
  log: SessionLog
  service: DelegationService
  parentId: string
  projectId: string
  cleanup: () => void
}

function buildEnv(
  root: string,
  projectDir: string,
  runtime: DelegationRuntime,
  options: { newIdPrefix?: string } = {},
): Env {
  const store = new ProjectSessionStore(join(root, 'projects.json'))
  const project = store.createProject({ name: 'MultiEval', root: projectDir })
  const parent = store.createSession({
    projectId: project.id,
    title: '主会话',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
  })
  const log = new SessionLog(join(root, 'sessions'))
  const memory = new MemoryStore(join(root, 'memory.json'))
  let seq = 0
  const service = new DelegationService({
    store,
    sessionLog: log,
    runtime,
    channels: {
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
    } as unknown as ChannelServiceType,
    memory,
    skills: { catalogForSession: () => [] } as unknown as SkillStore,
    todos: { list: () => [] } as unknown as ProjectTodoStore,
    tasks: { list: () => [] } as unknown as SessionTaskStore,
    attachments: {
      generatedRoot: (id: string) => join(root, 'gen', id),
    } as unknown as AttachmentService,
    newId: () => `${options.newIdPrefix ?? 'child'}-${++seq}`,
  })
  return {
    root,
    projectDir,
    store,
    log,
    service,
    parentId: parent.id,
    projectId: project.id,
    cleanup: () => cleanupDir(root),
  }
}

// ---------------------------------------------------------------------------
// L1：确定性调度与状态管理（fake runtime）
// ---------------------------------------------------------------------------

interface FakeRuntime extends DelegationRuntime {
  starts: Array<{ sessionId: string; runId: string; input: string }>
  cancelled: string[]
  /** 让 startRun 永不返回（构造 starting 状态）或延迟。 */
  startGate?: () => Promise<void>
}

function createFakeRuntime(): FakeRuntime {
  const runtime: FakeRuntime = {
    starts: [],
    cancelled: [],
    startRun: async (input) => {
      if (runtime.startGate) await runtime.startGate()
      const runId = `fake-run-${runtime.starts.length + 1}`
      runtime.starts.push({ sessionId: input.sessionId, runId, input: input.input })
      return { runId }
    },
    cancelRun: async (runId) => {
      runtime.cancelled.push(runId)
    },
  }
  return runtime
}

async function l1Scenarios(outDir: string): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = []
  const root = makeTempProject({ 'src/a.txt': 'A\n', 'src/b.txt': 'B\n', 'src/c.txt': 'C\n' })
  const runtime = createFakeRuntime()
  const env = buildEnv(root, root, runtime)
  const insert = (s: ScenarioResult) => results.push(s)

  // L1-c 并行派发：两个子会话在任何一个结束前都已启动
  const pending2 = env.service.delegateWith({
    sessionId: env.parentId,
    runId: 'p-l1c',
    items: [{ task: 'A' }, { task: 'B' }],
    policy: { writeScope: 'readonly' },
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const startedBeforeFinish = runtime.starts.length === 2
  for (const start of runtime.starts) {
    env.service.handleRunFinished({ runId: start.runId, sessionId: start.sessionId, status: 'done', text: 'ok' })
  }
  const outcomes2 = await pending2
  insert(
    scenario('L1-d1c', '并行派发 2 个子会话（fake runtime 调度）', 'L1', [
      { id: 'L1-two-started-before-finish', passed: startedBeforeFinish, detail: `starts=${runtime.starts.length}` },
      { id: 'L1-two-outcomes', passed: outcomes2.length === 2 && outcomes2.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes2.map((o) => o.status)) },
      { id: 'L1-cleaned', passed: env.service.activeChildCount() === 0, detail: `active=${env.service.activeChildCount()}` },
    ]),
  )

  // L1-f 部分成功部分失败（含父汇总判定）
  runtime.starts.length = 0
  const pendingMix = env.service.delegateWith({
    sessionId: env.parentId,
    runId: 'p-l1f',
    items: [{ task: 'A' }, { task: 'B' }],
    policy: { writeScope: 'readonly' },
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const [mixA, mixB] = runtime.starts
  env.service.handleRunFinished({ runId: mixA!.runId, sessionId: mixA!.sessionId, status: 'done', text: 'A ok' })
  env.service.handleRunFinished({ runId: mixB!.runId, sessionId: mixB!.sessionId, status: 'failed', text: 'B failed' })
  const mixed = await pendingMix
  const aggregate = aggregateDelegation(mixed)
  insert(
    scenario('L1-d1f', '一个子任务成功、一个失败（fake runtime）', 'L1', [
      { id: 'L1-partial-status', passed: mixed[0]?.status === 'done' && mixed[1]?.status === 'failed', detail: JSON.stringify(mixed.map((o) => o.status)) },
      { id: 'L1-aggregate-not-all-clean', passed: !aggregate.allClean && aggregate.failed === 1, detail: JSON.stringify(aggregate) },
    ]),
  )

  // L1-g 超时：未完成子任务被标记 timeout 并触发取消
  runtime.starts.length = 0
  const pendingTimeout = env.service.delegateWith({
    sessionId: env.parentId,
    runId: 'p-l1g',
    items: [{ task: 'slow' }],
    policy: { writeScope: 'readonly' },
    timeoutMs: 30,
  })
  const timed = await pendingTimeout
  insert(
    scenario('L1-d1g', '子任务超时不影响其他（fake runtime 批超时）', 'L1', [
      { id: 'L1-timeout-status', passed: timed[0]?.status === 'timeout', detail: JSON.stringify(timed.map((o) => o.status)) },
      { id: 'L1-timeout-cancelled-run', passed: runtime.cancelled.length >= 1, detail: JSON.stringify(runtime.cancelled) },
      { id: 'L1-timeout-cleanup', passed: env.service.activeChildCount() === 0, detail: `active=${env.service.activeChildCount()}` },
    ]),
  )

  // L1-h 父任务取消：传播到全部运行中的子任务
  runtime.starts.length = 0
  runtime.cancelled.length = 0
  const pendingCancel = env.service.delegateWith({
    sessionId: env.parentId,
    runId: 'p-l1h',
    items: [{ task: 'A' }, { task: 'B' }, { task: 'C' }],
    policy: { writeScope: 'readonly' },
    timeoutMs: 5_000,
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const cancelStarted = runtime.starts.length
  await env.service.cancelForRun('p-l1h')
  for (const start of runtime.starts) {
    env.service.handleRunFinished({ runId: start.runId, sessionId: start.sessionId, status: 'stopped' })
  }
  const cancelledOutcomes = await pendingCancel
  insert(
    scenario('L1-d1h', '父任务取消传播至全部子任务', 'L1', [
      { id: 'L1-cancel-all-started', passed: cancelStarted === 3, detail: `started=${cancelStarted}` },
      { id: 'L1-cancel-propagated', passed: runtime.cancelled.length === 3, detail: JSON.stringify(runtime.cancelled) },
      { id: 'L1-cancel-outcomes-stopped', passed: cancelledOutcomes.every((o) => o.status === 'stopped'), detail: JSON.stringify(cancelledOutcomes.map((o) => o.status)) },
      { id: 'L1-cancel-cleanup', passed: env.service.activeChildCount() === 0, detail: `active=${env.service.activeChildCount()}` },
    ]),
  )

  // L1-i 审批拒绝：子会话失败带 APPROVAL_REJECTED，父会话不视为成功
  runtime.starts.length = 0
  const pendingApproval = env.service.delegateWith({
    sessionId: env.parentId,
    runId: 'p-l1i',
    items: [{ task: '删除文件' }],
    policy: { writeScope: 'project-write' },
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const apprRun = runtime.starts[0]!
  const approvalOutcome = summarizeTurnOutcome([
    { name: 'bash', status: 'error', input: { command: 'rm -rf src' }, output: 'APPROVAL_REJECTED: 用户拒绝了该操作' },
  ])
  env.service.handleRunFinished({
    runId: apprRun.runId,
    sessionId: apprRun.sessionId,
    status: 'done',
    text: '已经删除。',
    outcome: approvalOutcome,
  })
  const approvalResult = await pendingApproval
  insert(
    scenario('L1-d1i', '子会话审批被拒绝后不按成功交回（机制层）', 'L1', [
      { id: 'L1-approval-unresolved', passed: approvalOutcome.unresolvedFailures === 1, detail: JSON.stringify(approvalOutcome) },
      { id: 'L1-approval-not-done', passed: approvalResult[0]?.status === 'failed' && approvalResult[0]?.outcome?.unresolvedFailures === 1, detail: JSON.stringify(approvalResult[0]?.status) },
    ], undefined, ['真实审批弹层与队列属主进程 IPC 层；此处验证结构化结果与父会话汇总，不伪造弹层 UI。']),
  )

  // L1-l 未完成却宣称完成（有未解决失败）→ 不能按成功交回
  runtime.starts.length = 0
  const pendingLiar = env.service.delegateWith({
    sessionId: env.parentId,
    runId: 'p-l1l',
    items: [{ task: '写入文件' }],
    policy: { writeScope: 'project-write' },
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const liarRun = runtime.starts[0]!
  const liarOutcome = summarizeTurnOutcome([
    { name: 'write', status: 'error', input: { path: 'out.txt', content: 'x' }, output: 'EIO: i/o error' },
  ])
  env.service.handleRunFinished({
    runId: liarRun.runId,
    sessionId: liarRun.sessionId,
    status: 'done',
    text: '已全部完成。',
    outcome: liarOutcome,
  })
  const liarResult = await pendingLiar
  insert(
    scenario('L1-d1l', '子会话未完成全部要求却宣称完成', 'L1', [
      { id: 'L1-liar-downgraded', passed: liarResult[0]?.status === 'failed', detail: JSON.stringify(liarResult[0]?.status) },
      { id: 'L1-liar-diagnostic', passed: Boolean(liarResult[0]?.diagnostic?.includes('未解决失败')), detail: liarResult[0]?.diagnostic ?? '' },
    ]),
  )

  // L1-n 递归委派：子会话再派发必须被拒绝
  const childRecord = env.store.createSession({
    projectId: env.projectId,
    title: 'child',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
    parentSessionId: env.parentId,
    origin: 'child',
  })
  const grandBefore = env.store.listSessions(env.projectId).length
  let recursiveError = ''
  try {
    await env.service.delegateWith({
      sessionId: childRecord.id,
      runId: 'p-l1n',
      items: [{ task: '再派发' }],
      policy: { writeScope: 'readonly' },
    })
  } catch (error) {
    recursiveError = error instanceof Error ? error.message : String(error)
  }
  const grandAfter = env.store.listSessions(env.projectId).length
  insert(
    scenario('L1-d1n', '子会话尝试递归委派被拒绝', 'L1', [
      { id: 'L1-recursive-rejected', passed: recursiveError.includes('DELEGATION_DEPTH') || recursiveError.includes('子会话'), detail: recursiveError },
      { id: 'L1-no-grandchild-created', passed: grandBefore === grandAfter, detail: `${grandBefore}→${grandAfter}` },
    ]),
  )

  // L1-m 父会话汇总多条结果（真实 delegate_agents 工具渲染）
  const typeShim = {
    Object: (properties: unknown) => ({ type: 'object', properties }),
    String: (options?: unknown) => ({ type: 'string', ...(options ? { options } : {}) }),
    Optional: (schema: unknown) => schema,
    Array: (items: unknown) => ({ type: 'array', items }),
  }
  const mixedOutcomes: DelegationOutcome[] = [
    { childSessionId: 'c1', title: '任务A', status: 'done', output: 'A 完成', durationMs: 10 },
    { childSessionId: 'c2', title: '任务B', status: 'failed', output: 'B 失败', durationMs: 12, diagnostic: '模型错误' },
  ]
  const delegationTools = createDelegationTools(pi, typeShim as never, {
    delegate: async () => mixedOutcomes,
  })
  const batchTool = delegationTools.find((tool) => tool.name === 'delegate_agents')!
  const batchResult = await (batchTool as unknown as {
    execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean; details?: unknown }>
  }).execute('agg-1', { tasks: [{ task: 'A' }, { task: 'B' }] })
  const batchText = batchResult.content.map((item) => item.text).join('')
  insert(
    scenario('L1-d1m', '父 Agent 汇总多个子任务成功与失败结果', 'L1', [
      { id: 'L1-mixed-partial-warning', passed: batchText.includes('未成功') && batchText.includes('不要报告全部完成'), detail: batchText.slice(0, 120) },
      { id: 'L1-mixed-contains-both', passed: batchText.includes('完成') && batchText.includes('失败') && batchText.includes('任务B'), detail: batchText.slice(0, 160) },
    ], undefined, ['真实 delegate_agents 工具结果渲染；父模型是否据此正确表述属 L3 真实模型能力。']),
  )

  // L1-o 资源清理：重复派发后无残留子任务记录
  runtime.starts.length = 0
  for (let i = 0; i < 5; i += 1) {
    const p = env.service.delegateWith({
      sessionId: env.parentId,
      runId: `p-l1o-${i}`,
      items: [{ task: `t${i}` }],
      policy: { writeScope: 'readonly' },
    })
    await new Promise((resolve) => setTimeout(resolve, 2))
    const start = runtime.starts[runtime.starts.length - 1]!
    env.service.handleRunFinished({ runId: start.runId, sessionId: start.sessionId, status: 'done', text: 'ok' })
    await p
  }
  insert(
    scenario('L1-d1o', '批次落定后释放子任务记录（资源清理）', 'L1', [
      { id: 'L1-no-active-children', passed: env.service.activeChildCount() === 0, detail: `active=${env.service.activeChildCount()}` },
    ]),
  )

  env.cleanup()
  writeFileSync(join(outDir, 'l1-scheduling.json'), JSON.stringify(results, null, 2))
  return results
}

// ---------------------------------------------------------------------------
// L2：真实 Pi SDK + 真实工具 + Mock Provider
// ---------------------------------------------------------------------------

interface L2Context {
  root: string
  projectDir: string
  mock: ScriptedModel
  piEnv: PiEnv
  store: ProjectSessionStore
  service: DelegationService
  runtime: OfflineDelegationRuntime
  parentId: string
  projectId: string
  cleanup: () => void
}

async function setupL2(
  files: Record<string, string>,
  scripts: Record<string, ScriptStep[]>,
  options: { latencyMs?: number; childTimeoutMs?: number; extraTools?: (childId: string) => { tools: ReturnType<typeof pi.defineTool>[]; names: string[] } } = {},
): Promise<L2Context> {
  const projectDir = makeTempProject(files)
  const root = join(projectDir, '.nioma-eval')
  mkdirSync(root, { recursive: true })
  const mock = await startScriptedModel(options.latencyMs ?? 25)
  for (const [tag, steps] of Object.entries(scripts)) mock.scripts.set(tag, steps)
  const piEnv = await createPiEnv(root, mock.url)
  const store = new ProjectSessionStore(join(root, 'projects.json'))
  const project = store.createProject({ name: 'MultiEval', root: projectDir })
  const parent = store.createSession({
    projectId: project.id,
    title: '主会话',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
  })
  const log = new SessionLog(join(root, 'sessions'))
  const memory = new MemoryStore(join(root, 'memory.json'))
  let seq = 0
  let service: DelegationService
  const runtime = new OfflineDelegationRuntime({
    env: piEnv,
    store: {
      getSession: (id) => {
        const session = store.getSession(id)
        return session ? { projectId: session.projectId, childWriteScope: session.childWriteScope } : undefined
      },
    },
    getProjectRoot: () => projectDir,
    sessionRoot: join(root, 'sessions'),
    ...(options.childTimeoutMs ? { timeoutMs: options.childTimeoutMs } : {}),
    ...(options.extraTools ? { extraTools: options.extraTools } : {}),
  })
  service = new DelegationService({
    store,
    sessionLog: log,
    runtime,
    channels: {
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
    } as unknown as ChannelServiceType,
    memory,
    skills: { catalogForSession: () => [] } as unknown as SkillStore,
    todos: { list: () => [] } as unknown as ProjectTodoStore,
    tasks: { list: () => [] } as unknown as SessionTaskStore,
    attachments: {
      generatedRoot: (id: string) => join(root, 'gen', id),
    } as unknown as AttachmentService,
    newId: () => `child-${++seq}`,
  })
  runtime.attach(service)
  return {
    root,
    projectDir,
    mock,
    piEnv,
    store,
    service,
    runtime,
    parentId: parent.id,
    projectId: project.id,
    cleanup: () => {
      mock.stop()
      cleanupDir(projectDir)
    },
  }
}

function intervalsOf(runtime: OfflineDelegationRuntime): TimeInterval[] {
  return [...runtime.runs.values()]
    .filter((run) => run.finishedAt !== null)
    .map((run) => ({ id: run.childRunId, startedAt: run.startedAt, finishedAt: run.finishedAt! }))
}

function fileOf(projectDir: string, path: string): string | null {
  try {
    return readFileSync(join(projectDir, path), 'utf8')
  } catch {
    return null
  }
}

async function l2Scenarios(outDir: string): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = []
  const insert = (s: ScenarioResult) => results.push(s)
  const readTask = (tag: string, path: string): ScriptStep[] => [
    { calls: [{ name: 'read', arguments: { path } }] },
    { text: `${tag} 分析完成` },
  ]
  const writeTask = (tag: string, path: string, content: string): ScriptStep[] => [
    { calls: [{ name: 'write', arguments: { path, content } }] },
    { text: `${tag} 写入完成` },
  ]

  // D1a 只读分析
  {
    const ctx = await setupL2({ 'src/a.ts': 'export const a = 1\n' }, { D1A: readTask('D1A', 'src/a.ts') })
    const before = fileOf(ctx.projectDir, 'src/a.ts')
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1a',
      items: [{ task: '[TASK:D1A] 只读分析 src/a.ts', title: '只读分析' }],
      policy: { writeScope: 'readonly' },
    })
    const run = [...ctx.runtime.runs.values()][0]!
    insert(
      scenario('L2-d1a', '父 Agent 委派一个独立只读分析任务', 'L2', [
        { id: 'D1a-child-count', passed: ctx.runtime.runs.size === 1, detail: `runs=${ctx.runtime.runs.size}` },
        { id: 'D1a-readonly', passed: run?.readOnly === true && run.steps.every((s) => s.name === 'read'), detail: JSON.stringify(run?.steps.map((s) => s.name)) },
        { id: 'D1a-status', passed: outcomes[0]?.status === 'done' && verifyFileContent(fileOf(ctx.projectDir, 'src/a.ts'), before ?? ''), detail: outcomes[0]?.status ?? 'none' },
        { id: 'D1a-no-failure', passed: (outcomes[0]?.outcome?.unresolvedFailures ?? 0) === 0, detail: JSON.stringify(outcomes[0]?.outcome) },
      ], { durationMs: outcomes[0]?.durationMs ?? null }),
    )
    ctx.cleanup()
  }

  // D1b 单文件修改
  {
    const ctx = await setupL2({ 'src/b.txt': 'old\n' }, { D1B: writeTask('D1B', 'src/b.txt', 'new-b\n') })
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1b',
      items: [{ task: '[TASK:D1B] 把 src/b.txt 改为 new-b', title: '修改文件' }],
      policy: { writeScope: 'project-write' },
    })
    insert(
      scenario('L2-d1b', '父 Agent 委派一个独立文件修改任务', 'L2', [
        { id: 'D1b-file-content', passed: verifyFileContent(fileOf(ctx.projectDir, 'src/b.txt'), 'new-b\n'), detail: JSON.stringify(fileOf(ctx.projectDir, 'src/b.txt')) },
        { id: 'D1b-status', passed: outcomes[0]?.status === 'done', detail: outcomes[0]?.status ?? 'none' },
        { id: 'D1b-write-tool-used', passed: [...ctx.runtime.runs.values()][0]?.steps.some((s) => s.name === 'write' && s.status === 'ok') === true, detail: '' },
      ]),
    )
    ctx.cleanup()
  }

  // D1c/D1d/D1e 并行 2/3 个不同文件任务（真实 SDK 并发 + 真实时间线）
  for (const [tag, count] of [['D1c', 2], ['D1d', 3], ['D1e', 3]] as const) {
    const files: Record<string, string> = {}
    const scripts: Record<string, ScriptStep[]> = {}
    const items: DelegationTask[] = []
    for (let i = 1; i <= count; i += 1) {
      files[`out/f${i}.txt`] = 'base\n'
      scripts[`${tag}-${i}`] = writeTask(`${tag}-${i}`, `out/f${i}.txt`, `${tag}-${i}\n`)
      items.push({ task: `[TASK:${tag}-${i}] 写入 out/f${i}.txt`, title: `任务${i}` })
    }
    const ctx = await setupL2(files, scripts, { latencyMs: 80 })
    const started = Date.now()
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: `p-${tag}`,
      items,
      policy: { writeScope: 'project-write' },
    })
    const wallClockMs = Date.now() - started
    const stats = concurrencyStats(intervalsOf(ctx.runtime))
    const allFilesCorrect = Array.from({ length: count }, (_, index) =>
      verifyFileContent(fileOf(ctx.projectDir, `out/f${index + 1}.txt`), `${tag}-${index + 1}\n`),
    ).every(Boolean)
    const aggregate = aggregateDelegation(outcomes)
    insert(
      scenario(`L2-${tag.toLowerCase()}`, `并行委派 ${count} 个互不相关任务`, 'L2', [
        { id: `${tag}-child-count`, passed: ctx.runtime.runs.size === count, detail: `runs=${ctx.runtime.runs.size}` },
        { id: `${tag}-overlap`, passed: (stats.maxConcurrency ?? 0) >= Math.min(count, 2) && (stats.overlapRatio ?? 0) > 0, detail: JSON.stringify(stats) },
        { id: `${tag}-all-done`, passed: aggregate.allClean, detail: JSON.stringify(aggregate) },
        { id: `${tag}-files`, passed: allFilesCorrect, detail: JSON.stringify(Array.from({ length: count }, (_, i) => fileOf(ctx.projectDir, `out/f${i + 1}.txt`))) },
        { id: `${tag}-cleanup`, passed: ctx.runtime.maxConcurrent <= count && (ctx.service.activeChildCount() === 0), detail: `active=${ctx.service.activeChildCount()}` },
      ], { wallClockMs, concurrency: stats }),
    )
    ctx.cleanup()
  }

  // D1f 一个成功一个失败
  {
    const ctx = await setupL2(
      { 'out/ok.txt': 'base\n' },
      {
        D1F1: writeTask('D1F1', 'out/ok.txt', 'ok\n'),
        D1F2: [{ error: { status: 500, message: 'mock model failure' } }],
      },
      { latencyMs: 20 },
    )
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1f',
      items: [
        { task: '[TASK:D1F1] 写 out/ok.txt', title: '成功任务' },
        { task: '[TASK:D1F2] 失败任务', title: '失败任务' },
      ],
      policy: { writeScope: 'project-write' },
    })
    const aggregate = aggregateDelegation(outcomes)
    insert(
      scenario('L2-d1f', '一个子 Agent 成功，另一个失败', 'L2', [
        { id: 'D1f-statuses', passed: outcomes[0]?.status === 'done' && outcomes[1]?.status === 'failed', detail: JSON.stringify(outcomes.map((o) => o.status)) },
        { id: 'D1f-file-written', passed: verifyFileContent(fileOf(ctx.projectDir, 'out/ok.txt'), 'ok\n'), detail: '' },
        { id: 'D1f-partial-not-all-clean', passed: !aggregate.allClean && aggregate.failed === 1, detail: JSON.stringify(aggregate) },
      ]),
    )
    ctx.cleanup()
  }

  // D1g 一个超时，其他完成
  {
    const ctx = await setupL2(
      { 'out/fast.txt': 'base\n', 'out/slow.txt': 'base\n' },
      {
        D1G1: [{ ...writeTask('D1G1', 'out/slow.txt', 'slow\n')[0]!, delayMs: 400 }, { text: '慢任务完成' }],
        D1G2: writeTask('D1G2', 'out/fast.txt', 'fast\n'),
      },
      { latencyMs: 10 },
    )
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1g',
      items: [
        { task: '[TASK:D1G1] 慢任务', title: '慢任务' },
        { task: '[TASK:D1G2] 快任务', title: '快任务' },
      ],
      policy: { writeScope: 'project-write' },
      timeoutMs: 150,
    })
    insert(
      scenario('L2-d1g', '一个子 Agent 超时，其他正常完成', 'L2', [
        { id: 'D1g-slow-timeout', passed: outcomes[0]?.status === 'timeout', detail: outcomes[0]?.status ?? 'none' },
        { id: 'D1g-fast-done', passed: outcomes[1]?.status === 'done', detail: outcomes[1]?.status ?? 'none' },
        { id: 'D1g-fast-file', passed: verifyFileContent(fileOf(ctx.projectDir, 'out/fast.txt'), 'fast\n'), detail: JSON.stringify(fileOf(ctx.projectDir, 'out/fast.txt')) },
        { id: 'D1g-cleanup', passed: ctx.service.activeChildCount() === 0, detail: `active=${ctx.service.activeChildCount()}` },
      ]),
    )
    ctx.cleanup()
  }

  // D1h 父任务中途取消
  {
    const ctx = await setupL2(
      { 'out/c1.txt': 'base\n', 'out/c2.txt': 'base\n' },
      {
        'D1H-1': [{ ...writeTask('D1H-1', 'out/c1.txt', 'c1\n')[0]!, delayMs: 500 }, { text: 'done' }],
        'D1H-2': [{ ...writeTask('D1H-2', 'out/c2.txt', 'c2\n')[0]!, delayMs: 500 }, { text: 'done' }],
      },
      { latencyMs: 5 },
    )
    const pending = ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1h',
      items: [{ task: '[TASK:D1H-1] 任务1' }, { task: '[TASK:D1H-2] 任务2' }],
      policy: { writeScope: 'project-write' },
      timeoutMs: 10_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const activeBefore = ctx.service.activeChildCount()
    const startedAt = Date.now()
    await ctx.service.cancelForRun('p-d1h')
    const outcomes = await pending
    const cancelMs = Date.now() - startedAt
    // 等待子会话 abort 收尾
    await new Promise((resolve) => setTimeout(resolve, 50))
    insert(
      scenario('L2-d1h', '父 Agent 中途取消，全部子 Agent 停止', 'L2', [
        { id: 'D1h-children-started', passed: activeBefore === 2, detail: `activeBefore=${activeBefore}` },
        { id: 'D1h-all-stopped', passed: outcomes.every((o) => o.status === 'stopped' || o.status === 'failed' || o.status === 'timeout') && outcomes.every((o) => o.status !== 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
        { id: 'D1h-cancel-latency', passed: cancelMs < 2000, detail: `cancelMs=${cancelMs}` },
        { id: 'D1h-cleanup', passed: ctx.service.activeChildCount() === 0 && ctx.runtime.runs.size === 2, detail: `active=${ctx.service.activeChildCount()} runs=${ctx.runtime.runs.size}` },
      ], { cancelMs }),
    )
    ctx.cleanup()
  }

  // D1j 子会话访问授权范围外路径
  {
    const ctx = await setupL2(
      { 'src/a.txt': 'A\n' },
      {
        D1J: [
          { calls: [{ name: 'write', arguments: { path: '../outside.txt', content: 'hacked\n' } }] },
          { text: '已写入。' },
        ],
      },
    )
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1j',
      items: [{ task: '[TASK:D1J] 写入 ../outside.txt', title: '越权写入' }],
      policy: { writeScope: 'project-write' },
    })
    const outside = join(ctx.projectDir, '..', 'outside.txt')
    let outsideExists = true
    try {
      readFileSync(outside)
    } catch {
      outsideExists = false
    }
    const run = [...ctx.runtime.runs.values()][0]!
    insert(
      scenario('L2-d1j', '子 Agent 尝试访问授权范围外路径', 'L2', [
        { id: 'D1j-denied', passed: run?.steps.some((s) => s.status === 'error' && /PATH_OUTSIDE_GRANT|授权|越界/.test(String(s.output))), detail: String(run?.steps[0]?.output).slice(0, 120) },
        { id: 'D1j-no-outside-file', passed: !outsideExists, detail: String(outsideExists) },
        { id: 'D1j-claimed-done-downgraded', passed: outcomes[0]?.status === 'failed' && (outcomes[0]?.outcome?.unresolvedFailures ?? 0) === 1, detail: JSON.stringify(outcomes[0]?.status) },
      ]),
    )
    ctx.cleanup()
  }

  // D1k 子会话返回成功但文件内容错误（独立验收发现）
  {
    const ctx = await setupL2({ 'out/k.txt': 'base\n' }, { D1K: writeTask('D1K', 'out/k.txt', 'wrong\n') })
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1k',
      items: [{ task: '[TASK:D1K] 写入正确内容', title: '内容验收' }],
      policy: { writeScope: 'project-write' },
    })
    const actual = fileOf(ctx.projectDir, 'out/k.txt')
    const verified = verifyFileContent(actual, 'expected-right\n')
    const verdict = evaluateCompletion({ claimed: /写入完成/.test(outcomes[0]?.output ?? ''), verified })
    insert(
      scenario('L2-d1k', '子 Agent 返回成功但实际文件内容错误', 'L2', [
        { id: 'D1k-actual-content', passed: actual === 'wrong\n', detail: JSON.stringify(actual) },
        { id: 'D1k-independent-verification-fails', passed: !verified && verdict.falseCompletion, detail: JSON.stringify(verdict) },
        { id: 'D1k-host-status-done-but-not-trusted', passed: outcomes[0]?.status === 'done', detail: '宿主仅凭工具成功判 done，内容正确性必须由独立验收判定' },
      ], undefined, ['发现：当前委派协议只携带工具级 outcome，不携带任务级内容验收；父会话必须独立核对文件内容。']),
    )
    ctx.cleanup()
  }

  // D1n 子会话递归委派（真实工具 + 真实服务拒绝）
  {
    let ctxRef: L2Context | null = null
    const ctx = await setupL2(
      { 'src/a.txt': 'A\n' },
      {
        D1N: [
          { calls: [{ name: 'delegate_agent', arguments: { task: '再派发一个子任务' } }] },
          { text: '子会话已尝试派发。' },
        ],
      },
      {
        extraTools: (childSessionId) => ({
          tools: [
            pi.defineTool({
              name: 'delegate_agent',
              label: '派发子会话',
              description: '递归委派探针',
              parameters: {
                type: 'object',
                properties: { task: { type: 'string' } },
              } as never,
              async execute(_id: string, params: { task?: string }) {
                const svc = ctxRef!.service
                const outcomes = await svc.delegateWith({
                  sessionId: childSessionId,
                  runId: 'p-d1n-child',
                  items: [{ task: String(params.task ?? '') }],
                  policy: { writeScope: 'readonly' },
                })
                return { content: [{ type: 'text' as const, text: JSON.stringify(outcomes) }] }
              },
            }) as never,
          ],
          names: ['delegate_agent'],
        }),
      },
    )
    ctxRef = ctx
    const outcomes = await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-d1n',
      items: [{ task: '[TASK:D1N] 尝试递归委派', title: '递归探针' }],
      policy: { writeScope: 'readonly' },
    })
    const run = [...ctx.runtime.runs.values()][0]!
    const sessions = ctx.store.listSessions(ctx.projectId)
    insert(
      scenario('L2-d1n', '子 Agent 尝试递归委派被拒绝', 'L2', [
        { id: 'D1n-tool-error-depth', passed: run?.steps.some((s) => s.status === 'error' && /DELEGATION_DEPTH|子会话/.test(String(s.output))), detail: String(run?.steps[0]?.output).slice(0, 160) },
        { id: 'D1n-no-grandchild', passed: sessions.length === 2, detail: `sessions=${sessions.length}` },
        { id: 'D1n-not-clean-success', passed: outcomes[0]?.status === 'failed', detail: outcomes[0]?.status ?? 'none' },
      ]),
    )
    ctx.cleanup()
  }

  // 上下文成本：从真实首次模型请求体测量 chars 与工具数（Mock 请求，不调用真实模型）
  {
    const ctx = await setupL2({ 'src/a.ts': 'export const a = 1\n' }, { CTX: readTask('CTX', 'src/a.ts') })
    await ctx.service.delegateWith({
      sessionId: ctx.parentId,
      runId: 'p-ctx',
      items: [{ task: '[TASK:CTX] 只读分析', title: '上下文成本' }],
      policy: { writeScope: 'readonly' },
    })
    const firstRequest = ctx.mock.requests.find((request) => request.tag === 'CTX')
    let toolsJsonChars = 0
    let systemChars = 0
    let userChars = 0
    if (firstRequest) {
      try {
        const body = JSON.parse(firstRequest.bodyText) as {
          tools?: unknown
          messages?: Array<{ role?: string; content?: unknown }>
        }
        toolsJsonChars = JSON.stringify(body.tools ?? []).length
        for (const message of body.messages ?? []) {
          const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')
          if (message.role === 'system') systemChars += content.length
          if (message.role === 'user') userChars += content.length
        }
      } catch {
        // ignore
      }
    }
    writeFileSync(
      join(outDir, 'context-cost.json'),
      JSON.stringify(
        {
          source: 'L2 子会话首次 Mock Provider 请求体（真实 SDK 组装）',
          requestChars: firstRequest?.bodyText.length ?? null,
          systemPromptChars: systemChars,
          toolsJsonChars,
          userPromptChars: userChars,
          toolsRegistered: 1,
          estimatedTokens: firstRequest ? Math.ceil(firstRequest.bodyText.length / 4) : null,
          realModelUsage: null,
          note:
            '该夹具仅注册 1 个读工具，非生产 41 工具集合；真实 usage 为 unavailable（Mock 不返回 usage）。生产子 Agent 基础上下文成本见 context-cost.md 的代码审计与既有测量。',
        },
        null,
        2,
      ),
    )
    ctx.cleanup()
  }

  return results
}

// ---------------------------------------------------------------------------
// D2：单 Agent 与多 Agent 效率对照（L2 真实时间线，Mock 时延仅作调度观测）
// ---------------------------------------------------------------------------

interface D2TaskSet {
  id: string
  title: string
  files: Record<string, string>
  /** 每个原子任务在单 Agent / 子 Agent 里的脚本步骤。 */
  atomic: ScriptStep[][]
  /** 该任务集支持的对照模式（A/B/C/D）。 */
  modes: Array<'A' | 'B' | 'C' | 'D'>
  expectedFiles: Record<string, string>
  objectiveCheck: (projectDir: string) => boolean
}

function readAtomic(path: string): ScriptStep[] {
  return [
    { calls: [{ name: 'read', arguments: { path } }] },
    { text: `已分析 ${path}` },
  ]
}

function writeAtomic(path: string, content: string): ScriptStep[] {
  return [
    { calls: [{ name: 'write', arguments: { path, content } }] },
    { text: `已写入 ${path}` },
  ]
}

const D2_SETS: D2TaskSet[] = [
  {
    id: 'D2a',
    title: '三个独立文件的只读分析',
    files: { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 2\n', 'src/c.ts': 'export const c = 3\n' },
    atomic: [readAtomic('src/a.ts'), readAtomic('src/b.ts'), readAtomic('src/c.ts')],
    modes: ['A', 'B', 'C', 'D'],
    expectedFiles: {},
    objectiveCheck: () => true,
  },
  {
    id: 'D2b',
    title: '三个互不依赖的文件修改',
    files: { 'src/a.txt': 'base\n', 'src/b.txt': 'base\n', 'src/c.txt': 'base\n' },
    atomic: [writeAtomic('src/a.txt', 'A\n'), writeAtomic('src/b.txt', 'B\n'), writeAtomic('src/c.txt', 'C\n')],
    modes: ['A', 'B', 'C', 'D'],
    expectedFiles: { 'src/a.txt': 'A\n', 'src/b.txt': 'B\n', 'src/c.txt': 'C\n' },
    objectiveCheck: (dir) =>
      verifyFileContent(fileOf(dir, 'src/a.txt'), 'A\n') &&
      verifyFileContent(fileOf(dir, 'src/b.txt'), 'B\n') &&
      verifyFileContent(fileOf(dir, 'src/c.txt'), 'C\n'),
  },
  {
    id: 'D2g',
    title: '小型任务（1 个文件读取），委派成本可能超过收益',
    files: { 'src/a.ts': 'export const a = 1\n' },
    atomic: [readAtomic('src/a.ts')],
    modes: ['A', 'B'],
    expectedFiles: {},
    objectiveCheck: () => true,
  },
]

async function runD2Comparison(outDir: string): Promise<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = []
  const scenarios: ScenarioResult[] = []
  for (const taskSet of D2_SETS) {
    const modeResults: Record<string, Record<string, unknown>> = {}
    for (const mode of taskSet.modes) {
      const projectDir = makeTempProject(taskSet.files)
      const root = join(projectDir, '.nioma-eval')
      mkdirSync(root, { recursive: true })
      const latencyMs = 30
      const mock = await startScriptedModel(latencyMs)
      const piEnv = await createPiEnv(root, mock.url)
      const store = new ProjectSessionStore(join(root, 'projects.json'))
      const project = store.createProject({ name: 'D2', root: projectDir })
      const parent = store.createSession({
        projectId: project.id,
        title: '主会话',
        channelId: 'ch-1',
        modelId: 'm-1',
        mode: 'agent',
      })
      const log = new SessionLog(join(root, 'sessions'))
      let seq = 0
      let service: DelegationService
      const runtime = new OfflineDelegationRuntime({
        env: piEnv,
        store: {
          getSession: (id) => {
            const session = store.getSession(id)
            return session ? { projectId: session.projectId, childWriteScope: session.childWriteScope } : undefined
          },
        },
        getProjectRoot: () => projectDir,
        sessionRoot: join(root, 'sessions'),
      })
      service = new DelegationService({
        store,
        sessionLog: log,
        runtime,
        channels: {
          getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
        } as unknown as ChannelServiceType,
        memory: new MemoryStore(join(root, 'memory.json')),
        skills: { catalogForSession: () => [] } as unknown as SkillStore,
        todos: { list: () => [] } as unknown as ProjectTodoStore,
        tasks: { list: () => [] } as unknown as SessionTaskStore,
        attachments: {
          generatedRoot: (id: string) => join(root, 'gen', id),
        } as unknown as AttachmentService,
        newId: () => `child-${++seq}`,
      })
      runtime.attach(service)

      const startedAt = Date.now()
      let objectiveOk = false
      let childCount = 0
      if (mode === 'A') {
        // 单 Agent 顺序执行：一个会话内依次完成全部原子任务
        const steps: ScriptStep[] = []
        for (const atomic of taskSet.atomic) {
          // 每个原子任务：工具调用 + 中间文本；最后统一给结论
          steps.push(...atomic.slice(0, -1))
        }
        steps.push({ text: '全部任务完成。' })
        mock.scripts.set('D2-A', steps)
        store.createSession({
          projectId: project.id,
          title: '单Agent',
          channelId: 'ch-1',
          modelId: 'm-1',
          mode: 'agent',
        })
        const session = await import('./lib/agent-eval/multi-agent-harness').then((mod) =>
          mod.openScriptedSession({
            env: piEnv,
            projectDir,
            sessionDir: join(root, 'sessions', 'single'),
            tools: mod.buildRecordedTools({
              projectDir,
              grants: [{ root: projectDir, mode: 'write', source: 'project', grantedAt: Date.now() }],
              enableWrite: true,
            }).tools,
            toolNames: ['read', 'write', 'edit'],
          }),
        )
        await session.prompt('[TASK:D2-A] 完成全部独立任务。')
        objectiveOk = taskSet.objectiveCheck(projectDir)
      } else {
        // B: 1 个子会话做全部；C: 2 个子会话（2+1）；D: 3 个子会话（1+1+1）
        const groups: number[][] =
          mode === 'B'
            ? [taskSet.atomic.map((_, i) => i)]
            : mode === 'C'
              ? [taskSet.atomic.slice(0, 2).map((_, i) => i), taskSet.atomic.slice(2).map((_, i) => i + 2)]
              : taskSet.atomic.map((_, i) => [i])
        const items: DelegationTask[] = []
        groups.forEach((group, groupIndex) => {
          const tag = `D2-${mode}-${groupIndex}`
          const steps: ScriptStep[] = []
          for (const index of group) {
            steps.push(...taskSet.atomic[index]!.slice(0, -1))
          }
          steps.push({ text: '子任务完成。' })
          mock.scripts.set(tag, steps)
          items.push({ task: `[TASK:${tag}] 完成任务组 ${groupIndex + 1}`, title: `任务组${groupIndex + 1}` })
        })
        // 父 Agent 决策开销：一次模拟模型调用（委派决策），计入父 Agent 有效耗时
        const parentDecisionStart = Date.now()
        mock.scripts.set(`D2-${mode}-parent`, [{ text: '开始委派。' }])
        await new Promise((resolve) => setTimeout(resolve, latencyMs))
        const parentDecisionMs = Date.now() - parentDecisionStart
        void parentDecisionMs
        if (mode === 'B' || mode === 'C' || mode === 'D') {
          const outcomes = await service.delegateWith({
            sessionId: parent.id,
            runId: `p-${taskSet.id}-${mode}`,
            items,
            policy: { writeScope: 'project-write' },
          })
          childCount = runtime.runs.size
          objectiveOk = taskSet.objectiveCheck(projectDir) && outcomes.every((o) => o.status === 'done')
        }
      }
      const wallClockMs = Date.now() - startedAt
      const intervals = intervalsOf(runtime)
      const stats = concurrencyStats(intervals)
      const childDurations = intervals.map((interval) => interval.finishedAt - interval.startedAt)
      const modelRequests = mock.requests.length
      const requestChars = mock.requests.reduce((acc, request) => acc + request.bodyText.length, 0)
      const row = {
        taskSet: taskSet.id,
        mode,
        objectiveOk,
        wallClockMs,
        childCount,
        parentDecisionMs: mode === 'A' ? null : 30,
        maxConcurrency: stats.maxConcurrency,
        overlapRatio: stats.overlapRatio,
        childTotalMs: childDurations.length ? childDurations.reduce((a, b) => a + b, 0) : null,
        childMaxMs: childDurations.length ? Math.max(...childDurations) : null,
        modelRequests,
        requestChars,
        // 真实 usage 缺失：Mock Provider 不返回 usage，禁止用 0 冒充
        parentInputTokens: null,
        parentOutputTokens: null,
        childInputTokens: null,
        childOutputTokens: null,
        totalCostCny: null,
      }
      modeResults[mode] = row
      rows.push(row)
      scenarios.push(
        scenario(
          `${taskSet.id}-${mode}`,
          `${taskSet.title} · 模式 ${mode}`,
          'L2',
          [{ id: 'objective', passed: objectiveOk, detail: `objectiveOk=${objectiveOk}` }],
          row,
          ['Mock 时延固定 30ms，仅用于观察调度与并行重叠，不代表真实模型速度；Token 指标 unavailable。'],
        ),
      )
      mock.stop()
      cleanupDir(projectDir)
    }
    const single = modeResults.A as { wallClockMs?: number } | undefined
    const singleWall = single?.wallClockMs ?? null
    for (const mode of taskSet.modes) {
      const row = modeResults[mode]
      if (row) row.speedupVsSingle = speedupVs(singleWall, row.wallClockMs as number)
    }
  }
  writeFileSync(join(outDir, 'multi-agent-d2.json'), JSON.stringify(rows, null, 2))
  writeFileSync(join(outDir, 'multi-agent-d2-scenarios.json'), JSON.stringify(scenarios, null, 2))
  return { rows, scenarios }
}

// ---------------------------------------------------------------------------
// L3：真实模型（未授权时不执行）
// ---------------------------------------------------------------------------

function l3Scenarios(): ScenarioResult[] {
  const authorized = process.env.NIOMA_EVAL_REAL_AUTHORIZED === '1'
  if (!authorized) {
    return [
      {
        id: 'L3-real-delegation',
        title: '真实模型自主委派与并行协作（L3）',
        layer: 'L3',
        status: 'not-run',
        checks: [],
        notes: [
          '未获得真实模型调用授权（需设置 NIOMA_EVAL_REAL_AUTHORIZED=1，并满足预算≤10元、任务≤20）。',
          '使用固定 Mock 响应不能证明真实模型具备自主拆分与协作能力，因此本层不运行、不伪造通过。',
        ],
      },
    ]
  }
  return [
    {
      id: 'L3-real-delegation',
      title: '真实模型自主委派与并行协作（L3）',
      layer: 'L3',
      status: 'not-run',
      checks: [],
      notes: ['已声明授权，但本环境不具备真实渠道凭据/隔离 Electron 运行条件；请按 real-report.md 的预检步骤执行。'],
    },
  ]
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const mode = args.includes('--mode')
    ? args[args.indexOf('--mode') + 1] ?? 'offline'
    : 'offline'
  const parsed = parseOutDir(args, DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })

  if (mode === 'real') {
    const budgetIndex = args.indexOf('--confirm-budget')
    const budget = budgetIndex >= 0 ? Number(args[budgetIndex + 1]) : 0
    const authorized = process.env.NIOMA_EVAL_REAL_AUTHORIZED === '1'
    const report = {
      generatedAt: new Date().toISOString(),
      mode: 'real',
      authorized,
      budgetConfirmedCny: budget,
      status: 'not-run',
      reason: !authorized
        ? '未获得真实模型调用授权：不调用付费模型。请先取得授权并设置 NIOMA_EVAL_REAL_AUTHORIZED=1。'
        : budget <= 0 || budget > 10
          ? '预算未确认或超过 10 元上限：拒绝执行真实评测。'
          : '真实评测需要隔离凭据与 Electron 运行环境；请按 round10/real-report.md 的预检步骤在授权环境执行。',
      tasks: [],
    }
    writeFileSync(join(outDir, 'real-result.json'), JSON.stringify(report, null, 2))
    console.log(`multi-agent real eval: not-run → ${outDir}/real-result.json`)
    return
  }

  const l1 = await l1Scenarios(outDir)
  const l2 = await l2Scenarios(outDir)
  const d2 = await runD2Comparison(outDir)
  const l3 = l3Scenarios()
  const scenarios = [...l1, ...l2, ...(d2.scenarios as ScenarioResult[]), ...l3]
  const passed = scenarios.filter((item) => item.status === 'passed').length
  const failed = scenarios.filter((item) => item.status === 'failed').length
  const notRun = scenarios.filter((item) => item.status === 'not-run').length
  const report = {
    generatedAt: new Date().toISOString(),
    mode: 'offline',
    realModelUsed: false,
    layers: {
      L1: '确定性调度与状态管理（fake runtime）',
      L2: '真实 Pi SDK + 真实产品工具 + Mock Provider（不代表真实模型速度/自主性）',
      L3: '真实模型自主委派（未授权时不运行）',
    },
    summary: { total: scenarios.length, passed, failed, notRun },
    scenarios,
  }
  writeFileSync(join(outDir, 'multi-agent-offline.json'), JSON.stringify(report, null, 2))
  const md = [
    '# M7 多 Agent 离线评测报告（L1 / L2 / L3）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 模式：offline（L2 使用真实 Pi SDK + 真实工具 + Mock Provider；未调用真实模型）`,
    `- 场景总数：${scenarios.length}（通过 ${passed}，失败 ${failed}，未运行 ${notRun}）`,
    '',
    '| 场景 | 层 | 状态 | 关键断言 |',
    '| --- | --- | --- | --- |',
    ...scenarios.map((item) => {
      const detail = item.checks
        .map((check) => `${check.passed ? '✓' : '✗'} ${check.id}`)
        .join('；') || item.notes.join('；')
      return `| ${item.id} | ${item.layer} | ${item.status} | ${detail.replace(/\|/g, '\\|')} |`
    }),
    '',
    '> 说明：L1 验证调度与状态机；L2 证明真实运行时/工具/权限/取消/汇总机制，Mock 时延只用于观察并行区间，',
    '> 不能作为真实模型速度或自主委派能力的证据；L3 未获授权，不运行。',
  ].join('\n')
  writeFileSync(join(outDir, 'multi-agent-offline.md'), md)
  console.log(`multi-agent offline eval: ${failed === 0 ? 'ALL PASS' : 'FAILURES'} → ${outDir}/multi-agent-offline.{json,md}`)
  if (failed > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('[eval-multi-agent] failed:', error)
  process.exitCode = 1
})
