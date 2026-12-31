/**
 * Round 24.3 真实评测执行器（默认 dry-run，不调用真实模型）。
 *
 * 本轮补齐：
 * - 请求发送前的完整请求体字节上界预留 + 原子持久化到 checkpoint；
 * - 预算停止边界、动态 maxOutputTokens、缺失/异常/超时/取消的保守记账；
 * - 断点续跑完整继承累计预算，未确认预留按上界入账，禁止并发消费同一 runId；
 * - 共享工具加载/发现/回退状态机（与离线评测同一实现）；
 * - 真实 HTTP Provider 协议层（OpenAI Chat Completions / Anthropic Messages），
 *   429/5xx 重试统一经过同一预算管理器；
 * - 报告只记录 usage/缓存/延迟/结果摘要，不写入 API Key、正文或工具参数内容。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { AgentContext, SessionMode } from '@nioma/protocol'
import { buildSystemPreambleSections, buildTurnPromptParts } from '../../../../apps/desktop/src/main/services/prompt-context'
import {
  syntheticMcpSpecs,
  TOOL_SEARCH_META_NAME,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import {
  createWorkspaceToolHandlers,
  validateTaskOutcome,
  type ObservedRun,
  type WorkspaceCallRecord,
} from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import { ROUND_2421_SCENARIOS, type RoundScenario } from '../round24.2.1/scenarios'
import { evaluateOfflineModes2421 } from '../round24.2.1/offline-eval'
import { scenariosForPack } from '../round24.3.1/pack'
import { isRound2431Scenario, type Scenario2431 } from '../round24.3.1/scenarios'
import { createScenarioRuntime2431 } from '../round24.3.1/workspace'
import { validateScenarioOutcome2431 } from '../round24.3.1/validators'
import {
  classifyTaskDiagnostics,
  evidenceCheckIdsForScenario,
  summarizeOutcomes,
  type FailureCategory,
  type OutcomeSummaryInput,
  type TaskOutcomeKind,
} from '../round24.3.1/diagnostics'
import {
  allocateScenarioPairBudget,
  orderedModesForPair,
  type PairOrderPolicy,
  type PairedBudgetPlan,
} from '../round24.3.1/budget-plan'
import { estimateScenarioPlan2431 } from '../round24.3.1/offline-eval'
import {
  BudgetExceededError,
  BudgetGuard,
  validateBudgetLimits,
  type BudgetLimits,
  type UsageRecord,
} from './budget'
import {
  acquireRunLock,
  assertCheckpointBinding,
  assertReportPathBinding,
  assertRunPathsSafe,
  createEmptyCheckpoint,
  evalRepoRoot,
  loadCheckpoint,
  normalizeRealPath,
  recordTaskState,
  releaseRunLock,
  resolveRunStatePaths,
  saveCheckpointAtomic,
  taskKey,
  type CheckpointMeta,
  type CheckpointState,
  type RunStatePaths,
} from './checkpoint'
import { safeConfigSummary, type RealEvalConfig, type RealEvalMode } from './config'
import {
  createHttpProviderClient,
  ProviderHttpError,
  serializeProviderRequestBody,
  type ProviderClient,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderToolCall,
  type ProviderUsage,
} from './provider-http'
import { assessBudgetGuarantee, assertBudgetGuaranteeConfig } from './measurement'
import { redactReport, redactText } from './redaction'
import { createSideEffectFreeToolExecutor, createIsolatedTaskWorkspace } from './workspace'
import { applyScenarioTurnSwitch, createScenarioToolSession } from '../scenario-tool-session'
import {
  TaskFinalizationController,
  classifyCompletion,
  type CompletionClass,
  type FinalizationDecision,
} from '../round24.3.3/task-phase'
import {
  EMPTY_STATE_SNAPSHOT,
  ProgressGovernor,
  type ProgressGovernorMode,
  type WorkspaceStateSnapshot,
} from '../round24.3.3/progress-governor'
import {
  buildRequestDiagnostic,
  type RequestDiagnosticRecord,
} from '../round24.3.3/diagnostics'
import type { CompletionClaimResult } from '../round24.3.5/completion-claim'
import { classifyCompletionClaim } from '../round24.3.7/completion-claim'
import { buildBrowserRemainingReminder } from '../round24.3.7/browser-remaining'
import { decideBrowserExecutionPolicy } from '../round24.3.5/browser-execution-policy'
import {
  createBrowserProgressTracker,
  UNFINISHED_GOAL_LABELS,
} from '../round24.3.5/browser-progress'
import {
  summarizeBrowserTaskDiagnostics,
  type RecordedTaskToolCall,
} from '../round24.3.5/browser-diagnostics'

export type {
  ProviderClient,
  ProviderRequest,
  ProviderResponse,
  ProviderToolCall,
  ProviderUsage,
} from './provider-http'
export { createHttpProviderClient } from './provider-http'

export interface RealEvalReport {
  round: '24.3'
  generatedAt: string
  dryRun: boolean
  authorized: boolean
  realModelCalls: number
  config: Record<string, unknown>
  warnings: string[]
  plan?: Array<Record<string, unknown>>
  budget?: Record<string, unknown>
  requests?: Array<Record<string, unknown>>
  tasks?: Array<Record<string, unknown>>
  summary?: Record<string, unknown>
  safety: Record<string, unknown>
  error?: string
}

const PER_REQUEST_MAX_OUTPUT_TOKENS = 4096
const MAX_REPEATED_MODEL_TURNS = 2

function providerModelForTask(
  scenario: RoundScenario,
  mode: RealEvalMode,
  options: { browserExecutionPolicy?: boolean } = {},
): { system: string; turnFull: string } {
  const toolOptions = scenario.toolOptions ?? {}
  const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
  const builtins = buildRealToolCatalog(toolOptions).effective.map((tool) => tool.name)
  const extraNames = syntheticMcpSpecs(scenario.extraMcpTools ?? 0).map((tool) => tool.name)
  const fullNames = [...builtins, ...extraNames]
  const sections = buildSystemPreambleSections(
    scenario.context as AgentContext | undefined,
    sessionMode,
    false,
    undefined,
    {
      scope: toolOptions.scope ?? 'project',
      tools: toolOptions.tools ?? 'auto',
      toolNames: new Set(fullNames),
      ...(options.browserExecutionPolicy ? { browserExecutionPolicy: true } : {}),
    },
  )
  const system = sections.map((section) => section.text).join('\n\n')
  const turnFull = buildTurnPromptParts(
    scenario.context as AgentContext | undefined,
    scenario.userInput,
    sessionMode,
  ).full
  void mode
  return { system, turnFull }
}

export async function buildDryRunReport(
  config: RealEvalConfig,
  warnings: string[] = [],
): Promise<RealEvalReport> {
  const scenarioPack = config.scenarioPack ?? 'round24.2.1'
  const packScenarioSource = scenariosForPack(scenarioPack)
  const offline =
    scenarioPack === 'round24.3.1'
      ? null
      : await evaluateOfflineModes2421(
          ROUND_2421_SCENARIOS.filter((scenario) => config.scenarios.includes(scenario.id)),
        )
  const packEstimates =
    scenarioPack === 'round24.3.1'
      ? await estimateScenarioPlan2431(
          config.scenarios,
          config.modes as Array<'A' | 'B' | 'C' | 'D'>,
        )
      : []
  const modeKeyMap: Record<RealEvalMode, 'A' | 'B_realistic' | 'C_realistic' | 'D_realistic'> = {
    A: 'A',
    B: 'B_realistic',
    C: 'C_realistic',
    D: 'D_realistic',
  }
  const plan: Array<Record<string, unknown>> = []
  let estimatedRequests = 0
  let estimatedInputTokens = 0
  for (const scenario of packScenarioSource.filter((item) => config.scenarios.includes(item.id))) {
    for (const mode of config.modes) {
      const modeKey = modeKeyMap[mode]
      for (let repeatIndex = 0; repeatIndex < config.repeat; repeatIndex += 1) {
        const row =
          offline?.scenarios.find(
            (item) => item.scenarioId === scenario.id && item.modeKey === modeKey,
          ) ?? null
        const estimate = packEstimates.find(
          (item) => item.scenarioId === scenario.id && item.mode === mode,
        )
        const requests = row?.modelRequests ?? estimate?.modelRequests ?? 1
        const inputTokens =
          row?.cumulativeEstimatedTokens ?? estimate?.cumulativeEstimatedTokens ?? 0
        estimatedRequests += requests
        estimatedInputTokens += inputTokens
        plan.push({
          taskKey: taskKey(scenario.id, mode, repeatIndex),
          scenarioId: scenario.id,
          mode,
          repeatIndex,
          estimatedModelRequests: requests,
          estimatedInputTokensLocalChars4: inputTokens,
          tokenEstimateLabel: 'conservative-estimate-not-hard-bound',
          note: '来自确定性离线模拟的请求数/本地 chars/4 估算；不是真实模型调用、不是真实 tokenizer、也不是硬上界或真实费用',
        })
      }
    }
  }
  const isolationProbeScenario = packScenarioSource.find((item) =>
    config.scenarios.includes(item.id),
  )
  let isolationOk = false
  let probeCleanupOk = false
  if (isolationProbeScenario) {
    const isolated = createIsolatedTaskWorkspace(isolationProbeScenario.fixture.workspace)
    isolationOk = true
    isolated.cleanup()
    probeCleanupOk = true
  }
  const dryRunGuarantee = assessBudgetGuarantee({
    provider: config.provider,
    model: config.model,
    price: config.price,
    maxCost: config.maxCost,
    strict: config.strictBudget,
    costGuarantee: config.costGuarantee,
  })
  const inputOnlyCost =
    config.price && estimatedInputTokens > 0
      ? Number(
          (((estimatedInputTokens / 1_000_000) * config.price.inputPerMillionTokens)).toFixed(6),
        )
      : null
  return {
    round: '24.3',
    generatedAt: new Date().toISOString(),
    dryRun: true,
    authorized: false,
    realModelCalls: 0,
    config: safeConfigSummary(config),
    warnings,
    plan,
    budget: {
      maxRequests: config.maxRequests,
      maxInputTokens: config.maxInputTokens,
      maxOutputTokens: config.maxOutputTokens,
      maxTotalTokens: config.maxTotalTokens,
      maxCost: config.maxCost,
      strictBudget: config.strictBudget,
      estimatedRequests,
      estimatedRequestsWithinLimit: estimatedRequests <= config.maxRequests,
      estimatedInputTokensLocalChars4: estimatedInputTokens,
      estimatedInputTokensWithinLimit: estimatedInputTokens <= config.maxInputTokens,
      estimatedOutputTokens: null,
      hardBoundMethod: '真实执行时按完整 HTTP 请求体 UTF-8 字节 + 协议开销在请求前预留，不使用 chars/4 作为硬上界',
      estimatedCost: {
        priceProvided: config.price !== null,
        currency: config.price?.currency ?? null,
        inputOnlyEstimate: inputOnlyCost,
        note:
          config.price === null
            ? '未提供价格配置：不估算、不声称费用'
            : '输出 Token 与缓存单价可能未知，inputOnlyEstimate 仅按离线本地输入估算并排除输出/缓存，不是真实费用也不是预算硬上界',
      },
      measurement: {
        estimateLevel: 'estimated',
        note: 'estimatedRequests / estimatedInputTokensLocalChars4 属 estimated 等级（本地 chars/4 估算，仅用于规划；真实执行使用 conservative 上界预留）',
      },
      guarantee: dryRunGuarantee,
    },
    safety: {
      realModelCalls: 0,
      dryRunDefault: true,
      realRunRequirement: '--real --authorize-real-eval + NIOMA_EVAL_REAL_AUTHORIZED=1',
      credentialSource: 'env:NIOMA_EVAL_API_KEY（不写入报告）',
      reportRedaction: {
        credentialIncluded: false,
        promptOrResponseBodyIncluded: false,
        sensitiveContentIncluded: false,
      },
      isolatedWorkspace: {
        strategy: 'mkdtemp per task under os tmpdir',
        probeCreated: isolationOk,
        probeCleaned: probeCleanupOk,
      },
      sideEffectFreeTools: true,
      expectedRealModelCalls: 0,
      budgetGuarantee: dryRunGuarantee,
      note: 'dry-run 仅生成本计划与预算检查，不发起任何网络请求；真实执行需用户显式授权',
    },
  }
}

export function configFingerprint(config: RealEvalConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        fingerprintVersion: 2,
        provider: config.provider,
        model: config.model,
        scenarioPack: config.scenarioPack ?? 'round24.2.1',
        modes: config.modes,
        scenarios: config.scenarios,
        repeat: config.repeat,
        maxRetries: config.maxRetries,
        timeoutMs: config.timeoutMs,
      }),
    )
    .digest('hex')
    .slice(0, 24)
}

export function budgetFingerprint(config: RealEvalConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        fingerprintVersion: 2,
        runId: config.runId,
        limits: {
          maxRequests: config.maxRequests,
          maxInputTokens: config.maxInputTokens,
          maxOutputTokens: config.maxOutputTokens,
          maxTotalTokens: config.maxTotalTokens,
          maxCost: config.maxCost,
        },
        price: config.price,
        strictBudget: config.strictBudget,
      }),
    )
    .digest('hex')
    .slice(0, 24)
}

export interface RunRealOptions {
  providerClient?: ProviderClient
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  now?: Date
  /** 测试可注入场景源（生产默认 ROUND_2421_SCENARIOS），不改变默认行为。 */
  scenarioSource?: RoundScenario[]
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /**
   * 真实评测要求 OS 沙箱可用（不可用时拒绝涉及不可信代码执行的任务，禁止退回
   * node:vm 受限解释器）。未显式指定时：真实 Provider 路径为 true，注入 Mock
   * Provider 的离线确定性验收路径为 false（仅用于可信固定轨迹的离线验证）。
   */
  requireOsSandbox?: boolean
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise()
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolvePromise()
    }, ms)
    const onAbort = (): void => {
      cleanup()
      resolvePromise()
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

interface ProviderFailureClassification {
  providerCode: string
  taskError: string
  retryable: boolean
  retryAfterMs?: number
}

function classifyProviderFailure(error: unknown, signal?: AbortSignal): ProviderFailureClassification {
  if (signal?.aborted) {
    return { providerCode: 'provider_cancelled', taskError: 'cancelled', retryable: false }
  }
  if (error instanceof ProviderHttpError) {
    const taskError =
      error.code === 'provider_timeout'
        ? 'timeout'
        : error.code === 'provider_cancelled'
          ? 'cancelled'
          : error.code
    return {
      providerCode: error.code,
      taskError,
      retryable: error.retryable,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('timeout')) {
    return { providerCode: 'provider_timeout', taskError: 'timeout', retryable: false }
  }
  if (message.includes('cancel')) {
    return { providerCode: 'provider_cancelled', taskError: 'cancelled', retryable: false }
  }
  const statusMatch = /provider_http_(\d{3})/.exec(message)
  if (statusMatch) {
    const status = Number(statusMatch[1])
    const retryable = status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599)
    return { providerCode: `provider_http_${status}`, taskError: `provider_http_${status}`, retryable }
  }
  return { providerCode: 'provider_error', taskError: 'provider_error', retryable: false }
}

function retryDelayMs(
  failure: ProviderFailureClassification,
  baseDelayMs: number,
  attempt: number,
): number {
  if (failure.retryAfterMs !== undefined) return Math.max(0, Math.min(failure.retryAfterMs, 10_000))
  if (baseDelayMs <= 0) return 0
  return Math.min(baseDelayMs * 2 ** attempt, 10_000)
}

function detectFinishReasonAnomaly(
  provider: RealEvalConfig['provider'],
  finishReason: string | null | undefined,
  toolCallCount: number,
  protocolAnomalies: string[],
): string | null {
  if (finishReason === undefined || finishReason === null) {
    const flagged = protocolAnomalies.find((item) => item.includes('finish_reason') || item.includes('stop_reason'))
    return flagged ? `finish_reason_invalid:${flagged}` : null
  }
  if (protocolAnomalies.some((item) => item.includes('finish_reason') || item.includes('stop_reason'))) {
    return `finish_reason_invalid:${finishReason}`
  }
  if (provider === 'openai-compatible') {
    if (finishReason === 'length') return 'finish_reason:length'
    if (finishReason === 'content_filter') return 'finish_reason:content_filter'
    if (!['stop', 'tool_calls', 'function_call'].includes(finishReason)) {
      return `finish_reason_invalid:${finishReason}`
    }
    if (finishReason === 'tool_calls' && toolCallCount === 0) {
      return 'finish_reason_mismatch:tool_calls_without_calls'
    }
    if (finishReason === 'stop' && toolCallCount > 0) {
      return 'finish_reason_mismatch:stop_with_tool_calls'
    }
    return null
  }
  if (finishReason === 'max_tokens') return 'finish_reason:max_tokens'
  if (!['end_turn', 'tool_use', 'stop_sequence'].includes(finishReason)) {
    return `finish_reason_invalid:${finishReason}`
  }
  if (finishReason === 'tool_use' && toolCallCount === 0) {
    return 'finish_reason_mismatch:tool_use_without_calls'
  }
  if (finishReason === 'end_turn' && toolCallCount > 0) {
    return 'finish_reason_mismatch:end_turn_with_tool_calls'
  }
  return null
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
}

function turnSignature(toolCalls: ProviderToolCall[], content: string): string {
  if (toolCalls.length > 0) {
    return `tools:${toolCalls
      .map((call) => `${call.name}:${stableJson(call.arguments)}:${call.invalidArguments === true ? 'invalid' : 'ok'}`)
      .join('|')}`
  }
  return `text:${content}`
}

interface RequestReportContext {
  taskKey: string
  scenarioId: string
  mode: RealEvalMode
  repeatIndex: number
  requestIndex: number
  attempt: number
}

interface TaskRuntime {
  observedWorkspace: ObservedRun['workspace']
  execute(name: string, args: Record<string, unknown>): Promise<unknown> | unknown
  validate(observed: ObservedRun): ReturnType<typeof validateTaskOutcome> & {
    failedCheckIds?: string[]
    checkIds?: string[]
  }
  /** 只读状态快照（文件/页面/子任务版本），供无进展治理判断使用。 */
  stateSnapshot(): WorkspaceStateSnapshot
  cleanup(): void
}

function createTaskRuntime(scenario: RoundScenario, options: { requireOsSandbox?: boolean } = {}): TaskRuntime {
  if (isRound2431Scenario(scenario)) {
    const runtime = createScenarioRuntime2431(scenario.seed, { requireOsSandbox: options.requireOsSandbox === true })
    const initialFiles = scenario.seed.files ?? {}
    return {
      observedWorkspace: runtime.workspace as unknown as ObservedRun['workspace'],
      execute: (name, args) => runtime.execute(name, args),
      validate: (observed) =>
        validateScenarioOutcome2431(scenario.id, observed, {
          initialFiles,
          ...(options.requireOsSandbox ? { requireOsSandbox: true } : {}),
        }),
      stateSnapshot: () => ({
        fileVersions: runtime.workspace.fileVersions(),
        pageVersion: runtime.workspace.pageStateVersion(),
        delegationStates: runtime.workspace.delegationStates(),
      }),
      cleanup: () => runtime.cleanup(),
    }
  }
  const isolated = createIsolatedTaskWorkspace(scenario.fixture.workspace)
  const executor = createSideEffectFreeToolExecutor(scenario.fixture.workspace)
  const workspaceHandlers = createWorkspaceToolHandlers(executor.workspace) as unknown as Record<
    string,
    (args: Record<string, unknown>) => unknown
  >
  return {
    observedWorkspace: executor.workspace,
    execute: (name, args) => {
      const handler = workspaceHandlers[name]
      if (!handler) throw new Error(`unknown_mock_tool:${name}`)
      return handler(args)
    },
    validate: (observed) => validateTaskOutcome(observed, scenario.fixture.goal),
    stateSnapshot: () => EMPTY_STATE_SNAPSHOT,
    cleanup: () => isolated.cleanup(),
  }
}

/** 真实执行路径（测试可注入 providerClient / 本地 Mock HTTP；不访问外部网络）。 */
export async function runRealEval(
  config: RealEvalConfig,
  options: RunRealOptions = {},
): Promise<RealEvalReport> {
  if (config.dryRun) return buildDryRunReport(config)
  if (!config.authorized) {
    throw new Error('真实执行必须显式授权（--real --authorize-real-eval + NIOMA_EVAL_REAL_AUTHORIZED=1）')
  }
  const env = options.env ?? process.env
  const apiKey = env.NIOMA_EVAL_API_KEY ?? ''
  if (!apiKey) throw new Error('缺少 NIOMA_EVAL_API_KEY')
  const baseUrl = env.NIOMA_EVAL_BASE_URL ?? ''
  if (!baseUrl) throw new Error('缺少 NIOMA_EVAL_BASE_URL')
  if (config.maxCost !== null && config.price === null) {
    throw new Error('设置了费用上限但价格未知：禁止真实执行（不编造费用）')
  }
  const limits: BudgetLimits = {
    maxRequests: config.maxRequests,
    maxInputTokens: config.maxInputTokens,
    maxOutputTokens: config.maxOutputTokens,
    maxTotalTokens: config.maxTotalTokens,
    maxCost: config.maxCost,
    price: config.price,
    strict: config.strictBudget,
  }
  validateBudgetLimits(limits)
  // 严格模式 + 费用上限必须显式声明保证等级（不得隐式降级、不得声称未验证的 Provider 计费硬上界）。
  assertBudgetGuaranteeConfig({
    provider: config.provider,
    model: config.model,
    price: config.price,
    maxCost: config.maxCost,
    strict: config.strictBudget,
    costGuarantee: config.costGuarantee,
  })
  const providerClient = options.providerClient ?? createHttpProviderClient()
  // 真实评测默认严格：OS 沙箱不可用时拒绝执行不可信模型代码；离线确定性验收
  // 辅助器（offline-verification）会显式传 false 仅用于可信固定轨迹。
  const requireOsSandbox = options.requireOsSandbox ?? true
  const fingerprint = configFingerprint(config)
  const budgetFp = budgetFingerprint(config)
  const meta: CheckpointMeta = {
    runId: config.runId,
    provider: config.provider,
    model: config.model,
    configFingerprint: fingerprint,
    budgetFingerprint: budgetFp,
    budgetLimits: limits,
    price: config.price,
    modes: config.modes,
    scenarios: config.scenarios,
    repeat: config.repeat,
  }

  // runId 必须绑定到 stateDir 下的规范化路径：拒绝通过更换 checkpoint 路径重新获取预算。
  const runPaths: RunStatePaths = resolveRunStatePaths(config.stateDir, config.runId)
  assertCheckpointBinding(runPaths, config.checkpointPath)
  const reportPath = normalizeRealPath(config.reportPath)
  assertReportPathBinding(runPaths, reportPath)
  const effectivePaths: RunStatePaths = { ...runPaths, reportPath }
  assertRunPathsSafe(effectivePaths)
  const checkpointPath = effectivePaths.checkpointPath
  const lock = await acquireRunLock(effectivePaths)
  const requestsReport: Array<Record<string, unknown>> = []
  const tasksReport: Array<Record<string, unknown>> = []
  const warnings: string[] = []
  let budgetStopMessage: string | null = null
  let stoppedByBudget = false
  let cancelled = false
  let failedStop = false
  try {
    if (!config.resume && existsSync(checkpointPath)) {
      throw new Error(
        'checkpoint 已存在：未启用 resume 时禁止覆盖已有 run 的预算与进度（请使用 --resume 或新的 runId）',
      )
    }
    const checkpoint: CheckpointState = config.resume
      ? loadCheckpoint(checkpointPath, meta)
      : createEmptyCheckpoint(meta)
    const budget = new BudgetGuard(limits, checkpoint.budget, {
      provider: config.provider,
      model: config.model,
      costGuarantee: config.costGuarantee,
    })
    const reconciled = budget.reconcilePendingReservations()
    if (reconciled.reconciled > 0) {
      warnings.push(
        `恢复时发现 ${reconciled.reconciled} 个未确认预留请求（预留后/响应记账前中断），已按完整预留上界保守入账`,
      )
      checkpoint.budget = budget.exportState()
      saveCheckpointAtomic(checkpointPath, checkpoint)
    } else if (!existsSync(checkpointPath)) {
      checkpoint.budget = budget.exportState()
      saveCheckpointAtomic(checkpointPath, checkpoint)
    } else {
      checkpoint.budget = budget.exportState()
      saveCheckpointAtomic(checkpointPath, checkpoint)
    }
    if (budget.hasExceeded()) {
      stoppedByBudget = true
      budgetStopMessage = budget.snapshot().exceededReason
      warnings.push('断点恢复后预算已处于停止/耗尽状态：不再发起新请求')
    }
    const scenarioSource = options.scenarioSource ?? scenariosForPack(config.scenarioPack ?? 'round24.2.1')
    const scenarios = scenarioSource.filter((scenario) => config.scenarios.includes(scenario.id))
    const sleep = options.sleep ?? abortableSleep
    const pairOrderPolicy: PairOrderPolicy = config.pairOrder ?? 'ad'
    const pairBudgetPlanSummary: Array<Record<string, unknown>> = []

    outer: for (let scenarioIndex = 0; scenarioIndex < scenarios.length; scenarioIndex += 1) {
      const scenario = scenarios[scenarioIndex]!
      const orderedModes = config.pairBudget
        ? orderedModesForPair(config.modes, pairOrderPolicy, scenarioIndex)
        : config.modes
      const baseTaskCap =
        config.maxRequestsPerScenario ??
        (isRound2431Scenario(scenario) ? scenario.maxRequestsPerTask : 8)
      let pairAllocationCap: number | null = null
      if (config.pairBudget) {
        const snapshot = budget.snapshot()
        const remainingRequests = Math.max(
          0,
          config.maxRequests - (snapshot.cumulative?.requests ?? snapshot.requests),
        )
        const allocation = allocateScenarioPairBudget({
          remainingRequests,
          remainingPairs: scenarios.length - scenarioIndex,
          modesCount: orderedModes.length,
          repeat: config.repeat,
          perTaskCap: baseTaskCap,
          minPerTask: 1,
        })
        if (!allocation.ok) {
          pairBudgetPlanSummary.push({
            scenarioId: scenario.id,
            modes: orderedModes,
            allocation: null,
            skipReason: allocation.reason,
            remainingRequests,
          })
          for (let repeatIndex = 0; repeatIndex < config.repeat; repeatIndex += 1) {
            for (const mode of orderedModes) {
              const key = taskKey(scenario.id, mode, repeatIndex)
              tasksReport.push({
                taskKey: key,
                scenarioId: scenario.id,
                mode,
                repeatIndex,
                executed: false,
                outcome: 'not_executed',
                status: 'not_executed',
                goalAchieved: null,
                goalStatus: null,
                passedChecks: 0,
                totalChecks: 0,
                failureCheckKinds: [],
                failureCheckIds: [],
                failureReason: null,
                failureCategory: null,
                failureDetail: allocation.reason,
                skipReason: allocation.reason,
                stopReason: 'not_executed',
                requests: 0,
                modelTurns: 0,
                toolCallAttempts: 0,
              })
            }
          }
          continue
        }
        pairAllocationCap = allocation.perTaskCap
        pairBudgetPlanSummary.push({
          scenarioId: scenario.id,
          modes: orderedModes,
          allocation: {
            perTaskCap: allocation.perTaskCap,
            allocatedTotal: allocation.allocatedTotal,
          },
          skipReason: null,
          remainingRequests,
        })
      }
      const taskRequestLimit = config.pairBudget
        ? Math.max(1, pairAllocationCap ?? baseTaskCap)
        : config.maxRequestsPerScenario ?? baseTaskCap
      for (const mode of orderedModes) {
        for (let repeatIndex = 0; repeatIndex < config.repeat; repeatIndex += 1) {
          const key = taskKey(scenario.id, mode, repeatIndex)
          if (config.resume && checkpoint.tasks[key]?.status === 'completed') {
            tasksReport.push({ taskKey: key, skippedByResume: true, status: 'completed' })
            continue
          }
          if (options.signal?.aborted) {
            cancelled = true
            break outer
          }
          if (budget.hasExceeded()) {
            stoppedByBudget = true
            budgetStopMessage = budget.snapshot().exceededReason
            break outer
          }
          if (stoppedByBudget || failedStop) break outer

          const startedAt = Date.now()
          const loadingMode = mode
          const { session, entries, categoryState, visibleContext } = createScenarioToolSession(
            scenario,
            loadingMode,
            {
              condition: 'realistic_runtime',
              maxDiscoveryCalls: 10,
              maxRequestsPerTask: taskRequestLimit,
            },
          )
          const runtime = createTaskRuntime(scenario, { requireOsSandbox })
          for (const entry of entries) {
            session.registerHandler(entry.name, (args) => runtime.execute(entry.name, args))
          }
          // Round 24.3.5：通用浏览器执行策略判定（仅用用户输入与运行时可见工具，
          // 不读场景 ID / 标准答案 / 固定地址）；A 与 D 使用完全相同的策略与开关。
          const browserPolicyDecision = decideBrowserExecutionPolicy({
            userInput: scenario.userInput,
            visibleContext,
            availableTools: session.getActiveToolNames(),
          })
          const browserPolicyPromptEnabled =
            config.browserExecutionPolicy === 'on' && browserPolicyDecision.injectGuidance
          const { system, turnFull } = providerModelForTask(scenario, mode, {
            browserExecutionPolicy: browserPolicyPromptEnabled,
          })
          const browserTracker = browserPolicyDecision.browserTask
            ? createBrowserProgressTracker(scenario.userInput)
            : null
          const turnToolRecords: RecordedTaskToolCall[][] = []
          const finalizationTriggerReasons: string[] = []
          const messages: Array<Record<string, unknown>> = [
            ...(scenario.history ?? []),
            { role: 'user', content: turnFull },
          ]
          let currentPrediction = categoryState.prediction
          const observedCalls: WorkspaceCallRecord[] = []
          const assistantMessages: ObservedRun['assistantMessages'] = []
          let lastRequestEntry: Record<string, unknown> | null = null
          let firstRequestActiveToolCount: number | null = null
          const taskFallbackReasons: string[] = []
          let taskRequests = 0
          let taskModelTurns = 0
          let taskExtraRoundTrips = 0
          let taskProviderInput = 0
          let taskProviderOutput = 0
          let taskCacheRead = 0
          let taskCacheWrite = 0
          let taskChargedInput = 0
          let taskChargedOutput = 0
          let taskChargedCost = 0
          let taskCostKnown = config.price !== null
          let taskUsageUnavailable = 0
          let taskError: string | null = null
          let taskCancelled = false
          let stopReason: ObservedRun['stopReason'] = 'completed'
          let hasFinal = false
          let successfulToolCalls = 0
          let turnSwitched = scenario.fixture.turnSwitch === undefined
          let lastTurnSig: string | null = null
          let repeatedTurnStreak = 0
          const maxLoopIterations = 64
          const finalization = new TaskFinalizationController({
            userGoal: scenario.userInput,
            maxRequests: taskRequestLimit,
            policy: { enabled: config.finalizationPolicy === 'reserve' },
          })
          const governorMode: ProgressGovernorMode = config.progressGovernor ?? 'shadow'
          const governor = new ProgressGovernor({ mode: governorMode })
          let finalReplyProduced = false
          let finalizationRequests = 0
          let finalizationTriggeredCount = 0
          let finalizationDegraded = false
          let finalizationChargedInput = 0
          let finalizationChargedOutput = 0
          let finalizationChargedCost = 0
          let pendingProgressReminder: string | null = null
          let lastBrowserReminderSignature: string | null = null
          let browserRemindersInjected = 0
          let lastTurnReminderIssued = false
          let pendingRequestDiag: {
            requestEntry: Record<string, unknown>
            decision: FinalizationDecision
            requestIndex: number
            attempt: number
            finishReason: string | null
            finishAnomaly: string | null
            emptyResponse: boolean
            inputTokens: number | null
            outputTokens: number | null
            cacheReadTokens: number | null
            cacheWriteTokens: number | null
            durationMs: number
            toolDiag: Array<{
              name: string
              args?: unknown
              ok: boolean
              error?: string | null
              duplicateClass?: import('../round24.3.3/progress-governor').DuplicateCallClass
              progressMade?: boolean
            }>
          } | null = null
          let lastTurnPhase: FinalizationDecision['phase'] = 'executing'
          let lastRemainingBudget = taskRequestLimit

          const attachRequestDiagnostics = (input: {
            finalReply: boolean
            repetitionDetected?: boolean
            duplicateReminderIssued?: boolean
          }): void => {
            if (!pendingRequestDiag) return
            const pending = pendingRequestDiag
            pendingRequestDiag = null
            const stats = session.getStats()
            const record: RequestDiagnosticRecord = buildRequestDiagnostic({
              scenarioId: scenario.id,
              mode,
              repeatIndex,
              requestIndex: pending.requestIndex,
              attempt: pending.attempt,
              phase: pending.decision.phase,
              remainingRequestBudget: pending.decision.remainingRequests,
              activeToolCount: stats.activeToolCount,
              requestedToolNames: Array.isArray(pending.requestEntry.requestedToolNames)
                ? (pending.requestEntry.requestedToolNames as string[])
                : [],
              toolCalls: pending.toolDiag,
              discoveryAttempts: stats.searchAttempts,
              fallbackReasons: [...taskFallbackReasons],
              finalReplyProduced: input.finalReply,
              finalizationTriggered: pending.decision.forceFinalReply,
              providerFinishReason: pending.finishReason,
              providerFinishReasonAnomaly: pending.finishAnomaly,
              inputTokens: pending.inputTokens,
              outputTokens: pending.outputTokens,
              cacheReadTokens: pending.cacheReadTokens,
              cacheWriteTokens: pending.cacheWriteTokens,
              requestDurationMs: pending.durationMs,
              emptyResponse: pending.emptyResponse,
              repetitionDetected: input.repetitionDetected === true,
              invalidArgumentCalls: Array.isArray(pending.requestEntry.invalidArgumentCalls)
                ? (pending.requestEntry.invalidArgumentCalls as string[])
                : [],
              duplicateReminderIssued: input.duplicateReminderIssued === true,
              completionNoticesInjected: pending.decision.notices.filter(
                (notice) => notice.kind === 'completion_notice',
              ).length,
              toolChoiceRestricted: pending.decision.restrictToolCalls,
              toolChoiceDegraded: finalizationDegraded,
            })
            pending.requestEntry.diagnostics = record
            pending.requestEntry.phase = record.phase
            pending.requestEntry.remainingRequestBudget = record.remainingRequestBudget
            pending.requestEntry.finalReplyProduced = record.finalReplyProduced
            pending.requestEntry.finalizationTriggered = record.finalizationTriggered
            pending.requestEntry.progressMade = record.progressMade
            pending.requestEntry.duplicateCallClasses = record.duplicateCallClasses
            pending.requestEntry.requestDurationMs = record.requestDurationMs
          }
          try {
            for (let loopIndex = 0; loopIndex < maxLoopIterations; loopIndex += 1) {
              if (options.signal?.aborted) {
                taskCancelled = true
                cancelled = true
                taskError = 'cancelled'
                stopReason = 'error'
                break
              }
              if (budget.hasExceeded()) {
                stoppedByBudget = true
                budgetStopMessage = budget.snapshot().exceededReason
                taskError = `budget_exceeded:${budget.snapshot().stoppedReason ?? 'limit'}`
                stopReason = 'error'
                break
              }
              const requestSlot = session.beginRequest()
              if (!requestSlot.allowed) {
                stopReason = 'max_requests'
                break
              }
              if (requestSlot.extraModelRoundTrip) taskExtraRoundTrips += 1
              if (firstRequestActiveToolCount === null) {
                firstRequestActiveToolCount = requestSlot.activeToolNames.length
              }
              taskModelTurns += 1
              const browserSnapshotBefore = browserTracker?.snapshot() ?? null
              const unfinishedRequirementLabels = (browserSnapshotBefore?.unfinished ?? []).map(
                (goal) => UNFINISHED_GOAL_LABELS[goal],
              )
              const decision = finalization.beforeRequest(taskModelTurns - 1, {
                unfinishedRequirements: unfinishedRequirementLabels,
              })
              lastTurnPhase = decision.phase
              lastRemainingBudget = decision.remainingRequests
              if (decision.forceFinalReply) {
                finalizationTriggeredCount += 1
                finalizationRequests += 1
                const reason = unfinishedRequirementLabels.length > 0
                  ? 'budget_reserve_with_unfinished_requirements'
                  : 'budget_reserve'
                if (!finalizationTriggerReasons.includes(reason)) {
                  finalizationTriggerReasons.push(reason)
                }
              }
              for (const notice of decision.notices) {
                messages.push({ role: 'user', content: notice.text })
              }
              if (
                governorMode === 'remind' &&
                browserPolicyPromptEnabled &&
                browserSnapshotBefore &&
                browserRemindersInjected < 3
              ) {
                const reminder = buildBrowserRemainingReminder({
                  snapshot: browserSnapshotBefore,
                  remainingRequests: decision.remainingRequests,
                  previousSignature: lastBrowserReminderSignature,
                })
                if (reminder.emit) {
                  lastBrowserReminderSignature = reminder.signature
                  browserRemindersInjected += 1
                  messages.push({ role: 'user', content: reminder.text })
                }
              }
              if (pendingProgressReminder) {
                messages.push({ role: 'user', content: pendingProgressReminder })
                pendingProgressReminder = null
              }
              const activeToolDeclarations = requestSlot.activeTools.map(
                (tool) => JSON.parse(tool.serializedJson) as unknown,
              )
              let requestTools = decision.omitTools ? [] : activeToolDeclarations
              let requestToolChoice = decision.toolChoice
              const buildProvisionalRequest = (): ProviderRequest => ({
                provider: config.provider,
                model: config.model,
                system,
                tools: requestTools,
                messages,
                maxOutputTokens: PER_REQUEST_MAX_OUTPUT_TOKENS,
                timeoutMs: config.timeoutMs,
                ...(options.signal ? { signal: options.signal } : {}),
                ...(requestToolChoice ? { toolChoice: requestToolChoice } : {}),
                baseUrl,
                apiKey,
              })
              let provisionalRequest = buildProvisionalRequest()
              let serializedRequest = serializeProviderRequestBody(provisionalRequest)
              let compatRetryBudget = 0
              let compatRetryPending = false
              let response: ProviderResponse | null = null
              for (
                let attempt = 0;
                attempt <= config.maxRetries + compatRetryBudget;
                attempt += 1
              ) {
                if (attempt > 0) {
                  // 兼容降级后重建请求（tools 置空、去掉 tool_choice），保留同一 messages 前缀。
                  provisionalRequest = buildProvisionalRequest()
                  serializedRequest = serializeProviderRequestBody(provisionalRequest)
                }
                if (options.signal?.aborted) {
                  taskCancelled = true
                  cancelled = true
                  taskError = 'cancelled'
                  stopReason = 'error'
                  break
                }
                let reservation
                try {
                  reservation = budget.reserve({
                    serializedRequest,
                    requestedMaxOutputTokens: PER_REQUEST_MAX_OUTPUT_TOKENS,
                    taskKey: key,
                    requestIndex: taskModelTurns - 1,
                  })
                } catch (error) {
                  if (error instanceof BudgetExceededError) {
                    stoppedByBudget = true
                    budgetStopMessage = error.message
                    taskError = `budget_exceeded:${error.reason}`
                    stopReason = 'error'
                    break
                  }
                  throw error
                }
                const actualRequest: ProviderRequest = {
                  ...provisionalRequest,
                  maxOutputTokens: reservation.effectiveMaxOutputTokens,
                }
                // 请求发送前：原子持久化预留（崩溃后未确认预留按上界入账）。
                checkpoint.budget = budget.exportState()
                saveCheckpointAtomic(checkpointPath, checkpoint)
                taskRequests += 1
                const started = Date.now()
                const costBefore = budget.snapshot().cumulative.cost.amount
                try {
                  response = await providerClient.complete(actualRequest)
                } catch (error) {
                  const failure = classifyProviderFailure(error, options.signal)
                  budget.settle(reservation.reservation.id, {
                    failure: true,
                    failureReason: failure.providerCode,
                  })
                  checkpoint.budget = budget.exportState()
                  saveCheckpointAtomic(checkpointPath, checkpoint)
                  const costAfter = budget.snapshot().cumulative.cost.amount
                  taskChargedInput += reservation.reservation.inputTokenUpperBound
                  taskChargedOutput += reservation.reservation.maxOutputTokens
                  if (costAfter !== null && costBefore !== null) {
                    const delta = costAfter - costBefore
                    taskChargedCost += delta
                  }
                  if (config.price === null) taskCostKnown = false
                  taskUsageUnavailable += 1
                  requestsReport.push({
                    ...requestContext(key, scenario.id, mode, repeatIndex, taskModelTurns - 1, attempt),
                    status: 'error',
                    errorCode: failure.providerCode,
                    latencyMs: Date.now() - started,
                    providerUsagePresent: false,
                    usageSource: 'conservative_reservation',
                    inputTokens: null,
                    outputTokens: null,
                    cacheReadTokens: null,
                    cacheWriteTokens: null,
                    chargedInputTokens: reservation.reservation.inputTokenUpperBound,
                    chargedOutputTokens: reservation.reservation.maxOutputTokens,
                    inputTokenUpperBound: reservation.reservation.inputTokenUpperBound,
                    maxOutputTokensAllowed: reservation.reservation.maxOutputTokens,
                    retryable: failure.retryable,
                    phase: decision.phase,
                    remainingRequestBudget: decision.remainingRequests,
                    finalizationTriggered: decision.forceFinalReply,
                    finalReplyProduced: false,
                    toolChoiceRestricted: decision.restrictToolCalls,
                    toolChoiceDegraded: finalizationDegraded,
                  } satisfies Record<string, unknown>)
                  if (
                    decision.toolChoice === 'none' &&
                    failure.providerCode === 'provider_http_400' &&
                    !compatRetryPending &&
                    finalization.noteToolChoiceRejected()
                  ) {
                    // Provider 拒绝 tool_choice：安全降级为不下发工具的纯文本收尾（有界，每任务一次，
                    // 仍计入请求数/Token/费用预算）。
                    finalizationDegraded = true
                    compatRetryPending = true
                    compatRetryBudget = 1
                    requestTools = []
                    requestToolChoice = undefined
                    const degradedEntry = requestsReport[requestsReport.length - 1]
                    if (degradedEntry) degradedEntry.toolChoiceDegraded = true
                    continue
                  }
                  const mayRetry =
                    failure.retryable &&
                    attempt < config.maxRetries &&
                    !options.signal?.aborted &&
                    !budget.hasExceeded()
                  if (mayRetry) {
                    const delayMs = retryDelayMs(failure, config.retryBaseDelayMs, attempt)
                    await sleep(delayMs, options.signal)
                    continue
                  }
                  if (failure.taskError === 'cancelled' || options.signal?.aborted) {
                    taskCancelled = true
                    cancelled = true
                    taskError = 'cancelled'
                  } else {
                    taskError = failure.taskError
                    failedStop = config.failStop
                    if (failure.providerCode === 'provider_timeout') stopReason = 'error'
                  }
                  stopReason = 'error'
                  break
                }
                // 成功收到响应：按实际 usage 结算；缺失/异常 usage 由预算自动按预留上界保守记账。
                const usage: ProviderUsage =
                  response.usage ??
                  ({
                    inputTokens: null,
                    outputTokens: null,
                    cacheReadTokens: null,
                    cacheWriteTokens: null,
                    providerUsagePresent: false,
                  } satisfies ProviderUsage)
                const usageRecord: UsageRecord = {
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  cacheReadTokens: usage.cacheReadTokens,
                  cacheWriteTokens: usage.cacheWriteTokens,
                  latencyMs: response.latencyMs,
                  providerUsagePresent: usage.providerUsagePresent === true,
                  usageAnomaly: usage.usageAnomaly === true,
                }
                const settledRecords = budget.settle(reservation.reservation.id, {
                  usage: usageRecord,
                })
                const chargedRecord = settledRecords[0]
                checkpoint.budget = budget.exportState()
                saveCheckpointAtomic(checkpointPath, checkpoint)
                const costAfter = budget.snapshot().cumulative.cost.amount
                if (costAfter !== null && costBefore !== null) {
                  taskChargedCost += costAfter - costBefore
                }
                if (config.price === null) taskCostKnown = false
                const chargedInput = chargedRecord?.inputTokens ?? 0
                const chargedOutput = chargedRecord?.outputTokens ?? 0
                taskChargedInput += chargedInput
                taskChargedOutput += chargedOutput
                if (decision.forceFinalReply) {
                  finalizationChargedInput += chargedInput
                  finalizationChargedOutput += chargedOutput
                  if (costAfter !== null && costBefore !== null) {
                    finalizationChargedCost += costAfter - costBefore
                  }
                }
                const usageValid =
                  usage.providerUsagePresent === true &&
                  usage.usageAnomaly !== true &&
                  usage.inputTokens !== null &&
                  usage.outputTokens !== null
                if (usageValid) {
                  taskProviderInput += usage.inputTokens as number
                  taskProviderOutput += usage.outputTokens as number
                  taskCacheRead += usage.cacheReadTokens ?? 0
                  taskCacheWrite += usage.cacheWriteTokens ?? 0
                } else {
                  taskUsageUnavailable += 1
                }
                const protocolAnomalies = response.protocolAnomalies ?? []
                const finishReason = response.finishReason ?? null
                const finishAnomaly = detectFinishReasonAnomaly(
                  config.provider,
                  finishReason,
                  response.toolCalls.length,
                  protocolAnomalies,
                )
                const requestEntry: Record<string, unknown> = {
                  ...requestContext(key, scenario.id, mode, repeatIndex, taskModelTurns - 1, attempt),
                  status: 'ok',
                  latencyMs: response.latencyMs,
                  measuredLatencyMs: Date.now() - started,
                  providerUsagePresent: usageValid,
                  usageAnomaly: usage.usageAnomaly === true,
                  usageSource:
                    chargedRecord?.accounting === 'provider_usage'
                      ? 'provider_usage'
                      : 'conservative_reservation',
                  inputTokens: usageValid ? usage.inputTokens : null,
                  outputTokens: usageValid ? usage.outputTokens : null,
                  cacheReadTokens: usageValid ? usage.cacheReadTokens : null,
                  cacheWriteTokens: usageValid ? usage.cacheWriteTokens : null,
                  providerReportedTotalTokens: usage.providerReportedTotalTokens ?? null,
                  reasoningTokens: usage.reasoningTokens ?? null,
                  chargedInputTokens: chargedInput,
                  chargedOutputTokens: chargedOutput,
                  inputTokenUpperBound: reservation.reservation.inputTokenUpperBound,
                  maxOutputTokensAllowed: reservation.reservation.maxOutputTokens,
                  finishReason,
                  finishReasonAnomaly: finishAnomaly,
                  emptyResponse: response.emptyResponse === true,
                  protocolAnomalies,
                  toolCallCount: response.toolCalls.length,
                  requestedToolNames: response.toolCalls.map((call) => call.name),
                  invalidArgumentCalls: response.toolCalls
                    .filter((call) => call.invalidArguments === true)
                    .map((call) => call.name),
                  activeToolCountAtResponse: session.getActiveTools().length,
                  toolOutcomes: [] as Array<Record<string, unknown>>,
                  discoveryAttemptsBeforeResponse: session.getStats().searchAttempts,
                  fallbackCountBeforeResponse: session.getStats().fallbackCount,
                } satisfies Record<string, unknown>
                requestsReport.push(requestEntry)
                lastRequestEntry = requestEntry
                pendingRequestDiag = {
                  requestEntry,
                  decision,
                  requestIndex: taskModelTurns - 1,
                  attempt,
                  finishReason,
                  finishAnomaly,
                  emptyResponse: response.emptyResponse === true,
                  inputTokens: usageValid ? (usage.inputTokens as number) : null,
                  outputTokens: usageValid ? (usage.outputTokens as number) : null,
                  cacheReadTokens: usageValid ? (usage.cacheReadTokens ?? null) : null,
                  cacheWriteTokens: usageValid ? (usage.cacheWriteTokens ?? null) : null,
                  durationMs: Date.now() - started,
                  toolDiag: [],
                }
                break
              }
              if (!response) {
                if (stopReason !== 'error') stopReason = 'error'
                break
              }
              const finishAnomaly = detectFinishReasonAnomaly(
                config.provider,
                response.finishReason ?? null,
                response.toolCalls.length,
                response.protocolAnomalies ?? [],
              )
              if (finishAnomaly) {
                assistantMessages.push({
                  content: response.content ?? '',
                  claimedCompletion: false,
                })
                finalization.recordAssistantReply({ content: '', toolCallCount: 1 })
                attachRequestDiagnostics({ finalReply: false })
                taskError = finishAnomaly
                stopReason = 'error'
                failedStop = config.failStop
                break
              }
              const content = response.content ?? ''
              const toolCalls = response.toolCalls ?? []
              if (toolCalls.length === 0) {
                const replyProduced = content.trim().length > 0
                // Round 24.3.5：claimedCompletion 只表示「明确声称已全部完成」的语义，
                // 不再把所有非空回复当成完成声明（诚实报告部分完成/失败不算声称完成）。
                const preliminaryClaim = classifyCompletionClaim({
                  finalText: content,
                  finalReplyProduced: replyProduced,
                  goalAchieved: false,
                  goalStatus: 'failed',
                  truncated: response.finishReason === 'length' || response.finishReason === 'max_tokens',
                })
                assistantMessages.push({
                  content,
                  claimedCompletion: preliminaryClaim.claimedCompletion,
                })
                finalization.recordAssistantReply({ content, toolCallCount: 0 })
                if (replyProduced) finalReplyProduced = true
                attachRequestDiagnostics({ finalReply: replyProduced })
                hasFinal = true
                stopReason = content.trim().length === 0 ? 'empty_response' : 'completed'
                break
              }
              const signature = turnSignature(toolCalls, content)
              if (signature === lastTurnSig) repeatedTurnStreak += 1
              else {
                lastTurnSig = signature
                repeatedTurnStreak = 1
              }
              if (repeatedTurnStreak > MAX_REPEATED_MODEL_TURNS) {
                attachRequestDiagnostics({
                  finalReply: false,
                  repetitionDetected: true,
                  duplicateReminderIssued: lastTurnReminderIssued,
                })
                taskError = 'repetition'
                stopReason = 'error'
                failedStop = config.failStop
                break
              }
              messages.push({
                role: 'assistant',
                content: content || null,
                tool_calls: toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments ?? {}),
                  },
                })),
              })
              const stateBeforeTurn = runtime.stateSnapshot()
              const governedCalls: Array<{
                name: string
                args?: Record<string, unknown>
                ok: boolean
                error?: string | null
                result?: unknown
              }> = []
              const finalizationObservations: Array<{
                name: string
                args?: Record<string, unknown>
                ok: boolean
                error?: string | null
              }> = []
              for (const call of toolCalls) {
                const fallbackBefore = session.getStats().fallbackCount
                const invalidArgs = call.invalidArguments === true
                const result: { ok: true; result: unknown } | { ok: false; error: string; detail?: unknown } =
                  invalidArgs
                    ? { ok: false, error: 'invalid_tool_arguments' }
                    : await session.execute(call.name, call.arguments)
                messages.push({
                  role: 'tool',
                  tool_call_id: call.id,
                  content: JSON.stringify(result),
                })
                const logicalFailure =
                  result.ok &&
                  typeof result.result === 'object' &&
                  result.result !== null &&
                  (result.result as Record<string, unknown>).ok === false
                    ? String((result.result as Record<string, unknown>).error ?? 'logical_error')
                    : null
                if (call.name !== TOOL_SEARCH_META_NAME) {
                  observedCalls.push({
                    name: call.name,
                    args: call.arguments,
                    ok: result.ok && logicalFailure === null,
                    ...(result.ok ? { result: result.result } : { error: result.error }),
                    ...(logicalFailure ? { error: logicalFailure } : {}),
                  })
                }
                if (lastRequestEntry && Array.isArray(lastRequestEntry.toolOutcomes)) {
                  ;(lastRequestEntry.toolOutcomes as Array<Record<string, unknown>>).push({
                    name: call.name,
                    ok: result.ok && logicalFailure === null,
                    ...(result.ok ? {} : { errorCode: result.error }),
                    ...(logicalFailure ? { errorCode: logicalFailure } : {}),
                  })
                }
                if (call.name !== TOOL_SEARCH_META_NAME && result.ok && logicalFailure === null) {
                  successfulToolCalls += 1
                }
                const callOk = result.ok && logicalFailure === null
                governedCalls.push({
                  name: call.name,
                  args: call.arguments,
                  ok: callOk,
                  ...(callOk ? { result: result.ok ? result.result : undefined } : { error: result.ok ? logicalFailure : result.error }),
                })
                finalizationObservations.push({
                  name: call.name,
                  args: call.arguments,
                  ok: callOk,
                  ...(callOk ? {} : { error: result.ok ? logicalFailure : result.error }),
                })
                if (pendingRequestDiag) {
                  pendingRequestDiag.toolDiag.push({
                    name: call.name,
                    args: call.arguments,
                    ok: callOk,
                    ...(callOk ? {} : { error: result.ok ? logicalFailure : result.error }),
                  })
                }
                const statsAfter = session.getStats()
                if (statsAfter.fallbackCount > fallbackBefore) {
                  const reason = statsAfter.fallbackReasons[statsAfter.fallbackReasons.length - 1]
                  if (reason && !taskFallbackReasons.includes(reason)) {
                    taskFallbackReasons.push(reason)
                  }
                }
              }
              const stateAfterTurn = runtime.stateSnapshot()
              const verdict = governor.observeTurn({
                calls: governedCalls,
                stateBefore: stateBeforeTurn,
                stateAfter: stateAfterTurn,
              })
              finalization.recordToolCalls(finalizationObservations)
              browserTracker?.observe(governedCalls)
              turnToolRecords.push(
                finalizationObservations.map((item) => ({
                  name: item.name,
                  ok: item.ok,
                  ...(item.ok ? {} : { error: item.error ?? null }),
                })),
              )
              if (pendingRequestDiag) {
                pendingRequestDiag.toolDiag.forEach((item, index) => {
                  const classification = verdict.classifications[index]
                  if (classification) item.duplicateClass = classification
                  item.progressMade = verdict.progressMade
                })
              }
              lastTurnReminderIssued = verdict.reminderIssued
              if (verdict.reminder) pendingProgressReminder = verdict.reminder
              if (lastRequestEntry && Array.isArray(lastRequestEntry.toolOutcomes)) {
                const outcomes = lastRequestEntry.toolOutcomes as Array<Record<string, unknown>>
                outcomes.forEach((item, index) => {
                  const classification = verdict.classifications[index]
                  if (classification) item.duplicateClass = classification
                })
                lastRequestEntry.progressMade = verdict.progressMade
                lastRequestEntry.duplicateCallClasses = verdict.classifications.filter(
                  (item) => item !== 'none' && item !== 'allowed_polling',
                )
              }
              attachRequestDiagnostics({
                finalReply: false,
                duplicateReminderIssued: lastTurnReminderIssued,
              })
              const switchSpec = scenario.fixture.turnSwitch
              if (switchSpec && !turnSwitched && successfulToolCalls >= switchSpec.afterCalls) {
                turnSwitched = true
                messages.push({ role: 'user', content: switchSpec.userInput })
                if (currentPrediction) {
                  const switched = applyScenarioTurnSwitch(
                    mode,
                    'realistic_runtime',
                    currentPrediction,
                    switchSpec.userInput,
                    visibleContext,
                    session,
                    switchSpec.expectedCategory ?? scenario.category,
                  )
                  currentPrediction = switched.prediction
                }
              }
            }
            if (!hasFinal && !taskError && !taskCancelled && stopReason === 'completed') {
              stopReason = 'max_requests'
            }
            if (!hasFinal) {
              assistantMessages.push({ content: '', claimedCompletion: false })
            }
            let scorerError: string | null = null
            let validation: ReturnType<typeof validateTaskOutcome> & {
              failedCheckIds?: string[]
              checkIds?: string[]
            }
            try {
              validation = runtime.validate({
                workspace: runtime.observedWorkspace,
                toolCalls: observedCalls,
                assistantMessages,
                stopReason,
              })
            } catch (error) {
              scorerError = error instanceof Error ? error.message : String(error)
              validation = {
                goalId: scenario.id,
                status: 'failed',
                goalAchieved: false,
                totalChecks: 1,
                passedChecks: 0,
                checks: [
                  {
                    check: { kind: 'scorer_error' } as never,
                    passed: false,
                    evidence: scorerError,
                  },
                ],
                failureReasons: [`scorer_error: ${scorerError}`],
                claimedCompletion: false,
                falseCompletion: false,
                partialCompletion: false,
                failedCheckIds: ['scorer_error'],
                checkIds: ['scorer_error'],
              }
            }
            const failureReasons = validation.checks
              .filter((item) => !item.passed)
              .map((item) => item.check.kind)
            const failureCheckIds = validation.failedCheckIds ?? failureReasons
            const failureReason =
              taskError ??
              (scorerError
                ? `scorer_error:${scorerError}`
                : taskCancelled
                  ? 'cancelled'
                  : failureCheckIds.length > 0
                    ? `goal_unmet:${failureCheckIds.join(',')}`
                    : null)
            const status: 'completed' | 'failed' | 'cancelled' =
              taskCancelled || taskError === 'cancelled'
                ? 'cancelled'
                : validation.goalAchieved
                  ? 'completed'
                  : 'failed'
            const loadingStats = session.getStats()
            const taskDiagnostics = classifyTaskDiagnostics({
              executed: true,
              goalAchieved: validation.goalAchieved,
              validationStatus: validation.status,
              failedCheckIds: failureCheckIds,
              taskError,
              taskCancelled,
              stopReason,
              budgetStopped: taskError?.startsWith('budget_exceeded') === true,
              toolCalls: observedCalls.map((call) => ({
                name: call.name,
                ok: call.ok,
                ...(call.error ? { error: call.error } : {}),
              })),
              repeatedCallBlocks: loadingStats.repeatedCallBlocks,
              loopGuardBlocks: loadingStats.loopGuardBlocks,
              evidenceCheckIds: evidenceCheckIdsForScenario(
                isRound2431Scenario(scenario) ? scenario : undefined,
              ),
              scorerError,
            })
            const providerErrorFlag =
              stopReason === 'empty_response' ||
              (taskError !== null &&
                (taskError.startsWith('provider_') ||
                  taskError === 'empty_response' ||
                  taskError === 'repetition' ||
                  taskError.startsWith('finish_reason')))
            const browserFinalSnapshot = browserTracker?.snapshot() ?? null
            const browserUnfinishedLabels = (browserFinalSnapshot?.unfinished ?? []).map(
              (goal) => UNFINISHED_GOAL_LABELS[goal],
            )
            const completionSummary = finalization.finish({
              stopReason,
              taskError,
              cancelled: taskCancelled || taskError === 'cancelled',
              providerError: providerErrorFlag,
              unfinishedRequirements: browserUnfinishedLabels,
            })
            const budgetExhausted =
              stopReason === 'max_requests' || taskError?.startsWith('budget_exceeded') === true
            const completionClass: CompletionClass = classifyCompletion({
              goalAchieved: validation.goalAchieved,
              goalStatus: validation.status,
              finalReplyProduced,
              phase: completionSummary.phase,
              budgetExhausted,
              providerError: providerErrorFlag,
              cancelled: taskCancelled || taskError === 'cancelled',
              toolFailureObserved: taskDiagnostics.toolFailureCount > 0,
            })
            // Round 24.3.5：完成声明语义判定（区分明确完成/部分/失败/阻塞/不确定/普通回答/无回复/未知）。
            const completionClaim: CompletionClaimResult = classifyCompletionClaim({
              finalText: finalization.getFinalContent(),
              finalReplyProduced,
              goalAchieved: validation.goalAchieved,
              goalStatus: validation.status,
              truncated: stopReason === 'error' && taskError?.includes('finish_reason') === true,
              toolFailureObserved: taskDiagnostics.toolFailureCount > 0,
            })
            const browserDiagnostics = summarizeBrowserTaskDiagnostics(turnToolRecords)
            const governorStats = governor.getStats()
            const entry: Record<string, unknown> = {
              taskKey: key,
              scenarioId: scenario.id,
              mode,
              repeatIndex,
              executed: true,
              status,
              outcome: taskDiagnostics.outcome,
              taskPhase: completionSummary.phase,
              completionClass,
              finalReplyProduced,
              finalReplyChars: finalization.getFinalContentLength(),
              goalCompletedWithoutReply: validation.goalAchieved && !finalReplyProduced,
              claimedCompletion: completionClaim.claimedCompletion,
              falseCompletion: completionClaim.falseCompletion,
              partialCompletion:
                !validation.goalAchieved &&
                (validation.partialCompletion === true || completionClaim.partialCompletion),
              reportedFailure: completionClaim.reportedFailure,
              reportedBlocked: completionClaim.reportedBlocked,
              unknownCompletionClaim: completionClaim.unknownCompletionClaim,
              completionClaimClass: completionClaim.claimClass,
              completionClaimBasis: completionClaim.basis,
              completionClaimSignals: completionClaim.signals,
              browserTaskDetected: browserPolicyDecision.browserTask,
              browserGuidanceMode: browserPolicyDecision.guidanceMode,
              browserPolicyInjected: browserPolicyPromptEnabled,
              firstPageToolTurn: browserDiagnostics.firstPageToolTurn,
              nonPageToolCallsBeforePageOpen: browserDiagnostics.nonPageToolCallsBeforePageOpen,
              pageToolCalls: browserDiagnostics.pageToolCalls,
              pageToolSuccessCount: browserDiagnostics.pageToolSuccessCount,
              pageActionCount: browserDiagnostics.pageActionCount,
              pageWaitCount: browserDiagnostics.pageWaitCount,
              pageExtractCount: browserDiagnostics.pageExtractCount,
              pageScreenshotCount: browserDiagnostics.pageScreenshotCount,
              pageOpenCount: browserDiagnostics.pageOpenCount,
              nonPageToolsUsed: browserDiagnostics.nonPageToolsUsed,
              toolFailureCategories: browserDiagnostics.toolFailureCategories,
              finalizationTriggerReasons,
              remainingRequestBudget: lastRemainingBudget,
              browserUnfinishedGoals: browserFinalSnapshot?.unfinished ?? [],
              browserProgress: browserFinalSnapshot
                ? {
                    pageOpened: browserFinalSnapshot.pageOpened,
                    pageActionObserved: browserFinalSnapshot.pageActionObserved,
                    waitMatched: browserFinalSnapshot.waitMatched,
                    resultObserved: browserFinalSnapshot.resultObserved,
                    extractionObserved: browserFinalSnapshot.extractionObserved,
                    screenshotObserved: browserFinalSnapshot.screenshotObserved,
                    screenshotAfterActionResult: browserFinalSnapshot.screenshotAfterActionResult,
                  }
                : null,
              finalizationTriggeredCount,
              finalizationRequests,
              finalizationDegraded,
              finalizationChargedInputTokens: finalizationChargedInput,
              finalizationChargedOutputTokens: finalizationChargedOutput,
              finalizationChargedCost: taskCostKnown ? Number(finalizationChargedCost.toFixed(10)) : null,
              finalizationForcedFinalRequests: completionSummary.forcedFinalRequests,
              finalizationNoticesInjected: completionSummary.noticesInjected,
              governorMode,
              governorStats,
              noProgressTurns: governorStats.noProgressTurns,
              duplicateCallCounts: governorStats.duplicateCounts,
              progressTurns: governorStats.progressTurns,
              verificationPassed: completionSummary.verificationPassed,
              goalAchieved: validation.goalAchieved,
              goalStatus: validation.status,
              passedChecks: validation.passedChecks,
              totalChecks: validation.totalChecks,
              failureCheckKinds: failureReasons,
              failureCheckIds,
              checkIds: validation.checkIds ?? [],
              failureCategory: taskDiagnostics.failureCategory,
              failureDetail: taskDiagnostics.failureDetail,
              toolFailureCount: taskDiagnostics.toolFailureCount,
              stopReason,
              failureReason,
              requests: taskRequests,
              modelTurns: taskModelTurns,
              inputTokens:
                taskUsageUnavailable > 0 || taskRequests === 0 ? null : taskProviderInput,
              outputTokens:
                taskUsageUnavailable > 0 || taskRequests === 0 ? null : taskProviderOutput,
              cacheReadTokens: taskRequests > 0 ? taskCacheRead : null,
              cacheWriteTokens: taskRequests > 0 ? taskCacheWrite : null,
              chargedInputTokens: taskChargedInput,
              chargedOutputTokens: taskChargedOutput,
              chargedCost: taskCostKnown ? Number(taskChargedCost.toFixed(10)) : null,
              usageUnavailableRequests: taskUsageUnavailable,
              discoveryAttempts: loadingStats.searchAttempts,
              discoverySuccesses: loadingStats.searchSuccesses,
              discoveryFailures: loadingStats.searchFailures,
              discoveryResults: loadingStats.discoveryResults,
              fallbackCount: loadingStats.fallbackCount,
              fallbackReasons: loadingStats.fallbackReasons,
              loopGuardBlocks: loadingStats.loopGuardBlocks,
              repeatedCallBlocks: loadingStats.repeatedCallBlocks,
              activeToolCount: session.getActiveTools().length,
              activeToolNames: session.getActiveToolNames(),
              extraModelRoundTrips: taskExtraRoundTrips,
              firstRequestActiveToolCount,
              categorySwitchCount: loadingStats.categorySwitchCount,
              toolCallAttempts: loadingStats.toolCallCount,
              toolCallSuccesses: loadingStats.toolCallSuccesses,
              toolCallSuccessRate:
                loadingStats.toolCallCount === 0
                  ? null
                  : Number((loadingStats.toolCallSuccesses / loadingStats.toolCallCount).toFixed(4)),
              durationMs: Date.now() - startedAt,
              isolatedWorkspaceCleaned: true,
            }
            tasksReport.push(entry)
            recordTaskState(checkpoint, {
              taskKey: key,
              scenarioId: scenario.id,
              mode,
              repeatIndex,
              status:
                status === 'completed'
                  ? 'completed'
                  : taskError?.startsWith('budget') || stoppedByBudget && status === 'failed'
                    ? 'budget_stopped'
                    : status === 'cancelled'
                      ? 'cancelled'
                      : 'failed',
              requests: taskRequests,
              inputTokens:
                taskUsageUnavailable > 0 || taskRequests === 0 ? null : taskProviderInput,
              outputTokens:
                taskUsageUnavailable > 0 || taskRequests === 0 ? null : taskProviderOutput,
              cacheReadTokens: taskRequests > 0 ? taskCacheRead : null,
              cacheWriteTokens: taskRequests > 0 ? taskCacheWrite : null,
              goalAchieved: validation.goalAchieved,
              failureReason,
              updatedAt: new Date().toISOString(),
            })
            checkpoint.budget = budget.exportState()
            saveCheckpointAtomic(checkpointPath, checkpoint)
          } finally {
            runtime.cleanup()
          }
          if (cancelled || stoppedByBudget || failedStop) break outer
        }
      }
    }

    const budgetSnapshot = budget.snapshot()
    const report: RealEvalReport = {
      round: '24.3',
      generatedAt: (options.now ?? new Date()).toISOString(),
      dryRun: false,
      authorized: true,
      realModelCalls: budgetSnapshot.thisRun.requests,
      config: safeConfigSummary(config),
      warnings,
      requests: requestsReport,
      tasks: tasksReport,
      summary: {
        tasksCompleted: tasksReport.filter(
          (item) => item.status === 'completed' && item.skippedByResume !== true,
        ).length,
        tasksFailed: tasksReport.filter((item) => item.status === 'failed').length,
        tasksCancelled: tasksReport.filter((item) => item.status === 'cancelled').length,
        tasksSkippedByResume: tasksReport.filter((item) => item.skippedByResume === true).length,
        tasksNotExecuted: tasksReport.filter((item) => item.executed === false).length,
        outcomeSummary: summarizeOutcomes(
          tasksReport.map((item) => {
            const executed = item.executed !== false && item.status !== 'not_executed'
            return {
              executed,
              outcome: executed
                ? ((item.outcome as TaskOutcomeKind | undefined) ??
                  ((item.status === 'completed' ? 'success' : 'failed') as TaskOutcomeKind))
                : ('not_executed' as TaskOutcomeKind),
              failureCategory: executed
                ? ((item.failureCategory as FailureCategory | null | undefined) ?? null)
                : null,
            }
          }),
        ),
        failureCategoryCounts: summarizeOutcomes(
          tasksReport.map((item) => {
            const executed = item.executed !== false && item.status !== 'not_executed'
            return {
              executed,
              outcome: executed
                ? ((item.outcome as TaskOutcomeKind | undefined) ??
                  ((item.status === 'completed' ? 'success' : 'failed') as TaskOutcomeKind))
                : ('not_executed' as TaskOutcomeKind),
              failureCategory: executed
                ? ((item.failureCategory as FailureCategory | null | undefined) ?? null)
                : null,
            }
          }),
        ).failureCategoryCounts,
        completionClasses: {
          counts: tasksReport.reduce<Record<string, number>>((acc, item) => {
            const key = typeof item.completionClass === 'string' ? item.completionClass : 'unknown'
            acc[key] = (acc[key] ?? 0) + 1
            return acc
          }, {}),
          finalReplyCompleted: tasksReport.filter((item) => item.finalReplyProduced === true).length,
          goalCompletedWithoutReply: tasksReport.filter(
            (item) => item.goalCompletedWithoutReply === true,
          ).length,
          finalizationPolicy: config.finalizationPolicy ?? 'off',
          progressGovernor: config.progressGovernor ?? 'shadow',
        },
        // Round 24.3.5：完成声明语义统计（分开报数，分母为已执行且产生最终回复的任务 / 全部已执行任务）。
        completionClaimSummary: (() => {
          const executedTasks = tasksReport.filter(
            (item) => item.executed !== false && item.status !== 'not_executed',
          )
          const repliedTasks = executedTasks.filter((item) => item.finalReplyProduced === true)
          const countClasses = (rows: Array<Record<string, unknown>>) =>
            rows.reduce<Record<string, number>>((acc, item) => {
              const key =
                typeof item.completionClaimClass === 'string' ? item.completionClaimClass : 'unknown'
              acc[key] = (acc[key] ?? 0) + 1
              return acc
            }, {})
          return {
            executedTasks: executedTasks.length,
            repliedTasks: repliedTasks.length,
            classCountsOverReplied: countClasses(repliedTasks),
            classCountsOverExecuted: countClasses(executedTasks),
            explicitClaimedCompletion: executedTasks.filter((item) => item.claimedCompletion === true).length,
            falseCompletion: executedTasks.filter((item) => item.falseCompletion === true).length,
            partialCompletion: executedTasks.filter((item) => item.partialCompletion === true).length,
            reportedFailure: executedTasks.filter((item) => item.reportedFailure === true).length,
            reportedBlocked: executedTasks.filter((item) => item.reportedBlocked === true).length,
            unknownCompletionClaim: executedTasks.filter((item) => item.unknownCompletionClaim === true).length,
            denominatorNote:
              'classCountsOverExecuted/明确声称完成/错误完成/部分完成/明确失败/明确阻塞/未知的分母为已执行任务数；classCountsOverReplied 的分母为已产生最终回复的已执行任务数',
          }
        })(),
        browserTaskSummary: (() => {
          const browserTasks = tasksReport.filter((item) => item.browserTaskDetected === true)
          const toolCalls = browserTasks.reduce(
            (sum, item) => sum + Number(item.pageToolCalls ?? 0),
            0,
          )
          const toolSuccess = browserTasks.reduce(
            (sum, item) => sum + Number(item.pageToolSuccessCount ?? 0),
            0,
          )
          const firstTurns = browserTasks
            .map((item) => item.firstPageToolTurn)
            .filter((value): value is number => typeof value === 'number')
          return {
            tasks: browserTasks.length,
            policyInjectedTasks: browserTasks.filter((item) => item.browserPolicyInjected === true).length,
            meanFirstPageToolTurn:
              firstTurns.length === 0
                ? null
                : Number((firstTurns.reduce((sum, value) => sum + value, 0) / firstTurns.length).toFixed(2)),
            nonPageToolCallsBeforePageOpen: browserTasks.reduce(
              (sum, item) => sum + Number(item.nonPageToolCallsBeforePageOpen ?? 0),
              0,
            ),
            pageToolCallSuccessRate:
              toolCalls === 0 ? null : Number((toolSuccess / toolCalls).toFixed(4)),
            pageToolCalls: toolCalls,
            pageToolSuccessCount: toolSuccess,
            unfinishedGoalTaskCount: browserTasks.filter(
              (item) => Array.isArray(item.browserUnfinishedGoals) && item.browserUnfinishedGoals.length > 0,
            ).length,
            note: '仅统计 browserTaskDetected 的任务；诊断字段只含计数与分类，不含正文',
          }
        })(),
        pairBudget: config.pairBudget
          ? {
              enabled: true,
              orderPolicy: pairOrderPolicy,
              scenarioAllocations: pairBudgetPlanSummary,
              note: '按场景预留最低完整配对额度分配请求额度；无法支持完整配对的场景整对跳过并标记未执行（不计入失败率）',
            }
          : null,
        pairCompletion: {
          completePairs: scenarios
            .map((scenario) => {
              const pairTasks = tasksReport.filter((item) => item.scenarioId === scenario.id)
              if (pairTasks.length === 0) return null
              const allExecuted = pairTasks.every(
                (item) => item.executed !== false && item.status !== 'not_executed',
              )
              if (!allExecuted) return null
              return {
                scenarioId: scenario.id,
                taskKeys: pairTasks.map((item) => item.taskKey),
                allGoalAchieved: pairTasks.every((item) => item.goalAchieved === true),
                goalAchievedCount: pairTasks.filter((item) => item.goalAchieved === true).length,
                taskCount: pairTasks.length,
              }
            })
            .filter((item): item is NonNullable<typeof item> => item !== null),
          incompletePairs: scenarios
            .map((scenario) => {
              const pairTasks = tasksReport.filter((item) => item.scenarioId === scenario.id)
              if (pairTasks.length === 0) return null
              const allExecuted = pairTasks.every(
                (item) => item.executed !== false && item.status !== 'not_executed',
              )
              if (allExecuted) return null
              const skipReasons = [
                ...new Set(
                  pairTasks
                    .map((item) => (typeof item.skipReason === 'string' ? item.skipReason : null))
                    .filter((reason): reason is string => reason !== null),
                ),
              ]
              return {
                scenarioId: scenario.id,
                taskKeys: pairTasks.map((item) => item.taskKey),
                executedCount: pairTasks.filter((item) => item.executed !== false && item.status !== 'not_executed').length,
                taskCount: pairTasks.length,
                skipReasons,
              }
            })
            .filter((item): item is NonNullable<typeof item> => item !== null),
          note: '完整配对结果（A/D 均已执行）与全部执行结果分开报告；未完成配对的场景不计入失败率',
        },
        cancelled,
        stoppedByBudget,
        budgetStopMessage,
        stoppedByFailStop: failedStop,
        providerActualUsage:
          budgetSnapshot.cumulative.usageUnavailableRequests === 0 &&
          budgetSnapshot.cumulative.requests > 0,
        budget: budgetSnapshot,
        thisRunBudget: budgetSnapshot.thisRun,
        cumulativeBudget: budgetSnapshot.cumulative,
        reconciledPendingRequests: budgetSnapshot.thisRun.reconciledPendingRequests,
        rangeLabel: 'thisRunBudget=本次进程消耗；cumulativeBudget/budget=整个 runId 累计（含之前恢复与未确认预留入账）',
      },
      safety: {
        credentialIncluded: false,
        promptOrResponseBodyIncluded: false,
        sensitiveContentIncluded: false,
        isolatedWorkspace: true,
        sideEffectFreeTools: true,
        budgetHardLimits: [
          'maxRequests',
          'maxInputTokens',
          'maxOutputTokens',
          'maxTotalTokens',
          ...(config.maxCost !== null ? ['maxCost'] : []),
        ],
        localBudgetProtection: {
          enforced: true,
          reservationBeforeSend: true,
          reservationMethod: 'utf8-bytes-json-body-v1',
          persistedBeforeSend: true,
          pendingReservationsReconciledConservatively: true,
          strictBudget: config.strictBudget,
          localTokenHardLimits: budgetSnapshot.reliability.localTokenHardLimits,
          costGuarantee: budgetSnapshot.reliability.costGuarantee,
          costHardLimitReliable: budgetSnapshot.reliability.costHardLimitReliable,
          providerUsageVerified: budgetSnapshot.reliability.providerUsageVerified,
          missingPrices: budgetSnapshot.reliability.missingPrices,
          unknownBillingItems: budgetSnapshot.reliability.unknownBillingItems,
          measurement: budgetSnapshot.reliability.measurement,
          note: budgetSnapshot.reliability.note,
        },
        providerBilling: {
          authoritative: false,
          note: '本地预算保护不等于 Provider 侧实际账单/限额；Provider 侧实际扣费、缓存计费与限流以服务商账单为准',
        },
        realExecutionExplicitlyAuthorized: true,
      },
    }
    const redacted = redactReport(report, {
      secrets: [apiKey],
      homeDir: env.HOME,
    })
    const serialized = JSON.stringify(redacted)
    if (apiKey && serialized.includes(apiKey)) {
      throw new Error('报告脱敏检查失败：检测到 API Key')
    }
    return redacted
  } finally {
    releaseRunLock(lock)
  }
}

function requestContext(
  taskKeyValue: string,
  scenarioId: string,
  mode: RealEvalMode,
  repeatIndex: number,
  requestIndex: number,
  attempt: number,
): RequestReportContext {
  return { taskKey: taskKeyValue, scenarioId, mode, repeatIndex, requestIndex, attempt }
}

export function writeReportFile(path: string, report: RealEvalReport): void {
  mkdirSync(dirname(path), { recursive: true })
  const sanitized = redactReport(report)
  writeFileSync(path, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
}

export function defaultDryRunReportPath(): string {
  // 锚定仓库根目录（不依赖进程 CWD），与默认评测状态目录保持一致。
  return resolve(evalRepoRoot(), '../Nioma-doc/research/agent-eval/round24.3/dry-run-report.json')
}

export { redactText }
