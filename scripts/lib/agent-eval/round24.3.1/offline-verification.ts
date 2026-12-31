/**
 * Round 24.3.1：离线验收执行器。
 *
 * 使用：
 * - 确定性 Mock Provider（注入 ProviderClient，无网络）；
 * - 有状态 Mock Workspace（文件/浏览器/MCP/子任务/真实 bun test 行为测试）；
 * - 本地 Mock HTTP Server（仅 127.0.0.1，验证 HTTP 协议与 DeepSeek 适配路径）。
 *
 * 全程真实模型调用次数为 0。离线通过率不代表真实模型完成率。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveLocalHttp, type LocalHttpServerHandle } from '../local-http-server'
import { runRealEval, type ProviderClient, type ProviderRequest, type ProviderResponse } from '../round24.3/runner'
import type { RealEvalConfig } from '../round24.3/config'
import { resolveRunStatePaths } from '../round24.3/checkpoint'
import { createHttpProviderClient } from '../round24.3/provider-http'
import {
  ROUND_2431_CONTRACTS,
  ROUND_2431_SCENARIOS,
  ROUND_2431_TRAJECTORIES,
  getScenario2431,
} from './scenarios'
import type { ScenarioId2431, ScenarioTrajectory, ScriptedToolCall } from './types'
import { evaluateContractIntegrity, type TrajectoryRunResult } from './contract-check'
import { buildScenarioPrompt } from './prompt-model'
import { seedForTrajectory } from './offline-eval'
import type { ToolLoadingMode } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'

export interface ProviderRequestSnapshot {
  userContent: string
  systemLength: number
  toolNames: string[]
  messageCount: number
  bodyDigest: string
}

export interface ScriptedProviderState {
  client: ProviderClient
  snapshots: ProviderRequestSnapshot[]
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    providerUsagePresent: boolean
  }
}

interface ProviderScriptState {
  turnIndex: number
  pendingCalls: ScriptedToolCall[] | null
  pendingRetryCount: number
  responseCounter: number
}

/**
 * 确定性 Mock Provider：按轨迹脚本返回响应；当上一轮工具结果返回
 * tool_not_declared（D 模式初始未加载该工具）时，模拟真实模型在下一轮重试同一调用。
 */
export function createScriptedProviderClient(
  turns: ScenarioTrajectory['turns'],
): ScriptedProviderState {
  const state: ProviderScriptState = {
    turnIndex: 0,
    pendingCalls: null,
    pendingRetryCount: 0,
    responseCounter: 0,
  }
  const snapshots: ProviderRequestSnapshot[] = []

  const makeResponse = (content: string, toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>): ProviderResponse => {
    state.responseCounter += 1
    const inputTokens = 400 + state.responseCounter * 10
    const outputTokens = toolCalls.length > 0 ? 40 : 20
    return {
      content,
      toolCalls: toolCalls.map((call) => ({
        id: call.id,
        name: call.name,
        arguments: call.args,
      })),
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: null,
        providerUsagePresent: true,
      },
      latencyMs: 1,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      emptyResponse: content.trim().length === 0 && toolCalls.length === 0,
    }
  }

  const client: ProviderClient = {
    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const bodyText = JSON.stringify({
        system: request.system,
        tools: request.tools,
        messages: request.messages,
      })
      const userMessage = request.messages.find((item) => item.role === 'user')
      snapshots.push({
        userContent: typeof userMessage?.content === 'string' ? userMessage.content : '',
        systemLength: request.system.length,
        toolNames: request.tools
          .map((tool) => {
            const obj = tool as { function?: { name?: string } }
            return obj.function?.name ?? ''
          })
          .filter((name) => name.length > 0),
        messageCount: request.messages.length,
        bodyDigest: `${bodyText.length}`,
      })
      // 检查上一轮工具结果是否触发 tool_not_declared 重试。
      const last = request.messages[request.messages.length - 1]
      if (last?.role === 'tool' && typeof last.content === 'string') {
        try {
          const parsed = JSON.parse(last.content) as { ok?: boolean; error?: string }
          if (parsed.ok === false && parsed.error === 'tool_not_declared' && state.pendingRetryCount < 3) {
            const retryCalls = state.pendingCalls ?? []
            if (retryCalls.length > 0) {
              state.pendingRetryCount += 1
              return makeResponse(
                '',
                retryCalls.map((call, index) => ({
                  id: `call_retry_${state.responseCounter}_${index}`,
                  name: call.name,
                  args: call.args,
                })),
              )
            }
          }
        } catch {
          // 非 JSON 工具结果忽略重试判断
        }
      }
      if (state.pendingCalls !== null) state.pendingCalls = null
      const turn = turns[state.turnIndex]
      if (!turn) {
        state.turnIndex += 1
        return makeResponse('', [])
      }
      state.turnIndex += 1
      state.pendingRetryCount = 0
      if (turn.final !== undefined) {
        return makeResponse(turn.final, [])
      }
      const calls = turn.calls ?? []
      state.pendingCalls = calls
      return makeResponse(
        '',
        calls.map((call, index) => ({
          id: `call_${state.turnIndex}_${index}`,
          name: call.name,
          args: call.args,
        })),
      )
    },
  }
  return { client, snapshots, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, providerUsagePresent: true } }
}

export interface ScriptedHttpServer {
  handle: LocalHttpServerHandle
  baseUrl: string
  bodies: Array<Record<string, unknown>>
  stop(): void
}

/** 本地 Mock HTTP Server：把脚本轨迹作为 OpenAI Chat Completions 响应（DeepSeek 字段）。 */
export function startScriptedHttpServer(turns: ScenarioTrajectory['turns']): ScriptedHttpServer {
  const state: ProviderScriptState = {
    turnIndex: 0,
    pendingCalls: null,
    pendingRetryCount: 0,
    responseCounter: 0,
  }
  const bodies: Array<Record<string, unknown>> = []
  const responseFor = (body: Record<string, unknown>): Response => {
    state.responseCounter += 1
    const usage = {
      prompt_tokens: 500,
      completion_tokens: 20,
      total_tokens: 520,
      prompt_cache_hit_tokens: 200,
      prompt_cache_miss_tokens: 300,
      prompt_tokens_details: { cached_tokens: 200 },
    }
    const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
    const last = messages[messages.length - 1]
    if (last?.role === 'tool' && typeof last.content === 'string') {
      try {
        const parsed = JSON.parse(last.content) as { ok?: boolean; error?: string }
        if (parsed.ok === false && parsed.error === 'tool_not_declared' && state.pendingRetryCount < 3) {
          const retryCalls = state.pendingCalls ?? []
          if (retryCalls.length > 0) {
            state.pendingRetryCount += 1
            return openAiToolResponse(
              retryCalls.map((call, index) => ({
                id: `call_retry_${state.responseCounter}_${index}`,
                name: call.name,
                args: call.args,
              })),
              usage,
            )
          }
        }
      } catch {
        // ignore
      }
    }
    if (state.pendingCalls !== null) state.pendingCalls = null
    const turn = turns[state.turnIndex]
    if (!turn) {
      state.turnIndex += 1
      return openAiFinalResponse('', usage)
    }
    state.turnIndex += 1
    state.pendingRetryCount = 0
    if (turn.final !== undefined) return openAiFinalResponse(turn.final, usage)
    const calls = turn.calls ?? []
    state.pendingCalls = calls
    return openAiToolResponse(
      calls.map((call, index) => ({
        id: `call_${state.turnIndex}_${index}`,
        name: call.name,
        args: call.args,
      })),
      usage,
    )
  }
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const text = await req.text()
      let parsed: Record<string, unknown> = {}
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      } catch {
        parsed = {}
      }
      bodies.push(parsed)
      return responseFor(parsed)
    },
  })
  return {
    handle: server,
    baseUrl: `${server.url.origin}/v1`,
    bodies,
    stop: () => server.stop(true),
  }
}

function openAiFinalResponse(content: string, usage: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function openAiToolResponse(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  usage: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

export interface OfflineRunConfigOptions {
  scenarioId: string
  mode: ToolLoadingMode
  scenarios?: string[]
  modes?: ToolLoadingMode[]
  maxRequests?: number
  runId?: string
  stateDir?: string
  model?: string
  pairBudget?: boolean
  pairOrder?: 'ad' | 'da' | 'alternate'
}

export function buildOfflineEvalConfig(options: OfflineRunConfigOptions): RealEvalConfig {
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'nioma-r2431-state-'))
  const runId = options.runId ?? `offline-${options.scenarioId}-${options.mode}-${Math.random().toString(36).slice(2, 8)}`
  const paths = resolveRunStatePaths(stateDir, runId)
  return {
    dryRun: false,
    authorized: true,
    modes: options.modes ?? [options.mode],
    provider: 'openai-compatible',
    model: options.model ?? 'deepseek-flash',
    scenarios: options.scenarios ?? [options.scenarioId],
    maxRequests: options.maxRequests ?? 20,
    maxInputTokens: 2_000_000,
    maxOutputTokens: 200_000,
    maxTotalTokens: 2_200_000,
    maxCost: null,
    price: null,
    strictBudget: true,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 5000,
    failStop: true,
    resume: false,
    stateDir,
    checkpointPath: paths.checkpointPath,
    reportPath: paths.reportPath,
    workspaceRoot: null,
    runId,
    repeat: 1,
    costGuarantee: 'none',
    scenarioPack: 'round24.3.1',
    pairBudget: options.pairBudget === true,
    pairOrder: options.pairOrder ?? 'ad',
  }
}

export interface OfflineTrajectoryRun {
  scenarioId: string
  trajectoryId: string
  kind: 'positive' | 'negative'
  mode: 'A' | 'D'
  transport: 'injected' | 'http'
  goalAchieved: boolean
  failedCheckIds: string[]
  checkIds: string[]
  outcome: string | null
  failureCategory: string | null
  modelTurns: number
  requests: number
  firstRequestActiveToolCount: number | null
  requestsWithinLimit: boolean
  contractResult: TrajectoryRunResult
  providerRequestUserContent: string
  httpBodyThinkingDisabled?: boolean
  httpUsageNormalized?: boolean
  httpToolResultEchoed?: boolean
  httpBodiesCount?: number
  error?: string
}

export async function runOfflineTrajectory(options: {
  scenarioId: ScenarioId2431
  trajectoryId: string
  mode: 'A' | 'D'
  transport: 'injected' | 'http'
}): Promise<OfflineTrajectoryRun> {
  const scenario = getScenario2431(options.scenarioId)
  const trajectory = ROUND_2431_TRAJECTORIES[options.scenarioId as ScenarioId2431].find(
    (item) => item.id === options.trajectoryId,
  )
  if (!trajectory) throw new Error(`unknown_trajectory:${options.trajectoryId}`)
  const stateDir = mkdtempSync(join(tmpdir(), 'nioma-r2431-run-'))
  let server: ScriptedHttpServer | null = null
  try {
    const config = buildOfflineEvalConfig({
      scenarioId: scenario.id as ScenarioId2431,
      mode: options.mode,
      model: options.transport === 'http' ? 'deepseek-flash' : 'mock-model',
      stateDir,
    })
    let snapshots: ProviderRequestSnapshot[] = []
    let providerClient: ProviderClient | undefined
    let httpThinkingDisabled: boolean | undefined
    let httpBodiesCount: number | undefined
    let env: Record<string, string | undefined> | undefined
    if (options.transport === 'injected') {
      const scripted = createScriptedProviderClient(trajectory.turns)
      providerClient = scripted.client
      snapshots = scripted.snapshots
      env = {
        NIOMA_EVAL_API_KEY: 'sk-offline-injected-000000000000',
        NIOMA_EVAL_BASE_URL: 'http://127.0.0.1:1/v1',
        HOME: '/Users/offline-eval',
      }
    } else {
      server = startScriptedHttpServer(trajectory.turns)
      providerClient = createHttpProviderClient()
      env = {
        NIOMA_EVAL_API_KEY: 'sk-offline-http-000000000000',
        NIOMA_EVAL_BASE_URL: server.baseUrl,
        HOME: '/Users/offline-eval',
      }
    }
    const variantScenario =
      trajectory.variant !== undefined
        ? { ...scenario, seed: seedForTrajectory(scenario, trajectory) }
        : scenario
    const report = await runRealEval(config, {
      ...(providerClient ? { providerClient } : {}),
      ...(env ? { env } : {}),
      scenarioSource: [variantScenario as never],
      sleep: async () => undefined,
      // 离线确定性验收（固定可信轨迹、非真实模型调用）显式允许受限解释器
      // 回退；真实评测（runRealEval 默认 requireOsSandbox=true）不得退回。
      requireOsSandbox: false,
    })
    if (server) {
      httpBodiesCount = server.bodies.length
      httpThinkingDisabled = server.bodies.every((body) => {
        const thinking = body.thinking as { type?: string } | undefined
        return thinking?.type === 'disabled'
      })
    }
    const httpUsageNormalized = server
      ? (report.requests ?? []).every((item) => {
          const request = item as Record<string, unknown>
          return request.inputTokens === 500 && request.cacheReadTokens === 200
        })
      : undefined
    const httpToolResultEchoed = server
      ? server.bodies.some((body) => {
          const messages = Array.isArray(body.messages)
            ? (body.messages as Array<Record<string, unknown>>)
            : []
          const toolMessage = messages.find((item) => item.role === 'tool')
          if (!toolMessage) return false
          return typeof toolMessage.tool_call_id === 'string' && toolMessage.tool_call_id.length > 0
        })
      : undefined
    const task = (report.tasks?.[0] ?? {}) as Record<string, unknown>
    const taskRequests = Number(task.requests ?? 0)
    const maxTurns = scenario.maxRequestsPerTask
    return {
      scenarioId: scenario.id,
      trajectoryId: trajectory.id,
      kind: trajectory.kind,
      mode: options.mode,
      transport: options.transport,
      goalAchieved: task.goalAchieved === true,
      failedCheckIds: Array.isArray(task.failureCheckIds)
        ? (task.failureCheckIds as string[])
        : [],
      checkIds: Array.isArray(task.checkIds) ? (task.checkIds as string[]) : [],
      outcome: typeof task.outcome === 'string' ? task.outcome : null,
      failureCategory: typeof task.failureCategory === 'string' ? task.failureCategory : null,
      modelTurns: Number(task.modelTurns ?? 0),
      requests: taskRequests,
      firstRequestActiveToolCount:
        typeof task.firstRequestActiveToolCount === 'number'
          ? task.firstRequestActiveToolCount
          : null,
      requestsWithinLimit: taskRequests <= maxTurns * 2,
      contractResult: {
        trajectoryId: trajectory.id,
        kind: trajectory.kind,
        mode: options.mode,
        goalAchieved: task.goalAchieved === true,
        failedCheckIds: Array.isArray(task.failureCheckIds)
          ? (task.failureCheckIds as string[])
          : [],
        checkIds: Array.isArray(task.checkIds) ? (task.checkIds as string[]) : [],
        toolCallCount: Number(task.toolCallAttempts ?? 0),
        toolCallFailureCount: Number(task.toolFailureCount ?? 0),
      },
      providerRequestUserContent: snapshots[0]?.userContent ?? '',
      ...(httpThinkingDisabled !== undefined ? { httpBodyThinkingDisabled: httpThinkingDisabled } : {}),
      ...(httpUsageNormalized !== undefined ? { httpUsageNormalized } : {}),
      ...(httpToolResultEchoed !== undefined ? { httpToolResultEchoed } : {}),
      ...(httpBodiesCount !== undefined ? { httpBodiesCount } : {}),
    }
  } finally {
    server?.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
}

export interface OfflineAcceptanceReport {
  realModelCalls: 0
  scenarioIds: string[]
  injectedRuns: OfflineTrajectoryRun[]
  httpPositiveRuns: OfflineTrajectoryRun[]
  contractReports: Array<{
    scenarioId: string
    ok: boolean
    issues: Array<{ code: string; message: string }>
  }>
  answerLeakChecks: Array<{ scenarioId: string; ok: boolean; leakedTokens: string[] }>
  providerRequestPromptChecks: Array<{ scenarioId: string; ok: boolean; issues: string[] }>
  allContractsOk: boolean
  allPositivePassed: boolean
  allNegativesDetected: boolean
}

export async function runOfflineAcceptance(options: {
  modes?: Array<'A' | 'D'>
  includeHttp?: boolean
} = {}): Promise<OfflineAcceptanceReport> {
  const modes = options.modes ?? ['A', 'D']
  const includeHttp = options.includeHttp ?? true
  const scenarioIds = ROUND_2431_SCENARIOS.map((scenario) => scenario.id)
  const injectedRuns: OfflineTrajectoryRun[] = []
  const httpPositiveRuns: OfflineTrajectoryRun[] = []
  const contractReports: OfflineAcceptanceReport['contractReports'] = []
  const answerLeakChecks: OfflineAcceptanceReport['answerLeakChecks'] = []
  const providerRequestPromptChecks: OfflineAcceptanceReport['providerRequestPromptChecks'] = []

  for (const scenario of ROUND_2431_SCENARIOS) {
    const trajectories = ROUND_2431_TRAJECTORIES[scenario.id as ScenarioId2431]
    const scenarioInjected: OfflineTrajectoryRun[] = []
    for (const trajectory of trajectories) {
      for (const mode of modes) {
        scenarioInjected.push(
          await runOfflineTrajectory({
            scenarioId: scenario.id as ScenarioId2431,
            trajectoryId: trajectory.id,
            mode,
            transport: 'injected',
          }),
        )
      }
      if (includeHttp && trajectory.kind === 'positive') {
        for (const mode of modes) {
          httpPositiveRuns.push(
            await runOfflineTrajectory({
              scenarioId: scenario.id as ScenarioId2431,
              trajectoryId: trajectory.id,
              mode,
              transport: 'http',
            }),
          )
        }
      }
    }
    injectedRuns.push(...scenarioInjected)

    const contract = ROUND_2431_CONTRACTS.find((item) => item.scenarioId === scenario.id)!
    const integrity = evaluateContractIntegrity({
      contract,
      scenario,
      trajectories,
      results: scenarioInjected.map((run) => run.contractResult),
    })
    contractReports.push({
      scenarioId: scenario.id,
      ok: integrity.ok,
      issues: integrity.issues.map((issue) => ({ code: issue.code, message: issue.message })),
    })

    // 标准答案未注入提示词：用户消息 == 题面组装结果，且不含 answerTokens
    const { turnFull } = buildScenarioPrompt(scenario)
    const userContents = new Set(scenarioInjected.map((run) => run.providerRequestUserContent))
    const leaked = contract.answerTokens.filter((token) => {
      const lower = turnFull.toLowerCase()
      const normalized = token.toLowerCase()
      if (/^[a-z0-9_-]+$/i.test(token)) {
        return new RegExp(`(^|[^a-z0-9_])${normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`).test(lower)
      }
      return lower.includes(normalized)
    })
    answerLeakChecks.push({ scenarioId: scenario.id, ok: leaked.length === 0, leakedTokens: leaked })
    const promptIssues: string[] = []
    for (const content of userContents) {
      if (content !== turnFull) promptIssues.push('请求用户消息与题面组装结果不一致')
      if (!content.includes(scenario.userInput)) promptIssues.push('请求用户消息缺少原始题面')
    }
    providerRequestPromptChecks.push({ scenarioId: scenario.id, ok: promptIssues.length === 0, issues: promptIssues })
  }

  const allContractsOk = contractReports.every((report) => report.ok)
  const allPositivePassed =
    injectedRuns
      .filter((run) => run.kind === 'positive')
      .every((run) => run.goalAchieved) &&
    httpPositiveRuns.every((run) => run.goalAchieved)
  const allNegativesDetected = injectedRuns
    .filter((run) => run.kind === 'negative')
    .every((run) => !run.goalAchieved)

  return {
    realModelCalls: 0,
    scenarioIds,
    injectedRuns,
    httpPositiveRuns,
    contractReports,
    answerLeakChecks,
    providerRequestPromptChecks,
    allContractsOk,
    allPositivePassed,
    allNegativesDetected,
  }
}
