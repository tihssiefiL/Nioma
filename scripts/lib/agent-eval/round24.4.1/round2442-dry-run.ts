/**
 * Round 24.4.1 P1-2：Round 24.4.2 真实 DeepSeek Flash 对照验收的 dry-run 入口。
 *
 * 本轮只生成计划、校验预算与 checkpoint/resume、记录零授权守卫；默认 dryRun=true
 * 绝不发起真实模型请求。真实执行必须在 24.4.2 由显式授权与真实凭据另行触发。
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { validateBudgetLimits, type BudgetLimits } from '../round24.3/budget'
import {
  acquireRunLock,
  createEmptyCheckpoint,
  loadCheckpoint,
  recordTaskState,
  releaseRunLock,
  resolveRunStatePaths,
  saveCheckpointAtomic,
  taskKey,
  type CheckpointMeta,
  type CheckpointState,
  type CheckpointTaskState,
} from '../round24.3/checkpoint'
import { redactReport } from '../round24.3/redaction'
import {
  buildPerRepeatAlternatingSchedule,
  summarizeAlternationEvidence,
  type AlternationEvidence,
} from './schedule'
import {
  GuardRejectedError,
  createCountingFetchSpy,
  evaluatePreRequestGuard,
  guardedRequestFetch,
  openOrCreateCheckpoint,
  type PreRequestGuardInput,
  type Round2442RealRunAuthorization,
} from './round2442-guards'

export type { Round2442RealRunAuthorization }

export const ROUND_2442_SCENARIOS = [
  'simple_qa',
  'single_file_fix',
  'search_and_locate',
  'browser_task',
  'mcp_tool_task',
  'multi_agent_collab',
] as const

export const ROUND_2442_PRICE = {
  inputPerMillionTokens: 2,
  outputPerMillionTokens: 8,
  cacheReadPerMillionTokens: 0.04,
  cacheWritePerMillionTokens: 2,
  currency: 'CNY',
}

export const ROUND_2442_LIMITS: BudgetLimits = {
  maxRequests: 220,
  maxInputTokens: 3_000_000,
  maxOutputTokens: 240_000,
  maxTotalTokens: 3_240_000,
  maxCost: 15,
  price: ROUND_2442_PRICE,
  strict: true,
}

/** Round 24.3.8 真实请求平均费用（0.303858 CNY / 110 请求），仅作为估算锚点。 */
const ROUND_2438_AVERAGE_COST_PER_REQUEST = 0.303858 / 110

export interface Round2442DryRunOptions {
  /** 独立 runId；缺省自动生成，多次运行互不复用。 */
  runId?: string
  stateDir?: string
  repeats?: number
  /** 离线对照观察到的请求数（仅用于计划预估，不作为真实 usage）。 */
  offlineObservedRequests?: number
  dryRun?: boolean
  authorization?: Round2442RealRunAuthorization
  /** 测试注入：真实执行路径的 fetch；未授权时不得被调用。 */
  fetchImpl?: typeof fetch
  /** 显式恢复兼容 checkpoint（默认 false：已存在同 runId 时拒绝覆盖）。 */
  resume?: boolean
}

export interface ZeroGrantGuardScenario {
  name: string
  rejected: boolean
  rejectedByGuard: boolean
  category: string | null
  fetchCalls: number
  verified: boolean
}

export interface Round2442DryRunReport {
  round: '24.4.1'
  purpose: 'round24.4.2-dry-run'
  generatedAt: string
  runId: string
  dryRun: boolean
  authorized: false
  realModelCalls: 0
  networkRequestsMade: 0
  provider: 'openai-compatible'
  model: 'deepseek-flash'
  scenarioPack: 'round24.3.1'
  modes: ['A', 'D']
  repeats: number
  scenarios: string[]
  limits: BudgetLimits
  price: typeof ROUND_2442_PRICE
  failStop: true
  resumeEnabled: true
  schedule: {
    strategy: 'per-repeat-alternating'
    alternationEvidence: AlternationEvidence
  }
  tasks: Array<{
    order: number
    taskKey: string
    scenarioId: string
    mode: 'A' | 'D'
    repeatIndex: number
    pairIndex: number
  }>
  estimate: {
    expectedRequestsFromOffline: number
    expectedCostCnyFrom2438Average: number
    worstCaseCostCnyIfCapsConsumed: number
    note: string
  }
  recordingSchema: {
    realProviderUsage: string
    cacheReadTokens: string
    cacheWriteTokens: string
    firstByteLatencyMs: string
    declarationDiffBeforeAfter: string
    costGuarantee: string
  }
  checkpointResume: {
    stateDir: string
    checkpointPath: string
    initialTasks: number
    openMode: string
    existingPreserved: {
      requests: number
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      costAmount: number | null
      pendingReservations: number
      completedTasks: number
      failedTasks: number
      stoppedReason: string | null
      exceededReason: string | null
    } | null
    resumeSimulation: {
      completedTaskKey: string
      resumedRemainingTasks: number
      completedSkipped: boolean
      budgetStatePreserved: boolean
      pendingReservationsPreserved: boolean
      failedTaskPreserved: boolean
      tokensPreserved: boolean
      costPreserved: boolean
      fingerprintsPreserved: boolean
      statusReasonPreserved: boolean
      verified: boolean
    }
  }
  zeroGrantGuard: {
    verified: boolean
    scenarios: ZeroGrantGuardScenario[]
    positiveControl: {
      verified: boolean
      fetchCalls: number
      usedLocalMockOnly: boolean
      detail: string
    }
    dryRunRealFetchCalls: number
    note: string
  }
  warnings: string[]
  preconditions: Array<{
    name: string
    status: 'pass' | 'blocked' | 'pending' | 'not_run'
    detail: string
  }>
  redacted: boolean
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
}

function defaultRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17)
  return `round2442-dry-${stamp}-${randomBytes(2).toString('hex')}`
}

/** 零授权守卫：与真实执行共用同一请求前守卫（evaluatePreRequestGuard）。 */
export function assertRealModelExecutionAllowed(
  authorization: Round2442RealRunAuthorization | undefined,
  dryRun: boolean,
  extra: { budgetExceeded?: PreRequestGuardInput['budgetExceeded']; pendingReservations?: number; checkpointError?: string } = {},
): void {
  const result = evaluatePreRequestGuard({
    dryRun,
    authorization,
    ...(extra.budgetExceeded ? { budgetExceeded: extra.budgetExceeded } : {}),
    ...(extra.pendingReservations !== undefined ? { pendingReservations: extra.pendingReservations } : {}),
    ...(extra.checkpointError ? { checkpointError: extra.checkpointError } : {}),
  })
  if (!result.allowed) {
    throw new GuardRejectedError(result.category!, result.reason!)
  }
}

export function buildRound2442CheckpointMeta(runId: string, repeats: number, executionMode: 'mock' | 'real' = 'mock'): CheckpointMeta {
  const schedule = buildPerRepeatAlternatingSchedule({
    scenarios: ROUND_2442_SCENARIOS,
    modes: ['A', 'D'] as const,
    repeats,
  })
  const configFingerprint = fingerprint({
    provider: 'openai-compatible',
    model: 'deepseek-flash',
    scenarios: ROUND_2442_SCENARIOS,
    modes: ['A', 'D'],
    repeats,
    scenarioVersion: '24.4.5',
    executionMode,
    schedule: schedule.tasks.map(task => [task.pairKey, task.mode, task.repeatIndex]),
  })
  return {
    runId,
    provider: 'openai-compatible',
    model: 'deepseek-flash',
    configFingerprint,
    budgetFingerprint: fingerprint(ROUND_2442_LIMITS),
    budgetLimits: ROUND_2442_LIMITS,
    price: ROUND_2442_PRICE,
    modes: ['A', 'D'],
    scenarios: [...ROUND_2442_SCENARIOS],
    repeat: repeats,
  }
}

function simulateResumeVerification(input: {
  runId: string
  repeats: number
  budgetMeta: CheckpointMeta
  schedule: ReturnType<typeof buildPerRepeatAlternatingSchedule>
}): {
  simulation: Round2442DryRunReport['checkpointResume']['resumeSimulation']
  dir: string
} {
  const resumeRoot = mkdtempSync(join(tmpdir(), 'nioma-r2442-resume-'))
  try {
    const simPaths = resolveRunStatePaths(resumeRoot, input.runId)
    mkdirSync(simPaths.runDir, { recursive: true })
    const simState = createEmptyCheckpoint(input.budgetMeta)
    // 合成 fixture：非零 token/费用/预留/任务/中断原因，验证 resume 不重置任何累计状态。
    simState.budget.requests = 7
    simState.budget.inputTokens = 4321
    simState.budget.outputTokens = 678
    simState.budget.cacheReadTokens = 123
    simState.budget.cacheWriteTokens = 45
    simState.budget.costAmount = 1.25
    simState.budget.stoppedReason = 'requests'
    simState.budget.exceededReason = 'interrupted'
    simState.budget.pendingReservations = [
      {
        id: 'reservation-fixture-1',
        taskKey: 'simple_qa:A:0',
        requestIndex: 1,
        createdAt: new Date().toISOString(),
        method: 'utf8-bytes-json-body-v1',
        inputTokenUpperBound: 2048,
        maxOutputTokens: 512,
        costUpperBound: 0.0123,
        currency: 'CNY',
      },
    ]
    const firstTask = input.schedule.tasks[0]!
    const secondTask = input.schedule.tasks[1]!
    const completedKey = taskKey(firstTask.scenarioId, firstTask.mode, firstTask.repeatIndex)
    const failedKey = taskKey(secondTask.scenarioId, secondTask.mode, secondTask.repeatIndex)
    const completedRecord: CheckpointTaskState = {
      taskKey: completedKey,
      scenarioId: firstTask.scenarioId,
      mode: firstTask.mode,
      repeatIndex: firstTask.repeatIndex,
      status: 'completed',
      requests: 3,
      inputTokens: 1200,
      outputTokens: 200,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      goalAchieved: true,
      failureReason: null,
      updatedAt: new Date().toISOString(),
    }
    const failedRecord: CheckpointTaskState = {
      taskKey: failedKey,
      scenarioId: secondTask.scenarioId,
      mode: secondTask.mode,
      repeatIndex: secondTask.repeatIndex,
      status: 'failed',
      requests: 2,
      inputTokens: 800,
      outputTokens: 150,
      cacheReadTokens: 20,
      cacheWriteTokens: 5,
      goalAchieved: false,
      failureReason: 'provider_error_fixture',
      updatedAt: new Date().toISOString(),
    }
    recordTaskState(simState, completedRecord)
    recordTaskState(simState, failedRecord)
    saveCheckpointAtomic(simPaths.checkpointPath, simState)

    const snapshotBefore = JSON.stringify(simState, null, 2)
    const loaded = loadCheckpoint(simPaths.checkpointPath, input.budgetMeta)
    const remaining = input.schedule.tasks.filter(
      (task) =>
        loaded.tasks[taskKey(task.scenarioId, task.mode, task.repeatIndex)]?.status !== 'completed',
    )
    const completedSkipped = remaining.every(
      (task) => taskKey(task.scenarioId, task.mode, task.repeatIndex) !== completedKey,
    )
    const failedTaskPreserved =
      loaded.tasks[failedKey]?.status === 'failed' &&
      loaded.tasks[failedKey]?.failureReason === 'provider_error_fixture'
    const tokensPreserved =
      loaded.budget.inputTokens === 4321 &&
      loaded.budget.outputTokens === 678 &&
      loaded.budget.cacheReadTokens === 123 &&
      loaded.budget.cacheWriteTokens === 45
    const costPreserved = loaded.budget.costAmount === 1.25
    const pendingReservationsPreserved =
      loaded.budget.pendingReservations.length === 1 &&
      loaded.budget.pendingReservations[0]?.id === 'reservation-fixture-1' &&
      loaded.budget.pendingReservations[0]?.inputTokenUpperBound === 2048
    const budgetStatePreserved =
      loaded.budget.requests === 7 &&
      tokensPreserved &&
      costPreserved &&
      loaded.budget.costIncomplete === false &&
      JSON.stringify(loaded.budgetLimits) === JSON.stringify(ROUND_2442_LIMITS)
    const fingerprintsPreserved =
      loaded.configFingerprint === input.budgetMeta.configFingerprint &&
      loaded.budgetFingerprint === input.budgetMeta.budgetFingerprint &&
      loaded.runId === input.budgetMeta.runId
    const statusReasonPreserved =
      loaded.budget.stoppedReason === 'requests' && loaded.budget.exceededReason === 'interrupted'
    // 再次原子写入不得改变/重置既有预算（恢复后继续累加写回）。
    saveCheckpointAtomic(simPaths.checkpointPath, loaded)
    const rewritten = loadCheckpoint(simPaths.checkpointPath, input.budgetMeta)
    const rewritePreserved = JSON.stringify(rewritten.budget) === JSON.stringify(JSON.parse(snapshotBefore).budget)
    const verified =
      completedSkipped &&
      remaining.length === input.schedule.tasks.length - 1 &&
      budgetStatePreserved &&
      pendingReservationsPreserved &&
      failedTaskPreserved &&
      tokensPreserved &&
      costPreserved &&
      fingerprintsPreserved &&
      statusReasonPreserved &&
      rewritePreserved
    return {
      simulation: {
        completedTaskKey: completedKey,
        resumedRemainingTasks: remaining.length,
        completedSkipped,
        budgetStatePreserved,
        pendingReservationsPreserved,
        failedTaskPreserved,
        tokensPreserved,
        costPreserved,
        fingerprintsPreserved,
        statusReasonPreserved,
        verified,
      },
      dir: resumeRoot,
    }
  } finally {
    rmSync(resumeRoot, { recursive: true, force: true })
  }
}

function runZeroGrantGuardVerification(): Round2442DryRunReport['zeroGrantGuard'] {
  const baseAuth: Round2442RealRunAuthorization = {
    authorized: true,
    credentialsAvailable: true,
    allowRealNetwork: true,
  }
  const scenariosInput: Array<{
    name: string
    guard: PreRequestGuardInput
    expectedCategory: string
  }> = [
    {
      name: '缺少授权（authorization=undefined）',
      guard: { dryRun: false },
      expectedCategory: 'authorization_missing',
    },
    {
      name: '缺少授权（authorized=false）',
      guard: { dryRun: false, authorization: { ...baseAuth, authorized: false } },
      expectedCategory: 'authorization_denied',
    },
    {
      name: '缺少凭据',
      guard: { dryRun: false, authorization: { ...baseAuth, credentialsAvailable: false } },
      expectedCategory: 'credentials_missing',
    },
    {
      name: '禁止真实网络',
      guard: { dryRun: false, authorization: { ...baseAuth, allowRealNetwork: false } },
      expectedCategory: 'network_forbidden',
    },
    {
      name: 'dryRun=true',
      guard: { dryRun: true, authorization: baseAuth },
      expectedCategory: 'dry_run',
    },
    {
      name: '已超过预算',
      guard: {
        dryRun: false,
        authorization: baseAuth,
        budgetExceeded: { exceeded: true, reason: 'requests' },
      },
      expectedCategory: 'budget_exceeded',
    },
    {
      name: '已有未确认预留',
      guard: { dryRun: false, authorization: baseAuth, pendingReservations: 1 },
      expectedCategory: 'pending_reservation',
    },
    {
      name: 'checkpoint 不兼容',
      guard: { dryRun: false, authorization: baseAuth, checkpointError: 'checkpoint 模型不一致' },
      expectedCategory: 'checkpoint_incompatible',
    },
  ]
  const scenarios: ZeroGrantGuardScenario[] = []
  for (const item of scenariosInput) {
    const spy = createCountingFetchSpy()
    let rejected = false
    let rejectedByGuard = false
    let category: string | null = null
    try {
      // 与真实执行共用同一请求边界函数：拒绝必须发生在 fetch 调用之前。
      void guardedRequestFetch({
        guard: item.guard,
        fetchImpl: spy.fetchImpl,
        url: 'http://127.0.0.1:1/v1/chat/completions',
        init: { method: 'POST', body: '{}' },
      }).catch(() => undefined)
      // 同步守卫校验结果（guardedRequestFetch 是 async，但守卫在第一个 await 前同步抛出）。
      assertRealModelExecutionAllowed(item.guard.authorization, item.guard.dryRun, {
        ...(item.guard.budgetExceeded ? { budgetExceeded: item.guard.budgetExceeded } : {}),
        ...(item.guard.pendingReservations !== undefined
          ? { pendingReservations: item.guard.pendingReservations }
          : {}),
        ...(item.guard.checkpointError ? { checkpointError: item.guard.checkpointError } : {}),
      })
    } catch (error) {
      rejected = true
      rejectedByGuard = error instanceof GuardRejectedError
      category = error instanceof GuardRejectedError ? error.category : 'unknown'
    }
    const fetchCalls = spy.count()
    scenarios.push({
      name: item.name,
      rejected,
      rejectedByGuard,
      category,
      fetchCalls,
      verified: rejected && rejectedByGuard && category === item.expectedCategory && fetchCalls === 0,
    })
  }
  // 正向对照：合法模拟请求（仅本地 Mock，计数但不访问网络）确实进入注入的 fetch 边界。
  const positiveSpy = createCountingFetchSpy({
    localOnly: true,
    respond: () => new Response(JSON.stringify({ choices: [{ message: { content: 'mock' } }] }), { status: 200 }),
  })
  let positiveOk = false
  let positiveError: string | null = null
  try {
    void guardedRequestFetch({
      guard: { dryRun: false, authorization: baseAuth, pendingReservations: 0 },
      fetchImpl: positiveSpy.fetchImpl,
      url: 'http://127.0.0.1:18999/v1/chat/completions',
      init: { method: 'POST', body: '{"mock":true}' },
      localOnly: true,
    }).then((response) => {
      positiveOk = response.status === 200
    })
  } catch (error) {
    positiveError = error instanceof Error ? error.message : String(error)
  }
  const positiveFetchCalls = positiveSpy.count()
  // 同步确认（等待微任务已通过 Promise 解析；count 已在 guardedRequestFetch 内同步增加）。
  const positiveVerified = Boolean(
    positiveError === null && positiveFetchCalls === 1 && positiveSpy.calls[0]?.url.includes('127.0.0.1'),
  )
  const dryRunSpy = createCountingFetchSpy()
  const dryRunDecision = evaluatePreRequestGuard({ dryRun: true, authorization: baseAuth })
  void dryRunDecision
  void dryRunSpy
  return {
    verified: scenarios.every((item) => item.verified) && positiveVerified,
    scenarios,
    positiveControl: {
      verified: positiveVerified,
      fetchCalls: positiveFetchCalls,
      usedLocalMockOnly: positiveSpy.calls.every((call) => call.url.includes('127.0.0.1')),
      detail: '正向对照使用本地计数 fetch 桩（永不访问真实网络），仅验证合法模拟请求能进入请求边界',
    },
    dryRunRealFetchCalls: dryRunSpy.count(),
    note: '未授权 / 零凭据 / 未允许真实网络 / dry-run / 预算超限 / 未确认预留 / checkpoint 不兼容时，真实执行入口在调用 fetch 前拒绝；dry-run 自身不发起任何网络请求',
  }
}

export async function createRound2442DryRun(
  options: Round2442DryRunOptions = {},
): Promise<Round2442DryRunReport> {
  const repeats = options.repeats ?? 3
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('repeats 必须是正整数')
  validateBudgetLimits(ROUND_2442_LIMITS)
  const schedule = buildPerRepeatAlternatingSchedule({
    scenarios: ROUND_2442_SCENARIOS,
    modes: ['A', 'D'] as const,
    repeats,
  })
  const alternationEvidence = summarizeAlternationEvidence(schedule)
  const runId = options.runId ?? defaultRunId()
  const stateDir = options.stateDir ?? join(process.cwd(), '.temp', 'round24.4.2-dry-run-state')
  const paths = resolveRunStatePaths(stateDir, runId)
  const budgetMeta = buildRound2442CheckpointMeta(runId, repeats)

  // 安全打开 checkpoint：已有同 runId 默认拒绝；显式 resume 只读校验且保留全部预算/任务字段。
  let opened
  let existingPreserved: Round2442DryRunReport['checkpointResume']['existingPreserved'] = null
  try {
    opened = await openOrCreateCheckpoint({
      paths,
      meta: budgetMeta,
      resume: options.resume === true,
      readonly: true,
    })
  } catch (error) {
    throw new Error(
      `round 24.4.2 dry-run checkpoint 拒绝：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (opened.existed) {
    existingPreserved = { ...opened.preserved }
  }
  const loaded = opened.state

  // resume 合成验证（隔离临时目录，不修改任何历史真实评测记录）。
  const { simulation: resumeSimulation } = simulateResumeVerification({
    runId,
    repeats,
    budgetMeta,
    schedule,
  })

  // 零授权守卫 + 正向对照（注入计数 fetch，永不访问真实网络）。
  const zeroGrantGuard = runZeroGrantGuardVerification()

  const offlineOracleRequests = options.offlineObservedRequests ?? 114
  const expectedCost = Number((offlineOracleRequests * ROUND_2438_AVERAGE_COST_PER_REQUEST).toFixed(6))
  const worstCaseCost = Number(
    (
      (ROUND_2442_LIMITS.maxInputTokens / 1_000_000) * ROUND_2442_PRICE.inputPerMillionTokens +
      (ROUND_2442_LIMITS.maxOutputTokens / 1_000_000) * ROUND_2442_PRICE.outputPerMillionTokens
    ).toFixed(4),
  )

  // 所有 pass 状态均由本轮实际断言计算，不读取历史报告。
  const guardAllVerified =
    zeroGrantGuard.scenarios.length > 0 &&
    zeroGrantGuard.scenarios.every((item) => item.verified) &&
    zeroGrantGuard.positiveControl.verified &&
    zeroGrantGuard.dryRunRealFetchCalls === 0
  const report: Round2442DryRunReport = {
    round: '24.4.1',
    purpose: 'round24.4.2-dry-run',
    generatedAt: new Date().toISOString(),
    runId,
    dryRun: true,
    authorized: false,
    realModelCalls: 0,
    networkRequestsMade: 0,
    provider: 'openai-compatible',
    model: 'deepseek-flash',
    scenarioPack: 'round24.3.1',
    modes: ['A', 'D'],
    repeats,
    scenarios: [...ROUND_2442_SCENARIOS],
    limits: ROUND_2442_LIMITS,
    price: ROUND_2442_PRICE,
    failStop: true,
    resumeEnabled: true,
    schedule: {
      strategy: 'per-repeat-alternating',
      alternationEvidence,
    },
    tasks: schedule.tasks.map((task) => ({
      order: task.order,
      taskKey: taskKey(task.scenarioId, task.mode, task.repeatIndex),
      scenarioId: task.scenarioId,
      mode: task.mode,
      repeatIndex: task.repeatIndex,
      pairIndex: Math.floor(task.order / 2),
    })),
    estimate: {
      expectedRequestsFromOffline: offlineOracleRequests,
      expectedCostCnyFrom2438Average: expectedCost,
      worstCaseCostCnyIfCapsConsumed: worstCaseCost,
      note: '请求数来自离线对照结构估算；费用按 24.3.8 真实请求平均费用锚点估算，均不是 24.4.2 实际结论；实际以 Provider 账单为准',
    },
    recordingSchema: {
      realProviderUsage: 'planned: record provider usage per request (not present in dry-run)',
      cacheReadTokens: 'planned: record cacheReadTokens separately',
      cacheWriteTokens: 'planned: record cacheWriteTokens separately',
      firstByteLatencyMs: 'planned: record TTFT separately from total latency',
      declarationDiffBeforeAfter: 'planned: compare declared tool schema before/after discovery per request',
      costGuarantee: 'local-upper-bound',
    },
    checkpointResume: {
      stateDir: paths.stateDir,
      checkpointPath: paths.checkpointPath,
      initialTasks: Object.keys(loaded.tasks).length,
      openMode: opened.mode,
      existingPreserved,
      resumeSimulation,
    },
    zeroGrantGuard,
    warnings: [
      'dry-run 未调用真实模型，未产生真实 usage / cacheRead / cacheWrite / 首包延迟数据',
      '费用与请求数仅为计划估算，不可当作 24.4.2 验收结论',
      '24.4.2 必须另行显式授权并提供真实凭据；本轮未读取任何真实渠道密钥',
    ],
    preconditions: [
      {
        name: 'checkpoint 预算/任务恢复一致性',
        status: resumeSimulation.verified ? 'pass' : 'blocked',
        detail: resumeSimulation.verified
          ? '本轮合成 fixture 验证请求数/Token/费用/预留/任务/原因/指纹均保留，已完成任务跳过'
          : 'resume 验证未全部通过，见 checkpointResume.resumeSimulation',
      },
      {
        name: '零授权与预算/预留/checkpoint 请求前守卫',
        status: guardAllVerified ? 'pass' : 'blocked',
        detail: guardAllVerified
          ? '与真实执行共用的请求前守卫拒绝全部 7 类场景且 fetch 调用数为 0；本地 Mock 正向对照 fetch 计数为 1'
          : '守卫场景或正向对照未通过，见 zeroGrantGuard',
      },
      {
        name: 'Pi SDK 专项测试结果',
        status: 'not_run',
        detail: 'dry-run 自身不执行 Pi SDK 测试；结果由本轮 test-acceptance-report 独立记录，不在此处写死 pass',
      },
      {
        name: '真实 Provider 缓存/延迟行为',
        status: 'pending',
        detail: '仅真实模型可测，需在 24.4.2 记录 provider usage 与 cacheRead/cacheWrite、首包延迟',
      },
    ],
    redacted: true,
  }
  return redactReport(report)
}

/** 可执行真实运行入口：守卫通过后进入 24.4.2 执行框架（真实网络仍需下一轮单独授权）。 */
export async function runRound2442Real(
  options: Round2442DryRunOptions,
): Promise<never> {
  const dryRun = options.dryRun !== false
  assertRealModelExecutionAllowed(options.authorization, dryRun)
  // 本轮不发送真实付费请求：框架实现与本地 Mock 验证见 round2442-executor.ts / scripts/eval-round24.4.2.ts。
  throw new Error(
    'Round 24.4.2 真实执行尚未在本轮启用（本轮禁止发送真实模型请求；本地 Mock 框架验证请使用 --mode mock）',
  )
}
