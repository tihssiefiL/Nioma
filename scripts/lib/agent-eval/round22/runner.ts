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
import { applyMockChannel, applyProxyChannel, readChannels, readAllSessions, readSessionEvents } from '../fixtures'
import { createMockModel, type MockModelServer } from '../mock-model'
import { createRecordingProxy, type RecordingProxy } from '../recording-proxy'
import { collectEvidenceFromHome } from '../real-eval'
import { setSessionAutoMode } from '../runner'
import { evaluateTask } from './evaluator'
import { BudgetController, estimateCostCny, type PriceTable } from './budget'
import { isAllowedPath } from './catalog'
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
  turns: Array<{ id: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null; startedAt: number | null }>,
  taskId: string,
  pricing: PriceTable,
): ModelUsageRecord[] {
  const records: ModelUsageRecord[] = []
  for (const [index, turn] of turns.entries()) {
    if (!turn.usage) continue
    const base: ModelUsageRecord = {
      id: `${taskId}-turn-${turn.id || index}`,
      taskId,
      agentId: 'main',
      ownership: 'main',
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
  const taskId = task.id

  try {
    seedTaskHome(task, harness.home, projectId)

    if (options.mode === 'real-provider') {
      // 真实渠道：只复制到隔离 home，不读取/打印凭据；转发前可被预算闸门阻断。
      const channels = readChannels(harness.home)
      const first = channels[0]
      if (!first || !first.baseUrl) throw new Error('真实渠道配置为空')
      proxy = createRecordingProxy(first.baseUrl, {
        beforeRequest: () => {
          if (!options.budget) return { allowed: true }
          const decision = options.budget.beforeRequest({ taskId, estimatedInputTokens: 1200, estimatedOutputTokens: 300 })
          if (!decision.allowed) {
            modelCallsBlocked += 1
            return { allowed: false, reason: decision.reason ?? decision.code }
          }
          options.budget.recordRequestStart(taskId)
          requestCount += 1
          return { allowed: true }
        },
      })
      applyProxyChannel(harness.home, proxy.baseUrl)
    } else {
      const responder =
        options.responderFactory?.(options.budget!, taskId) ?? createTaskMockResponder(task)
      mock = createMockModel(responder, {
        beforeRequest: () => {
          if (!options.budget) return { allowed: true }
          const decision = options.budget.beforeRequest({ taskId, estimatedInputTokens: 1200, estimatedOutputTokens: 300 })
          if (!decision.allowed) {
            modelCallsBlocked += 1
            return { allowed: false, reason: decision.reason ?? decision.code }
          }
          options.budget.recordRequestStart(taskId)
          requestCount += 1
          return { allowed: true }
        },
      })
      applyMockChannel(harness.home, mock.url, options.model)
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
    notes.push(`执行异常：${error instanceof Error ? error.message : String(error)}`)
    if (evidenceRuntimeWasBudgetStop(options.budget, taskId)) {
      runtimeStatus = 'budget-exhausted'
    } else if (finalState === 'stopped') {
      runtimeStatus = 'cancelled'
    } else {
      runtimeStatus = 'interrupted'
    }
  }

  try {
    await app?.close()
  } catch {
    // 进程可能已经异常退出。
  }

  const finishedAt = Date.now()
  if (runtimeStatus !== 'interrupted' && runtimeStatus !== 'budget-exhausted') {
    if (finalState === 'done') runtimeStatus = 'completed'
    else if (finalState === 'stopped') runtimeStatus = 'cancelled'
    else if (finalState === 'failed') runtimeStatus = 'failed'
    else runtimeStatus = 'interrupted'
  }
  if (options.budget?.stopped && finalState !== 'done') {
    const reason = options.budget.stopReason ?? ''
    if (reason.includes('请求') || reason.includes('费用') || reason.includes('Token')) {
      runtimeStatus = 'budget-exhausted'
    }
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
  if (!notes.some((note) => note.startsWith('执行异常')) && !options.budget?.stopped) {
    if (finalState === 'done') runtimeStatus = 'completed'
    else if (finalState === 'stopped') runtimeStatus = 'cancelled'
    else if (finalState === 'failed') runtimeStatus = 'failed'
  }
  if (options.budget?.stopped && finalState !== 'done') {
    const reason = options.budget.stopReason ?? ''
    if (reason.includes('请求') || reason.includes('费用') || reason.includes('Token')) {
      runtimeStatus = 'budget-exhausted'
    }
  }
  const homeFiles = collectHomeFiles(harness.home)
  const usageRecords = buildUsageRecords(
    relevantTurns.map((turn) => ({ id: turn.id, usage: turn.usage, startedAt: turn.startedAt })),
    taskId,
    options.pricing,
  )
  if (options.budget) {
    for (const record of usageRecords) options.budget.recordUsage(record)
  }
  if (options.budget?.stopped && runtimeStatus === 'completed') {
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
    ...(options.budget?.stopped ? { budgetStopped: true } : {}),
    ...(finalState === 'stopped' ? { userStopped: true } : {}),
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

function evidenceRuntimeWasBudgetStop(budget: BudgetController | undefined, taskId: string): boolean {
  if (!budget) return false
  const snapshot = budget.snapshot()
  return snapshot.stopped && Boolean(snapshot.taskUsage[taskId])
}

export interface BatchOptions {
  mode: LiveMode
  tasks: TaskDef[]
  repeats: number
  pricing: PriceTable
  budget: BudgetController
  model?: string
  logger?: (line: string) => void
}

export async function runTaskBatch(options: BatchOptions): Promise<TaskExecutionResult[]> {
  const results: TaskExecutionResult[] = []
  for (let repeat = 0; repeat < options.repeats; repeat += 1) {
    for (const task of options.tasks) {
      const slot = options.budget.acquireTaskSlot(task.id)
      if (!slot.allowed) {
        const reason = slot.reason ?? slot.code ?? '预算限制'
        const evidence: TaskRunEvidence = {
          taskId: task.id,
          mode: options.mode as EvalMode,
          runtimeStatus: slot.code === 'MAX_TASKS' ? 'not-run' : 'budget-exhausted',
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
          ...(options.model ? { model: options.model } : {}),
        })
        options.logger?.(
          `[round22] ${task.id} → ${result.evaluation?.status ?? 'no-eval'} / 得分 ${result.evaluation?.score ?? '-'} / 请求 ${result.metadata.requestCount}`,
        )
        results.push(result)
      } finally {
        options.budget.releaseTaskSlot(task.id)
      }
    }
  }
  return results
}

export type { ContextEvidenceView }
