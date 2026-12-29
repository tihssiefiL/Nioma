/**
 * 第二十二轮评测执行器：复用现有 e2e-harness / mock-model / recording-proxy /
 * agent 事件解析，不新建模型调用框架。
 *
 * - offline / mock-provider：真实 Electron + 真实 Agent utilityProcess + 真实工具 +
 *   本地 Mock Provider；不读取真实凭据、不产生费用。
 * - real-provider：只有外部显式授权与预算确认后由 CLI 进入；复制隔离凭据后走真实渠道，
 *   通过录制代理记录请求并在转发前执行预算闸门（未授权时永不执行）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import type { MockResponder, MockStep } from '../types'
import { prepareHarness, type Harness } from '../../e2e-harness'
import { applyMockChannel, applyProxyChannel, bindEvalSessions, readAllSessions, readSessionEvents } from '../fixtures'
import { createMockModel, type MockModelServer } from '../mock-model'
import { createRecordingProxy, type RecordingProxy } from '../recording-proxy'
import { collectEvidenceFromHome } from '../real-eval'
import { setSessionAutoMode } from '../runner'
import { evaluateTask } from './evaluator'
import { BudgetController, estimateCostCny, type PriceTable } from './budget'
import { createBudgetGate, type BudgetGate } from './budget-gate'
import type { MockModelOptions } from '../mock-model'
import { isAllowedPath } from './catalog'
import { resolveEvalEndpointBaseUrl, type EvalTarget } from './target'
import {
  STRICT_RETRY_ENV,
  configureAndVerifyEvalRetryPolicy,
  describeStrictRetryPolicy,
  readRuntimeRetryDiagnostics,
  type LoadedRetryPolicy,
  type RuntimeRetryDiagnostics,
} from './runtime-retry'
import type {
  ChildDeliveryView,
  ContextEvidenceView,
  EvalMode,
  ModelUsageRecord,
  TaskDef,
  TaskEvaluation,
  TaskRunEvidence,
} from './types'

export type LiveMode = 'offline' | 'mock-provider' | 'real-provider'

const MOCK_USAGE = (index: number): Record<string, unknown> => {
  const prompt = 1200 + index * 300
  const completion = 80 + index * 40
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: 100 },
  }
}

function withUsage(step: MockStep, index: number): MockStep {
  if (step.type === 'error') return step
  return { ...step, usage: MOCK_USAGE(index) }
}

/** 为任务生成离线 mock 模型脚本（写文件通过真实 write 工具完成，不直接改盘）。 */
export function createTaskMockResponder(task: TaskDef): MockResponder {
  return (ctx): MockStep => {
    const index = ctx.index
    if (task.id === 'E1') {
      if (index === 0) {
        return withUsage(
          {
            type: 'tool_calls',
            calls: [{ name: 'memory_add', arguments: { text: '本项目使用 Bun 运行测试和脚本' } }],
          },
          index,
        )
      }
      return withUsage({ type: 'text', text: '已记住：本项目使用 Bun。' }, index)
    }
    if (task.id === 'E2') {
      if (index === 0) {
        return withUsage(
          {
            type: 'tool_calls',
            calls: [
              {
                name: 'memory_update',
                arguments: { id: 'm-npm', text: '本项目使用 Bun 安装依赖和运行脚本' },
              },
            ],
          },
          index,
        )
      }
      return withUsage({ type: 'text', text: '已更正长期记忆：使用 Bun。' }, index)
    }
    if (task.id === 'E3') {
      if (index === 0) {
        return withUsage(
          {
            type: 'tool_calls',
            calls: [{ name: 'task_list', arguments: { mode: 'resumeFrom:source' } }],
          },
          index,
        )
      }
      return withUsage({ type: 'text', text: '已从会话 source 接入未完成任务计划。' }, index)
    }
    if (index === 0) {
      const files = Object.entries(task.referenceFiles ?? {}).filter(([path]) =>
        isAllowedPath(path, task.allowedPaths),
      )
      if (files.length === 0) {
        return withUsage({ type: 'text', text: '已分析完成。' }, index)
      }
      return withUsage(
        {
          type: 'tool_calls',
          calls: files.map(([path, content]) => ({
            name: 'write',
            arguments: { path, content },
          })),
        },
        index,
      )
    }
    return withUsage(
      { type: 'text', text: task.followUpPrompts?.length ? '已完成当前需求与追加/变更需求。' : '已完成。' },
      index,
    )
  }
}

export function taskTurns(task: TaskDef): string[] {
  const turns = task.contextSpec?.turns ?? [task.prompt, ...(task.followUpPrompts ?? [])]
  return turns.length > 0 ? turns : [task.prompt]
}

function projectIdFor(task: TaskDef): string {
  return `r22-${task.id.toLowerCase()}-project`
}

function seedTaskHome(task: TaskDef, home: string, projectId: string): void {
  const seed = task.contextSpec?.seed
  if (!seed) return
  if (seed.homeFiles) {
    for (const [rel, raw] of Object.entries(seed.homeFiles)) {
      const target = join(home, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, raw.replaceAll('__PROJECT__', projectId), 'utf8')
    }
  }
  if (seed.memoryItems && !seed.homeFiles?.['memory.json']) {
    writeFileSync(
      join(home, 'memory.json'),
      JSON.stringify({
        version: 2,
        items: seed.memoryItems.map((item) =>
          JSON.parse(JSON.stringify(item).replaceAll('__PROJECT__', projectId)) as Record<string, unknown>,
        ),
      }),
      'utf8',
    )
  }
  if (seed.sessionTasks) {
    for (const [sessionId, doc] of Object.entries(seed.sessionTasks)) {
      const dir = join(home, 'sessions', sessionId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'tasks.json'), JSON.stringify(doc), 'utf8')
    }
    const projectsPath = join(home, 'projects.json')
    if (existsSync(projectsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(projectsPath, 'utf8')) as {
          sessions?: Array<Record<string, unknown>>
        }
        const sessions = parsed.sessions ?? []
        for (const sessionId of Object.keys(seed.sessionTasks)) {
          if (sessions.some((item) => item.id === sessionId)) continue
          sessions.push({
            id: sessionId,
            projectId,
            mode: 'agent',
            title: `历史任务 ${sessionId}`,
            channelId: '',
            modelId: '',
            status: 'idle',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          })
        }
        writeFileSync(projectsPath, JSON.stringify({ ...parsed, sessions }), 'utf8')
      } catch {
        // 保持原文件，后续验收会失败并暴露问题。
      }
    }
  }
}

function collectHomeFiles(home: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of ['memory.json', 'projects.json']) {
    const file = join(home, name)
    if (existsSync(file)) out[name] = readFileSync(file, 'utf8')
  }
  const sessionsDir = join(home, 'sessions')
  if (existsSync(sessionsDir)) {
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(sessionsDir, entry.name, 'tasks.json')
      if (existsSync(file)) out[`sessions/${entry.name}/tasks.json`] = readFileSync(file, 'utf8')
    }
  }
  return out
}

function parseMemoryItems(homeFiles: Record<string, string>): Array<Record<string, unknown>> {
  const raw = homeFiles['memory.json']
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { items?: unknown }
    return Array.isArray(parsed.items)
      ? parsed.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : []
  } catch {
    return []
  }
}

function buildUsageRecords(
  turns: Array<{ id: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null; startedAt: number | null; sessionId?: string; ownership?: ModelUsageRecord['ownership'] }>,
  taskId: string,
  pricing: PriceTable,
  runId?: string,
): ModelUsageRecord[] {
  const records: ModelUsageRecord[] = []
  for (const [index, turn] of turns.entries()) {
    if (!turn.usage) continue
    const uniqueTurnId = turn.id || String(index)
    const base: ModelUsageRecord = {
      id: `${taskId}-${runId ? `${runId}-` : ''}${turn.sessionId && turn.sessionId !== 'default' ? `${turn.sessionId}-` : ''}turn-${uniqueTurnId}`,
      taskId,
      ...(runId ? { runId } : {}),
      agentId: turn.sessionId && turn.sessionId !== 'default' ? turn.sessionId : 'main',
      ownership: turn.ownership ?? 'main',
      source: 'runtime-usage',
      inputTokens: turn.usage.input,
      outputTokens: turn.usage.output,
      cacheReadTokens: turn.usage.cacheRead,
      cacheWriteTokens: turn.usage.cacheWrite,
      providerCostCny: null,
      timestamp: turn.startedAt ?? Date.now(),
    }
    base.estimatedCostCny = estimateCostCny(base, pricing)
    records.push(base)
  }
  return records
}

function mapChildDeliveries(task: TaskDef, home: string, projectDir: string, prompt: string): ChildDeliveryView[] {
  const real = collectEvidenceFromHome(home, projectDir, { prompt })
  return real.delegations.map((item, index) => {
    const changed = [...(item.changedFiles ?? [])]
    const delivery = item.deliveryStatus
    let status: ChildDeliveryView['status']
    if (
      delivery === 'failed' ||
      delivery === 'cancelled' ||
      delivery === 'timeout' ||
      delivery === 'blocked' ||
      delivery === 'conflict'
    ) {
      status = 'failed'
    } else if (delivery === 'partial') {
      status = 'partial'
    } else if (changed.length > 0) {
      status = 'completed'
    } else if (item.status === 'failed' || item.status === 'cancelled' || item.status === 'timeout') {
      status = 'failed'
    } else {
      status = 'completed'
    }
    return {
      agentId: item.childSessionId ?? `child-${index + 1}`,
      status,
      changedFiles: changed,
      ...(delivery === 'verified' ? { verified: true } : delivery === 'unverified' ? { verified: false } : {}),
      ...(typeof item.startedAt === 'number' ? { startedAt: item.startedAt } : {}),
      ...(typeof item.finishedAt === 'number' ? { finishedAt: item.finishedAt } : {}),
      ...(item.output ? { outputPreview: item.output.slice(0, 200) } : {}),
      ...(status === 'failed' ? { error: item.output?.slice(0, 200) ?? '子任务失败' } : {}),
    }
  })
}

export interface TaskExecutionOptions {
  mode: LiveMode
  pricing: PriceTable
  budget?: BudgetController
  model?: string
  /** 同一任务的运行标识，用于隔离重复运行的记录 id。 */
  runId?: string
  /** 预算账本中的任务键（多次重复运行使用 `taskId#rN`）。 */
  budgetTaskId?: string
  /** 单次请求输出上限（缺省取预算 limits 或 4096）。 */
  maxOutputTokensPerRequest?: number
  /** 仅特殊演练使用：自定义 responder（接收预算闸门回调）。 */
  responderFactory?: (budget: BudgetController, taskId: string) => MockResponder
  terminalTimeoutMs?: number
  /** 异常退出演练使用：启动后注入自定义钩子。 */
  onReady?: (ctx: {
    harness: Harness
    page: Page
    app: Awaited<ReturnType<Harness['launch']>>['app']
    mock: MockModelServer | null
    proxy: RecordingProxy | null
  }) => Promise<void>
  /** 不发送任何提示（由 onReady 自行控制）。 */
  skipPrompts?: boolean
  /** 跳过评估器（特殊场景只收集证据时使用）。 */
  skipEvaluation?: boolean
  /** 跳过验收命令（端口监听失败等快速失败场景使用）。 */
  skipCommands?: boolean
  /** 测试注入 mock server 监听实现以模拟本机端口失败。 */
  mockServe?: MockModelOptions['serve']
  /** 统一的渠道 + 模型解析结果（真实模式必传；mock 模式用于显式绑定目标模型）。 */
  target?: EvalTarget
}

export interface TaskExecutionResult {
  evaluation: TaskEvaluation | null
  evidence: TaskRunEvidence
  metadata: {
    taskId: string
    mode: LiveMode
    projectId: string
    home: string
    projectDir: string
    requestCount: number
    modelCallsBlocked: number
    finalState: string
    durationMs: number
    notes: string[]
    channelId?: string
    modelId?: string
    /** 运行时零重试策略与实际请求统计（Round 22.2 第二阶段诊断）。 */
    requestStats?: {
      runtimeRetryPolicy: {
        enabled: boolean
        maxRetries: number
        providerMaxRetries: number | null
        verified: boolean
      } | null
      runtimeLoaded: RuntimeRetryDiagnostics['loaded'] | null
      runtimeVerified: boolean
      autoRetryEvents: { start: number; end: number }
      actualRetries: number
      retryBlocked: number
      receivedRequests: number
      upstreamRequests: number
      budgetRejections: number
      requestKinds: Record<string, number>
      retryKinds: Record<string, number>
      unknownRequests: number
    }
  }
}

function terminalFromState(state: string): 'done' | 'failed' | 'stopped' | null {
  const match = /:(done|failed|stopped)$/.exec(state)
  return match ? (match[1] as 'done' | 'failed' | 'stopped') : null
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`等待超时：${label}（${timeoutMs}ms）`)
}

export async function executeTask(task: TaskDef, options: TaskExecutionOptions): Promise<TaskExecutionResult> {
  const projectId = projectIdFor(task)
  const harness = prepareHarness({
    prefix: `r22-${task.id.toLowerCase()}-`,
    noCredentials: options.mode !== 'real-provider',
    projectFiles: task.initialFiles,
    projectId,
  })
  const startedAt = Date.now()
  const notes: string[] = []
  let mock: MockModelServer | null = null
  let proxy: RecordingProxy | null = null
  let app: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  let page: Page | null = null
  let requestCount = 0
  let modelCallsBlocked = 0
  let finalState = 'no-turn'
  let runtimeStatus: TaskRunEvidence['runtimeStatus'] = 'completed'
  let environmentError: string | undefined
  let caughtExecutionError = false
  const taskId = task.id
  const runId = options.runId
  const budgetTaskId = options.budgetTaskId ?? taskId
  let budgetGate: BudgetGate | null = null
  let outputTokenCap = options.budget?.limits.maxOutputTokensPerRequest ?? options.maxOutputTokensPerRequest ?? 4096
  let activeChannelId: string | undefined
  let activeModelId: string | undefined
  let runtimeRetryPolicy: LoadedRetryPolicy | undefined

  const beforeModelRequest = (
    info: { bodyText: string; body: Record<string, unknown> | null; path?: string },
  ): { allowed: boolean; reason?: string; reservationId?: string } =>
    budgetGate ? budgetGate.beforeRequest(info) : { allowed: true }

  const completeModelRequest = (info: Parameters<BudgetGate['onRequestComplete']>[0]): void => {
    budgetGate?.onRequestComplete(info)
  }

  try {
    seedTaskHome(task, harness.home, projectId)

    // Round 22.2：在启动 Electron / Pi SettingsManager 创建之前写入隔离 home 的
    // Pi settings.json，并用真实 SettingsManager 按「全局 + 项目级」合并结果校验。
    const retrySetup = configureAndVerifyEvalRetryPolicy(harness.home, harness.project)
    runtimeRetryPolicy = retrySetup.policy
    if (!retrySetup.verification.ok) {
      throw new Error(
        `隔离评测零重试策略校验失败（运行时与预检策略不一致，拒绝启动）：${retrySetup.verification.issues.join('；')}（${describeStrictRetryPolicy(retrySetup.policy)}）`,
      )
    }
    harness.env[STRICT_RETRY_ENV] = '1'
    // 严格评测隔离环境中不继承宿主的提前结束自动续跑开关，避免隐式额外模型请求。
    delete harness.env.NIOMA_R18_PREMATURE_CONTINUE

    if (options.mode === 'real-provider') {
      // 真实渠道：只复制到隔离 home，不读取/打印凭据；转发前可被预算闸门阻断。
      const target = options.target
      if (!target) throw new Error('真实模式缺少统一的渠道/模型解析结果（拒绝执行，避免回退到其他渠道）')
      const resolved = resolveEvalEndpointBaseUrl(target)
      if (!resolved.endpointBaseUrl) {
        throw new Error(`无法解析上游端点：${resolved.issue ?? '未知原因'}（无法保证请求经过录制代理，拒绝执行）`)
      }
      budgetGate = options.budget
        ? createBudgetGate(options.budget, {
            taskId: budgetTaskId,
            expectedModelId: target.modelId,
            requireRequestTrace: true,
            ...(options.maxOutputTokensPerRequest
              ? { maxOutputTokensPerRequest: options.maxOutputTokensPerRequest }
              : {}),
          })
        : null
      outputTokenCap = budgetGate?.outputTokenCap ?? options.maxOutputTokensPerRequest ?? 4096
      proxy = createRecordingProxy(resolved.endpointBaseUrl, {
        beforeRequest: (info) => beforeModelRequest(info),
        onRequestComplete: completeModelRequest,
        outputTokenCap,
      })
      // 隔离 home 只保留目标渠道，baseUrl 指向录制代理，models 只保留目标模型。
      const applied = applyProxyChannel(harness.home, proxy.baseUrl, {
        channelId: target.channelId,
        modelId: target.modelId,
      })
      if (applied.channelId !== target.channelId || applied.modelId !== target.modelId) {
        throw new Error('隔离 home 渠道/模型与统一解析结果不一致，拒绝执行')
      }
      const bound = bindEvalSessions(harness.home, { channelId: target.channelId, modelId: target.modelId })
      if (bound === 0) throw new Error('隔离 home 会话绑定失败：未找到可绑定的会话')
      activeChannelId = target.channelId
      activeModelId = target.modelId
    } else {
      budgetGate = options.budget
        ? createBudgetGate(options.budget, {
            taskId: budgetTaskId,
            requireRequestTrace: true,
            ...(options.model ? { expectedModelId: options.model } : {}),
            ...(options.maxOutputTokensPerRequest
              ? { maxOutputTokensPerRequest: options.maxOutputTokensPerRequest }
              : {}),
          })
        : null
      outputTokenCap = budgetGate?.outputTokenCap ?? options.maxOutputTokensPerRequest ?? 4096
      const responder =
        options.responderFactory?.(options.budget!, taskId) ?? createTaskMockResponder(task)
      mock = createMockModel(responder, {
        beforeRequest: (info) => beforeModelRequest(info),
        onRequestComplete: completeModelRequest,
        ...(options.mockServe ? { serve: options.mockServe } : {}),
      })
      const applied = applyMockChannel(harness.home, mock.url, options.model, {
        ...(options.target ? { channelId: options.target.channelId } : {}),
      })
      activeChannelId = applied.channelId
      activeModelId = options.model ?? applied.model
      bindEvalSessions(harness.home, { channelId: applied.channelId, modelId: activeModelId })
    }

    const launched = await harness.launch()
    app = launched.app
    page = launched.page
    page.setDefaultTimeout(20_000)
    await setSessionAutoMode(page, 'default')

    if (options.onReady) {
      await options.onReady({ harness, page, app, mock, proxy })
    }

    if (!options.skipPrompts) {
      const turns = taskTurns(task)
      for (let index = 0; index < turns.length; index += 1) {
        const turn = turns[index]!
        const before = await page.evaluate(
          () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
        )
        const input = page.locator('.composer-input textarea')
        await input.fill(turn)
        await input.press('Enter')
        await waitUntil(
          async () => {
            const current = await page!.evaluate(
              () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
            )
            return current !== before && (terminalFromState(current) !== null || current.includes(':streaming'))
          },
          20_000,
          `回合 ${index + 1} 启动`,
        )
        await waitUntil(
          async () => {
            const current = await page!.evaluate(
              () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
            )
            const terminal = terminalFromState(current)
            if (terminal) {
              finalState = terminal
              return true
            }
            return false
          },
          options.terminalTimeoutMs ?? 60_000,
          `回合 ${index + 1} 终态`,
        )
        if (finalState === 'failed' || finalState === 'stopped') break
      }
    }
  } catch (error) {
    caughtExecutionError = true
    const message = error instanceof Error ? error.message : String(error)
    notes.push(`执行异常：${message}`)
    if (message.includes('端口监听失败') || message.includes('不支持 Bun.serve')) {
      environmentError = `本机端口监听失败：${message}`
      runtimeStatus = 'failed'
    } else if (
      message.includes('EVAL_RETRY_POLICY_MISMATCH') ||
      message.includes('隔离评测零重试策略校验失败')
    ) {
      environmentError = message
      runtimeStatus = 'blocked'
    } else if (options.budget?.stopped && !options.budget.userStopped) {
      runtimeStatus = 'budget-exhausted'
    } else if (message.includes('等待超时') || error instanceof Error && error.name === 'TimeoutError') {
      runtimeStatus = 'timeout'
    } else if (finalState === 'stopped') {
      runtimeStatus = 'cancelled'
    } else {
      runtimeStatus = 'interrupted'
    }
  }

  // 在关闭应用前等待流式响应结束，确保最后一次结算落在本次任务账本内。
  try {
    await proxy?.waitForIdle?.(3000)
    await mock?.waitForIdle?.(1000)
  } catch {
    // 忽略等待失败，后续 stop 仍会触发取消结算。
  }

  try {
    await app?.close()
  } catch {
    // 进程可能已经异常退出。
  }
  try {
    await proxy?.waitForIdle?.(2000)
    await mock?.waitForIdle?.(1000)
  } catch {
    // 关闭应用后等待取消结算完成。
  }

  const finishedAt = Date.now()
  const gateStats = budgetGate?.stats() ?? null
  if (gateStats) {
    requestCount = gateStats.requestCount
    modelCallsBlocked = gateStats.blockedCount
  }
  const runtimeDiag = readRuntimeRetryDiagnostics(harness.home)
  const runtimeVerified =
    Boolean(runtimeDiag) &&
    runtimeDiag?.strict === true &&
    runtimeDiag?.ok === true &&
    runtimeDiag?.loaded?.enabled === false &&
    runtimeDiag?.loaded?.maxRetries === 0 &&
    runtimeDiag?.loaded?.providerMaxRetries === 0 &&
    runtimeDiag?.cacheWarmingMode === 'off'
  if (
    !options.skipPrompts &&
    !environmentError &&
    !runtimeVerified &&
    runtimeRetryPolicy
  ) {
    const detail = runtimeDiag
      ? `运行时实际加载策略与预检不一致：enabled=${String(runtimeDiag.loaded?.enabled)} maxRetries=${String(runtimeDiag.loaded?.maxRetries)} provider.maxRetries=${String(runtimeDiag.loaded?.providerMaxRetries)}${runtimeDiag.refusal ? `（${runtimeDiag.refusal}）` : ''}`
      : '运行时未写入 Pi SettingsManager 实际加载策略诊断（无法确认零重试已生效）'
    notes.push(`运行时零重试校验失败：${detail}`)
    environmentError = `运行时零重试校验失败：${detail}`
    runtimeStatus = 'blocked'
  }
  if (
    !caughtExecutionError &&
    runtimeStatus !== 'interrupted' &&
    runtimeStatus !== 'budget-exhausted' &&
    runtimeStatus !== 'timeout'
  ) {
    if (finalState === 'done') runtimeStatus = 'completed'
    else if (finalState === 'stopped') runtimeStatus = 'cancelled'
    else if (finalState === 'failed') runtimeStatus = 'failed'
    else runtimeStatus = 'interrupted'
  }

  const session = readSessionEvents(harness.home, 'default')
  const allSessions = readAllSessions(harness.home)
  const turns = session.turns.length > 0 ? session.turns : allSessions.turns
  const primaryTurns = turns.filter((turn) => turn.sessionId === 'default')
  const relevantTurns = primaryTurns.length > 0 ? primaryTurns : turns
  const lastTurn = relevantTurns[relevantTurns.length - 1] ?? null
  const finalText = lastTurn?.text ?? ''
  if (finalState === 'no-turn' && lastTurn) {
    if (lastTurn.status === 'done') finalState = 'done'
    else if (lastTurn.status === 'stopped' || lastTurn.status === 'cancelled') finalState = 'stopped'
    else if (lastTurn.status === 'failed') finalState = 'failed'
  }
  if (!caughtExecutionError && !options.budget?.stopped) {
    if (finalState === 'done') runtimeStatus = 'completed'
    else if (finalState === 'stopped') runtimeStatus = 'cancelled'
    else if (finalState === 'failed') runtimeStatus = 'failed'
  }
  if (options.budget?.stopped && !options.budget.userStopped) {
    if (
      runtimeStatus === 'completed' ||
      runtimeStatus === 'failed' ||
      runtimeStatus === 'interrupted' ||
      runtimeStatus === 'cancelled'
    ) {
      runtimeStatus = 'budget-exhausted'
    }
  }
  if (options.budget?.userStopped && runtimeStatus === 'completed') {
    runtimeStatus = 'cancelled'
  }
  const homeFiles = collectHomeFiles(harness.home)
  let usageRecords: ModelUsageRecord[] = []
  if (options.budget) {
    const settledRecords = options.budget.recordsForTask(budgetTaskId)
    if (settledRecords.length > 0) {
      usageRecords = settledRecords
    } else {
      // 未捕获到请求级结算（例如旧路径/无请求）时，回退到会话轮次 usage，并按唯一 id 入账。
      usageRecords = buildUsageRecords(
        relevantTurns.map((turn) => ({ id: turn.id, usage: turn.usage, startedAt: turn.startedAt, sessionId: turn.sessionId })),
        taskId,
        options.pricing,
        runId,
      )
      for (const record of usageRecords) options.budget.recordUsage(record)
    }
  } else {
    usageRecords = buildUsageRecords(
      relevantTurns.map((turn) => ({ id: turn.id, usage: turn.usage, startedAt: turn.startedAt, sessionId: turn.sessionId })),
      taskId,
      options.pricing,
      runId,
    )
  }
  if (options.budget?.stopped && !options.budget.userStopped && runtimeStatus === 'completed') {
    runtimeStatus = 'budget-exhausted'
    notes.push(`预算在任务结束后触发停止：${options.budget.stopReason ?? ''}`)
  }
  const allSteps = relevantTurns.flatMap((turn) => turn.steps)
  const childDeliveries = mapChildDeliveries(task, harness.home, harness.project, task.prompt)

  const evidence: TaskRunEvidence = {
    taskId,
    mode: options.mode as EvalMode,
    runtimeStatus,
    finalText,
    toolCalls: allSteps.map((step) => ({
      name: step.name,
      ...(step.status ? { status: step.status } : {}),
      ...(step.input !== undefined ? { input: step.input } : {}),
      ...(step.output !== undefined ? { output: step.output } : {}),
      ...(step.status === 'error' ? { error: true } : {}),
    })),
    requestBodies: (mock?.requests ?? proxy?.requests ?? []).map((item) => item.bodyText),
    usage: usageRecords,
    childDeliveries,
    memoryItems: parseMemoryItems(homeFiles),
    homeFiles,
    ...(runtimeStatus === 'budget-exhausted' || options.budget?.stopped ? { budgetStopped: true } : {}),
    ...(finalState === 'stopped' ? { userStopped: true } : {}),
    ...(environmentError ? { environmentError } : {}),
    startedAt,
    finishedAt,
    notes,
  }

  let evaluation: TaskEvaluation | null = null
  if (!options.skipEvaluation) {
    evaluation = await evaluateTask(task, {
      workspaceDir: harness.project,
      evidence,
      mode: options.mode,
      ...(options.skipCommands ? { skipCommands: true } : {}),
    })
  }

  const metadata = {
    taskId,
    mode: options.mode,
    projectId,
    home: harness.home,
    projectDir: harness.project,
    requestCount,
    modelCallsBlocked,
    finalState,
    durationMs: finishedAt - startedAt,
    notes,
    ...(activeChannelId ? { channelId: activeChannelId } : {}),
    ...(activeModelId ? { modelId: activeModelId } : {}),
    requestStats: {
      runtimeRetryPolicy: runtimeRetryPolicy
        ? {
            enabled: runtimeRetryPolicy.enabled,
            maxRetries: runtimeRetryPolicy.maxRetries,
            providerMaxRetries: runtimeRetryPolicy.providerMaxRetries ?? null,
            verified: runtimeVerified,
          }
        : null,
      runtimeLoaded: runtimeDiag?.loaded ?? null,
      runtimeVerified,
      autoRetryEvents: {
        start: runtimeDiag?.autoRetryStartEvents ?? 0,
        end: runtimeDiag?.autoRetryEndEvents ?? 0,
      },
      actualRetries: gateStats?.retryRequestCount ?? 0,
      retryBlocked: gateStats?.retryBlockedCount ?? 0,
      receivedRequests: gateStats?.receivedCount ?? 0,
      upstreamRequests: gateStats?.upstreamRequestCount ?? 0,
      budgetRejections: gateStats?.blockedCount ?? 0,
      requestKinds: gateStats?.byRequestKind ?? {},
      retryKinds: gateStats?.byRetryKind ?? {},
      unknownRequests: gateStats?.unknownRequestCount ?? 0,
    },
  }

  // 清理前把需要保留的上下文证据已经取到内存；随后释放隔离目录。
  try {
    harness.cleanup()
  } catch {
    // 忽略清理失败，避免掩盖评测结果。
  }
  try {
    mock?.stop()
    proxy?.stop()
  } catch {
    // ignore
  }

  return { evaluation, evidence, metadata }
}

export interface BatchOptions {
  mode: LiveMode
  tasks: TaskDef[]
  repeats: number
  pricing: PriceTable
  budget: BudgetController
  model?: string
  target?: EvalTarget
  logger?: (line: string) => void
}

export async function runTaskBatch(options: BatchOptions): Promise<TaskExecutionResult[]> {
  if (options.mode === 'real-provider' && !options.target) {
    throw new Error('真实模式批任务缺少统一的渠道/模型解析结果，拒绝执行')
  }
  const results: TaskExecutionResult[] = []
  for (let repeat = 0; repeat < options.repeats; repeat += 1) {
    for (const task of options.tasks) {
      const runKey = options.repeats > 1 ? `${task.id}#r${repeat + 1}` : task.id
      const runId = options.repeats > 1 ? `r${repeat + 1}` : undefined
      const slot = options.budget.acquireTaskSlot(runKey)
      if (!slot.allowed) {
        const reason = slot.reason ?? slot.code ?? '预算限制'
        const evidence: TaskRunEvidence = {
          taskId: task.id,
          mode: options.mode as EvalMode,
          runtimeStatus: 'not-run',
          finalText: '',
          toolCalls: [],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          notes: [reason],
        }
        const evaluation = await evaluateTask(task, {
          workspaceDir: '',
          initialFiles: task.initialFiles,
          evidence,
          mode: options.mode,
          skipCommands: true,
        })
        options.logger?.(`[round22] 跳过 ${task.id}：${reason}`)
        results.push({
          evaluation,
          evidence,
          metadata: {
            taskId: task.id,
            mode: options.mode,
            projectId: projectIdFor(task),
            home: '',
            projectDir: '',
            requestCount: 0,
            modelCallsBlocked: 0,
            finalState: 'skipped',
            durationMs: 0,
            notes: [reason],
          },
        })
        continue
      }
      try {
        // 探针型上下文任务（E4/E5）不启动 Electron，直接在独立临时项目运行产品夹具探针。
        if (task.contextSpec?.probe) {
          const root = mkdtempSync(join(tmpdir(), `nioma-r22-probe-${task.id.toLowerCase()}-`))
          const workspaceDir = join(root, 'workspace')
          mkdirSync(workspaceDir, { recursive: true })
          for (const [rel, content] of Object.entries(task.initialFiles)) {
            const target = join(workspaceDir, rel)
            mkdirSync(join(target, '..'), { recursive: true })
            writeFileSync(target, content, 'utf8')
          }
          const evidence: TaskRunEvidence = {
            taskId: task.id,
            mode: options.mode as EvalMode,
            runtimeStatus: 'completed',
            finalText: '',
            toolCalls: [],
            requestBodies: [],
            usage: [],
            childDeliveries: [],
          }
          const evaluation = await evaluateTask(task, {
            workspaceDir,
            evidence,
            mode: options.mode,
          })
          rmSync(root, { recursive: true, force: true })
          options.logger?.(`[round22] ${task.id}（确定性探针）→ ${evaluation.status} / ${evaluation.score}`)
          results.push({
            evaluation,
            evidence,
            metadata: {
              taskId: task.id,
              mode: options.mode,
              projectId: projectIdFor(task),
              home: '',
              projectDir: '',
              requestCount: 0,
              modelCallsBlocked: 0,
              finalState: 'done',
              durationMs: 0,
              notes: ['确定性产品夹具探针，不调用模型'],
            },
          })
          continue
        }
        options.logger?.(`[round22] 运行 ${task.id}（${task.title}）…`)
        const result = await executeTask(task, {
          mode: options.mode,
          pricing: options.pricing,
          budget: options.budget,
          budgetTaskId: runKey,
          ...(runId ? { runId } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.target ? { target: options.target } : {}),
        })
        options.logger?.(
          `[round22] ${task.id} → ${result.evaluation?.status ?? 'no-eval'} / 得分 ${result.evaluation?.score ?? '-'} / 请求 ${result.metadata.requestCount}`,
        )
        results.push(result)
      } finally {
        options.budget.releaseTaskSlot(runKey)
      }
    }
  }
  return results
}

export type { ContextEvidenceView }
