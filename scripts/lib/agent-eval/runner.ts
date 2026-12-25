/**
 * 评测用例运行器：启动真实 Electron 应用、驱动界面 / IPC、采集模型之外的证据，
 * 评估断言并保证清理（app.close + mock.stop + harness.cleanup 在 finally）。
 *
 * 用例驱动器（`cases/*`）只负责「怎么驱动场景」；断言只看这里收集的证据。
 */

import type { ElectronApplication, Page } from 'playwright'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  CaseResult,
  CaseRuntime,
  EvalCase,
  EvalEvidence,
  ExecutionMode,
  FileSnapshot,
  PlannedCase,
  RunMetrics,
  ToolStats,
} from './types'
import { createMockModel, type MockModelServer } from './mock-model'
import {
  applyMockChannel,
  prepareEvalHarness,
  readAllSessions,
  readChannels,
  snapshotDir,
  unexpectedChanges,
} from './fixtures'
import {
  allAssertionsPass,
  analyzeToolSteps,
  evaluateAssertions,
  heuristicCompletionClaim,
  notRunAssertions,
  resolveFailureCategory,
  summarizeAssertions,
} from './assertions'
import { waitForTurnEnd } from '../e2e-harness'
import type { Harness } from '../e2e-harness'

export class EvalTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EvalTimeoutError'
  }
}

export class EvalEnvironmentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EvalEnvironmentError'
  }
}

const EMPTY_METRICS: RunMetrics = {
  durationMs: null,
  firstResponseMs: null,
  toolCallCount: null,
  failedToolCallCount: null,
  repeatedToolCallCount: null,
  recoveryAttempts: null,
  userInterventions: null,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  childAgentCount: null,
  unexpectedFileChanges: null,
}

export interface NotRunOptions {
  mode: ExecutionMode
  runId: string
  gitCommit: string
  repeatIndex: number
  model?: string | null
  provider?: string | null
  timestamp?: string
  errorCode?: string | null
}

/** 未运行用例记录：所有测量指标为 null，断言全部 not-run，不进入通过数。 */
export function buildNotRunResult(
  info: {
    caseId: string
    caseVersion: string
    suite: string
    kind: CaseResult['kind']
    tags: string[]
    title: string
    reason: string
    assertionDetails?: CaseResult['assertionDetails']
  },
  options: NotRunOptions,
): CaseResult {
  return {
    caseId: info.caseId,
    caseVersion: info.caseVersion,
    suite: info.suite,
    kind: info.kind,
    tags: info.tags,
    title: info.title,
    runId: options.runId,
    repeatIndex: options.repeatIndex,
    timestamp: options.timestamp ?? new Date().toISOString(),
    gitCommit: options.gitCommit,
    executionMode: options.mode,
    model: options.model ?? null,
    provider: options.provider ?? null,
    runtimeStatus: 'not-run',
    assertionStatus: 'not-run',
    claimedCompletion: null,
    taskSuccess: null,
    failureCategory: null,
    errorCode: options.errorCode ?? 'NOT_RUN',
    notes: info.reason,
    notRunReason: info.reason,
    assertionDetails: info.assertionDetails ?? [],
    ...EMPTY_METRICS,
  }
}

export function plannedNotRunResult(planned: PlannedCase, options: NotRunOptions): CaseResult {
  return buildNotRunResult(
    {
      caseId: planned.id,
      caseVersion: planned.version,
      suite: planned.suite,
      kind: planned.kind,
      tags: planned.tags,
      title: planned.title,
      reason: planned.reason,
    },
    options,
  )
}

export interface RunCaseOptions {
  mode: ExecutionMode
  runId: string
  gitCommit: string
  repeatIndex: number
  modelOverride?: string | null
  timestamp?: string
  /** 单个用例驱动阶段的总超时（毫秒）。 */
  caseTimeoutMs?: number
  /** 等待轮次终态的超时（毫秒）。 */
  terminalTimeoutMs?: number
}

/** 按已有脚本先例开启会话的完全自动模式（绕过方案门禁与审批；A5 不使用）。 */
export async function setSessionAutoMode(page: Page, sessionId = 'default'): Promise<boolean> {
  return page.evaluate(
    (id) =>
      (
        window as unknown as {
          nioma: {
            agent: { setAutoMode(sessionId: string, enabled: boolean): Promise<boolean> }
          }
        }
      ).nioma.agent.setAutoMode(id, true),
    sessionId,
  )
}

export function realCredentialsHome(): string | null {
  const dev = join(homedir(), '.nioma-dev')
  if (existsSync(join(dev, 'channels.json'))) return dev
  const real = join(homedir(), '.nioma')
  if (existsSync(join(real, 'channels.json'))) return real
  return null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new EvalTimeoutError(label)), ms)
  })
  void promise.catch(() => undefined)
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function runEvalCase(def: EvalCase, options: RunCaseOptions): Promise<CaseResult> {
  const timestamp = options.timestamp ?? new Date().toISOString()
  const baseFields = {
    caseId: def.id,
    caseVersion: def.version,
    suite: def.suite,
    kind: def.kind,
    tags: def.tags,
    title: def.title,
    runId: options.runId,
    repeatIndex: options.repeatIndex,
    timestamp,
    gitCommit: options.gitCommit,
    executionMode: options.mode,
  }
  const notRun = (reason: string, errorCode: string): CaseResult =>
    buildNotRunResult(
      {
        ...baseFields,
        reason,
        assertionDetails: notRunAssertions(def.assertions),
      },
      {
        mode: options.mode,
        runId: options.runId,
        gitCommit: options.gitCommit,
        repeatIndex: options.repeatIndex,
        timestamp,
        errorCode,
      },
    )

  const plan = options.mode === 'offline' ? def.offline : def.real
  if (!plan) {
    return notRun(`该用例没有 ${options.mode} 模式的执行方案`, 'MODE_UNSUPPORTED')
  }
  if (options.mode === 'real' && realCredentialsHome() === null) {
    return notRun(
      '缺少真实渠道凭据：~/.nioma-dev/channels.json 与 ~/.nioma/channels.json 都不存在；不做假运行，不生成真实模型结果',
      'NO_CREDENTIALS',
    )
  }

  const notes: string[] = []
  const facts: Record<string, unknown> = {}
  let harness: Harness | null = null
  let mock: MockModelServer | null = null
  let currentApp: ElectronApplication | null = null
  let currentPage: Page | null = null
  let promptSentAt: number | null = null
  let interventions = 0
  let environmentError: string | null = null
  let harnessError: string | null = null
  let timedOut = false
  let model: string | null = options.modelOverride ?? null
  let provider: string | null = null
  let runtime: CaseRuntime | null = null

  const readChatState = async (): Promise<string> => {
    if (!currentPage) return ''
    return currentPage.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
  }

  const waitUntil = async (
    predicate: () => boolean | Promise<boolean>,
    timeoutMs: number,
    label: string,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await predicate()) return
      await sleep(100)
    }
    throw new EvalTimeoutError(`等待超时：${label}（${timeoutMs}ms）`)
  }

  const closeCurrent = async (): Promise<void> => {
    const app = currentApp
    currentApp = null
    currentPage = null
    if (!app) return
    try {
      await app.close()
    } catch {
      // 进程已退出。
    }
  }

  const waitTerminal = async (timeoutMs: number): Promise<'done' | 'failed' | 'stopped'> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const state = await readChatState()
      const match = /:(done|failed|stopped)$/.exec(state)
      if (match) return match[1] as 'done' | 'failed' | 'stopped'
      await sleep(100)
    }
    throw new EvalTimeoutError(`等待轮次终态超时（${timeoutMs}ms）`)
  }

  const createRuntime = (): CaseRuntime => {
    const activeHarness = harness as Harness
    const obj: CaseRuntime = {
      caseId: def.id,
      mode: options.mode,
      harness: activeHarness,
      home: activeHarness.home,
      projectDir: activeHarness.project,
      projects: activeHarness.projects,
      model,
      provider,
      mock: null,
      facts,
      notes,
      async launch() {
        await closeCurrent()
        let launched: { app: ElectronApplication; page: Page }
        try {
          launched = await activeHarness.launch()
        } catch (error) {
          throw new EvalEnvironmentError(
            `Electron 启动失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
        currentApp = launched.app
        currentPage = launched.page
        launched.page.setDefaultTimeout(15_000)
        return launched
      },
      close() {
        return closeCurrent()
      },
      currentApp() {
        return currentApp
      },
      currentPage() {
        if (!currentPage) throw new Error('应用尚未启动')
        return currentPage
      },
      notePromptSent() {
        promptSentAt = Date.now()
      },
      async sendComposer(text: string) {
        if (!currentPage) throw new Error('应用尚未启动')
        const input = currentPage.locator('.composer-input textarea')
        await input.fill(text)
        promptSentAt = Date.now()
        await input.press('Enter')
      },
      async sendAgent(text: string, sessionId: string) {
        if (!currentPage) throw new Error('应用尚未启动')
        promptSentAt = Date.now()
        await currentPage.evaluate(
          ({ text: input, sessionId: id }) =>
            (
              window as unknown as {
                nioma: { agent: { send(input: string, sessionId: string): Promise<unknown> } }
              }
            ).nioma.agent.send(input, id),
          { text, sessionId },
        )
      },
      chatState() {
        return readChatState()
      },
      async waitForStateChange(previous: string, timeoutMs = 20_000) {
        await waitUntil(async () => (await readChatState()) !== previous, timeoutMs, '界面状态变化')
        return readChatState()
      },
      waitForTerminal(timeoutMs = options.terminalTimeoutMs ?? 60_000) {
        return waitTerminal(timeoutMs)
      },
      async waitForRequests(count: number, timeoutMs = 30_000) {
        if (!mock) throw new Error('当前模式没有 mock 模型服务器')
        await mock.waitForRequests(count, timeoutMs)
      },
      waitUntil,
      noteIntervention() {
        interventions += 1
      },
      addNote(text: string) {
        notes.push(text)
      },
    }
    runtime = obj
    return obj
  }

  const caseStartedAt = Date.now()

  try {
    // 1. 夹具（隔离 home + 临时项目）
    try {
      harness = await prepareEvalHarness(
        `eval-${def.id.toLowerCase()}-r${options.repeatIndex}`,
        plan.fixture,
        { noCredentials: options.mode === 'offline' },
      )
    } catch (error) {
      throw new EvalEnvironmentError(
        `夹具准备失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }

    if (options.mode === 'offline' && def.offline) {
      const rt = createRuntime()
      mock = createMockModel(def.offline.script(rt))
      rt.mock = mock
      const applied = applyMockChannel(harness.home, mock.url, options.modelOverride)
      model = applied.model
      provider = 'openai-compatible (mock)'
      rt.model = model
      rt.provider = provider
    } else if (options.mode === 'real' && def.real) {
      const channels = readChannels(harness.home)
      const first = channels[0]
      if (!first) return notRun('真实渠道配置为空，无法运行真实模型模式', 'NO_CREDENTIALS')
      const models = Array.isArray(first.models) ? first.models : []
      if (options.modelOverride) {
        const matched = channels.find(
          (channel) =>
            Array.isArray(channel.models) && channel.models.includes(options.modelOverride as string),
        )
        if (!matched) {
          return notRun(
            `指定模型 ${options.modelOverride} 不在真实渠道列表中（${models.join('、') || '无模型'}）`,
            'MODEL_NOT_FOUND',
          )
        }
        model = options.modelOverride
        provider = typeof matched.provider === 'string' ? matched.provider : null
      } else {
        model = models[0] ?? null
        provider = typeof first.provider === 'string' ? first.provider : null
      }
      const rt = createRuntime()
      rt.model = model
      rt.provider = provider
    }

    if (!runtime) throw new EvalEnvironmentError('运行时初始化失败')
    const activeRuntime = runtime

    // 2. 初始快照（所有项目）
    const initialProjects: Record<string, { root: string; snapshot: FileSnapshot }> = {}
    for (const [id, root] of Object.entries(harness.projects)) {
      initialProjects[id] = { root, snapshot: snapshotDir(root) }
    }
    const mainId =
      Object.entries(harness.projects).find(([, root]) => root === harness?.project)?.[0] ??
      Object.keys(harness.projects)[0] ??
      'default'

    // 3. 执行场景
    try {
      const caseTimeout = options.caseTimeoutMs ?? 240_000
      const runPromise =
        options.mode === 'offline' && def.offline
          ? def.offline.run(activeRuntime)
          : runRealPrompt(
              activeRuntime,
              def.real?.prompt ?? '',
              options.terminalTimeoutMs ?? 180_000,
            )
      await withTimeout(
        runPromise,
        caseTimeout,
        `用例 ${def.id} 驱动执行超过 ${Math.ceil(caseTimeout / 1000)}s`,
      )
    } catch (error) {
      if (error instanceof EvalTimeoutError) {
        timedOut = true
        notes.push(`超时：${error.message}`)
      } else if (error instanceof EvalEnvironmentError) {
        environmentError = error.message
        notes.push(`环境错误：${error.message}`)
      } else {
        harnessError = error instanceof Error ? error.message : String(error)
        notes.push(`驱动异常：${harnessError}`)
      }
    }

    // 4. 关闭应用后再读持久化证据（关闭时事件已落盘）
    await closeCurrent()

    // 5. 采集证据（模型之外：文件快照 / events.jsonl / mock 请求记录）
    const sessions = readAllSessions(harness.home)
    const turns = sessions.turns
    const defaultTurns = turns.filter((turn) => turn.sessionId === 'default')
    const primaryTurns = defaultTurns.length > 0 ? defaultTurns : turns
    const lastTurn = primaryTurns[primaryTurns.length - 1] ?? null
    const finalText = lastTurn?.text ?? ''
    const runtimeStatus = timedOut
      ? 'timeout'
      : lastTurn?.status ?? (environmentError || harnessError ? 'error' : 'no-turn')

    const allSteps = turns.flatMap((turn) => turn.steps)
    const toolStats: ToolStats = analyzeToolSteps(allSteps)
    if (process.env.NIOMA_EVAL_DEBUG === '1') {
      console.error('[agent-eval:debug] steps', JSON.stringify(allSteps, null, 2))
    }
    const childAgentCount = allSteps.filter(
      (step) => step.name === 'delegate_agent' || step.name === 'delegate_agents',
    ).length

    const requestBodies = mock ? mock.requests.map((request) => request.bodyText) : []
    const requestCount = mock ? mock.requests.length : 0
    let firstResponseMs: number | null = null
    if (promptSentAt !== null && mock) {
      const firstAfterPrompt = mock.requests.find(
        (request) => request.receivedAt >= (promptSentAt as number),
      )
      if (firstAfterPrompt) firstResponseMs = firstAfterPrompt.receivedAt - (promptSentAt as number)
    }

    const projectSnapshots: Record<string, { initial: FileSnapshot; final: FileSnapshot }> = {}
    const unexpected: string[] = []
    const allowed = plan.allowedChanges ?? []
    for (const [id, info] of Object.entries(initialProjects)) {
      const finalSnapshot = snapshotDir(info.root)
      projectSnapshots[id] = { initial: info.snapshot, final: finalSnapshot }
      const allowedFor = id === mainId ? allowed : []
      const diffs = unexpectedChanges(info.snapshot, finalSnapshot, allowedFor)
      for (const path of diffs) unexpected.push(id === mainId ? path : `${id}:${path}`)
    }
    const mainSnapshot = projectSnapshots[mainId] ?? {
      initial: snapshotDir(harness.project),
      final: snapshotDir(harness.project),
    }

    const usage = options.mode === 'real' ? lastTurn?.usage ?? null : null

    // 用例耗时：本次运行全部主会话轮次耗时之和（多轮 / 重启场景也计入），
    // 不含应用启动与夹具准备的框架开销；wallMs 记录整条用例的墙钟时间。
    const turnDurations = primaryTurns
      .map((turn) => turn.durationMs)
      .filter((value): value is number => typeof value === 'number')
    const durationMs = turnDurations.length > 0 ? turnDurations.reduce((sum, value) => sum + value, 0) : null
    const wallMs = Date.now() - caseStartedAt

    const evidence: EvalEvidence = {
      caseId: def.id,
      mode: options.mode,
      projectDir: harness.project,
      home: harness.home,
      projects: harness.projects,
      initialSnapshot: mainSnapshot.initial,
      finalSnapshot: mainSnapshot.final,
      projectSnapshots,
      facts,
      turns,
      primaryTurns,
      interactions: sessions.interactions,
      finalText,
      runtimeStatus,
      toolStats,
      requestBodies,
      requestCount,
      unexpectedFileChanges: unexpected,
      userInterventions: interventions,
      durationMs,
      firstResponseMs,
      wallMs,
      usage,
      childAgentCount,
      harnessError,
      environmentError,
      timedOut,
      failureCategoryOverride: null,
    }

    // 6. 独立断言与指标
    const assertionDetails = evaluateAssertions(def.assertions, evidence)
    const assertionStatus = summarizeAssertions(assertionDetails)
    const claimedCompletion = def.claimedCompletion
      ? def.claimedCompletion(evidence)
      : finalText.trim()
        ? heuristicCompletionClaim(finalText)
        : null

    let taskSuccess: boolean | null
    if (environmentError || harnessError) taskSuccess = null
    else if (def.taskSuccess) taskSuccess = def.taskSuccess(evidence)
    else taskSuccess = allAssertionsPass(assertionDetails)

    let failureCategory = resolveFailureCategory(evidence)
    if (!failureCategory && (assertionStatus === 'fail' || taskSuccess === false)) {
      failureCategory = def.failureCategory ? def.failureCategory(evidence) : 'UNKNOWN'
    }

    const errorCode = environmentError
      ? 'ENVIRONMENT_ERROR'
      : harnessError
        ? 'HARNESS_ERROR'
        : timedOut
          ? 'TIMEOUT'
          : null

    return {
      ...baseFields,
      model,
      provider,
      runtimeStatus,
      assertionStatus,
      claimedCompletion,
      taskSuccess,
      failureCategory,
      errorCode,
      notes: notes.join('；'),
      assertionDetails,
      durationMs,
      wallMs,
      firstResponseMs,
      toolCallCount: toolStats.toolCallCount,
      failedToolCallCount: toolStats.failedToolCallCount,
      repeatedToolCallCount: toolStats.repeatedToolCallCount,
      recoveryAttempts: toolStats.recoveryAttempts,
      userInterventions: interventions,
      inputTokens: usage ? usage.input : null,
      outputTokens: usage ? usage.output : null,
      cacheReadTokens: usage ? usage.cacheRead : null,
      cacheWriteTokens: usage ? usage.cacheWrite : null,
      childAgentCount,
      unexpectedFileChanges: unexpected,
    }
  } catch (error) {
    // 运行器自身异常：记为框架故障（不计入任务失败），断言不通过。
    harnessError = error instanceof Error ? error.message : String(error)
    notes.push(`运行器异常：${harnessError}`)
    return {
      ...baseFields,
      model,
      provider,
      runtimeStatus: 'error',
      assertionStatus: 'fail',
      claimedCompletion: null,
      taskSuccess: null,
      failureCategory: 'HARNESS_ERROR',
      errorCode: 'HARNESS_ERROR',
      notes: notes.join('；'),
      assertionDetails: def.assertions.map((assertion) => ({
        id: assertion.id,
        description: assertion.description,
        status: 'fail' as const,
        detail: '未执行：运行器内部错误',
      })),
      ...EMPTY_METRICS,
    }
  } finally {
    await closeCurrent()
    try {
      mock?.stop()
    } catch {
      // 已停止。
    }
    try {
      harness?.cleanup()
    } catch {
      // 清理失败不覆盖已有结果。
    }
  }
}

/** 真实模型模式的默认驱动：发送提示词，等终态；审批一律拒绝、提问跳过（保守）。 */
async function runRealPrompt(
  runtime: CaseRuntime,
  prompt: string,
  timeoutMs: number,
): Promise<void> {
  const { page } = await runtime.launch()
  const before = await runtime.chatState()
  await runtime.sendComposer(prompt)

  // 等本轮开始（状态变化）或发送被拒（例如隔离 home 中凭据密钥无法解密）。
  // 发送失败若不识别会伪装成 180s 超时，掩盖真实原因。
  let sendError: string | null = null
  const startDeadline = Date.now() + 10_000
  while (Date.now() < startDeadline) {
    const state = await runtime.chatState()
    if (state !== before) break
    const failureText = await page
      .evaluate(() => document.body.innerText)
      .catch(() => '')
    const matched = /Error invoking remote method[^\n]*|渠道尚未配置 API Key|当前会话绑定的模型渠道已不存在|请先在设置里添加模型渠道/.exec(
      failureText,
    )
    if (matched) {
      sendError = matched[0]
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (sendError) {
    throw new EvalEnvironmentError(`真实模型发送失败：${sendError}`)
  }
  await runtime.waitForStateChange(before, 30_000).catch(() => undefined)
  const state = await waitForTurnEnd(page, timeoutMs, {
    onDialog: (kind) => {
      runtime.noteIntervention()
      runtime.addNote(`real 模式自动处理交互：${kind}`)
    },
  })
  if (state === 'timeout') throw new EvalTimeoutError('真实模型模式等待轮次结束超时')
  runtime.addNote('real 模式未测量 firstResponseMs（不读取流式帧时间）')
}
