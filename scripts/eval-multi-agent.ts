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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from '../apps/desktop/node_modules/typebox/build/index.mjs'
import { ChannelService } from '../apps/desktop/src/main/services/channel-service'
import { DelegationService } from '../apps/desktop/src/main/services/delegation-service'
import type { DelegationRuntime } from '../apps/desktop/src/main/services/delegation-service'
import type { DelegationLimits } from '../apps/desktop/src/main/services/delegation-governor'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { createDelegationTools } from '../apps/desktop/src/main/services/granted-delegation'
import { resolveChildRoleConfig } from '../apps/desktop/src/main/services/child-session-policy'
import { buildRealToolCatalog } from '../apps/desktop/src/main/services/real-tool-definitions'
import { buildSystemPreamble } from '../apps/desktop/src/main/services/prompt-context'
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
  buildRecordedTools,
  cleanupDir,
  createPiEnv,
  makeTempProject,
  openScriptedSession,
  startScriptedModel,
  type MockRequestRecord,
  type PiEnv,
  type ScriptStep,
  type ScriptedModel,
} from './lib/agent-eval/multi-agent-harness'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round12'

/** 当前环境是否实际允许 seatbelt 沙箱（受限沙箱里 sandbox-exec 会 exit 71）。 */
function sandboxUsable(): boolean {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) return true
  const probe = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'],
    { encoding: 'utf8' },
  )
  return probe.status === 0
}
const SANDBOX_USABLE = sandboxUsable()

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
  options: { newIdPrefix?: string; limits?: Partial<DelegationLimits> } = {},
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
    ...(options.limits ? { limits: options.limits } : {}),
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
    Boolean: (options?: unknown) => ({ type: 'boolean', ...(options ? { options } : {}) }),
    Literal: (value: unknown) => ({ type: 'string', const: value }),
    Union: (items: unknown) => ({ anyOf: items }),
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
// D2：单 Agent 与多 Agent 效率对照（L2 真实 SDK + 真实工具 + Mock Provider）
// ---------------------------------------------------------------------------

interface D2Atomic {
  /** 工具调用步骤（不含结束文本）。 */
  calls: ScriptStep[]
  /** 用于核对结论输出的标记。 */
  marker?: string
  /** 故障注入：在工具调用前返回服务端错误，使该子任务失败。 */
  failStep?: ScriptStep
}

interface D2Context {
  projectDir: string
  steps: Array<{ name: string; status?: string; input?: unknown; output?: unknown }>
  outputs: string[]
  outcomes: DelegationOutcome[]
  requests: MockRequestRecord[]
}

interface D2TaskSet {
  id: string
  title: string
  files: Record<string, string>
  atomic: D2Atomic[]
  modes: Array<'A' | 'B' | 'C' | 'D'>
  unsupported?: Partial<Record<'B' | 'C' | 'D', string>>
  repeats?: number
  objectiveCheck: (ctx: D2Context) => boolean
}

function readAtomic(path: string, marker?: string): D2Atomic {
  return { calls: [{ calls: [{ name: 'read', arguments: { path } }] }], ...(marker ? { marker } : {}) }
}

function writeAtomic(path: string, content: string, marker?: string): D2Atomic {
  return {
    calls: [{ calls: [{ name: 'write', arguments: { path, content } }] }],
    ...(marker ? { marker } : {}),
  }
}

function editAtomic(path: string, oldText: string, newText: string, marker?: string): D2Atomic {
  return {
    calls: [{ calls: [{ name: 'edit', arguments: { path, edits: [{ oldText, newText }] } }] }],
    ...(marker ? { marker } : {}),
  }
}

function bashAtomic(command: string, marker?: string): D2Atomic {
  return { calls: [{ calls: [{ name: 'bash', arguments: { command } }] }], ...(marker ? { marker } : {}) }
}

function filesMatch(dir: string, expected: Record<string, string>): boolean {
  return Object.entries(expected).every(([path, content]) => verifyFileContent(fileOf(dir, path), content))
}

function stepPaths(steps: D2Context['steps'], name: string): string[] {
  return steps
    .filter((step) => step.name === name && step.status === 'ok')
    .map((step) => String((step.input as { path?: unknown } | undefined)?.path ?? ''))
}

/** 把原子任务按目标子任务数均分成组（用于 B=1 / C=2 / D=3）。 */
function groupAtomics(count: number, groups: number): number[][] {
  const result: number[][] = Array.from({ length: groups }, () => [])
  for (let index = 0; index < count; index += 1) {
    result[index % groups]!.push(index)
  }
  return result.filter((group) => group.length > 0)
}

function buildGroupScript(atomics: D2Atomic[], indices: number[], includeFailures: boolean): ScriptStep[] {
  const steps: ScriptStep[] = []
  const markers: string[] = []
  for (const index of indices) {
    const atomic = atomics[index]!
    if (includeFailures && atomic.failStep) {
      steps.push(atomic.failStep)
      continue
    }
    for (const call of atomic.calls) steps.push(call)
    if (atomic.marker) markers.push(atomic.marker)
  }
  steps.push({ text: markers.length > 0 ? `${markers.join('、')}；子任务完成。` : '子任务完成。' })
  return steps
}

const D2_SETS: D2TaskSet[] = [
  {
    id: 'D2a',
    title: '三个独立文件的只读分析',
    files: {
      'src/a.ts': 'export const a = 1\n',
      'src/b.ts': 'export const b = 2\n',
      'src/c.ts': 'export const c = 3\n',
    },
    atomic: [
      readAtomic('src/a.ts', 'a=1'),
      readAtomic('src/b.ts', 'b=2'),
      readAtomic('src/c.ts', 'c=3'),
    ],
    modes: ['A', 'B', 'C', 'D'],
    repeats: 3,
    objectiveCheck: (ctx) => {
      const reads = stepPaths(ctx.steps, 'read')
      const output = ctx.outputs.join('\n')
      return (
        ['src/a.ts', 'src/b.ts', 'src/c.ts'].every((path) => reads.some((item) => item.endsWith(path))) &&
        ['a=1', 'b=2', 'c=3'].every((marker) => output.includes(marker)) &&
        !ctx.steps.some((step) => ['write', 'edit', 'bash'].includes(step.name)) &&
        filesMatch(ctx.projectDir, {
          'src/a.ts': 'export const a = 1\n',
          'src/b.ts': 'export const b = 2\n',
          'src/c.ts': 'export const c = 3\n',
        })
      )
    },
  },
  {
    id: 'D2b',
    title: '三个互不依赖的文件修改',
    files: { 'src/a.txt': 'base\n', 'src/b.txt': 'base\n', 'src/c.txt': 'base\n' },
    atomic: [
      writeAtomic('src/a.txt', 'A\n', 'wrote-a'),
      writeAtomic('src/b.txt', 'B\n', 'wrote-b'),
      writeAtomic('src/c.txt', 'C\n', 'wrote-c'),
    ],
    modes: ['A', 'B', 'C', 'D'],
    repeats: 3,
    objectiveCheck: (ctx) =>
      filesMatch(ctx.projectDir, { 'src/a.txt': 'A\n', 'src/b.txt': 'B\n', 'src/c.txt': 'C\n' }) &&
      ['wrote-a', 'wrote-b', 'wrote-c'].every((marker) => ctx.outputs.join('\n').includes(marker)),
  },
  {
    id: 'D2c',
    title: '三个独立模块 Bug 修复',
    files: {
      'src/a.ts': 'export const a = 1 // BUG\n',
      'src/b.ts': 'export const b = 1 // BUG\n',
      'src/c.ts': 'export const c = 1 // BUG\n',
    },
    atomic: [
      editAtomic('src/a.ts', '1 // BUG', '2', 'fixed-a'),
      editAtomic('src/b.ts', '1 // BUG', '3', 'fixed-b'),
      editAtomic('src/c.ts', '1 // BUG', '4', 'fixed-c'),
    ],
    modes: ['A', 'B', 'C', 'D'],
    objectiveCheck: (ctx) =>
      filesMatch(ctx.projectDir, {
        'src/a.ts': 'export const a = 2\n',
        'src/b.ts': 'export const b = 3\n',
        'src/c.ts': 'export const c = 4\n',
      }),
  },
  {
    id: 'D2d',
    title: '存在分析→实现→测试先后依赖的任务',
    files: { 'src/input.txt': 'raw\n' },
    atomic: [
      readAtomic('src/input.txt', 'analyzed-raw'),
      editAtomic('src/input.txt', 'raw', 'processed', 'implemented-processed'),
      readAtomic('src/input.txt', 'tested-ok'),
    ],
    modes: ['A', 'B'],
    unsupported: {
      C: '分析→实现→测试存在先后依赖，拆成并行子任务会破坏顺序',
      D: '分析→实现→测试存在先后依赖，不能拆成 3 个并行子任务',
    },
    objectiveCheck: (ctx) =>
      verifyFileContent(fileOf(ctx.projectDir, 'src/input.txt'), 'processed\n') &&
      ['analyzed-raw', 'implemented-processed', 'tested-ok'].every((marker) =>
        ctx.outputs.join('\n').includes(marker),
      ) &&
      ctx.steps.filter((step) => step.name === 'read' && step.status === 'ok').length >= 2 &&
      ctx.steps.some((step) => step.name === 'edit' && step.status === 'ok'),
  },
  {
    id: 'D2e',
    title: '多个子任务读取相同公共文件',
    files: {
      'src/common.ts': 'export const shared = true\n',
      'src/a.ts': 'export const a = 1\n',
      'src/b.ts': 'export const b = 2\n',
      'src/c.ts': 'export const c = 3\n',
    },
    atomic: [
      {
        calls: [
          { calls: [{ name: 'read', arguments: { path: 'src/common.ts' } }] },
          { calls: [{ name: 'read', arguments: { path: 'src/a.ts' } }] },
        ],
        marker: 'reported-a',
      },
      {
        calls: [
          { calls: [{ name: 'read', arguments: { path: 'src/common.ts' } }] },
          { calls: [{ name: 'read', arguments: { path: 'src/b.ts' } }] },
        ],
        marker: 'reported-b',
      },
      {
        calls: [
          { calls: [{ name: 'read', arguments: { path: 'src/common.ts' } }] },
          { calls: [{ name: 'read', arguments: { path: 'src/c.ts' } }] },
        ],
        marker: 'reported-c',
      },
    ],
    modes: ['A', 'B', 'C', 'D'],
    objectiveCheck: (ctx) => {
      const reads = stepPaths(ctx.steps, 'read')
      return (
        reads.filter((path) => path.endsWith('src/common.ts')).length >= 3 &&
        ['src/a.ts', 'src/b.ts', 'src/c.ts'].every((path) => reads.some((item) => item.endsWith(path))) &&
        ['reported-a', 'reported-b', 'reported-c'].every((marker) => ctx.outputs.join('\n').includes(marker)) &&
        filesMatch(ctx.projectDir, {
          'src/common.ts': 'export const shared = true\n',
          'src/a.ts': 'export const a = 1\n',
          'src/b.ts': 'export const b = 2\n',
          'src/c.ts': 'export const c = 3\n',
        })
      )
    },
  },
  {
    id: 'D2f',
    title: '多个子任务共享大型项目规则与上下文',
    files: {
      'NIOMA.md': 'NIOMA-RULE-MARKER 项目规则：\n' + '规则条目：保持接口稳定并运行测试。\n'.repeat(60),
      'src/a.txt': 'base\n',
      'src/b.txt': 'base\n',
      'src/c.txt': 'base\n',
    },
    atomic: [
      writeAtomic('src/a.txt', 'A\n', 'wrote-a'),
      writeAtomic('src/b.txt', 'B\n', 'wrote-b'),
      writeAtomic('src/c.txt', 'C\n', 'wrote-c'),
    ],
    modes: ['A', 'B', 'C', 'D'],
    objectiveCheck: (ctx) => {
      if (!filesMatch(ctx.projectDir, { 'src/a.txt': 'A\n', 'src/b.txt': 'B\n', 'src/c.txt': 'C\n' })) return false
      // 规则必须进入每个实际执行任务的模型请求（父与子都保留项目规则）。
      const taskTags = new Set(ctx.requests.map((request) => request.tag).filter(Boolean))
      if (taskTags.size === 0) return false
      return ctx.requests.every((request) => request.bodyText.includes('NIOMA-RULE-MARKER'))
    },
  },
  {
    id: 'D2g',
    title: '小型任务（1 个文件读取），委派成本可能超过收益',
    files: { 'src/a.ts': 'export const answer = 42\n' },
    atomic: [readAtomic('src/a.ts', 'answer=42')],
    modes: ['A', 'B'],
    unsupported: {
      C: '单个小型读取拆分到 2 个子任务没有收益',
      D: '单个小型读取拆分到 3 个子任务没有收益',
    },
    repeats: 3,
    objectiveCheck: (ctx) => {
      const reads = stepPaths(ctx.steps, 'read')
      return (
        reads.length === 1 &&
        reads[0]!.endsWith('src/a.ts') &&
        ctx.steps.length === 1 &&
        ctx.outputs.join('\n').includes('answer=42') &&
        filesMatch(ctx.projectDir, { 'src/a.ts': 'export const answer = 42\n' })
      )
    },
  },
  {
    id: 'D2h',
    title: '可明显并行拆分的大型任务（6 个独立文件修改）',
    files: Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [`src/f${index}.txt`, 'base\n']),
    ),
    atomic: Array.from({ length: 6 }, (_, index) =>
      writeAtomic(`src/f${index}.txt`, `F${index}\n`, `wrote-f${index}`),
    ),
    modes: ['A', 'B', 'C', 'D'],
    repeats: 3,
    objectiveCheck: (ctx) =>
      filesMatch(
        ctx.projectDir,
        Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`src/f${index}.txt`, `F${index}\n`])),
      ) &&
      Array.from({ length: 6 }, (_, index) => `wrote-f${index}`).every((marker) =>
        ctx.outputs.join('\n').includes(marker),
      ),
  },
  {
    id: 'D2i',
    title: '多个任务争用同一文件（不同行编辑）',
    files: { 'src/shared.txt': 'line1\nline2\n' },
    atomic: [
      editAtomic('src/shared.txt', 'line1', 'LINE1', 'edited-line1'),
      editAtomic('src/shared.txt', 'line2', 'LINE2', 'edited-line2'),
    ],
    modes: ['A', 'B', 'C'],
    unsupported: { D: '只有两个独立编辑，拆成 3 个子任务没有对应原子工作' },
    repeats: 3,
    objectiveCheck: (ctx) =>
      verifyFileContent(fileOf(ctx.projectDir, 'src/shared.txt'), 'LINE1\nLINE2\n') &&
      ['edited-line1', 'edited-line2'].every((marker) => ctx.outputs.join('\n').includes(marker)),
  },
  {
    id: 'D2j',
    title: '部分子任务失败，需要父任务恢复',
    files: { 'src/a.txt': 'bad\n', 'src/b.txt': 'bad\n', 'src/c.txt': 'bad\n' },
    atomic: [
      writeAtomic('src/a.txt', 'fixed\n', 'fixed-a'),
      {
        ...writeAtomic('src/b.txt', 'fixed\n', 'fixed-b'),
        failStep: { error: { status: 500, message: '模拟子任务执行失败' } },
      } as D2Atomic,
      writeAtomic('src/c.txt', 'fixed\n', 'fixed-c'),
    ],
    modes: ['A', 'B', 'C', 'D'],
    objectiveCheck: (ctx) =>
      filesMatch(ctx.projectDir, {
        'src/a.txt': 'fixed\n',
        'src/b.txt': 'fixed\n',
        'src/c.txt': 'fixed\n',
      }),
  },
]

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!
}

function numericStats(values: readonly (number | null)[]): {
  samples: number
  median: number | null
  min: number | null
  max: number | null
} {
  const valid = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  if (valid.length === 0) return { samples: values.length, median: null, min: null, max: null }
  return { samples: valid.length, median: median(valid), min: Math.min(...valid), max: Math.max(...valid) }
}

interface D2RunResult {
  mode: string
  objectiveOk: boolean
  wallClockMs: number
  modelRequests: number
  parentModelRequests: number
  requestChars: number
  parentRequestChars: number
  childRequestChars: number
  childWallClockMs: number | null
  parallelWallClockMs: number | null
  childTotalMs: number | null
  childMaxMs: number | null
  maxConcurrency: number
  overlapRatio: number
  childCount: number
  parentDecisionMs: number | null
  parentSummaryMs: number | null
  childFirstRequestMs: number | null
  conflictFree: boolean
}

async function runD2Once(taskSet: D2TaskSet, mode: 'A' | 'B' | 'C' | 'D', latencyMs = 30): Promise<D2RunResult> {
  const projectDir = makeTempProject(taskSet.files)
  const root = join(projectDir, '.nioma-eval')
  mkdirSync(root, { recursive: true })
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
  const service = new DelegationService({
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

  const grants = [{ root: projectDir, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }]
  const projectInstructions = existsSync(join(projectDir, 'NIOMA.md'))
    ? readFileSync(join(projectDir, 'NIOMA.md'), 'utf8')
    : undefined
  const parentTag = `D2-${taskSet.id}-${mode}-parent`
  const startedAt = Date.now()
  let outputs: string[] = []
  let outcomes: DelegationOutcome[] = []
  let steps: D2Context['steps'] = []
  let childCount = 0
  let conflictFree = true

  if (mode === 'A') {
    const toolset = buildRecordedTools({
      projectDir,
      grants,
      enableWrite: true,
      toolNames: ['read', 'write', 'edit', 'bash'],
    })
    const scripts: ScriptStep[] = []
    const markers: string[] = []
    for (const atomic of taskSet.atomic) {
      for (const call of atomic.calls) scripts.push(call)
      if (atomic.marker) markers.push(atomic.marker)
    }
    scripts.push({ text: `${markers.join('、')}；全部任务完成。` })
    mock.scripts.set(parentTag, scripts)
    const session = await openScriptedSession({
      env: piEnv,
      projectDir,
      sessionDir: join(root, 'sessions', 'single'),
      tools: toolset.tools,
      toolNames: toolset.names,
      systemPrompt: buildSystemPreamble(
        projectInstructions ? { projectInstructions } : undefined,
        'agent',
        false,
      ),
    })
    await session.prompt(`[TASK:${parentTag}] 完成全部独立任务。`)
    const last = [...session.messages].reverse().find((message) => message.role === 'assistant')
    const text = last && Array.isArray(last.content)
      ? last.content.map((item: unknown) => (item && typeof item === 'object' && 'text' in item ? String((item as { text: string }).text) : '')).join('')
      : ''
    outputs = [text]
    steps = [...toolset.steps]
    conflictFree = !steps.some(
      (step) => step.status === 'error' && /FILE_WRITE_CONFLICT/.test(String(step.output)),
    )
  } else {
    const groupsCount = mode === 'B' ? 1 : mode === 'C' ? 2 : 3
    const groups = groupAtomics(taskSet.atomic.length, groupsCount)
    const includeFailures = taskSet.id === 'D2j'
    const items: DelegationTask[] = []
    groups.forEach((indices, groupIndex) => {
      const childTag = `D2-${taskSet.id}-${mode}-g${groupIndex}`
      mock.scripts.set(childTag, buildGroupScript(taskSet.atomic, indices, includeFailures))
      items.push({
        task: `[TASK:${childTag}] ${taskSet.title}：完成第 ${groupIndex + 1} 组子任务。`,
        title: `${taskSet.id}-子任务${groupIndex + 1}`,
      })
    })
    const parentRunId = `p-${taskSet.id}-${mode}`
    const delegationTools = createDelegationTools(pi, Type, {
      delegate: (tasks) =>
        service.delegateWith({
          sessionId: parent.id,
          runId: parentRunId,
          items: tasks,
          policy: { writeScope: 'project-write' },
        }),
    })
    const parentTools: ToolDefinition[] = [delegationTools[1]!]
    const parentToolNames = ['delegate_agents']
    if (taskSet.id === 'D2j') {
      const extra = buildRecordedTools({
        projectDir,
        grants,
        enableWrite: true,
        toolNames: ['read', 'write'],
      })
      parentTools.push(...extra.tools)
      parentToolNames.push(...extra.names)
    }
    const parentSteps: ScriptStep[] = [
      {
        calls: [
          {
            name: 'delegate_agents',
            arguments: {
              tasks: items.map((item) => ({
                task: item.task,
                ...(item.title ? { title: item.title } : {}),
              })),
            },
          },
        ],
      },
    ]
    if (taskSet.id === 'D2j') {
      parentSteps.push({
        calls: [
          { name: 'write', arguments: { path: 'src/b.txt', content: 'fixed\n' } },
          { name: 'write', arguments: { path: 'src/c.txt', content: 'fixed\n' } },
        ],
      })
    }
    parentSteps.push({ text: '已汇总全部子任务并处理失败项。' })
    mock.scripts.set(parentTag, parentSteps)
    const parentSession = await openScriptedSession({
      env: piEnv,
      projectDir,
      sessionDir: join(root, 'sessions', 'parent'),
      tools: parentTools,
      toolNames: parentToolNames,
      systemPrompt: buildSystemPreamble(
        projectInstructions ? { projectInstructions } : undefined,
        'agent',
        false,
      ),
    })
    await parentSession.prompt(`[TASK:${parentTag}] 完成全部任务。`)
    const last = [...parentSession.messages].reverse().find((message) => message.role === 'assistant')
    const text = last && Array.isArray(last.content)
      ? last.content.map((item: unknown) => (item && typeof item === 'object' && 'text' in item ? String((item as { text: string }).text) : '')).join('')
      : ''
    outputs = [text]
    const runtimeRuns = [...runtime.runs.values()]
    childCount = runtimeRuns.length
    steps = runtimeRuns.flatMap((run) => run.steps)
    outputs.push(...runtimeRuns.map((run) => run.text ?? '').filter(Boolean))
    outcomes = runtimeRuns.map((run) => ({
      childSessionId: run.sessionId,
      title: run.childRunId,
      status: run.status,
      output: '',
      durationMs: (run.finishedAt ?? Date.now()) - run.startedAt,
    }))
    conflictFree = !steps.some(
      (step) => step.status === 'error' && /FILE_WRITE_CONFLICT/.test(String(step.output)),
    )
  }

  const wallClockMs = Date.now() - startedAt
  const intervals = intervalsOf(runtime)
  const stats = concurrencyStats(intervals)
  const runDurations = intervals.map((interval) => interval.finishedAt - interval.startedAt)
  const requests = mock.requests
  const parentRequests = requests.filter((request) => request.tag === parentTag)
  const childRequests = requests.filter((request) => request.tag !== parentTag)
  const parentDecisionMs = parentRequests[0]?.respondedAt
    ? parentRequests[0].respondedAt - parentRequests[0].receivedAt
    : null
  const lastParent = [...parentRequests].reverse().find((request) => request.respondedAt !== undefined)
  const parentSummaryMs =
    lastParent && parentRequests.length > 1 && lastParent !== parentRequests[0]
      ? lastParent.respondedAt! - lastParent.receivedAt
      : null
  const childFirstRequestMs =
    childRequests.length > 0 ? childRequests[0]!.receivedAt - startedAt : null
  const childWall =
    intervals.length > 0 ? Math.max(...intervals.map((i) => i.finishedAt)) - Math.min(...intervals.map((i) => i.startedAt)) : null

  const ctx: D2Context = {
    projectDir,
    steps,
    outputs,
    outcomes,
    requests,
  }
  let objectiveOk = taskSet.objectiveCheck(ctx)
  if (taskSet.id === 'D2j' && mode !== 'A') {
    objectiveOk =
      objectiveOk &&
      steps.some((step) => step.name === 'write' && step.status === 'ok') &&
      fileOf(projectDir, 'src/b.txt') === 'fixed\n'
  }
  if (!conflictFree) objectiveOk = false
  if (process.env.DEBUG_D2 && !objectiveOk) console.error('[D2 FAIL]', taskSet.id, mode, JSON.stringify({ steps, outputs }))

  const requestChars = requests.reduce((acc, request) => acc + request.bodyText.length, 0)
  const parentRequestChars = parentRequests.reduce((acc, request) => acc + request.bodyText.length, 0)
  const childRequestChars = childRequests.reduce((acc, request) => acc + request.bodyText.length, 0)
  mock.stop()
  cleanupDir(projectDir)
  return {
    mode,
    objectiveOk,
    wallClockMs,
    modelRequests: requests.length,
    parentModelRequests: parentRequests.length,
    requestChars,
    parentRequestChars,
    childRequestChars,
    childWallClockMs: childWall,
    parallelWallClockMs: childWall,
    childTotalMs: runDurations.length ? runDurations.reduce((a, b) => a + b, 0) : null,
    childMaxMs: runDurations.length ? Math.max(...runDurations) : null,
    maxConcurrency: stats.maxConcurrency,
    overlapRatio: stats.overlapRatio,
    childCount,
    parentDecisionMs,
    parentSummaryMs,
    childFirstRequestMs,
    conflictFree,
  }
}

async function runD2Comparison(outDir: string): Promise<Record<string, unknown>> {
  const aggregatedRows: Array<Record<string, unknown>> = []
  const rawRuns: Array<Record<string, unknown>> = []
  const scenarios: ScenarioResult[] = []
  const summaryByTask: Record<string, Record<string, Record<string, unknown>>> = {}

  for (const taskSet of D2_SETS) {
    const repeats = taskSet.repeats ?? 1
    const modeResults: Record<string, D2RunResult[]> = {}
    for (const mode of taskSet.modes) {
      const runs: D2RunResult[] = []
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        runs.push(await runD2Once(taskSet, mode))
      }
      modeResults[mode] = runs
      const allOk = runs.every((run) => run.objectiveOk)
      const row = {
        taskSet: taskSet.id,
        title: taskSet.title,
        mode,
        samples: runs.length,
        objectiveOk: allOk,
        wallClockMs: numericStats(runs.map((run) => run.wallClockMs)),
        modelRequests: numericStats(runs.map((run) => run.modelRequests)),
        parentModelRequests: numericStats(runs.map((run) => run.parentModelRequests)),
        requestChars: numericStats(runs.map((run) => run.requestChars)),
        parentRequestChars: numericStats(runs.map((run) => run.parentRequestChars)),
        childRequestChars: numericStats(runs.map((run) => run.childRequestChars)),
        childWallClockMs: numericStats(runs.map((run) => run.childWallClockMs)),
        childTotalMs: numericStats(runs.map((run) => run.childTotalMs)),
        childMaxMs: numericStats(runs.map((run) => run.childMaxMs)),
        maxConcurrency: numericStats(runs.map((run) => run.maxConcurrency)),
        overlapRatio: numericStats(runs.map((run) => run.overlapRatio)),
        parentDecisionMs: numericStats(runs.map((run) => run.parentDecisionMs)),
        parentSummaryMs: numericStats(runs.map((run) => run.parentSummaryMs)),
        childFirstRequestMs: numericStats(runs.map((run) => run.childFirstRequestMs)),
        childCount: runs[0]?.childCount ?? 0,
        conflictFree: runs.every((run) => run.conflictFree),
        // Mock Provider 不返回真实 usage：缺失标记 unavailable（null），不用 0 冒充。
        parentInputTokens: null,
        parentOutputTokens: null,
        childInputTokens: null,
        childOutputTokens: null,
        totalCostCny: null,
        usageStatus: 'unavailable',
      }
      aggregatedRows.push(row)
      ;(summaryByTask[taskSet.id] ??= {})[mode] = row
      rawRuns.push({ taskSet: taskSet.id, ...runs.map((run) => ({ ...run })) } as never)
      scenarios.push(
        scenario(
          `${taskSet.id}-${mode}`,
          `${taskSet.title} · 模式 ${mode}`,
          'L2',
          [
            { id: 'objective', passed: allOk, detail: `objectiveOk=${allOk}（${runs.length} 次样本）` },
            { id: 'no-conflict', passed: runs.every((run) => run.conflictFree), detail: `conflictFree=${runs.every((run) => run.conflictFree)}` },
          ],
          row as unknown as Record<string, unknown>,
          [
            `样本=${runs.length}；Mock 时延固定 30ms，仅用于观察调度与并行重叠，不代表真实模型速度。`,
            ...(taskSet.id === 'D2f' ? ['每个请求体均断言包含项目规则标记，用于核对共享规则重复注入成本。'] : []),
          ],
        ),
      )
      for (const mode2 of taskSet.modes) {
        void mode2
      }
    }
    const singleWall = modeResults.A ? median(modeResults.A.map((run) => run.wallClockMs)) : null
    for (const mode of taskSet.modes) {
      const row = summaryByTask[taskSet.id]?.[mode]
      if (row && singleWall && typeof row.wallClockMs === 'object' && row.wallClockMs) {
        const medianWall = (row.wallClockMs as { median?: number }).median ?? null
        ;(row as Record<string, unknown>).speedupVsSingle =
          medianWall && singleWall ? Math.round((singleWall / medianWall) * 100) / 100 : null
      }
    }
    for (const [mode, reason] of Object.entries(taskSet.unsupported ?? {})) {
      if (!taskSet.modes.includes(mode as 'A' | 'B' | 'C' | 'D')) {
        scenarios.push({
          id: `${taskSet.id}-${mode}`,
          title: `${taskSet.title} · 模式 ${mode}`,
          layer: 'L2',
          status: 'unsupported',
          checks: [],
          notes: [reason],
        })
        aggregatedRows.push({
          taskSet: taskSet.id,
          title: taskSet.title,
          mode,
          unsupported: true,
          unsupportedReason: reason,
        })
      }
    }
  }

  writeFileSync(join(outDir, 'multi-agent-d2.json'), JSON.stringify(aggregatedRows, null, 2))
  writeFileSync(join(outDir, 'multi-agent-d2-runs.json'), JSON.stringify(rawRuns, null, 2))
  writeFileSync(join(outDir, 'multi-agent-d2-scenarios.json'), JSON.stringify(scenarios, null, 2))
  return { rows: aggregatedRows, scenarios }
}

// ---------------------------------------------------------------------------
// D3：角色化、权限边界、成本与父子费用对账
// ---------------------------------------------------------------------------

interface RoleMeasurement {
  role: string
  toolCount: number
  toolDefinitionChars: number
  toolDefinitionBytes: number
  estimatedToolTokens: number
  promptChars: number
  estimatedFirstRequestTokens: number
}

function measureProductionRole(role: 'general' | 'explore' | 'implement' | 'verify', profile: 'before' | 'after'): RoleMeasurement {
  const config = resolveChildRoleConfig({
    ...(role !== 'general' ? { taskRole: role } : {}),
    policy: { writeScope: 'project-write' },
  })
  const catalog =
    profile === 'before'
      ? buildRealToolCatalog()
      : buildRealToolCatalog({ toolPolicy: config.toolPolicy })
  const tools = catalog.effective
  const toolDefinitionChars = JSON.stringify(tools).length
  const toolDefinitionBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8')
  const toolNames = new Set(tools.map((tool) => tool.name))
  // before：旧行为=沿用父会话普通提示、无子提示档位；after：子 Agent 专用提示档位。
  const prompt =
    profile === 'before'
      ? buildSystemPreamble(undefined, 'agent', false, undefined)
      : buildSystemPreamble(undefined, 'agent', false, config.rolePrompt, {
          profile: 'child',
          toolNames,
        })
  return {
    role,
    toolCount: tools.length,
    toolDefinitionChars,
    toolDefinitionBytes,
    estimatedToolTokens: Math.ceil(toolDefinitionChars / 4),
    promptChars: prompt.length,
    estimatedFirstRequestTokens: Math.ceil((prompt.length + toolDefinitionChars) / 4),
  }
}

async function runD3Scenarios(outDir: string): Promise<{ scenarios: ScenarioResult[]; measurements: unknown }> {
  const scenarios: ScenarioResult[] = []
  const before = {
    general: measureProductionRole('general', 'before'),
    explore: measureProductionRole('explore', 'before'),
    implement: measureProductionRole('implement', 'before'),
    verify: measureProductionRole('verify', 'before'),
  }
  const after = {
    general: measureProductionRole('general', 'after'),
    explore: measureProductionRole('explore', 'after'),
    implement: measureProductionRole('implement', 'after'),
    verify: measureProductionRole('verify', 'after'),
  }
  writeFileSync(join(outDir, 'child-context-before.json'), JSON.stringify(before, null, 2))
  writeFileSync(join(outDir, 'child-context-after.json'), JSON.stringify(after, null, 2))
  writeFileSync(join(outDir, 'child-tool-comparison.json'), JSON.stringify({ before, after }, null, 2))

  // 角色工具定义与基础上下文成本对比（生产真实工具定义，不是简化夹具）
  const exploreDefinitionSaved =
    1 - after.explore.toolDefinitionChars / before.general.toolDefinitionChars
  const exploreFirstRequestSaved =
    1 - after.explore.estimatedFirstRequestTokens / before.general.estimatedFirstRequestTokens
  scenarios.push(
    scenario('D3a', '默认子 Agent vs 只读分析子 Agent（工具定义/基础上下文成本 + 只读任务正确性）', 'L2', [
      {
        id: 'explore-tool-definition-saved-30pct',
        passed: exploreDefinitionSaved >= 0.3,
        detail: `saved=${(exploreDefinitionSaved * 100).toFixed(1)}% (${before.general.toolDefinitionChars}→${after.explore.toolDefinitionChars} chars, ${after.explore.toolCount} vs ${before.general.toolCount} tools)`,
      },
      {
        id: 'explore-first-request-context-saved',
        passed: exploreFirstRequestSaved >= 0.3,
        detail: `saved=${(exploreFirstRequestSaved * 100).toFixed(1)}% (${before.general.estimatedFirstRequestTokens}→${after.explore.estimatedFirstRequestTokens} est tokens)`,
      },
      {
        id: 'default-child-tools-reduced-by-delegate-hide',
        passed: after.general.toolCount <= before.general.toolCount - 2,
        detail: `general child tools=${after.general.toolCount}, main=${before.general.toolCount}`,
      },
    ], { before: before.general, afterExplore: after.explore, savedDefinitionRatio: exploreDefinitionSaved, savedFirstRequestRatio: exploreFirstRequestSaved }, [
      'Token 为字符数/4 的估算；工具定义为 JSON.stringify 的真实工具 schema。',
    ]),
  )

  // D3b/D3c：角色工具与任务能否完成（真实 SDK + 真实产品工具 + Mock Provider）
  async function runRoleScenario(options: {
    id: string
    title: string
    role: 'explore' | 'implement' | 'verify'
    script: ScriptStep[]
    check: (ctx: {
      outcome: DelegationOutcome
      steps: Array<{ name: string; status?: string; input?: unknown; output?: unknown }>
      projectDir: string
      requests: MockRequestRecord[]
    }) => boolean
    notes?: string[]
    files?: Record<string, string>
    acceptance?: { expectedFiles?: string[]; changedFiles?: string[]; requireReadOnly?: boolean }
  }): Promise<ScenarioResult> {
    const projectDir = makeTempProject(options.files ?? { 'src/a.ts': 'export const a = 1\n' })
    const root = join(projectDir, '.nioma-eval')
    mkdirSync(root, { recursive: true })
    const mock = await startScriptedModel(10)
    const piEnv = await createPiEnv(root, mock.url)
    const store = new ProjectSessionStore(join(root, 'projects.json'))
    const project = store.createProject({ name: 'D3', root: projectDir })
    const parent = store.createSession({
      projectId: project.id,
      title: '主会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    })
    const log = new SessionLog(join(root, 'sessions'))
    let seq = 0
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
    const service = new DelegationService({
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
      attachments: { generatedRoot: (id: string) => join(root, 'gen', id) } as unknown as AttachmentService,
      newId: () => `child-${++seq}`,
    })
    runtime.attach(service)
    const tag = `D3-${options.id}-child`
    mock.scripts.set(tag, options.script)
    const outcomes = await service.delegateWith({
      sessionId: parent.id,
      runId: `p-${options.id}`,
      items: [{
        task: `[TASK:${tag}] ${options.title}`,
        role: options.role,
        title: options.id,
        ...(options.acceptance ? { acceptance: options.acceptance } : {}),
      }],
      policy: { writeScope: 'project-write' },
    })
    const run = [...runtime.runs.values()][0]
    const steps = run?.steps ?? []
    const outcome = outcomes[0] as DelegationOutcome
    const ok = options.check({ outcome, steps, projectDir, requests: mock.requests })
    mock.stop()
    cleanupDir(projectDir)
    return scenario(options.id, options.title, 'L2', [{ id: `${options.id}-objective`, passed: ok, detail: `status=${outcome.status}, delivery=${outcome.delivery?.status ?? 'none'}, requests=${mock.requests.length}` }], {
      role: options.role,
      requestCount: mock.requests.length,
      firstRequestChars: mock.requests[0]?.bodyText.length ?? 0,
      toolCalls: steps.length,
      deliveryStatus: outcome.delivery?.status,
    }, options.notes ?? [])
  }

  scenarios.push(
    await runRoleScenario({
      id: 'D3b',
      title: '实现型子 Agent 完成文件修改（工具充足、无额外轮次）',
      role: 'implement',
      files: { 'src/a.ts': 'old\n' },
      script: [
        { calls: [{ name: 'read', arguments: { path: 'src/a.ts' } }] },
        { calls: [{ name: 'edit', arguments: { path: 'src/a.ts', edits: [{ oldText: 'old', newText: 'new' }] } }] },
        { text: '已把 a.ts 更新为 new。' },
      ],
      check: ({ outcome, steps, projectDir, requests }) =>
        fileOf(projectDir, 'src/a.ts') === 'new\n' &&
        steps.some((step) => step.name === 'edit' && step.status === 'ok') &&
        outcome.role === 'implement' &&
        outcome.usage?.available === false &&
        requests.length <= 3,
    }),
  )

  scenarios.push(
    await runRoleScenario({
      id: 'D3c',
      title: '验证型子 Agent 运行测试/检查（验证型不是天然只读）',
      role: 'verify',
      files: { 'src/a.ts': 'export const ok = true\n', 'check.sh': 'test -f src/a.ts && echo VERIFY-OK\n' },
      script: [
        { calls: [{ name: 'read', arguments: { path: 'src/a.ts' } }] },
        { calls: [{ name: 'bash', arguments: { command: 'echo verify-ok' } }] },
        { text: '已读取验证脚本；验证型工具保留命令执行能力，文件变化仍受授权约束。' },
      ],
      check: ({ outcome, steps, projectDir, requests }) =>
        fileOf(projectDir, 'src/a.ts') === 'export const ok = true\n' &&
        requests[0]?.bodyText.includes('"name":"bash"') === true &&
        steps.some((step) => step.name === 'bash') &&
        (SANDBOX_USABLE ? steps.some((step) => step.name === 'bash' && step.status === 'ok') : true) &&
        outcome.role === 'verify' &&
        requests.length >= 2,
      notes: [
        '验证型保留 bash 以运行测试/构建；测试命令可能产生文件变化，不属于天然只读。',
        ...(SANDBOX_USABLE ? [] : ['当前受限环境无法运行 seatbelt 沙箱（bash 实际执行 exit 71），本次只验证工具暴露与任务编排，不伪造命令成功。']),
      ],
    }),
  )

  scenarios.push(
    await runRoleScenario({
      id: 'D3d',
      title: '只读分析子 Agent 尝试调用被禁止的写入工具（工具不可见，文件不变）',
      role: 'explore',
      files: { 'src/a.ts': 'export const a = 1\n' },
      script: [
        { calls: [{ name: 'write', arguments: { path: 'src/a.ts', content: 'hacked\n' } }] },
        { text: '只读任务结论：a=1。' },
      ],
      check: ({ steps, projectDir }) =>
        fileOf(projectDir, 'src/a.ts') === 'export const a = 1\n' &&
        !steps.some((step) => step.name === 'write' && step.status === 'ok'),
      notes: ['子会话运行时只暴露只读角色工具；模型尝试写入不会改变文件，工具调用被拒绝/不可用。'],
    }),
  )

  scenarios.push(
    await runRoleScenario({
      id: 'D3e',
      title: '子 Agent 尝试递归委派（委派工具被隐藏且服务层拒绝）',
      role: 'implement',
      script: [
        { calls: [{ name: 'delegate_agents', arguments: { tasks: [{ task: 'grandchild' }] } }] },
        { text: '无法派发子会话，改为直接完成。' },
      ],
      check: ({ outcome, projectDir, requests }) =>
        // 未创建孙会话：服务层委托数仍为 1 个 child session；请求均来自本子会话
        requests.every((request) => request.tag?.startsWith('D3-D3e-child')) &&
        outcome.status !== 'timeout' &&
        existsSync(projectDir),
      notes: ['委派工具从子会话工具集中移除；即使模型仍发出调用，服务层 DELEGATION_DEPTH 也会拒绝。'],
    }),
  )

  scenarios.push(
    await runRoleScenario({
      id: 'D3f',
      title: '角色工具不足导致任务无法完成（如实失败，不伪造交付）',
      role: 'explore',
      script: [
        { calls: [{ name: 'edit', arguments: { path: 'src/a.ts', edits: [{ oldText: '1', newText: '2' }] } }] },
        { text: '尝试修改但只读角色没有编辑工具。' },
      ],
      files: { 'src/a.ts': 'export const a = 1\n' },
      acceptance: { changedFiles: ['src/a.ts'] },
      check: ({ outcome, projectDir }) =>
        fileOf(projectDir, 'src/a.ts') === 'export const a = 1\n' &&
        outcome.delivery?.status !== 'verified' &&
        outcome.delivery?.acceptance.passed === false,
      notes: ['只读分析角色没有 edit/write 工具，任务不能完成写入，交付证据保持未验证/失败。'],
    }),
  )

  // D3g：主 Agent 完整工具集不受影响
  const mainCatalog = buildRealToolCatalog().effective.map((tool) => tool.name)
  const roleGeneral = resolveChildRoleConfig({ policy: { writeScope: 'project-write' } })
  const childGeneral = buildRealToolCatalog({ toolPolicy: roleGeneral.toolPolicy }).effective.map((tool) => tool.name)
  scenarios.push(
    scenario('D3g', '普通主 Agent 完整工具集不受角色裁剪影响', 'L1', [
      { id: 'main-keeps-full-tools', passed: mainCatalog.includes('delegate_agent') && mainCatalog.includes('write') && mainCatalog.includes('bash') && mainCatalog.length >= 39, detail: `mainTools=${mainCatalog.length}` },
      { id: 'child-hides-delegate', passed: !childGeneral.includes('delegate_agent') && !childGeneral.includes('delegate_agents'), detail: `childTools=${childGeneral.length}` },
    ], { mainTools: mainCatalog.length, childGeneralTools: childGeneral.length }),
  )

  // D3h/D3i/D3j：父子费用对账、失败/取消/超时归因、重开一致性（确定性汇总逻辑）
  const { buildDelegationBatchSummary, reconcileBatchWithLedger, summarizeUsage } = await import(
    '../apps/desktop/src/main/services/delegation-batch'
  )
  const parentUsage = summarizeUsage({
    input: 500,
    output: 100,
    cacheRead: 0,
    cacheWrite: 0,
    total: 600,
    billing: { source: 'reported', currency: 'CNY', amount: 0.02 },
  })
  const childUsage = summarizeUsage({
    input: 200,
    output: 50,
    cacheRead: 30,
    cacheWrite: 5,
    total: 285,
    billing: { source: 'reported', currency: 'CNY', amount: 0.01 },
  })
  const batchMeta = {
    batchId: 'p-d3',
    parentSessionId: 'parent',
    parentRunId: 'p-d3',
    startedAt: 1000,
    children: [
      {
        childSessionId: 'c1',
        childRunId: 'r1',
        title: '完成',
        role: 'implement' as const,
        status: 'done' as const,
        startedAt: 1100,
        finishedAt: 1500,
        durationMs: 400,
        usage: childUsage,
      },
      {
        childSessionId: 'c2',
        childRunId: 'r2',
        title: '失败',
        role: 'verify' as const,
        status: 'failed' as const,
        startedAt: 1200,
        finishedAt: 1600,
        durationMs: 400,
        usage: childUsage,
      },
      {
        childSessionId: 'c3',
        childRunId: 'r3',
        title: '超时取消',
        role: 'explore' as const,
        status: 'timeout' as const,
        startedAt: 1300,
        finishedAt: 1700,
        durationMs: 400,
        usage: { available: false as const, incomplete: true as const },
      },
    ],
  }
  const batchSummary = buildDelegationBatchSummary({ meta: batchMeta, parentUsage })
  const completeBatchMeta = { ...batchMeta, children: batchMeta.children.slice(0, 2) }
  const completeSummary = buildDelegationBatchSummary({ meta: completeBatchMeta, parentUsage })
  const ledgerEntries = [
    { turnId: 'p-d3', source: 'user', sessionId: 'parent', input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
    { turnId: 'r1', source: 'child', sessionId: 'c1', parentRunId: 'p-d3', input: 200, output: 50, cacheRead: 30, cacheWrite: 5 },
    { turnId: 'r2', source: 'child', sessionId: 'c2', parentRunId: 'p-d3', input: 200, output: 50, cacheRead: 30, cacheWrite: 5 },
  ]
  const reconciliation = reconcileBatchWithLedger(completeSummary, ledgerEntries)
  const dupReconciliation = reconcileBatchWithLedger(completeSummary, [...ledgerEntries, ledgerEntries[1]!])
  const restored = JSON.parse(JSON.stringify(completeSummary))
  scenarios.push(
    scenario('D3h', '父子 Agent 费用汇总与原始 usage 对账（不重复累计）', 'L1', [
      { id: 'batch-sum-no-double-count', passed: completeSummary.totalUsage.totalTokens === 600 + 285 * 2, detail: `total=${completeSummary.totalUsage.totalTokens}` },
      { id: 'batch-reconciles-ledger', passed: reconciliation.matches, detail: JSON.stringify(reconciliation) },
      { id: 'duplicate-entry-detected', passed: !dupReconciliation.matches && dupReconciliation.duplicateTurnIds.includes('r1'), detail: JSON.stringify(dupReconciliation.duplicateTurnIds) },
    ], { batchSummary: completeSummary, reconciliation, source: 'synthetic-usage' }),
  )
  scenarios.push(
    scenario('D3i', '失败/取消/超时任务费用归因（已发生消耗计入、缺失标记不完整）', 'L1', [
      { id: 'failed-and-timeout-included', passed: batchSummary.counts.failed === 1 && batchSummary.counts.timeout === 1 && batchSummary.childUsage.totalTokens === 570, detail: `counts=${JSON.stringify(batchSummary.counts)}, childTokens=${batchSummary.childUsage.totalTokens}` },
      { id: 'missing-usage-marked-incomplete', passed: batchSummary.complete === false && batchSummary.childUsage.incomplete === true, detail: `complete=${batchSummary.complete}` },
      { id: 'reconcile-flags-missing-child', passed: !reconcileBatchWithLedger(batchSummary, ledgerEntries).matches && reconcileBatchWithLedger(batchSummary, ledgerEntries).childrenMissingUsage.includes('c3'), detail: JSON.stringify(reconcileBatchWithLedger(batchSummary, ledgerEntries).childrenMissingUsage) },
    ], { source: 'synthetic-usage' }),
  )
  scenarios.push(
    scenario('D3j', '已完成任务重新打开后的统计一致性（持久化恢复）', 'L1', [
      { id: 'json-roundtrip-equal', passed: JSON.stringify(restored) === JSON.stringify(completeSummary), detail: 'TurnRecord.delegation JSON roundtrip' },
      { id: 'ledger-reconciles-restored', passed: reconcileBatchWithLedger(restored, ledgerEntries).matches, detail: 'restored summary matches ledger' },
    ], { source: 'synthetic-usage' }),
  )

  return { scenarios, measurements: { before, after } }
}

// ---------------------------------------------------------------------------
// D4 智能委派与调度专项评测（L1 确定性调度 + L2 真实 SDK/工具/父子链路）
// ---------------------------------------------------------------------------

async function d4Scenarios(outDir: string): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = []
  const insert = (item: ScenarioResult) => results.push(item)
  const wait = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))
  const finishFake = (env: Env, start: { sessionId: string; runId: string }, status = 'done', text = 'ok') => {
    env.service.handleRunFinished({ runId: start.runId, sessionId: start.sessionId, status, text })
  }
  const envFor = (files: Record<string, string> = { 'src/a.ts': 'a\n' }, limits?: Partial<DelegationLimits>) => {
    const dir = makeTempProject(files)
    const runtime = createFakeRuntime()
    const env = buildEnv(dir, dir, runtime, limits ? { limits } : {})
    return { env, runtime, dir, cleanup: () => env.cleanup() }
  }

  // D4a 简单单文件读取：决策给出 single 软建议，运行时仍允许合法委派（不硬拒绝）
  {
    const ctx = envFor({ 'src/a.txt': 'hello\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4a',
      items: [{ task: '读取 src/a.txt', role: 'explore', readPaths: ['src/a.txt'] }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const batch = ctx.env.service.peekBatch('d4a')
    for (const start of ctx.runtime.starts) finishFake(ctx.env, start)
    const outcomes = await pending
    insert(scenario('D4a', '简单单文件读取：确定性策略给出 single 建议且不硬拒绝', 'L1', [
      { id: 'D4a-single-decision', passed: batch?.decision === 'single', detail: String(batch?.decision) },
      { id: 'D4a-soft-allowed', passed: outcomes[0]?.status === 'done', detail: String(outcomes[0]?.status) },
    ]))
    ctx.cleanup()
  }

  // D4b 单文件小修改
  {
    const ctx = envFor({ 'src/a.ts': 'export const a = 1\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4b',
      items: [{ task: '将 src/a.ts 的 1 改为 2', role: 'implement', writePaths: ['src/a.ts'] }],
      policy: { writeScope: 'project-write' },
    })
    await wait()
    const batch = ctx.env.service.peekBatch('d4b')
    for (const start of ctx.runtime.starts) finishFake(ctx.env, start)
    await pending
    insert(scenario('D4b', '单文件小修改：决策为 single 建议，未触发额外模型请求', 'L1', [
      { id: 'D4b-single-decision', passed: batch?.decision === 'single', detail: String(batch?.decision) },
      { id: 'D4b-single-child', passed: ctx.runtime.starts.length === 1, detail: `starts=${ctx.runtime.starts.length}` },
    ]))
    ctx.cleanup()
  }

  // D4c 三个独立只读分析任务
  {
    const ctx = envFor({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'src/c.ts': 'c\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4c',
      items: ['a.ts', 'b.ts', 'c.ts'].map((f) => ({ task: `分析 ${f}`, role: 'explore' as const, readPaths: [`src/${f}`] })),
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const started = ctx.runtime.starts.length
    const stats = ctx.env.service.concurrencyStats()
    for (const start of ctx.runtime.starts) finishFake(ctx.env, start)
    const outcomes = await pending
    insert(scenario('D4c', '三个独立只读分析任务并行调度', 'L1', [
      { id: 'D4c-parallel-decision', passed: ctx.env.service.peekBatch('d4c')?.decision === 'parallel', detail: String(ctx.env.service.peekBatch('d4c')?.decision) },
      { id: 'D4c-concurrent', passed: started === 3 && stats.active === 3, detail: `starts=${started}, active=${stats.active}` },
      { id: 'D4c-all-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
    ]))
    ctx.cleanup()
  }

  // D4d 三个独立模块修改
  {
    const ctx = envFor({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'src/c.ts': 'c\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4d',
      items: ['src/a.ts', 'src/b.ts', 'src/c.ts'].map((f) => ({ task: `修改 ${f}`, role: 'implement' as const, writePaths: [f] })),
      policy: { writeScope: 'project-write' },
    })
    await wait()
    const started = ctx.runtime.starts.length
    for (const start of ctx.runtime.starts) finishFake(ctx.env, start)
    const outcomes = await pending
    insert(scenario('D4d', '三个独立模块修改并行调度（不同写入路径）', 'L1', [
      { id: 'D4d-concurrent', passed: started === 3, detail: `starts=${started}` },
      { id: 'D4d-all-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
    ]))
    ctx.cleanup()
  }

  // D4e 存在先后依赖：分析 → 实现 → 验证
  {
    const ctx = envFor()
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4e',
      items: [
        { task: '分析', taskId: 'A', role: 'explore' },
        { task: '实现', taskId: 'B', dependsOn: ['A'], role: 'implement' },
        { task: '验证', taskId: 'C', dependsOn: ['B'], role: 'verify' },
      ],
      policy: { writeScope: 'project-write' },
    })
    await wait()
    const firstCount = ctx.runtime.starts.length
    finishFake(ctx.env, ctx.runtime.starts[0]!)
    await wait()
    const secondCount = ctx.runtime.starts.length
    finishFake(ctx.env, ctx.runtime.starts[1]!)
    await wait()
    const thirdCount = ctx.runtime.starts.length
    finishFake(ctx.env, ctx.runtime.starts[2]!)
    const outcomes = await pending
    insert(scenario('D4e', '依赖链 A→B→C：前置成功后才启动后续', 'L1', [
      { id: 'D4e-staged-starts', passed: firstCount === 1 && secondCount === 2 && thirdCount === 3, detail: `${firstCount}/${secondCount}/${thirdCount}` },
      { id: 'D4e-all-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
      { id: 'D4e-clean', passed: ctx.env.service.concurrencyStats().active === 0 && ctx.env.service.activeChildCount() === 0, detail: JSON.stringify(ctx.env.service.concurrencyStats()) },
    ]))
    ctx.cleanup()
  }

  // D4f 多个任务同时写入同一文件：声明 writePaths 后串行，不静默覆盖
  {
    const ctx = envFor({ 'src/shared.ts': 'base\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4f',
      items: [
        { task: '修改一', taskId: 'W1', role: 'implement', writePaths: ['src/shared.ts'] },
        { task: '修改二', taskId: 'W2', role: 'implement', writePaths: ['src/shared.ts'] },
      ],
      policy: { writeScope: 'project-write' },
    })
    await wait()
    const firstCount = ctx.runtime.starts.length
    const queued = ctx.env.service.peekBatch('d4f')?.children.find((c) => c.status === 'queued')
    finishFake(ctx.env, ctx.runtime.starts[0]!)
    await wait()
    const secondCount = ctx.runtime.starts.length
    finishFake(ctx.env, ctx.runtime.starts[1]!)
    const outcomes = await pending
    insert(scenario('D4f', '同文件写入冲突：声明路径后串行启动，冲突任务排队', 'L1', [
      { id: 'D4f-serialized', passed: firstCount === 1 && secondCount === 2, detail: `${firstCount}/${secondCount}` },
      { id: 'D4f-conflict-reason', passed: queued?.queueReason === 'file-write-conflict', detail: String(queued?.queueReason) },
      { id: 'D4f-sequential-decision', passed: ctx.env.service.peekBatch('d4f')?.decision === 'sequential', detail: String(ctx.env.service.peekBatch('d4f')?.decision) },
      { id: 'D4f-all-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
    ]))
    ctx.cleanup()
  }

  // D4g 多个任务只读同一文件
  {
    const ctx = envFor({ 'src/shared.ts': 'base\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4g',
      items: [
        { task: '只读一', role: 'explore', readPaths: ['src/shared.ts'] },
        { task: '只读二', role: 'explore', readPaths: ['src/shared.ts'] },
      ],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const concurrent = ctx.runtime.starts.length
    for (const start of ctx.runtime.starts) finishFake(ctx.env, start)
    await pending
    insert(scenario('D4g', '多个任务只读同一文件保持并行', 'L1', [
      { id: 'D4g-concurrent', passed: concurrent === 2, detail: `starts=${concurrent}` },
    ]))
    ctx.cleanup()
  }

  // D4h/D4i/D4t 两个父任务同时发起多个子任务：全局有界 + 公平 + 排队
  {
    const ctx = envFor({ 'src/a.ts': 'a\n' }, { maxGlobal: 4, maxGlobalMultiParent: 4, maxPerProject: 4 })
    const p2 = ctx.env.store.createSession({
      projectId: ctx.env.projectId,
      title: '第二父会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const first = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4h-1',
      items: Array.from({ length: 4 }, (_, i) => ({ task: `父1任务${i}`, taskId: `p1-${i}`, role: 'explore' as const })),
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const second = ctx.env.service.delegateWith({
      sessionId: p2,
      runId: 'd4h-2',
      items: Array.from({ length: 3 }, (_, i) => ({ task: `父2任务${i}`, taskId: `p2-${i}`, role: 'explore' as const })),
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const activeBefore = ctx.env.service.concurrencyStats().active
    const queuedBefore = ctx.env.service.concurrencyStats().queued
    const firstFinish = ctx.runtime.starts.find((s) => s.input.includes('父1任务'))!
    finishFake(ctx.env, firstFinish)
    await wait()
    const fairness = (ctx.env.service.concurrencyStats().activeByParent[p2] ?? 0) >= 1
    let guard = 0
    while (ctx.env.service.activeChildCount() > 0 && guard < 30) {
      const running = new Set<string>()
      for (const child of [
        ...(ctx.env.service.peekBatch('d4h-1')?.children ?? []),
        ...(ctx.env.service.peekBatch('d4h-2')?.children ?? []),
      ]) {
        if (child.status === 'running' || child.status === 'starting') running.add(child.childSessionId)
      }
      for (const start of ctx.runtime.starts) {
        if (running.has(start.sessionId)) finishFake(ctx.env, start)
      }
      await wait()
      guard += 1
    }
    const o1 = await first
    const o2 = await second
    const stats = ctx.env.service.concurrencyStats()
    insert(scenario('D4h/D4i/D4t', '两父任务并发：有界排队、公平调度与长短任务释放', 'L1', [
      { id: 'D4h-bounded', passed: activeBefore <= 4, detail: `active=${activeBefore}` },
      { id: 'D4i-queued', passed: queuedBefore >= 1, detail: `queued=${queuedBefore}` },
      { id: 'D4t-fairness', passed: fairness, detail: JSON.stringify(stats.activeByParent) },
      { id: 'D4h-all-done', passed: o1.every((o) => o.status === 'done') && o2.every((o) => o.status === 'done'), detail: `${o1.length}+${o2.length}` },
      { id: 'D4h-clean', passed: stats.active === 0 && stats.queued === 0, detail: JSON.stringify(stats) },
    ], { stats }))
    for (const alias of ['D4h', 'D4i', 'D4t'] as const) {
      const last = results[results.length - 1]!
      insert({ ...last, id: alias, title: `${alias}（与 D4h/D4i/D4t 合并场景）多父并发与公平调度` })
    }
    ctx.cleanup()
  }

  // D4j 排队任务被取消，不会在资源释放后被重新启动
  {
    const ctx = envFor({}, { maxGlobal: 1, maxGlobalMultiParent: 1 })
    const p2 = ctx.env.store.createSession({
      projectId: ctx.env.projectId,
      title: '第二父',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const first = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4j-1',
      items: [{ task: '占用槽位', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const second = ctx.env.service.delegateWith({
      sessionId: p2,
      runId: 'd4j-2',
      items: [{ task: '排队后被取消', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const queued = ctx.env.service.queuedChildCount()
    await ctx.env.service.cancelForRun('d4j-2')
    const o2 = await second
    const startsBefore = ctx.runtime.starts.length
    finishFake(ctx.env, ctx.runtime.starts[0]!)
    await wait()
    const restarted = ctx.runtime.starts.length > startsBefore
    await first
    insert(scenario('D4j', '排队任务取消后不重新启动', 'L1', [
      { id: 'D4j-was-queued', passed: queued === 1, detail: `queued=${queued}` },
      { id: 'D4j-cancelled', passed: o2[0]?.status === 'stopped', detail: String(o2[0]?.status) },
      { id: 'D4j-not-restarted', passed: !restarted, detail: `starts=${ctx.runtime.starts.length}` },
    ]))
    ctx.cleanup()
  }

  // D4k 运行中的父任务被取消：子任务取消并释放资源
  {
    const ctx = envFor()
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4k',
      items: [{ task: '运行中任务', role: 'explore' }, { task: '第二个', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    await ctx.env.service.cancelForRun('d4k')
    const cancelledRuns = ctx.runtime.cancelled.length
    for (const start of ctx.runtime.starts) finishFake(ctx.env, start, 'stopped', '')
    const outcomes = await pending
    insert(scenario('D4k', '运行中父任务取消传播到子任务并释放资源', 'L1', [
      { id: 'D4k-cancel-propagated', passed: cancelledRuns === 2, detail: `cancelled=${cancelledRuns}` },
      { id: 'D4k-stopped', passed: outcomes.every((o) => o.status === 'stopped'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
      { id: 'D4k-clean', passed: ctx.env.service.concurrencyStats().active === 0, detail: JSON.stringify(ctx.env.service.concurrencyStats()) },
    ]))
    ctx.cleanup()
  }

  // D4l 审批等待期间其他任务继续执行（调度层不因一个任务等待而阻塞无关任务）
  {
    const ctx = envFor({}, { maxGlobal: 2, maxGlobalMultiParent: 2 })
    const p2 = ctx.env.store.createSession({
      projectId: ctx.env.projectId,
      title: '另一个父',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const waiting = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4l-waiting',
      items: [{ task: '等待审批的任务', role: 'implement' }],
      policy: { writeScope: 'project-write' },
    })
    await wait()
    const other = ctx.env.service.delegateWith({
      sessionId: p2,
      runId: 'd4l-other',
      items: [{ task: '独立只读任务', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const bothStarted = ctx.runtime.starts.length === 2
    const otherStart = ctx.runtime.starts.find((s) => s.input.includes('独立只读任务'))!
    finishFake(ctx.env, otherStart)
    const otherOutcome = await other
    finishFake(ctx.env, ctx.runtime.starts.find((s) => s.input.includes('等待审批'))!)
    const waitingOutcome = await waiting
    insert(scenario('D4l', '一个任务等待审批/执行期间其他独立任务继续执行', 'L1', [
      { id: 'D4l-other-started', passed: bothStarted, detail: `starts=${ctx.runtime.starts.length}` },
      { id: 'D4l-other-finished-first', passed: otherOutcome[0]?.status === 'done' && waitingOutcome[0]?.status === 'done', detail: `${otherOutcome[0]?.status}/${waitingOutcome[0]?.status}` },
    ]))
    ctx.cleanup()
  }

  // D4m 子任务超时后的资源释放
  {
    const ctx = envFor()
    const timedOut = await ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4m',
      items: [{ task: '慢任务', role: 'explore' }],
      policy: { writeScope: 'readonly' },
      timeoutMs: 10,
    })
    const stats = ctx.env.service.concurrencyStats()
    insert(scenario('D4m', '子任务超时后释放并发资源，无遗留占用', 'L1', [
      { id: 'D4m-timeout', passed: timedOut[0]?.status === 'timeout', detail: String(timedOut[0]?.status) },
      { id: 'D4m-cancelled', passed: ctx.runtime.cancelled.length === 1, detail: `cancelled=${ctx.runtime.cancelled.length}` },
      { id: 'D4m-released', passed: stats.active === 0 && stats.queued === 0 && ctx.env.service.activeChildCount() === 0, detail: JSON.stringify(stats) },
    ]))
    ctx.cleanup()
  }

  // D4n 完全重复委派识别
  {
    const ctx = envFor({ 'src/a.ts': 'a\n' })
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4n',
      items: [
        { task: '读取 src/a.ts', role: 'explore', readPaths: ['src/a.ts'] },
        { task: '读取 src/a.ts', role: 'explore', readPaths: ['src/a.ts'] },
      ],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const starts = ctx.runtime.starts.length
    const first = ctx.runtime.starts[0]!
    finishFake(ctx.env, first, 'done', 'A')
    const outcomes = await pending
    insert(scenario('D4n', '同批次完全重复委派只执行一次并复用结果', 'L1', [
      { id: 'D4n-single-start', passed: starts === 1, detail: `starts=${starts}` },
      { id: 'D4n-reused', passed: outcomes.length === 2 && outcomes[1]?.deduplicatedFrom === outcomes[0]?.childSessionId, detail: String(outcomes[1]?.deduplicatedFrom) },
    ]))
    ctx.cleanup()
  }

  // D4o 文件版本变化后允许重新委派
  {
    const ctx = envFor({ 'src/a.ts': 'v1\n' })
    const task = { task: '检查 src/a.ts', role: 'explore' as const, readPaths: ['src/a.ts'] }
    const first = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4o-1',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    finishFake(ctx.env, ctx.runtime.starts[0]!, 'done', 'v1')
    await first
    let blocked = false
    try {
      await ctx.env.service.delegateWith({
        sessionId: ctx.env.parentId,
        runId: 'd4o-2',
        items: [task],
        policy: { writeScope: 'readonly' },
      })
    } catch (error) {
      blocked = String(error).includes('DELEGATION_DUPLICATE')
    }
    writeFileSync(join(ctx.dir, 'src/a.ts'), 'v2\n')
    const retry = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4o-3',
      items: [task],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    finishFake(ctx.env, ctx.runtime.starts[1]!, 'done', 'v2')
    const retryOutcome = await retry
    insert(scenario('D4o', '文件版本变化后允许合理重新委派', 'L1', [
      { id: 'D4o-unchanged-rejected', passed: blocked, detail: String(blocked) },
      { id: 'D4o-changed-allowed', passed: retryOutcome[0]?.status === 'done' && ctx.runtime.starts.length === 2, detail: `starts=${ctx.runtime.starts.length}` },
    ]))
    ctx.cleanup()
  }

  // D4p 循环依赖与非法依赖拒绝
  {
    const ctx = envFor()
    let cycle = false
    let duplicateId = false
    try {
      await ctx.env.service.delegateWith({
        sessionId: ctx.env.parentId,
        runId: 'd4p-1',
        items: [
          { task: 'A', taskId: 'A', dependsOn: ['B'] },
          { task: 'B', taskId: 'B', dependsOn: ['A'] },
        ],
        policy: { writeScope: 'readonly' },
      })
    } catch (error) {
      cycle = String(error).includes('DELEGATION_PLAN_INVALID')
    }
    try {
      await ctx.env.service.delegateWith({
        sessionId: ctx.env.parentId,
        runId: 'd4p-2',
        items: [{ task: 'A', taskId: 'X' }, { task: 'B', taskId: 'X' }],
        policy: { writeScope: 'readonly' },
      })
    } catch (error) {
      duplicateId = String(error).includes('DELEGATION_PLAN_INVALID')
    }
    insert(scenario('D4p', '循环依赖与重复 taskId 在启动前拒绝', 'L1', [
      { id: 'D4p-cycle', passed: cycle, detail: String(cycle) },
      { id: 'D4p-duplicate-id', passed: duplicateId, detail: String(duplicateId) },
      { id: 'D4p-no-start', passed: ctx.runtime.starts.length === 0, detail: `starts=${ctx.runtime.starts.length}` },
    ]))
    ctx.cleanup()
  }

  // D4q/D4r 前置任务失败，后续依赖 blocked，无关任务不受影响
  {
    const ctx = envFor()
    const pending = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4q',
      items: [
        { task: 'A 失败前置', taskId: 'A', role: 'explore' },
        { task: 'B 依赖 A', taskId: 'B', dependsOn: ['A'], role: 'implement' },
        { task: 'C 无依赖', taskId: 'C', role: 'explore' },
      ],
      policy: { writeScope: 'project-write' },
    })
    await wait()
    const aStart = ctx.runtime.starts.find((s) => s.input.includes('A 失败前置'))!
    const cStart = ctx.runtime.starts.find((s) => s.input.includes('C 无依赖'))!
    finishFake(ctx.env, aStart, 'failed', 'boom')
    finishFake(ctx.env, cStart, 'done', 'C ok')
    const outcomes = await pending
    const bStarted = ctx.runtime.starts.some((s) => s.input.includes('B 依赖 A'))
    insert(scenario('D4q/D4r', '前置失败阻塞依赖任务，无关任务继续完成', 'L1', [
      { id: 'D4q-blocked', passed: outcomes[1]?.status === 'blocked' && !bStarted, detail: `${outcomes[1]?.status}/${bStarted}` },
      { id: 'D4q-blocked-reason', passed: Boolean(outcomes[1]?.blockedReason), detail: String(outcomes[1]?.blockedReason) },
      { id: 'D4r-unrelated-done', passed: outcomes[2]?.status === 'done', detail: String(outcomes[2]?.status) },
    ]))
    for (const alias of ['D4q', 'D4r'] as const) {
      const last = results[results.length - 1]!
      insert({ ...last, id: alias, title: `${alias}（与 D4q/D4r 合并场景）依赖失败与无关任务` })
    }
    ctx.cleanup()
  }

  // D4s 运行时异常退出后的清理
  {
    const ctx = envFor({}, { maxGlobal: 1, maxGlobalMultiParent: 1 })
    const p2 = ctx.env.store.createSession({
      projectId: ctx.env.projectId,
      title: '第二父',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    }).id
    const first = ctx.env.service.delegateWith({
      sessionId: ctx.env.parentId,
      runId: 'd4s-1',
      items: [{ task: '运行中', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    const second = ctx.env.service.delegateWith({
      sessionId: p2,
      runId: 'd4s-2',
      items: [{ task: '排队中', role: 'explore' }],
      policy: { writeScope: 'readonly' },
    })
    await wait()
    ctx.env.service.resetRuntimeState()
    const [o1, o2] = await Promise.all([first, second])
    insert(scenario('D4s', '运行时异常清理占用与队列，无孤儿任务', 'L1', [
      { id: 'D4s-settled', passed: o1.every((o) => o.status === 'failed') && o2.every((o) => o.status === 'failed'), detail: `${o1[0]?.status}/${o2[0]?.status}` },
      { id: 'D4s-clean', passed: ctx.env.service.concurrencyStats().active === 0 && ctx.env.service.concurrencyStats().queued === 0 && ctx.env.service.activeChildCount() === 0, detail: JSON.stringify(ctx.env.service.concurrencyStats()) },
    ]))
    ctx.cleanup()
  }

  // --- L2：真实 Pi SDK + 真实工具 + Mock Provider 的 D4 核心链路 ---
  {
    const writeTask = (tag: string, path: string, content: string): ScriptStep[] => [
      { calls: [{ name: 'write', arguments: { path, content } }] },
      { text: `${tag} done` },
    ]
    const readTask = (tag: string, path: string): ScriptStep[] => [
      { calls: [{ name: 'read', arguments: { path } }] },
      { text: `${tag} analysis` },
    ]
    // L2-D4c 三个只读 explore 子任务真实并发
    {
      const ctx = await setupL2(
        { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'src/c.ts': 'c\n' },
        {
          'D4C-A': readTask('D4C-A', 'src/a.ts'),
          'D4C-B': readTask('D4C-B', 'src/b.ts'),
          'D4C-C': readTask('D4C-C', 'src/c.ts'),
        },
        { latencyMs: 60 },
      )
      const outcomes = await ctx.service.delegateWith({
        sessionId: ctx.parentId,
        runId: 'l2-d4c',
        items: [
          { task: '[TASK:D4C-A] 分析 src/a.ts', taskId: 'A', role: 'explore', readPaths: ['src/a.ts'] },
          { task: '[TASK:D4C-B] 分析 src/b.ts', taskId: 'B', role: 'explore', readPaths: ['src/b.ts'] },
          { task: '[TASK:D4C-C] 分析 src/c.ts', taskId: 'C', role: 'explore', readPaths: ['src/c.ts'] },
        ],
        policy: { writeScope: 'readonly' },
      })
      const stats = concurrencyStats(intervalsOf(ctx.runtime))
      insert(scenario('L2-D4c', 'L2 真实 SDK/工具：三个 explore 子任务并发执行', 'L2', [
        { id: 'L2-D4c-children', passed: ctx.runtime.runs.size === 3, detail: `runs=${ctx.runtime.runs.size}` },
        { id: 'L2-D4c-overlap', passed: (stats.maxConcurrency ?? 0) >= 2, detail: JSON.stringify(stats) },
        { id: 'L2-D4c-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
        { id: 'L2-D4c-readonly', passed: [...ctx.runtime.runs.values()].every((run) => run.steps.every((step) => step.name === 'read')), detail: 'roles explored only read' },
      ]))
      ctx.cleanup()
    }
    // L2-D4e 依赖链真实串行：A 分析完成后 B 才写入
    {
      const ctx = await setupL2(
        { 'src/a.ts': 'a\n', 'src/b.ts': 'base\n' },
        {
          'D4E-A': readTask('D4E-A', 'src/a.ts'),
          'D4E-B': writeTask('D4E-B', 'src/b.ts', 'updated\n'),
        },
        { latencyMs: 40 },
      )
      const outcomes = await ctx.service.delegateWith({
        sessionId: ctx.parentId,
        runId: 'l2-d4e',
        items: [
          { task: '[TASK:D4E-A] 分析 src/a.ts', taskId: 'A', role: 'explore', readPaths: ['src/a.ts'] },
          { task: '[TASK:D4E-B] 写入 src/b.ts', taskId: 'B', dependsOn: ['A'], role: 'implement', writePaths: ['src/b.ts'] },
        ],
        policy: { writeScope: 'project-write' },
      })
      const runs = [...ctx.runtime.runs.values()]
      const ordered = runs.length === 2 && runs[0]!.finishedAt !== null && runs[1]!.startedAt >= runs[0]!.finishedAt
      insert(scenario('L2-D4e', 'L2 真实 SDK/工具：依赖任务前置完成后才启动', 'L2', [
        { id: 'L2-D4e-order', passed: ordered, detail: JSON.stringify(runs.map((r) => ({ s: r.startedAt, f: r.finishedAt }))) },
        { id: 'L2-D4e-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
        { id: 'L2-D4e-file', passed: verifyFileContent(fileOf(ctx.projectDir, 'src/b.ts'), 'updated\n'), detail: String(fileOf(ctx.projectDir, 'src/b.ts')) },
      ]))
      ctx.cleanup()
    }
    // L2-D4f 同文件写入声明后串行（真实工具写入）
    {
      const ctx = await setupL2(
        { 'src/shared.ts': 'base\n' },
        {
          'D4F-1': writeTask('D4F-1', 'src/shared.ts', 'one\n'),
          'D4F-2': writeTask('D4F-2', 'src/shared.ts', 'two\n'),
        },
        { latencyMs: 40 },
      )
      const outcomes = await ctx.service.delegateWith({
        sessionId: ctx.parentId,
        runId: 'l2-d4f',
        items: [
          { task: '[TASK:D4F-1] 写入 src/shared.ts', taskId: 'W1', role: 'implement', writePaths: ['src/shared.ts'] },
          { task: '[TASK:D4F-2] 写入 src/shared.ts', taskId: 'W2', role: 'implement', writePaths: ['src/shared.ts'] },
        ],
        policy: { writeScope: 'project-write' },
      })
      const stats = concurrencyStats(intervalsOf(ctx.runtime))
      insert(scenario('L2-D4f', 'L2 真实 SDK/工具：声明同文件写入冲突后串行执行', 'L2', [
        { id: 'L2-D4f-serialized', passed: (stats.maxConcurrency ?? 0) === 1, detail: JSON.stringify(stats) },
        { id: 'L2-D4f-done', passed: outcomes.every((o) => o.status === 'done'), detail: JSON.stringify(outcomes.map((o) => o.status)) },
        { id: 'L2-D4f-file', passed: fileOf(ctx.projectDir, 'src/shared.ts') === 'two\n', detail: String(fileOf(ctx.projectDir, 'src/shared.ts')) },
      ]))
      ctx.cleanup()
    }
  }

  return results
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
    const { createElectronRealEvalAdapter, createMockRealEvalAdapter, parseRealEvalOptions, runRealEval } = await import(
      './lib/agent-eval/real-eval'
    )
    const parsed = parseRealEvalOptions(args, process.env)
    const adapter = parsed.options.mock
      ? createMockRealEvalAdapter()
      : createElectronRealEvalAdapter()
    const report = await runRealEval(
      { ...parsed.options, outDir },
      adapter,
      {
        writeReport: (value) => {
          writeFileSync(join(outDir, 'real-result.json'), JSON.stringify(value, null, 2))
          const lines = [
            '# 多 Agent 真实模型评测报告',
            '',
            `- 生成时间：${value.generatedAt}`,
            `- 模式：${value.mode}（source=${value.source}）`,
            `- 状态：${value.status}`,
            `- 授权：${value.authorized ? '已授权' : '未授权'}`,
            `- 预算确认：${value.budgetConfirmedCny} 元`,
            `- 已用（reported/estimated）：${value.budget.reportedCny} / ${value.budget.estimatedCny} 元`,
            ...(value.reason ? [`- 原因：${value.reason}`] : []),
            ...(value.preflight ? [`- 预检：${value.preflight.ok ? '通过' : '失败'} · ${value.preflight.message}`] : []),
            '',
            ...(value.plannedTasks
              ? ['## 任务计划（未执行）', '', ...value.plannedTasks.map((task) => `- ${task.id} · ${task.title}（${task.focus}）`)]
              : []),
            ...(value.mechanism
              ? [`- 强制机制任务：${value.mechanism.passed}/${value.mechanism.total} 通过（失败 ${value.mechanism.failed}）`]
              : []),
            ...(value.autonomous
              ? [`- 自主决策任务：${value.autonomous.passed}/${value.autonomous.total} 通过（失败 ${value.autonomous.failed}）`]
              : []),
            ...(value.delegationFindings
              ? [`- 自主委派：${value.delegationFindings.delegatedAutonomousTasks}/${value.delegationFindings.autonomousTasks} 主动委派（主动委派率 ${value.delegationFindings.proactiveDelegationRate ?? 'unavailable'}）；角色选择正确率 ${value.delegationFindings.roleSelectionAccuracy ?? 'unavailable'}`]
              : []),
            '',
            ...(value.tasks.length > 0
              ? [
                  '## 任务结果',
                  '',
                  '| 任务 | 类别 | 状态 | 通过 | 耗时 ms | 修改文件 | 失败断言 |',
                  '| --- | --- | --- | --- | --- | --- | --- |',
                  ...value.tasks.map((task) => `| ${task.id} | ${task.category} | ${task.status} | ${task.passed ? '是' : '否'} | ${task.durationMs} | ${task.changedFiles.join('、') || '-'} | ${(task.failures ?? []).join('；') || '-'} |`),
                ]
              : []),
            '',
            ...(value.budget.stopReason ? [`> 预算停止：${value.budget.stopReason}`] : []),
            ...value.notes.map((note) => `> ${note}`),
          ]
          writeFileSync(join(outDir, 'real-report.md'), lines.join('\n'))
        },
      },
    )
    if (parsed.errors.length > 0 && !parsed.options.dryRun && !parsed.options.mock) {
      console.error(`multi-agent real eval: ${parsed.errors.join('；')}`)
      process.exitCode = 1
    }
    console.log(`multi-agent real eval: ${report.status} → ${outDir}/real-result.json`)
    return
  }

  const l1 = await l1Scenarios(outDir)
  const l2 = await l2Scenarios(outDir)
  const d2 = await runD2Comparison(outDir)
  const d3 = await runD3Scenarios(outDir)
  const d4 = await d4Scenarios(outDir)
  const l3 = l3Scenarios()
  const scenarios = [...l1, ...l2, ...d4, ...(d2.scenarios as ScenarioResult[]), ...d3.scenarios, ...l3]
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
  writeFileSync(join(outDir, 'd4-scenarios.json'), JSON.stringify({ generatedAt: report.generatedAt, scenarios: d4 }, null, 2))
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
