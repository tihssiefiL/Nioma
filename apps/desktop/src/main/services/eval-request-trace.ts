/**
 * 评测隔离环境的请求来源追踪（仅 NIOMA_EVAL_STRICT_RETRY=1 的隔离评测启用）。
 *
 * 目的：
 * - 每个发往 Provider 的 HTTP 尝试都带 `x-nioma-eval-*` 元数据，录制代理 / Mock Provider
 *   据此区分正常初始请求、工具调用后的下一次请求、自动继续、SDK 自动重试、Provider 重试、
 *   网络重试与子 Agent 请求；
 * - 无法可靠判断时标记 unknown，绝不把未知来源默认算作正常主请求或伪造零重试；
 * - 该元数据只用于本地评测闸门，录制代理转发真实上游前会剥离这些头部。
 */
import { appendFileSync } from 'node:fs'

export const EVAL_TRACE_HEADER_PREFIX = 'x-nioma-eval-'
export const EVAL_TRACE_VERSION = '1'

export const EVAL_TRACE_HEADERS = {
  version: 'x-nioma-eval-version',
  run: 'x-nioma-eval-run',
  session: 'x-nioma-eval-session',
  agent: 'x-nioma-eval-agent',
  ownership: 'x-nioma-eval-ownership',
  kind: 'x-nioma-eval-kind',
  attempt: 'x-nioma-eval-attempt',
  intent: 'x-nioma-eval-intent',
  strict: 'x-nioma-eval-strict',
  finalAnswerOnly: 'x-nioma-eval-final-answer-only',
  toolsWithheld: 'x-nioma-eval-tools-withheld',
  remainingRequests: 'x-nioma-eval-remaining-requests',
} as const

export type EvalRequestKind =
  | 'initial'
  | 'user-turn'
  | 'tool-followup'
  | 'auto-continue'
  | 'sdk-auto-retry'
  | 'provider-retry'
  | 'network-retry'
  | 'unknown'

export type EvalRetryKind = 'sdk-auto-retry' | 'provider-retry' | 'network-retry' | 'unknown'

export interface EvalRequestTrace {
  runId?: string
  sessionId?: string
  agentId?: string
  ownership: 'main' | 'child'
  kind: EvalRequestKind
  /** 同一模型调用意图内的第几次 HTTP 尝试（1 = 首次）。 */
  attempt: number
  intent?: string
  strict?: boolean
  /** 本次请求是否处于 final-answer-only 阶段（仅由运行时预算感知写入的布尔观测）。 */
  finalAnswerOnly?: boolean
  /** 本次请求是否在发送前移除了工具声明。 */
  toolsWithheld?: boolean
  /** 发起本次请求时任务剩余模型请求次数（含本次）；UNKNOWN 时不写入。 */
  remainingRequests?: number | null
  /** 原始 kind 头部值（未知值时保留用于诊断）。 */
  rawKind?: string
}

export interface EvalTraceRecord {
  type: 'stream-call' | 'request-attempt' | 'attempt-response' | 'attempt-error' | 'auto-retry-event'
  at: number
  runId?: string
  sessionId?: string
  agentId?: string
  ownership: 'main' | 'child'
  intent?: string
  attempt?: number
  kind?: EvalRequestKind
  status?: number
  error?: string
  detail?: Record<string, unknown>
}

export function isRetryRequestKind(kind: EvalRequestKind): boolean {
  return kind === 'sdk-auto-retry' || kind === 'provider-retry' || kind === 'network-retry'
}

function normalizeKind(raw: string | undefined): EvalRequestKind {
  switch (raw) {
    case 'initial':
    case 'user-turn':
    case 'tool-followup':
    case 'auto-continue':
    case 'sdk-auto-retry':
    case 'provider-retry':
    case 'network-retry':
    case 'unknown':
      return raw
    default:
      return 'unknown'
  }
}

/** 从 HTTP 请求头中提取评测追踪元数据（只读 x-nioma-eval-*）。 */
export function extractEvalTraceHeaders(headers: Headers | Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (lower.startsWith(EVAL_TRACE_HEADER_PREFIX)) out[lower] = value
    })
    return out
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower.startsWith(EVAL_TRACE_HEADER_PREFIX) && typeof value === 'string') out[lower] = value
  }
  return out
}

/** 解析追踪头；缺少 kind/intent 时返回 null（表示该请求没有可验证的来源标记）。 */
export function parseEvalRequestTrace(headers: Record<string, string | undefined> | undefined): EvalRequestTrace | null {
  if (!headers) return null
  const pick = (name: keyof typeof EVAL_TRACE_HEADERS): string | undefined => {
    const headerName = EVAL_TRACE_HEADERS[name]
    const direct = headers[headerName]
    if (typeof direct === 'string' && direct.length > 0) return direct
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === headerName && typeof value === 'string' && value.length > 0) return value
    }
    return undefined
  }
  const rawKind = pick('kind')
  if (!rawKind) return null
  const attemptRaw = pick('attempt')
  const attempt = attemptRaw ? Number.parseInt(attemptRaw, 10) : 1
  const strict = pick('strict') === '1'
  const finalAnswerOnlyRaw = pick('finalAnswerOnly')
  const toolsWithheldRaw = pick('toolsWithheld')
  const remainingRaw = pick('remainingRequests')
  const remainingParsed =
    remainingRaw !== undefined && /^\d+$/.test(remainingRaw) ? Number.parseInt(remainingRaw, 10) : undefined
  const ownershipRaw = pick('ownership')
  const ownership: 'main' | 'child' = ownershipRaw === 'child' ? 'child' : 'main'
  const sessionId = pick('session')
  const agentId = pick('agent')
  const runId = pick('run')
  const intent = pick('intent')
  return {
    ownership,
    kind: normalizeKind(rawKind),
    attempt: Number.isFinite(attempt) && attempt >= 1 ? attempt : 1,
    ...(runId ? { runId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(intent ? { intent } : {}),
    ...(strict ? { strict: true } : {}),
    ...(finalAnswerOnlyRaw === '1'
      ? { finalAnswerOnly: true }
      : finalAnswerOnlyRaw === '0'
        ? { finalAnswerOnly: false }
        : {}),
    ...(toolsWithheldRaw === '1'
      ? { toolsWithheld: true }
      : toolsWithheldRaw === '0'
        ? { toolsWithheld: false }
        : {}),
    ...(remainingParsed !== undefined && Number.isFinite(remainingParsed)
      ? { remainingRequests: remainingParsed }
      : {}),
    rawKind,
  }
}

export function retryKindFromTracedRequest(trace: EvalRequestTrace): EvalRetryKind | null {
  if (trace.kind === 'sdk-auto-retry' || trace.kind === 'provider-retry' || trace.kind === 'network-retry') {
    return trace.kind
  }
  if (trace.attempt > 1) return 'unknown'
  return null
}

function messageRoleOfLast(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const role = (message as { role?: unknown }).role
  return typeof role === 'string' ? role : undefined
}

function roleFromContext(context: unknown): string | undefined {
  if (!context || typeof context !== 'object') return undefined
  const messages = (context as { messages?: unknown }).messages
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  return messageRoleOfLast(messages[messages.length - 1])
}

/**
 * 追踪控制器：由运行时维护（auto_retry_start 事件会设置 pending），
 * 也可直接被真实 Pi SDK 测试复用。
 */
export interface EvalTraceControl {
  sessionId: string
  agentId: string
  ownership: 'main' | 'child'
  runId?: string
  strictZeroRetry: boolean
  /** 已收到 Pi 的 auto_retry_start、尚未发起下一次请求。 */
  autoRetryPending?: boolean
  /** 追加写入评测追踪日志（可选；仅写本地隔离目录）。 */
  traceFile?: string
  onRecord?: (record: EvalTraceRecord) => void
  /** 运行时预算感知为下一次请求写入的只读观测提示（不写入请求正文）。 */
  requestHints?: {
    finalAnswerOnly?: boolean
    toolsWithheld?: boolean
    remainingRequests?: number | null
  }
}

type StreamFn = (
  model: unknown,
  context: unknown,
  options?: Record<string, unknown>,
) => unknown

interface AttemptState {
  index: number
  kind: EvalRequestKind
  lastStatus?: number
  lastNetworkError?: boolean
  lastErrorHadStatus?: boolean
}

function appendRecord(control: EvalTraceControl, record: EvalTraceRecord): void {
  if (control.traceFile) {
    try {
      appendFileSync(control.traceFile, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // 日志失败不影响模型请求，但诊断会缺少该条记录。
    }
  }
  control.onRecord?.(record)
}

export function classifyNextRequestKind(args: {
  context: unknown
  streamCallIndex: number
  autoRetryPending?: boolean
}): EvalRequestKind {
  if (args.autoRetryPending) return 'sdk-auto-retry'
  const role = roleFromContext(args.context)
  if (role === 'toolResult' || role === 'tool') return 'tool-followup'
  if (role === 'assistant') return 'auto-continue'
  if (role === 'user') {
    // 首轮用户消息记为 initial；同一会话后续用户回合记为 user-turn（都属于正常请求）。
    return args.streamCallIndex === 1 ? 'initial' : 'user-turn'
  }
  return 'unknown'
}

function headersWithTrace(base: HeadersInit | undefined, trace: Record<string, string>): Headers {
  const headers = new Headers(base)
  for (const [key, value] of Object.entries(trace)) headers.set(key, value)
  return headers
}

/**
 * 包装 Pi AgentSession 的 streamFunction：
 * - 每次模型调用（streamFunction 调用）生成一个意图序号并分类（initial/tool-followup/auto-continue/...）；
 * - 每次实际 fetch 尝试递增 attempt；同一意图内第二次及之后的尝试按上一次失败形态归类为
 *   provider-retry（HTTP 状态错误）或 network-retry（连接/网络异常），无法判断则 unknown；
 * - 通过注入 options.fetch 给每次 HTTP 尝试带上追踪头，不修改请求体。
 */
export function createEvalTracedStreamFunction(
  streamFn: StreamFn,
  control: EvalTraceControl,
): StreamFn {
  let streamCallIndex = 0
  return async (model, context, options = {}) => {
    streamCallIndex += 1
    const intentSeq = streamCallIndex
    const intent = `${control.runId ?? 'run'}-${control.sessionId}-${intentSeq}`
    const baseKind = classifyNextRequestKind({
      context,
      streamCallIndex: intentSeq,
      ...(control.autoRetryPending ? { autoRetryPending: true } : {}),
    })
    control.autoRetryPending = false
    appendRecord(control, {
      type: 'stream-call',
      at: Date.now(),
      ...(control.runId ? { runId: control.runId } : {}),
      sessionId: control.sessionId,
      agentId: control.agentId,
      ownership: control.ownership,
      intent,
      attempt: 0,
      kind: baseKind,
    })

    const state: AttemptState = { index: 0, kind: baseKind }
    const originalFetch = (options.fetch as typeof fetch | undefined) ?? globalThis.fetch
    const tracedFetch: typeof fetch = async (input, init) => {
      state.index += 1
      const attempt = state.index
      let kind = state.kind
      if (attempt > 1) {
        if (state.lastErrorHadStatus) kind = 'provider-retry'
        else if (state.lastNetworkError) kind = 'network-retry'
        else kind = 'unknown'
      }
      const hints = control.requestHints
      const trace: Record<string, string> = {
        [EVAL_TRACE_HEADERS.version]: EVAL_TRACE_VERSION,
        [EVAL_TRACE_HEADERS.session]: control.sessionId,
        [EVAL_TRACE_HEADERS.agent]: control.agentId,
        [EVAL_TRACE_HEADERS.ownership]: control.ownership,
        [EVAL_TRACE_HEADERS.kind]: kind,
        [EVAL_TRACE_HEADERS.attempt]: String(attempt),
        [EVAL_TRACE_HEADERS.intent]: intent,
        ...(control.runId ? { [EVAL_TRACE_HEADERS.run]: control.runId } : {}),
        ...(control.strictZeroRetry ? { [EVAL_TRACE_HEADERS.strict]: '1' } : {}),
        ...(typeof hints?.finalAnswerOnly === 'boolean'
          ? { [EVAL_TRACE_HEADERS.finalAnswerOnly]: hints.finalAnswerOnly ? '1' : '0' }
          : {}),
        ...(typeof hints?.toolsWithheld === 'boolean'
          ? { [EVAL_TRACE_HEADERS.toolsWithheld]: hints.toolsWithheld ? '1' : '0' }
          : {}),
        ...(typeof hints?.remainingRequests === 'number' && Number.isFinite(hints.remainingRequests)
          ? { [EVAL_TRACE_HEADERS.remainingRequests]: String(Math.max(0, Math.floor(hints.remainingRequests))) }
          : {}),
      }
      const nextInit: RequestInit = { ...(init ?? {}) }
      const baseHeaders =
        nextInit.headers ??
        (input instanceof Request ? input.headers : undefined)
      nextInit.headers = headersWithTrace(baseHeaders, trace)

      appendRecord(control, {
        type: 'request-attempt',
        at: Date.now(),
        ...(control.runId ? { runId: control.runId } : {}),
        sessionId: control.sessionId,
        agentId: control.agentId,
        ownership: control.ownership,
        intent,
        attempt,
        kind,
      })

      state.kind = kind
      try {
        const response = await originalFetch(input as RequestInfo, nextInit)
        state.lastStatus = response.status
        state.lastNetworkError = false
        // fetch 返回值只有 HTTP 状态；Provider 重试可能包在 SDK 内，网络异常则是抛错。
        state.lastErrorHadStatus = response.status >= 400
        appendRecord(control, {
          type: 'attempt-response',
          at: Date.now(),
          ...(control.runId ? { runId: control.runId } : {}),
          sessionId: control.sessionId,
          agentId: control.agentId,
          ownership: control.ownership,
          intent,
          attempt,
          kind,
          status: response.status,
        })
        return response
      } catch (error) {
        state.lastNetworkError = true
        state.lastErrorHadStatus = false
        appendRecord(control, {
          type: 'attempt-error',
          at: Date.now(),
          ...(control.runId ? { runId: control.runId } : {}),
          sessionId: control.sessionId,
          agentId: control.agentId,
          ownership: control.ownership,
          intent,
          attempt,
          kind,
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    }

    return streamFn(model, context, { ...options, fetch: tracedFetch })
  }
}

/** 解析 JSONL 追踪日志（测试与 runner 诊断用）。 */
export function parseEvalTraceJsonl(content: string): EvalTraceRecord[] {
  const out: EvalTraceRecord[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && 'type' in parsed) out.push(parsed as EvalTraceRecord)
    } catch {
      // 跳过损坏行
    }
  }
  return out
}
