/**
 * Round 24.4.2 真实执行框架。
 *
 * 设计要点：
 * - 真实 Pi SDK AgentSession 路径（createRealSdkSession），不退回旧 HTTP 原型；
 * - 每次 Provider 请求先经过本地计量代理：守卫检查 → 预算预留（持久化到 checkpoint）→ 转发；
 *   预算耗尽/守卫拒绝时直接返回错误，不向任何上游转发；
 * - 复用 round24.3 的 BudgetGuard、checkpoint（锁/原子写）、价格、脱敏与错误分类；
 * - 真实模式需要 CLI 显式参数 + 环境变量共同授权。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { writeJsonFileAtomic } from '../../../../apps/desktop/src/main/storage/safe-file'
import { join } from 'node:path'
import { BudgetExceededError, BudgetGuard, type UsageRecord } from '../round24.3/budget'
import {
  loadCheckpoint,
  recordTaskState,
  releaseRunLock,
  resolveRunStatePaths,
  saveCheckpointAtomic,
  taskKey,
  type CheckpointLock,
  type CheckpointState,
  type CheckpointTaskState,
} from '../round24.3/checkpoint'
import { redactReport } from '../round24.3/redaction'
import {
  ROUND_2442_LIMITS,
  ROUND_2442_PRICE,
  ROUND_2442_SCENARIOS,
  buildRound2442CheckpointMeta,
} from './round2442-dry-run'
import {
  GuardRejectedError,
  evaluatePreRequestGuard,
  isLocalhostUrl,
  openOrCreateCheckpoint,
  type Round2442RealRunAuthorization,
} from './round2442-guards'
import { buildPerRepeatAlternatingSchedule } from './schedule'
import { governRequest, discountVerifier } from './convergence2445'
import { classifyCompletionClaim } from '../round24.3.7/completion-claim'
import { ROUND_2431_SCENARIOS } from '../round24.3.1/scenarios'
import { createEvaluationFixture } from './offline-comparison'
import { finalAssistantText, collectToolCalls } from './discovery'
import { startMockProvider, type MockProviderHandle } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'

export interface Round2442ExecutionOptions {
  /** mock：本地 Mock Provider 验证框架；real：真实上游。 */
  executionMode: 'mock' | 'real'
  runId: string
  stateDir: string
  repeats?: number
  resume?: boolean
  /** 真实执行显式授权（authorized/credentialsAvailable/allowRealNetwork）。 */
  authorization?: Round2442RealRunAuthorization
  /** 上游 OpenAI-compatible baseUrl（mock 模式由本地 Mock Provider 注入）。 */
  upstreamBaseUrl?: string
  /** 真实模式凭据（仅来自环境变量，绝不写入报告/日志/checkpoint）。 */
  apiKey?: string
  /** 注入的上游 fetch（默认全局 fetch；mock 模式强制 localhost）。 */
  upstreamFetch?: typeof fetch
  /** 报告输出路径（可选）。 */
  reportPath?: string
  onProgress?: (message: string) => void
}

export interface MeteredRequestRecord {
  convergence?: ReturnType<typeof governRequest>
  index: number
  taskKey: string | null
  url: string
  declaredToolNames: string[]
  declaredToolCount: number
  requestBodyUtf8Bytes: number
  reservationId: string
  inputTokenUpperBound: number
  effectiveMaxOutputTokens: number
  costUpperBound: number | null
  forwarded: boolean
  rejectedByGuard: string | null
  responseStatus: number | null
  firstByteLatencyMs: number | null
  totalLatencyMs: number
  usage: {
    promptTokens: number | null
    completionTokens: number | null
    cacheReadTokens: number | null
    cacheWriteTokens: number | null
    source: 'provider_usage' | 'conservative_reservation' | 'missing'
  }
}

export interface Round2442ExecutionReport {
  round: '24.4.5'
  purpose: 'round24.4.2-execution-framework'
  executionMode: 'mock' | 'real'
  generatedAt: string
  runId: string
  provider: 'openai-compatible'
  model: 'deepseek-flash'
  realModelCalls: number
  externalNetworkRequests: number
  localMockRequests: number
  credentialsUsed: boolean
  credentialsPersisted: false
  authorized: boolean
  guard: {
    enabled: true
    rejectedCount: number
    rejectionReasons: string[]
  }
  budget: {
    limits: typeof ROUND_2442_LIMITS
    price: typeof ROUND_2442_PRICE
    strictBudget: true
    requests: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    costAmount: number | null
    costIncomplete: boolean
    pendingReservations: number
    exceeded: boolean
    exceededReason: string | null
    stoppedReason: string | null
    usageUnavailableRequests: number
  }
  latency: {
    firstByteLatencyMsSamples: number[]
    firstByteLatencyMsMean: number | null
    totalLatencyMsSamples: number[]
    totalLatencyMsMean: number | null
    measuredBy: 'streaming_first_chunk_at_metering_proxy'
  }
  checkpoint: {
    stateDir: string
    checkpointPath: string
    openMode: string
    resumed: boolean
    completedTasks: number
    failedTasks: number
    totalTasks: number
    lockHeld: boolean
  }
  tasks: Array<{
    taskKey: string
    scenarioId: string
    mode: 'A' | 'D'
    repeatIndex: number
    status: 'completed' | 'failed' | 'cancelled' | 'skipped_completed' | 'budget_stopped'
    requests: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    finalReplyProduced?: boolean
    falseCompletion?: boolean
    completionClaimClass?: string
    failedChecks?: string[]
    toolOutcomes?: string[]
    toolCalls?: number
    discoveryCalls?: number
    fallbackReasons?: string[]
    blockedToolCalls?: number
    blockedReasons?: string[]
    goalAchieved: boolean | null
    failureReason: string | null
  }>
  requests: MeteredRequestRecord[]
  errorClassification: {
    requestFailures: number
    userInterruptions: number
    unknownCost: number
    unconfirmedReservations: number
    providerErrorCategories: Record<string, number>
  }
  redacted: true
}

/** 解析 SSE/JSON 响应中的 Provider usage（支持 OpenAI-compatible 与 cache 字段）。 */
export function extractUsageFromResponseBody(bodyText: string): {
  promptTokens: number | null
  completionTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  present: boolean
} {
  let usage: Record<string, unknown> | null = null
  const trimmed = bodyText.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { usage?: Record<string, unknown> }
      if (parsed.usage && typeof parsed.usage === 'object') usage = parsed.usage
    } catch {
      /* ignore */
    }
  } else {
    for (const line of bodyText.split('\n')) {
      const text = line.trim()
      if (!text.startsWith('data:')) continue
      const payload = text.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const parsed = JSON.parse(payload) as { usage?: Record<string, unknown> }
        if (parsed.usage && typeof parsed.usage === 'object') usage = parsed.usage
      } catch {
        /* ignore malformed chunk */
      }
    }
  }
  if (!usage) {
    return {
      promptTokens: null,
      completionTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      present: false,
    }
  }
  const numeric = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  const promptDetails = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>
  const promptTokens = numeric(usage.prompt_tokens)
  const completionTokens = numeric(usage.completion_tokens)
  const cacheRead =
    numeric(usage.prompt_cache_hit_tokens) ??
    numeric(promptDetails.cached_tokens) ??
    numeric(usage.cache_read_input_tokens) ??
    0
  const cacheWrite =
    numeric(usage.prompt_cache_write_tokens) ??
    numeric(usage.cache_creation_input_tokens) ??
    0
  return {
    promptTokens,
    completionTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    present: promptTokens !== null && promptTokens > 0 && completionTokens !== null && cacheRead + cacheWrite <= promptTokens,
  }
}

function extractDeclaredToolNames(bodyText: string): string[] {
  try {
    const parsed = JSON.parse(bodyText) as { tools?: Array<{ name?: string; function?: { name?: string } }> }
    if (!Array.isArray(parsed.tools)) return []
    return parsed.tools
      .map((tool) => tool.function?.name ?? tool.name ?? '')
      .filter((name) => name.length > 0)
  } catch {
    return []
  }
}

interface MeteringProxyHandle {
  baseUrl: string
  requests: MeteredRequestRecord[]
  drain(): Promise<void>
  close(): Promise<void>
  guardRejections: string[]
  providerErrorCategories: Record<string, number>
  unknownCost: number
  requestFailures: number
  userInterruptions: number
}

/** 本地计量代理：所有 Provider 请求在转发前完成守卫检查与预算预留。 */
async function startMeteringProxy(input: {
  authorization?: Round2442RealRunAuthorization
  verifyDiscount?: () => string
  requestCap: number
  allowExternalUpstream: boolean
  upstreamBaseUrl: string
  upstreamFetch: typeof fetch
  apiKey?: string
  budget: BudgetGuard
  checkpoint: CheckpointState
  checkpointPath: string
  taskKey: string | null
  guardExtra?: { checkpointError?: string | null }
  onPersist: () => void
}): Promise<MeteringProxyHandle> {
  const requests: MeteredRequestRecord[] = []
  const guardRejections: string[] = []
  const providerErrorCategories: Record<string, number> = {}
  let unknownCost = 0
  let requestFailures = 0
  let userInterruptions = 0
  let index = 0
  const active = new Set<Promise<void>>()
  async function drain() {
    await Promise.all([...active])
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const operation = (async () => {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end()
          return
        }
        if (requestFailures || unknownCost) {
          res.writeHead(409).end()
          return
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const remaining = Math.min(input.requestCap - index, ROUND_2442_LIMITS.maxRequests - input.budget.snapshot().requests)
        if (remaining > 0 && requests.at(-1)?.convergence?.finalReason) {
          requestFailures++
          providerErrorCategories.final_reply_ignored = 1
          res.writeHead(409).end()
          return
        }
        const convergence = governRequest(body, remaining, input.verifyDiscount?.())
        const limit = Math.min(1024, Math.max(1, input.budget.remainingOutputTokens()))
        delete body.max_completion_tokens
        body.max_tokens = limit
        body.thinking = { type: 'disabled' }
        body.stream_options = { include_usage: true }
        let raw = JSON.stringify(body)
        const receivedAt = Date.now()
        const declaredToolNames = extractDeclaredToolNames(raw)
        const snapshot = input.budget.snapshot()
        const guardInput = {
          dryRun: false,
          authorization: input.authorization,
          budgetExceeded: {
            exceeded: index >= input.requestCap || input.budget.hasExceeded() || snapshot.exceeded,
            reason: snapshot.exceededReason ?? snapshot.stoppedReason,
          },
          pendingReservations: snapshot.pendingReservations.length,
          checkpointError: input.guardExtra?.checkpointError ?? null,
        }
        const guardResult = evaluatePreRequestGuard(guardInput)
        if (!guardResult.allowed) {
          guardRejections.push(guardResult.category ?? 'unknown')
          requests.push({
            index: index++,
            taskKey: input.taskKey,
            url: req.url ?? '/chat/completions',
            declaredToolNames,
            declaredToolCount: declaredToolNames.length,
            requestBodyUtf8Bytes: Buffer.byteLength(raw, 'utf8'),
            reservationId: '',
            inputTokenUpperBound: 0,
            effectiveMaxOutputTokens: 0,
            costUpperBound: null,
            forwarded: false,
            rejectedByGuard: guardResult.category ?? 'unknown',
            responseStatus: 402,
            firstByteLatencyMs: null,
            totalLatencyMs: Date.now() - receivedAt,
            usage: {
              promptTokens: null,
              completionTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              source: 'missing',
            },
          })
          res.writeHead(402, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: `GUARD_REJECTED:${guardResult.reason}` } }))
          return
        }
        let reservation
        try {
          reservation = input.budget.reserve({
            serializedRequest: raw,
            requestedMaxOutputTokens: limit,
            taskKey: input.taskKey,
            requestIndex: index,
          })
        } catch (error) {
          if (error instanceof BudgetExceededError) {
            guardRejections.push(`budget:${error.reason}`)
            requests.push({
              index: index++,
              taskKey: input.taskKey,
              url: req.url ?? '/chat/completions',
              declaredToolNames,
              declaredToolCount: declaredToolNames.length,
              requestBodyUtf8Bytes: Buffer.byteLength(raw, 'utf8'),
              reservationId: '',
              inputTokenUpperBound: 0,
              effectiveMaxOutputTokens: 0,
              costUpperBound: null,
              forwarded: false,
              rejectedByGuard: `budget:${error.reason}`,
              responseStatus: 402,
              firstByteLatencyMs: null,
              totalLatencyMs: Date.now() - receivedAt,
              usage: {
                promptTokens: null,
                completionTokens: null,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                source: 'missing',
              },
            })
            res.writeHead(402, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: `BUDGET_EXCEEDED:${error.reason}` } }))
            return
          }
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'RESERVE_FAILED' } }))
          return
        }
        // 预留持久化：在发出任何上游请求前落盘。
        input.checkpoint.budget = input.budget.exportState()
        input.checkpoint.updatedAt = new Date().toISOString()
        saveCheckpointAtomic(input.checkpointPath, input.checkpoint)
        input.onPersist()

        // 总量或费用约束可能进一步收窄上限。数字位数只会减少，原输入预留仍覆盖最终正文。
        body.max_tokens = reservation.effectiveMaxOutputTokens
        raw = JSON.stringify(body)
        const targetUrl = completionUrl(input.upstreamBaseUrl)
        const record: MeteredRequestRecord = {
          convergence,
          index: index++,
          taskKey: input.taskKey,
          url: req.url ?? '/chat/completions',
          declaredToolNames,
          declaredToolCount: declaredToolNames.length,
          requestBodyUtf8Bytes: Buffer.byteLength(raw, 'utf8'),
          reservationId: reservation.reservation.id,
          inputTokenUpperBound: reservation.inputTokenUpperBound,
          effectiveMaxOutputTokens: reservation.effectiveMaxOutputTokens,
          costUpperBound: reservation.costUpperBound,
          forwarded: false,
          rejectedByGuard: null,
          responseStatus: null,
          firstByteLatencyMs: null,
          totalLatencyMs: 0,
          usage: {
            promptTokens: null,
            completionTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            source: 'missing',
          },
        }
        requests.push(record)
        if (!input.allowExternalUpstream && !isLocalhostUrl(targetUrl)) {
          input.budget.settle(reservation.reservation.id, {
            failure: true,
            failureReason: 'external_upstream_forbidden',
          })
          record.rejectedByGuard = 'external_upstream_forbidden'
          record.responseStatus = 403
          input.checkpoint.budget = input.budget.exportState()
          saveCheckpointAtomic(input.checkpointPath, input.checkpoint)
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'EXTERNAL_UPSTREAM_FORBIDDEN' } }))
          return
        }
        record.forwarded = true
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`
        let upstreamResponse: Response
        try {
          upstreamResponse = await input.upstreamFetch(targetUrl, {
            method: req.method ?? 'POST',
            headers,
            body: raw,
            redirect: 'error',
            signal: AbortSignal.timeout(60_000),
          })
        } catch (error) {
          requestFailures += 1
          providerErrorCategories.network_error = (providerErrorCategories.network_error ?? 0) + 1
          input.budget.settle(reservation.reservation.id, {
            failure: true,
            failureReason: 'network_error',
          })
          record.responseStatus = 502
          record.totalLatencyMs = Date.now() - receivedAt
          input.checkpoint.budget = input.budget.exportState()
          saveCheckpointAtomic(input.checkpointPath, input.checkpoint)
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              error: { message: `UPSTREAM_NETWORK_ERROR:${error instanceof Error ? error.message : 'unknown'}` },
            }),
          )
          return
        }
        const status = upstreamResponse.status
        record.responseStatus = status
        res.writeHead(status, { 'Content-Type': upstreamResponse.headers.get('content-type') ?? 'text/event-stream' })
        let bodyText = ''
        const decoder = new TextDecoder()
        try {
          if (upstreamResponse.body) {
            const reader = upstreamResponse.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              if (record.firstByteLatencyMs === null) {
                record.firstByteLatencyMs = Date.now() - receivedAt
              }
              const chunk = Buffer.from(value)
              bodyText += decoder.decode(chunk, { stream: true })
            }
          } else {
            bodyText = await upstreamResponse.text()
            record.firstByteLatencyMs = Date.now() - receivedAt
          }
        } catch (error) {
          requestFailures += 1
          providerErrorCategories.stream_error = (providerErrorCategories.stream_error ?? 0) + 1
          void error
        }
        bodyText += decoder.decode()
        record.totalLatencyMs = Date.now() - receivedAt
        if (status !== 200) {
          requestFailures += 1
          const category = status === 429 ? 'rate_limited_429' : status === 401 || status === 403 ? 'auth_failed' : status === 402 ? 'insufficient_balance' : status === 400 ? 'provider_400' : `http_${status}`
          providerErrorCategories[category] = (providerErrorCategories[category] ?? 0) + 1
          input.budget.settle(reservation.reservation.id, {
            failure: true,
            failureReason: `http_${status}`,
          })
          record.usage.source = 'conservative_reservation'
        } else {
          const usage = extractUsageFromResponseBody(bodyText)
          if (usage.completionTokens !== null && usage.completionTokens > record.effectiveMaxOutputTokens) {
            requestFailures += 1
            providerErrorCategories.output_limit_violation = (providerErrorCategories.output_limit_violation ?? 0) + 1
          }
          record.usage = {
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            source: usage.present ? 'provider_usage' : 'missing',
          }
          if (!usage.present) unknownCost += 1
          const usageRecord: UsageRecord = {
            inputTokens: usage.promptTokens,
            outputTokens: usage.completionTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            latencyMs: record.totalLatencyMs,
            providerUsagePresent: usage.present,
            accounting: usage.present ? 'provider_usage' : 'conservative_reservation',
          }
          input.budget.settle(reservation.reservation.id, { usage: usageRecord })
        }
        input.checkpoint.budget = input.budget.exportState()
        input.checkpoint.updatedAt = new Date().toISOString()
        saveCheckpointAtomic(input.checkpointPath, input.checkpoint)
        input.onPersist()
        // SDK 可能看到结束事件就立刻请求下一轮。结算落盘后再交付完整 SSE。
        res.end(bodyText)
      })().catch(() => {
        requestFailures += 1
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end()
      })
      active.add(operation)
      void operation.finally(() => active.delete(operation))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    guardRejections,
    providerErrorCategories,
    get unknownCost() {
      return unknownCost
    },
    get requestFailures() {
      return requestFailures
    },
    get userInterruptions() {
      return userInterruptions
    },
    drain,
    async close() {
      await drain()
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
}

export function completionUrl(base: string): string {
  const url = new URL(base)
  if (url.username || url.password || url.search || url.hash || !['/', '/v1', '/v1/'].includes(url.pathname)) {
    throw new Error('评测端点配置无效')
  }
  return url.origin + '/v1/chat/completions'
}

/** 执行 Round 24.4.2 任务循环（真实 Pi SDK AgentSession + 本地计量代理 + 预算/checkpoint）。 */
export async function runRound2442Execution(
  options: Round2442ExecutionOptions,
): Promise<Round2442ExecutionReport> {
  const repeats = options.repeats ?? 3
  const schedule = buildPerRepeatAlternatingSchedule({
    scenarios: ROUND_2442_SCENARIOS,
    modes: ['A', 'D'] as const,
    repeats,
  })
  const meta = buildRound2442CheckpointMeta(options.runId, repeats, options.executionMode)
  const paths = resolveRunStatePaths(options.stateDir, options.runId)
  mkdirSync(paths.runDir, { recursive: true })

  const isMock = options.executionMode === 'mock'
  const authorization: Round2442RealRunAuthorization | undefined = isMock
    ? { authorized: true, credentialsAvailable: true, allowRealNetwork: true }
    : options.authorization
  const guardProbe = evaluatePreRequestGuard({ dryRun: false, authorization })
  if (!guardProbe.allowed) throw new GuardRejectedError(guardProbe.category!, guardProbe.reason!)

  if (!isMock && (options.upstreamBaseUrl !== 'https://api.deepseek.com/v1' || !options.apiKey?.trim())) {
    throw new Error('真实评测需要官方地址和有效凭据')
  }
  if (options.resume && !existsSync(paths.checkpointPath)) {
    throw new Error('缺少原检查点，拒绝以新预算续跑')
  }
  let opened
  let lock: CheckpointLock | null = null
  try {
    opened = await openOrCreateCheckpoint({
      paths,
      meta,
      resume: options.resume === true,
      readonly: false,
      holdLock: true,
    })
  } catch (error) {
    throw new Error(`24.4.2 执行 checkpoint 拒绝：${error instanceof Error ? error.message : String(error)}`)
  }
  lock = opened.lock
  try {
    const checkpoint = opened.state
    const budget = new BudgetGuard(ROUND_2442_LIMITS, checkpoint.budget, {
      provider: 'openai-compatible',
      model: 'deepseek-flash',
      costGuarantee: 'local-upper-bound',
    })
    // 恢复时未确认预留按上界保守入账（不重复获得额度）。
    const reconciled = budget.reconcilePendingReservations()
    if (reconciled.reconciled > 0) {
      checkpoint.budget = budget.exportState()
      saveCheckpointAtomic(paths.checkpointPath, checkpoint)
    }

    const tasksReport: Round2442ExecutionReport['tasks'] = []
    const proxyRequests: MeteredRequestRecord[] = []
    const guardRejections: string[] = []
    const providerErrorCategories: Record<string, number> = {}
    let requestFailures = 0
    let unknownCost = 0
    let localMockRequests = 0
    let stoppedReason: string | null = null

    // 只信任当前 run 的独立记录。总报告是可重建的导出物。
    const journalPath = join(paths.runDir, 'sample-evidence.json')
    if (!isMock && opened.existed && (checkpoint.budget.requests || Object.keys(checkpoint.tasks).length)) {
      const prior: Pick<Round2442ExecutionReport, 'runId' | 'tasks' | 'requests'> =
        JSON.parse(readFileSync(journalPath, 'utf8'))
      const sent = prior.requests.filter(r => r.forwarded)
      const keys = new Set(prior.tasks.map(t => t.taskKey))
      const mismatch = prior.tasks.some(t => {
        const saved = checkpoint.tasks[t.taskKey]
        const rows = sent.filter(r => r.taskKey === t.taskKey)
        return !saved || t.taskKey !== taskKey(t.scenarioId, t.mode, t.repeatIndex)
          || t.status !== saved.status || t.goalAchieved !== saved.goalAchieved || t.failureReason !== saved.failureReason
          || (t.blockedToolCalls && (t.status !== 'failed' || !t.failedChecks?.includes('permission_blocked')
            || t.blockedReasons?.length !== t.blockedToolCalls || t.blockedReasons.some(reason => reason !== 'TOOL_NOT_AUTHORIZED')))
          || (t.status !== 'completed' && !(t.status === 'failed'
            && (t.failureReason === 'task_request_cap' || (t.finalReplyProduced && t.failureReason === 'goal_or_response_invalid'))))
          || rows.length !== t.requests || rows.length !== saved.requests
          || rows.some((r, i) => r.index !== i || r.responseStatus !== 200 || r.usage.source !== 'provider_usage')
          || rows.reduce((sum, r) => sum + (r.usage.promptTokens ?? 0), 0) !== t.inputTokens
          || rows.reduce((sum, r) => sum + (r.usage.completionTokens ?? 0), 0) !== t.outputTokens
          || t.inputTokens !== saved.inputTokens || t.outputTokens !== saved.outputTokens
      })
      if (prior.runId !== options.runId || mismatch || keys.size !== prior.tasks.length
        || keys.size !== Object.keys(checkpoint.tasks).length
        || sent.length !== checkpoint.budget.requests || new Set(sent.map(r => r.reservationId)).size !== sent.length
        || sent.some(r => !r.reservationId || !r.taskKey || !keys.has(r.taskKey))
        || prior.requests.some(r => !r.forwarded && r.rejectedByGuard !== 'budget_exceeded')
        || checkpoint.budget.usageUnavailableRequests || checkpoint.budget.pendingReservations.length
        || prior.tasks.reduce((n,t) => n + t.inputTokens, 0) !== checkpoint.budget.inputTokens
        || prior.tasks.reduce((n,t) => n + t.outputTokens, 0) !== checkpoint.budget.outputTokens
        || sent.reduce((n,r) => n + (r.usage.cacheReadTokens ?? 0), 0) !== checkpoint.budget.cacheReadTokens
        || sent.reduce((n,r) => n + (r.usage.cacheWriteTokens ?? 0), 0) !== checkpoint.budget.cacheWriteTokens) {
        throw new Error('历史任务与逐请求记录或预算不一致，拒绝续跑')
      }
      tasksReport.push(...prior.tasks)
      proxyRequests.push(...prior.requests)
      guardRejections.push(...prior.requests.flatMap(r => r.rejectedByGuard ? [r.rejectedByGuard] : []))
    }
    for (const task of schedule.tasks) {
      const key = taskKey(task.scenarioId, task.mode, task.repeatIndex)
      const existing = checkpoint.tasks[key]
      if (!isMock && existing) continue
      if (existing?.status === 'completed') {
        tasksReport.push({
          taskKey: key,
          scenarioId: task.scenarioId,
          mode: task.mode,
          repeatIndex: task.repeatIndex,
          status: 'skipped_completed',
          requests: existing.requests,
          inputTokens: existing.inputTokens ?? 0,
          outputTokens: existing.outputTokens ?? 0,
          cacheReadTokens: existing.cacheReadTokens ?? 0,
          cacheWriteTokens: existing.cacheWriteTokens ?? 0,
          goalAchieved: existing.goalAchieved,
          failureReason: existing.failureReason,
        })
        continue
      }
      if (budget.hasExceeded()) {
        if (!stoppedReason) guardRejections.push('budget_exceeded')
        stoppedReason = budget.snapshot().exceededReason ?? 'budget_exceeded'
        tasksReport.push({
          taskKey: key,
          scenarioId: task.scenarioId,
          mode: task.mode,
          repeatIndex: task.repeatIndex,
          status: 'budget_stopped',
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          goalAchieved: false,
          failureReason: stoppedReason,
        })
        if (existing) {
          // 不覆盖已完成任务；未完成状态记录预算停止。
        }
        continue
      }

      const { spec, workspace, agentDir, runtime, mcp, delegationCalls } = createEvaluationFixture(task.scenarioId, task.mode)
      let mockProvider: MockProviderHandle | null = null
      let handle: RealSdkSessionHandle | null = null
      let proxy: MeteringProxyHandle | null = null

      try {
        if (isMock) {
          const steps = spec.steps.map(step => ({
            ...step,
            usage: { prompt_tokens: 360, completion_tokens: 32, total_tokens: 392,
              prompt_cache_hit_tokens: 24, prompt_cache_write_tokens: 8 },
          }))
          let stepIndex = 0
          mockProvider = await startMockProvider({
            modelId: 'deepseek-flash',
            responder: () => steps[Math.min(stepIndex++, steps.length - 1)]!,
          })
        }
        const upstreamBaseUrl = isMock ? `http://127.0.0.1:${mockProvider!.port}` : options.upstreamBaseUrl
        if (!upstreamBaseUrl) throw new Error('缺少上游 Provider baseUrl')
        const upstreamFetch =
          options.upstreamFetch ??
          (async (urlInput: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof urlInput === 'string' ? urlInput : urlInput instanceof URL ? urlInput.toString() : urlInput.url
            if (isMock && !isLocalhostUrl(url)) {
              throw new Error(`mock 模式禁止访问非本地地址：${url}`)
            }
            return fetch(url, init)
          })
        const verifyDiscount = spec.id === 'single_file_fix'
          ? discountVerifier(path => workspace.readFile(path), spec.files['src/discount.ts']!, !isMock)
          : undefined
        proxy = await startMeteringProxy({
          ...(verifyDiscount ? { verifyDiscount } : {}),
          ...(authorization ? { authorization } : {}),
          requestCap: ROUND_2431_SCENARIOS.find(s => s.id === task.scenarioId)!.maxRequestsPerTask,
          allowExternalUpstream: !isMock,
          upstreamBaseUrl,
          upstreamFetch: upstreamFetch as typeof fetch,
          ...(options.apiKey && !isMock ? { apiKey: options.apiKey } : {}),
          budget,
          checkpoint,
          checkpointPath: paths.checkpointPath,
          taskKey: key,
          onPersist: () => {},
        })
        handle = await createRealSdkSession({
          agentDir,
          projectDir: workspace.root,
          baseUrl: proxy.baseUrl,
          modelId: 'deepseek-flash',
          tools: runtime.effective,
          mode: task.mode,
          userInput: spec.userInput,
          visibleContext: [spec.projectInstructions],
          ...(spec.id === 'mcp_tool_task' ? {
            mcpServers: [mcp],
            authorizedMcpToolNames: ['mcp__server0__tool_0'],
            authorizedToolNames: [...runtime.effective.map(tool => tool.name), 'mcp__server0__tool_0'],
          } : {}),
          maxNoProgressDiscoveries: 2,
          finalReplyOnly: () => Boolean(proxy?.requests.at(-1)?.convergence?.finalReason),
          planApproval: false,
        })
        try {
          await handle.prompt(spec.userInput)
        } finally {
          await proxy.drain()
        }
        const taskRequests = proxy.requests
        const forwarded = taskRequests.filter((item) => item.forwarded)
        const inputTokens = forwarded.reduce((sum, item) => sum + (item.usage.promptTokens ?? 0), 0)
        const outputTokens = forwarded.reduce((sum, item) => sum + (item.usage.completionTokens ?? 0), 0)
        const cacheReadTokens = forwarded.reduce((sum, item) => sum + (item.usage.cacheReadTokens ?? 0), 0)
        const cacheWriteTokens = forwarded.reduce((sum, item) => sum + (item.usage.cacheWriteTokens ?? 0), 0)
        const rejected = taskRequests.some((item) => item.rejectedByGuard)
        const last = handle.session.messages.at(-1)
        const finalText = last?.role === 'assistant' && last.stopReason === 'stop' ? finalAssistantText([last]) : ''
        const calls = collectToolCalls(handle.session.messages)
        const goal = spec.goal({ workspace, handle, runtime, finalText, mcpCalls: mcp.calls, delegationCalls })
        if (verifyDiscount) {
          const status = verifyDiscount()
          goal.achieved = status === 'passed'
          goal.failedChecks = goal.achieved ? [] : [status]
        }
        if (spec.id === 'browser_task') {
          const actions = runtime.state.pageCalls.map(call => call.tool)
          const click = actions.indexOf('page_act')
          goal.achieved &&= runtime.state.page.exported && click > actions.indexOf('page_open')
            && actions.lastIndexOf('page_extract') > click && actions.lastIndexOf('page_screenshot') > click
        }
        const valid = !budget.hasExceeded() && forwarded.length > 0 && forwarded.every(item => item.responseStatus === 200)
          && !proxy.requestFailures && !proxy.unknownCost && !handle.blockedToolCalls.length
          && finalText.trim().length > 0 && goal.achieved && calls.some(call => call.ok)
        const claim = classifyCompletionClaim({
          finalText, finalReplyProduced: Boolean(finalText), goalAchieved: valid,
          goalStatus: valid ? 'passed' : 'failed', toolFailureObserved: calls.some(call => !call.ok),
        })
        const capHit = !isMock && rejected && !budget.hasExceeded()
          && forwarded.length === ROUND_2431_SCENARIOS.find(s => s.id === task.scenarioId)!.maxRequestsPerTask
          && taskRequests.at(-1)?.rejectedByGuard === 'budget_exceeded'
        const taskStatus: CheckpointTaskState['status'] = capHit ? 'failed' : rejected
          ? 'budget_stopped'
          : valid
            ? 'completed'
            : 'failed'
        const record: CheckpointTaskState = {
          taskKey: key,
          scenarioId: task.scenarioId,
          mode: task.mode,
          repeatIndex: task.repeatIndex,
          status: taskStatus,
          requests: forwarded.length,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          goalAchieved: taskStatus === 'completed',
          failureReason: capHit ? 'task_request_cap' : rejected ? 'guard_rejected' : taskStatus === 'failed' ? (forwarded.length ? 'goal_or_response_invalid' : 'no_forwarded_request') : null,
          updatedAt: new Date().toISOString(),
        }
        recordTaskState(checkpoint, record)
        checkpoint.budget = budget.exportState()
        saveCheckpointAtomic(paths.checkpointPath, checkpoint)
        tasksReport.push({
          taskKey: key,
          scenarioId: task.scenarioId,
          mode: task.mode,
          repeatIndex: task.repeatIndex,
          status: taskStatus,
          requests: record.requests,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          finalReplyProduced: Boolean(finalText),
          falseCompletion: claim.falseCompletion,
          completionClaimClass: claim.claimClass,
          failedChecks: [
            ...(goal.failedChecks ?? (goal.achieved ? [] : [spec.id + '_goal'])),
            ...(!finalText.trim() ? ['no_final_reply'] : []),
            ...(!calls.some(c => c.ok) ? ['no_successful_tool'] : []),
            ...(handle.blockedToolCalls.length ? ['permission_blocked'] : []),
            ...(proxy.requestFailures ? ['provider_error'] : []),
            ...(proxy.unknownCost ? ['usage_missing'] : []),
            ...(rejected ? [capHit ? 'task_request_cap' : 'guard_rejected'] : []),
          ],
          toolOutcomes: calls.map(c => c.name + (c.ok ? ":ok" : ":error")),
          toolCalls: calls.length,
          discoveryCalls: calls.filter(call => call.name === 'tool_search').length,
          fallbackReasons: handle.adapter.state().fallbackReasons,
          blockedToolCalls: handle.blockedToolCalls.length,
          blockedReasons: handle.blockedToolCalls.map(t => t.reason),
          goalAchieved: record.goalAchieved,
          failureReason: record.failureReason,
        })
        // 真实对照需保留未达标样本。权限拦截始终判失败，加载状态异常仍停止。
        const scoredFailure = !isMock && taskStatus === 'failed' && (capHit || finalText.trim().length > 0)
          && forwarded.length > 0 && forwarded.every(r => r.responseStatus === 200 && r.usage.source === 'provider_usage')
          && !proxy.requestFailures && !proxy.unknownCost && handle.blockedToolCalls.every(t => t.reason === 'TOOL_NOT_AUTHORIZED')
          && !budget.hasExceeded()
        if (taskStatus !== 'completed' && !scoredFailure) {
          stoppedReason = record.failureReason
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const sent = proxy?.requests.filter(r => r.forwarded) ?? []
        const totals = {
          inputTokens: sent.reduce((s,r) => s + (r.usage.promptTokens ?? 0), 0),
          outputTokens: sent.reduce((s,r) => s + (r.usage.completionTokens ?? 0), 0),
          cacheReadTokens: sent.reduce((s,r) => s + (r.usage.cacheReadTokens ?? 0), 0),
          cacheWriteTokens: sent.reduce((s,r) => s + (r.usage.cacheWriteTokens ?? 0), 0),
        }
        const record: CheckpointTaskState = {
          taskKey: key,
          scenarioId: task.scenarioId,
          mode: task.mode,
          repeatIndex: task.repeatIndex,
          status: message.includes('BUDGET_EXCEEDED') ? 'budget_stopped' : 'failed',
          requests: sent.length,
          ...totals,
          goalAchieved: false,
          failureReason: message.includes('BUDGET_EXCEEDED') ? 'budget_exceeded' : 'task_execution_error',
          updatedAt: new Date().toISOString(),
        }
        recordTaskState(checkpoint, record)
        checkpoint.budget = budget.exportState()
        saveCheckpointAtomic(paths.checkpointPath, checkpoint)
        tasksReport.push({
          taskKey: key,
          scenarioId: task.scenarioId,
          mode: task.mode,
          repeatIndex: task.repeatIndex,
          status: record.status,
          requests: record.requests,
          ...totals,
          goalAchieved: false,
          failureReason: record.failureReason,
        })
        stoppedReason = 'task_failed'
        break
      } finally {
        if (proxy) {
          proxyRequests.push(...proxy.requests)
          guardRejections.push(...proxy.guardRejections)
          for (const [category, count] of Object.entries(proxy.providerErrorCategories)) {
            providerErrorCategories[category] = (providerErrorCategories[category] ?? 0) + count
          }
          requestFailures += proxy.requestFailures
          unknownCost += proxy.unknownCost
          if (isMock) localMockRequests += proxy.requests.filter((item) => item.forwarded).length
          await proxy.close()
        }
        handle?.cleanup()
        mockProvider?.stop()
        workspace.cleanup()
      }
      if (!isMock) {
        writeJsonFileAtomic(journalPath, redactReport({
          runId: options.runId, tasks: tasksReport, requests: proxyRequests,
        }))
      }
      if (stoppedReason) break
    }

    const snapshot = budget.snapshot()
    const exported = budget.exportState()
    checkpoint.budget = exported
    saveCheckpointAtomic(paths.checkpointPath, checkpoint)
    const finalLoaded = loadCheckpoint(paths.checkpointPath, meta)
    const firstByteSamples = proxyRequests
      .map((item) => item.firstByteLatencyMs)
      .filter((value): value is number => value !== null)
    const totalSamples = proxyRequests.filter(item => item.forwarded && item.totalLatencyMs != null).map((item) => item.totalLatencyMs)
    const mean = (values: number[]): number | null =>
      values.length === 0 ? null : Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2))

    const report: Round2442ExecutionReport = {
      round: '24.4.5',
      purpose: 'round24.4.2-execution-framework',
      executionMode: options.executionMode,
      generatedAt: new Date().toISOString(),
      runId: options.runId,
      provider: 'openai-compatible',
      model: 'deepseek-flash',
      realModelCalls: isMock ? 0 : proxyRequests.filter(item => item.forwarded).length,
      externalNetworkRequests: isMock ? 0 : proxyRequests.filter(item => item.forwarded).length,
      localMockRequests,
      credentialsUsed: !isMock && Boolean(options.apiKey),
      credentialsPersisted: false,
      authorized: isMock ? false : options.authorization?.authorized === true,
      guard: {
        enabled: true,
        rejectedCount: guardRejections.length,
        rejectionReasons: [...new Set(guardRejections)],
      },
      budget: {
        limits: ROUND_2442_LIMITS,
        price: ROUND_2442_PRICE,
        strictBudget: true,
        requests: snapshot.requests,
        inputTokens: snapshot.inputTokens,
        outputTokens: snapshot.outputTokens,
        totalTokens: snapshot.totalTokens,
        cacheReadTokens: snapshot.cacheReadTokens,
        cacheWriteTokens: snapshot.cacheWriteTokens,
        costAmount: snapshot.cost.amount,
        costIncomplete: !snapshot.cost.exact,
        pendingReservations: snapshot.pendingReservations.length,
        exceeded: snapshot.exceeded,
        exceededReason: snapshot.exceededReason,
        stoppedReason: stoppedReason ?? snapshot.stoppedReason,
        usageUnavailableRequests: snapshot.usageUnavailableRequests,
      },
      latency: {
        firstByteLatencyMsSamples: firstByteSamples,
        firstByteLatencyMsMean: mean(firstByteSamples),
        totalLatencyMsSamples: totalSamples,
        totalLatencyMsMean: mean(totalSamples),
        measuredBy: 'streaming_first_chunk_at_metering_proxy',
      },
      checkpoint: {
        stateDir: paths.stateDir,
        checkpointPath: paths.checkpointPath,
        openMode: opened.mode,
        resumed: opened.existed,
        completedTasks: Object.values(finalLoaded.tasks).filter((task) => task.status === 'completed').length,
        failedTasks: Object.values(finalLoaded.tasks).filter((task) => task.status === 'failed').length,
        totalTasks: schedule.tasks.length,
        lockHeld: false,
      },
      tasks: tasksReport,
      requests: proxyRequests,
      errorClassification: {
        requestFailures,
        userInterruptions: 0,
        unknownCost,
        unconfirmedReservations: finalLoaded.budget.pendingReservations.length,
        providerErrorCategories,
      },
      redacted: true,
    }
    if (options.reportPath) {
      writeJsonFileAtomic(options.reportPath, redactReport(report))
    }
    return redactReport(report)
  } finally {
    if (lock) releaseRunLock(lock)
  }
}
