/**
 * Round 24.3 真实评测执行器（默认 dry-run，不调用真实模型）。
 *
 * 真实执行才需要显式授权；本轮仅准备脚本与 dry-run。
 * 报告只记录 Provider usage/缓存/延迟/结果摘要，不写入 API Key、用户数据、
 * 提示词正文、模型回复正文或工具参数内容。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { AgentContext, SessionMode } from '@nioma/protocol'
import { buildSystemPreambleSections, buildTurnPromptParts } from '../../../../apps/desktop/src/main/services/prompt-context'
import {
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  ToolProgressiveRegistry,
  TOOL_SEARCH_META_NAME,
  type TaskCategory,
  type ToolLoadingMode,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import {
  classifyTaskCategory,
  highConfidenceCategories,
} from '../../../../apps/desktop/src/main/services/runtime-category-router'
import {
  validateTaskOutcome,
  type ObservedRun,
  type WorkspaceCallRecord,
} from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import { ROUND_2421_SCENARIOS, type RoundScenario } from '../round24.2.1/scenarios'
import { evaluateOfflineModes2421 } from '../round24.2.1/offline-eval'
import { BudgetExceededError, BudgetGuard } from './budget'
import {
  loadCheckpoint,
  recordTaskState,
  saveCheckpointAtomic,
  taskKey,
  type CheckpointState,
} from './checkpoint'
import { safeConfigSummary, type ProviderKind, type RealEvalConfig, type RealEvalMode } from './config'
import { redactReport, redactText } from './redaction'
import { createSideEffectFreeToolExecutor, createIsolatedTaskWorkspace } from './workspace'

export interface ProviderUsage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  providerUsagePresent: boolean
}

export interface ProviderToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ProviderResponse {
  content: string
  toolCalls: ProviderToolCall[]
  usage: ProviderUsage
  latencyMs: number
}

export interface ProviderRequest {
  provider: ProviderKind
  model: string
  system: string
  tools: unknown[]
  messages: Array<Record<string, unknown>>
  maxOutputTokens: number
  timeoutMs: number
  signal?: AbortSignal
  baseUrl: string
  apiKey: string
}

export interface ProviderClient {
  complete(request: ProviderRequest): Promise<ProviderResponse>
}

/** 真实 HTTP Provider 客户端（OpenAI 兼容 / Anthropic messages）。本轮 dry-run 不触发。 */
export function createHttpProviderClient(): ProviderClient {
  return {
    async complete(request) {
      const started = Date.now()
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(new Error('timeout')), request.timeoutMs)
      const onAbort = () => controller.abort(request.signal?.reason ?? new Error('cancelled'))
      request.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const base = request.baseUrl.replace(/\/+$/, '')
        if (request.provider === 'openai-compatible') {
          const response = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${request.apiKey}`,
            },
            body: JSON.stringify({
              model: request.model,
              stream: false,
              max_tokens: request.maxOutputTokens,
              messages: [{ role: 'system', content: request.system }, ...request.messages],
              tools: request.tools,
            }),
            signal: controller.signal,
          })
          if (!response.ok) throw new Error(`provider_http_${response.status}`)
          const data = (await response.json()) as {
            choices?: Array<{
              finish_reason?: string
              message?: {
                content?: string | null
                tool_calls?: Array<{
                  id?: string
                  function?: { name?: string; arguments?: string }
                }>
              }
            }>
            usage?: {
              prompt_tokens?: number
              completion_tokens?: number
              prompt_tokens_details?: { cached_tokens?: number }
            }
          }
          const message = data.choices?.[0]?.message
          const toolCalls = (message?.tool_calls ?? []).map((call, index) => {
            let args: Record<string, unknown> = {}
            try {
              args = JSON.parse(call.function?.arguments ?? '{}') as Record<string, unknown>
            } catch {
              args = {}
            }
            return { id: call.id ?? `call_${index}`, name: call.function?.name ?? '', arguments: args }
          })
          return {
            content: message?.content ?? '',
            toolCalls,
            usage: {
              inputTokens: data.usage?.prompt_tokens ?? null,
              outputTokens: data.usage?.completion_tokens ?? null,
              cacheReadTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? null,
              cacheWriteTokens: null,
              providerUsagePresent: Boolean(data.usage),
            },
            latencyMs: Date.now() - started,
          }
        }
        const tools = (request.tools as Array<{ function?: { name?: string; description?: string; parameters?: unknown } }>)
          .map((tool) => ({
            name: tool.function?.name ?? '',
            description: tool.function?.description ?? '',
            input_schema: tool.function?.parameters ?? { type: 'object', properties: {} },
          }))
        const response = await fetch(`${base}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': request.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: request.model,
            max_tokens: request.maxOutputTokens,
            system: request.system,
            messages: request.messages,
            tools,
          }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`provider_http_${response.status}`)
        const data = (await response.json()) as {
          content?: Array<
            | { type: 'text'; text?: string }
            | { type: 'tool_use'; id?: string; name?: string; input?: Record<string, unknown> }
          >
          usage?: {
            input_tokens?: number
            output_tokens?: number
            cache_read_input_tokens?: number
            cache_creation_input_tokens?: number
          }
        }
        const content = (data.content ?? [])
          .filter((item): item is { type: 'text'; text?: string } => item.type === 'text')
          .map((item) => item.text ?? '')
          .join('')
        const toolCalls = (data.content ?? [])
          .filter(
            (item): item is { type: 'tool_use'; id?: string; name?: string; input?: Record<string, unknown> } =>
              item.type === 'tool_use',
          )
          .map((item, index) => ({
            id: item.id ?? `call_${index}`,
            name: item.name ?? '',
            arguments: item.input ?? {},
          }))
        return {
          content,
          toolCalls,
          usage: {
            inputTokens: data.usage?.input_tokens ?? null,
            outputTokens: data.usage?.output_tokens ?? null,
            cacheReadTokens: data.usage?.cache_read_input_tokens ?? null,
            cacheWriteTokens: data.usage?.cache_creation_input_tokens ?? null,
            providerUsagePresent: Boolean(data.usage),
          },
          latencyMs: Date.now() - started,
        }
      } finally {
        clearTimeout(timeout)
        request.signal?.removeEventListener('abort', onAbort)
      }
    },
  }
}

function realModeToLoadingMode(mode: RealEvalMode): ToolLoadingMode {
  return mode
}

function providerModelForTask(
  scenario: RoundScenario,
  mode: RealEvalMode,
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

function visibleContextFor(scenario: RoundScenario): string[] {
  const context = scenario.context as
    | { projectInstructions?: unknown; memory?: Array<{ text?: unknown }> }
    | undefined
  const parts: string[] = []
  if (typeof context?.projectInstructions === 'string') parts.push(context.projectInstructions)
  for (const entry of context?.memory ?? []) {
    if (typeof entry?.text === 'string') parts.push(entry.text)
  }
  for (const item of scenario.history ?? []) {
    if (typeof item.content === 'string') parts.push(item.content)
  }
  return parts
}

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

export async function buildDryRunReport(
  config: RealEvalConfig,
  warnings: string[] = [],
): Promise<RealEvalReport> {
  const offline = await evaluateOfflineModes2421(
    ROUND_2421_SCENARIOS.filter((scenario) => config.scenarios.includes(scenario.id)),
  )
  const modeKeyMap: Record<RealEvalMode, 'A' | 'B_realistic' | 'C_realistic' | 'D_realistic'> = {
    A: 'A',
    B: 'B_realistic',
    C: 'C_realistic',
    D: 'D_realistic',
  }
  const plan: Array<Record<string, unknown>> = []
  let estimatedRequests = 0
  let estimatedInputTokens = 0
  for (const scenario of ROUND_2421_SCENARIOS.filter((item) => config.scenarios.includes(item.id))) {
    for (const mode of config.modes) {
      const modeKey = modeKeyMap[mode]
      for (let repeatIndex = 0; repeatIndex < config.repeat; repeatIndex += 1) {
        const row = offline.scenarios.find(
          (item) => item.scenarioId === scenario.id && item.modeKey === modeKey,
        )
        const requests = row?.modelRequests ?? 1
        const inputTokens = row?.cumulativeEstimatedTokens ?? 0
        estimatedRequests += requests
        estimatedInputTokens += inputTokens
        plan.push({
          taskKey: taskKey(scenario.id, mode, repeatIndex),
          scenarioId: scenario.id,
          mode,
          repeatIndex,
          estimatedModelRequests: requests,
          estimatedInputTokensLocalChars4: inputTokens,
          tokenEstimateLabel: 'conservative-estimate',
          note: '来自确定性离线模拟的请求数/本地 chars/4 估算；不是真实模型调用或真实费用',
        })
      }
    }
  }
  const isolationProbeScenario = ROUND_2421_SCENARIOS.find((item) =>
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
      maxCost: config.maxCost,
      estimatedRequests,
      estimatedRequestsWithinLimit: estimatedRequests <= config.maxRequests,
      estimatedInputTokensLocalChars4: estimatedInputTokens,
      estimatedInputTokensWithinLimit: estimatedInputTokens <= config.maxInputTokens,
      estimatedOutputTokens: null,
      estimatedCost: {
        priceProvided: config.price !== null,
        currency: config.price?.currency ?? null,
        inputOnlyEstimate: inputOnlyCost,
        note:
          config.price === null
            ? '未提供价格配置：不估算、不声称费用'
            : '输出 Token 与缓存单价未知，inputOnlyEstimate 仅按离线本地输入估算并排除输出/缓存，不是真实费用',
      },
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
      note: 'dry-run 仅生成本计划与预算检查，不发起任何网络请求；真实执行需用户显式授权',
    },
  }
}

function configFingerprint(config: RealEvalConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        provider: config.provider,
        model: config.model,
        modes: config.modes,
        scenarios: config.scenarios,
        repeat: config.repeat,
        limits: {
          maxRequests: config.maxRequests,
          maxInputTokens: config.maxInputTokens,
          maxOutputTokens: config.maxOutputTokens,
          maxCost: config.maxCost,
        },
        price: config.price,
      }),
    )
    .digest('hex')
    .slice(0, 16)
}

export interface RunRealOptions {
  providerClient?: ProviderClient
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  now?: Date
}

/** 真实执行路径（测试用注入 providerClient，不访问网络）。 */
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
  const providerClient = options.providerClient ?? createHttpProviderClient()
  const budget = new BudgetGuard({
    maxRequests: config.maxRequests,
    maxInputTokens: config.maxInputTokens,
    maxOutputTokens: config.maxOutputTokens,
    maxCost: config.maxCost,
    price: config.price,
  })
  const fingerprint = configFingerprint(config)
  const checkpoint: CheckpointState = config.resume
    ? loadCheckpoint(config.checkpointPath, config.runId, fingerprint)
    : { version: 1, runId: config.runId, configFingerprint: fingerprint, updatedAt: new Date().toISOString(), tasks: {} }

  const requestsReport: Array<Record<string, unknown>> = []
  const tasksReport: Array<Record<string, unknown>> = []
  const warnings: string[] = []
  let stoppedByBudget = false
  let cancelled = false
  let failedStop = false
  const scenarios = ROUND_2421_SCENARIOS.filter((scenario) => config.scenarios.includes(scenario.id))

  outer: for (const scenario of scenarios) {
    for (const mode of config.modes) {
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
        if (stoppedByBudget || failedStop) break outer
        const loadingMode = realModeToLoadingMode(mode)
        const toolOptions = scenario.toolOptions ?? {}
        const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
        const entries = buildProgressiveCatalog({
          ...toolOptions,
          extraTools: syntheticMcpSpecs(scenario.extraMcpTools ?? 0),
        })
        const visibleContext = visibleContextFor(scenario)
        const prediction = classifyTaskCategory({ userInput: scenario.userInput, visibleContext })
        const high = highConfidenceCategories(prediction)
        const secondaryMap: Partial<Record<TaskCategory, number>> = {}
        for (const category of high) {
          if (category !== prediction.primary) secondaryMap[category] = prediction.confidence
        }
        const registry = new ToolProgressiveRegistry({
          entries,
          mode: loadingMode,
          category:
            loadingMode === 'C' || loadingMode === 'D' ? prediction.primary : scenario.category,
          ...(loadingMode === 'D'
            ? {
                categoryConfidence: prediction.confidence,
                ...(Object.keys(secondaryMap).length > 0
                  ? { categoryConfidences: secondaryMap }
                  : {}),
              }
            : {}),
          planApproval: false,
          maxDiscoveryCalls: 10,
        })
        const isolated = createIsolatedTaskWorkspace(scenario.fixture.workspace)
        const executor = createSideEffectFreeToolExecutor(scenario.fixture.workspace)
        for (const entry of entries) {
          registry.registerHandler(entry.name, (args) => executor.execute(entry.name, args))
        }
        const { system, turnFull } = providerModelForTask(scenario, mode)
        const messages: Array<Record<string, unknown>> = [
          ...(scenario.history ?? []),
          { role: 'user', content: turnFull },
        ]
        const observedCalls: WorkspaceCallRecord[] = []
        const assistantMessages: ObservedRun['assistantMessages'] = []
        const taskUsage = {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          usageUnavailableRequests: 0,
        }
        let taskError: string | null = null
        let taskCancelled = false
        let stopReason: ObservedRun['stopReason'] = 'completed'
        let hasFinal = false
        const maxTaskRequests = 8
        try {
          for (let step = 0; step < maxTaskRequests; step += 1) {
            if (options.signal?.aborted) {
              taskCancelled = true
              cancelled = true
              stopReason = 'error'
              break
            }
            try {
              budget.recordRequestStart()
            } catch (error) {
              if (error instanceof BudgetExceededError) {
                stoppedByBudget = true
                taskError = `budget_exceeded:${error.reason}`
                break
              }
              throw error
            }
            const activeTools = registry.getActiveTools().map((tool) => JSON.parse(tool.serializedJson))
            const started = Date.now()
            let response: ProviderResponse
            try {
              response = await providerClient.complete({
                provider: config.provider,
                model: config.model,
                system,
                tools: activeTools,
                messages,
                maxOutputTokens: Math.max(1, Math.min(4096, budget.remainingOutputTokens())),
                timeoutMs: config.timeoutMs,
                signal: options.signal,
                baseUrl,
                apiKey,
              })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              taskError = message.includes('timeout')
                ? 'timeout'
                : taskCancelled || options.signal?.aborted
                  ? 'cancelled'
                  : 'provider_error'
              if (message.includes('timeout')) stopReason = 'error'
              if (options.signal?.aborted) cancelled = true
              failedStop = config.failStop
              break
            }
            taskUsage.requests += 1
            const usage = response.usage
            budget.recordUsage({
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              latencyMs: response.latencyMs,
              providerUsagePresent: usage.providerUsagePresent,
            })
            if (usage.inputTokens !== null) taskUsage.inputTokens += usage.inputTokens
            else taskUsage.usageUnavailableRequests += 1
            if (usage.outputTokens !== null) taskUsage.outputTokens += usage.outputTokens
            if (usage.cacheReadTokens !== null) taskUsage.cacheReadTokens += usage.cacheReadTokens
            if (usage.cacheWriteTokens !== null) taskUsage.cacheWriteTokens += usage.cacheWriteTokens
            requestsReport.push({
              taskKey: key,
              scenarioId: scenario.id,
              mode,
              repeatIndex,
              requestIndex: step,
              latencyMs: response.latencyMs,
              measuredLatencyMs: Date.now() - started,
              providerUsagePresent: usage.providerUsagePresent,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              toolCallCount: response.toolCalls.length,
              status: 'ok',
            })
            if (response.toolCalls.length === 0) {
              assistantMessages.push({
                content: response.content,
                claimedCompletion: response.content.trim().length > 0,
              })
              hasFinal = true
              break
            }
            messages.push({
              role: 'assistant',
              content: response.content || null,
              tool_calls: response.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            })
            for (const call of response.toolCalls) {
              const result = await registry.execute(call.name, call.arguments)
              observedCalls.push({
                name: call.name,
                args: call.arguments,
                ok: result.ok,
                ...(result.ok ? { result: result.result } : { error: result.error }),
              })
              messages.push({
                role: 'tool',
                tool_call_id: call.id,
                content: JSON.stringify(result),
              })
            }
          }
          if (!hasFinal && !taskError && !taskCancelled) stopReason = 'max_requests'
          if (!hasFinal) assistantMessages.push({ content: '', claimedCompletion: false })
          const validation = validateTaskOutcome(
            {
              workspace: executor.workspace,
              toolCalls: observedCalls,
              assistantMessages,
              stopReason,
            },
            scenario.fixture.goal,
          )
          const failureReasons = validation.checks
            .filter((item) => !item.passed)
            .map((item) => item.check.kind)
          const failureReason =
            taskError ??
            (taskCancelled
              ? 'cancelled'
              : failureReasons.length > 0
                ? `goal_unmet:${failureReasons.join(',')}`
                : null)
          const status: 'completed' | 'failed' | 'cancelled' =
            taskCancelled || taskError === 'cancelled'
              ? 'cancelled'
              : validation.goalAchieved
                ? 'completed'
                : 'failed'
          const entry = {
            taskKey: key,
            scenarioId: scenario.id,
            mode,
            repeatIndex,
            status,
            goalAchieved: validation.goalAchieved,
            goalStatus: validation.status,
            passedChecks: validation.passedChecks,
            totalChecks: validation.totalChecks,
            failureCheckKinds: failureReasons,
            stopReason,
            failureReason,
            requests: taskUsage.requests,
            inputTokens: usageOrNull(taskUsage.inputTokens, taskUsage.requests, taskUsage.usageUnavailableRequests),
            outputTokens: usageOrNull(taskUsage.outputTokens, taskUsage.requests, taskUsage.usageUnavailableRequests),
            cacheReadTokens: taskUsage.requests > 0 ? taskUsage.cacheReadTokens : null,
            cacheWriteTokens: taskUsage.requests > 0 ? taskUsage.cacheWriteTokens : null,
            usageUnavailableRequests: taskUsage.usageUnavailableRequests,
            isolatedWorkspaceCleaned: true,
          }
          tasksReport.push(entry)
          recordTaskState(checkpoint, {
            taskKey: key,
            scenarioId: scenario.id,
            mode,
            repeatIndex,
            status: status === 'completed' ? 'completed' : taskError?.startsWith('budget') ? 'budget_stopped' : 'failed',
            requests: taskUsage.requests,
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            cacheReadTokens: entry.cacheReadTokens,
            cacheWriteTokens: entry.cacheWriteTokens,
            goalAchieved: validation.goalAchieved,
            failureReason,
            updatedAt: new Date().toISOString(),
          })
          saveCheckpointAtomic(config.checkpointPath, checkpoint)
        } finally {
          isolated.cleanup()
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
    realModelCalls: budgetSnapshot.requests,
    config: safeConfigSummary(config),
    warnings,
    requests: requestsReport,
    tasks: tasksReport,
    summary: {
      tasksCompleted: tasksReport.filter((item) => item.status === 'completed' && item.skippedByResume !== true).length,
      tasksFailed: tasksReport.filter((item) => item.status === 'failed').length,
      tasksSkippedByResume: tasksReport.filter((item) => item.skippedByResume === true).length,
      cancelled,
      stoppedByBudget,
      stoppedByFailStop: failedStop,
      providerActualUsage: budgetSnapshot.usageUnavailableRequests === 0 && budgetSnapshot.requests > 0,
      budget: budgetSnapshot,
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
        ...(config.maxCost !== null ? ['maxCost'] : []),
      ],
      realExecutionExplicitlyAuthorized: true,
    },
  }
  const redacted = redactReport(report, {
    secrets: [apiKey],
    homeDir: env.HOME,
  })
  // 额外兜底：任何报告中不得出现 API Key 字符串。
  const serialized = JSON.stringify(redacted)
  if (apiKey && serialized.includes(apiKey)) {
    throw new Error('报告脱敏检查失败：检测到 API Key')
  }
  return redacted
}

function usageOrNull(total: number, requests: number, unavailable: number): number | null {
  if (requests === 0) return null
  return unavailable > 0 ? null : total
}

export function writeReportFile(path: string, report: RealEvalReport): void {
  mkdirSync(dirname(path), { recursive: true })
  const sanitized = redactReport(report)
  writeFileSync(path, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
}

export function defaultDryRunReportPath(): string {
  return resolve('../Nioma-doc/research/agent-eval/round24.3/dry-run-report.json')
}

export { redactText }
