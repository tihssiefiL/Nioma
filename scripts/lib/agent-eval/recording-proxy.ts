/**
 * 真实模型评测用的受控录制代理（只记录请求体，绝不记录 Authorization 等请求头）。
 *
 * Round 22.1 起代理同时承担请求级预算边界：
 * - 转发前调用 beforeRequest 闸门；拒绝时直接返回 429，不向上游转发（上游实际收到 0 请求）；
 * - 支持输出上限改写（把 max_tokens 等收敛到预算允许的上限）；
 * - 透明流式转发响应，同时解析 SSE / JSON 中的 Provider usage；
 * - 在响应结束、流中断、取消、上游异常时回调 onRequestComplete，由预算控制器完成结算/释放；
 * - 本机端口监听失败时同步抛错并带明确原因，避免未处理异常或长时间等待。
 */

import type { MockRequestRecord } from './types'
import {
  ResponseUsageCollector,
  type CapturedProviderUsage,
  type UsageParseContext,
} from './round22/usage-capture'
import { applyRequestOutputLimit, estimateTextTokens, TOOL_OVERHEAD_TOKENS } from './round22/token-estimate'
import { redactErrorSummary } from './round22/diagnostics'
import type { RequestDiagnostic, RequestTerminationEvidence } from './round22/types'
import {
  extractEvalTraceHeaders,
  parseEvalRequestTrace,
  EVAL_TRACE_HEADER_PREFIX,
} from '../../../apps/desktop/src/main/services/eval-request-trace'
import { serveLocalHttp, type LocalHttpServeOptions, type LocalHttpServerHandle } from './local-http-server'

export interface RecordingProxy {
  /** 替换渠道 baseUrl 用的代理地址（保留上游路径前缀）。 */
  baseUrl: string
  requests: MockRequestRecord[]
  /** 脱敏的逐请求诊断（请求序/类型/时间/首 Token/Token/费用/状态/工具/拒绝规则）。 */
  diagnostics: RequestDiagnostic[]
  stop(): void
  /** 等待所有已接受请求的结算回调完成（超时返回 false）。 */
  waitForIdle(timeoutMs?: number): Promise<boolean>
}

const SENSITIVE_KEY = /^(?:api[_-]?key|authorization|token|access[_-]?token|refresh[_-]?token|secret|password|passwd)$/i

/** 递归删除请求体中的敏感字段（浅层到深层对象 / 数组）。 */
export function redactRequestBody(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactRequestBody(item))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key)) continue
      out[key] = redactRequestBody(item)
    }
    return out
  }
  return value
}

export interface RequestGateResult {
  allowed: boolean
  reason?: string
  code?: string
  reservationId?: string
  reservedCostCny?: number | null
  requestKind?: string
  estimatedInputTokens?: number
  estimatedOutputTokens?: number
}

export interface ProxyRequestCompletion {
  index: number
  reservationId?: string
  providerRequestId?: string
  usage: CapturedProviderUsage | null
  outcome: 'completed' | 'error' | 'cancelled' | 'aborted'
  status?: number
  error?: string
  firstTokenLatencyMs?: number | null
  durationMs?: number
  finishReason?: string | null
  toolCallNames?: string[]
  requestKind?: string
  localRequestId?: string
  startedAt?: number
}

export interface ProxySettlementOutcome {
  settledCostCny?: number | null
  reservedCostCny?: number | null
  usageMissing?: boolean
  stopReason?: string
  code?: string
  taskStopped?: string
  costBasis?: string
  localEstimatedCostCny?: number | null
  providerReportedCostCny?: number | null
  providerListCostCny?: number | null
}

export type RecordingProxyServer = LocalHttpServerHandle

export type RecordingProxyServeOptions = LocalHttpServeOptions

export interface RecordingProxyOptions {
  /** 真实模型调用前的预算/授权闸门：返回不允许时直接 429，不向上游转发（不产生费用）。 */
  beforeRequest?: (info: {
    index: number
    path?: string
    bodyText: string
    body: Record<string, unknown> | null
    /** 评测运行时来源追踪头（仅 x-nioma-eval-*）。 */
    traceHeaders?: Record<string, string>
  }) => RequestGateResult | { allowed: boolean; reason?: string }
  /** 请求结束/失败/取消后的结算回调（同一请求最多调用一次）。 */
  onRequestComplete?: (info: ProxyRequestCompletion) => void | Promise<ProxySettlementOutcome | void>
  /** 若设置，会把实际发送给上游的请求体输出上限收敛到该值。 */
  outputTokenCap?: number
  /** Provider 上下文（用于扩展 usage/费用货币推断；不传则按未知严格处理）。 */
  usageContext?: UsageParseContext
  /** 任务标识（写入脱敏诊断记录）。 */
  taskId?: string
  /** 重复运行标识（写入脱敏诊断记录）。 */
  runId?: string
  /** 请求编号前缀（跨任务避免 proxy-req-1 冲突）；缺省 proxy。 */
  requestIdPrefix?: string
  /** 增量诊断回调：请求开始/被拒绝/完成时触发，便于执行中断后仍可诊断。 */
  onDiagnostic?: (
    diagnostic: RequestDiagnostic,
    event: 'started' | 'completed' | 'rejected',
  ) => void
  /** 测试可注入监听实现以模拟端口占用等失败；默认使用 Bun.serve（Node 回退 node:http）。 */
  serve?: (options: RecordingProxyServeOptions) => RecordingProxyServer
}

export function createRecordingProxy(upstreamBaseUrl: string, options: RecordingProxyOptions = {}): RecordingProxy {
  const upstream = new URL(upstreamBaseUrl)
  const requests: MockRequestRecord[] = []
  const diagnostics: RequestDiagnostic[] = []
  const emitDiagnostic = (
    diagnostic: RequestDiagnostic,
    event: 'started' | 'completed' | 'rejected',
  ): void => {
    if (!options.onDiagnostic) return
    try {
      options.onDiagnostic({ ...diagnostic }, event)
    } catch {
      // 诊断写入失败不阻断代理转发。
    }
  }
  const prefix = upstream.pathname.replace(/\/+$/, '')
  const serve = options.serve ?? serveLocalHttp
  const pendingCompletions = new Set<Promise<void>>()
  const completionResolvers = new Set<() => void>()
  let activeRequests = 0
  const activeFinishers = new Set<() => void>()
  const notifyIdle = (): void => {
    if (activeRequests > 0 || pendingCompletions.size > 0) return
    for (const resolve of [...completionResolvers]) resolve()
  }

  const trackCompletion = (callback: () => void | Promise<void>): void => {
    let promise: Promise<void>
    try {
      promise = Promise.resolve(callback())
    } catch {
      promise = Promise.resolve()
    }
    let wrapped: Promise<void>
    wrapped = promise
      .catch(() => undefined)
      .then(() => {
        pendingCompletions.delete(wrapped)
        notifyIdle()
      })
    pendingCompletions.add(wrapped)
  }

  let server: RecordingProxyServer
  try {
    server = serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req: Request) {
        const url = new URL(req.url)
        let rawBody = ''
        let bodyText = ''
        let body: Record<string, unknown> | null = null
        try {
          const raw = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text()
          rawBody = raw
          let parsed: unknown = null
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = null
          }
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = redactRequestBody(parsed) as Record<string, unknown>
            bodyText = JSON.stringify(body)
          } else {
            bodyText = raw
          }
        } catch (error) {
          return new Response(
            JSON.stringify({
              error: {
                message: `PROXY_BODY_READ_ERROR: ${error instanceof Error ? error.message : String(error)}`,
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }

        const index = requests.length
        const startedAt = Date.now()
        const prefix = (options.requestIdPrefix ?? 'proxy').replace(/[^A-Za-z0-9._-]/g, '_') || 'proxy'
        const localRequestId = `${prefix}-req-${index + 1}`
        const traceHeaders = extractEvalTraceHeaders(req.headers)
        const trace = parseEvalRequestTrace(traceHeaders)
        const requestKind = trace?.kind ?? 'unknown'
        const requestType =
          body && typeof body.stream === 'boolean'
            ? body.stream
              ? 'stream'
              : 'json'
            : 'unknown'
        const rawToolDefs =
          body && typeof body === 'object'
            ? (Array.isArray(body.tools)
                ? body.tools
                : Array.isArray(body.functions)
                  ? body.functions
                  : undefined)
            : undefined
        const exposedToolCount = Array.isArray(rawToolDefs) ? rawToolDefs.length : 0
        const toolDeclarationsIncluded = exposedToolCount > 0
        let toolSchemaEstimatedTokens = 0
        if (rawToolDefs !== undefined) {
          try {
            const serialized = JSON.stringify(rawToolDefs)
            toolSchemaEstimatedTokens =
              exposedToolCount > 0
                ? estimateTextTokens(serialized) + exposedToolCount * TOOL_OVERHEAD_TOKENS
                : 0
          } catch {
            toolSchemaEstimatedTokens = 0
          }
        }
        const baseDiagnostic: RequestDiagnostic = {
          requestId: localRequestId,
          localRequestId,
          sequence: index + 1,
          ...(options.taskId ? { taskId: options.taskId } : {}),
          ...(options.runId ? { runId: options.runId } : {}),
          requestKind,
          requestType,
          startedAt,
          exposedToolCount,
          toolDeclarationsIncluded,
          toolSchemaEstimatedTokens,
          ...(typeof trace?.finalAnswerOnly === 'boolean' ? { finalAnswerOnly: trace.finalAnswerOnly } : {}),
          ...(typeof trace?.toolsWithheld === 'boolean' ? { toolsWithheld: trace.toolsWithheld } : {}),
          ...(trace?.remainingRequests !== undefined ? { remainingRequests: trace.remainingRequests } : {}),
        }
        const gate = options.beforeRequest?.({
          index,
          path: url.pathname,
          bodyText,
          body,
          ...(Object.keys(traceHeaders).length > 0 ? { traceHeaders } : {}),
        })
        if (gate && !gate.allowed) {
          const rejected: RequestDiagnostic = {
            ...baseDiagnostic,
            ...(gate.estimatedInputTokens !== undefined
              ? { estimatedInputTokens: gate.estimatedInputTokens }
              : {}),
            ...(gate.estimatedOutputTokens !== undefined
              ? { estimatedOutputTokens: gate.estimatedOutputTokens }
              : {}),
            completedAt: Date.now(),
            durationMs: Math.max(0, Date.now() - startedAt),
            upstreamStatus: 0,
            outcome: 'rejected-before-upstream',
            budgetOutcome: 'rejected-before-upstream',
            followupRejected: requestKind === 'tool-followup',
            rejectionReason: redactErrorSummary(gate.reason ?? '预算上限'),
            rejectionRule: gate.code ?? 'BUDGET_GATE_REJECTED',
            termination: {
              phase: 'before-upstream',
              terminalEventSeen: false,
              doneMarkerSeen: false,
              upstreamFinished: false,
              closeCause: 'budget-rejected',
              bytesForwarded: 0,
              usageCaptured: false,
              proxyOutcome: 'rejected-before-upstream',
            },
          }
          diagnostics.push(rejected)
          emitDiagnostic(rejected, 'rejected')
          return new Response(JSON.stringify({ error: { message: `BUDGET_STOP: ${gate.reason ?? '预算上限'}` } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        const reservationId = gate && 'reservationId' in gate ? gate.reservationId : undefined
        const reservedCostCny = gate && 'reservedCostCny' in gate ? gate.reservedCostCny : undefined
        const diagnostic: RequestDiagnostic = {
          ...baseDiagnostic,
          ...(gate && 'estimatedInputTokens' in gate && gate.estimatedInputTokens !== undefined
            ? { estimatedInputTokens: gate.estimatedInputTokens }
            : {}),
          ...(gate && 'estimatedOutputTokens' in gate && gate.estimatedOutputTokens !== undefined
            ? { estimatedOutputTokens: gate.estimatedOutputTokens }
            : {}),
          ...(reservedCostCny !== undefined ? { budgetReservationCny: reservedCostCny } : {}),
        }
        diagnostics.push(diagnostic)
        emitDiagnostic(diagnostic, 'started')

        // 输出上限改写：实际发送与记录的请求体保持一致（仍做敏感字段脱敏记录）。
        let forwardedBody = rawBody
        let forwardBodyText = bodyText
        let forwardBody = body
        if (options.outputTokenCap !== undefined && rawBody) {
          const limited = applyRequestOutputLimit(rawBody, options.outputTokenCap, url.pathname)
          if (limited.applied) {
            forwardedBody = limited.bodyText
            try {
              const parsed = JSON.parse(limited.bodyText) as unknown
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                forwardBody = redactRequestBody(parsed) as Record<string, unknown>
                forwardBodyText = JSON.stringify(forwardBody)
              } else {
                forwardBody = null
                forwardBodyText = limited.bodyText
              }
            } catch {
              forwardBody = null
              forwardBodyText = limited.bodyText
            }
          }
        }

        requests.push({ index, raw: forwardedBody, bodyText: forwardBodyText, body: forwardBody, receivedAt: Date.now() })
        activeRequests += 1

        let completed = false
        let collector: ResponseUsageCollector | null = null
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
        let abortListener: (() => void) | null = null
        let cancelFinish: (() => void) | undefined
        let bytesForwarded = 0
        let upstreamFinished = false
        let activeCloseCause: RequestTerminationEvidence['closeCause'] = 'none'
        const finish = (
          outcome: ProxyRequestCompletion['outcome'],
          status?: number,
          error?: string,
          closeCause?: RequestTerminationEvidence['closeCause'],
        ): void => {
          if (completed) return
          completed = true
          activeRequests = Math.max(0, activeRequests - 1)
          if (cancelFinish) activeFinishers.delete(cancelFinish)
          if (abortListener) {
            try {
              req.signal.removeEventListener('abort', abortListener)
            } catch {
              // ignore
            }
          }
          const completedAt = Date.now()
          const captured = collector?.finish()
          const usage = captured?.usage ?? null
          const firstTokenLatencyMs =
            captured?.firstTokenAt !== undefined ? Math.max(0, captured.firstTokenAt - startedAt) : null
          const providerRequestId = captured?.providerRequestId
          const terminalEventSeen = Boolean(
            captured?.sawTerminalEvent || captured?.finishReason || captured?.sawDoneMarker,
          )
          const phase: RequestTerminationEvidence['phase'] =
            outcome === 'completed' || upstreamFinished
              ? 'after-end'
              : terminalEventSeen
                ? 'after-terminal'
                : collector !== null
                  ? 'streaming'
                  : 'before-headers'
          const resolvedCloseCause: RequestTerminationEvidence['closeCause'] =
            closeCause ??
            (outcome === 'completed'
              ? 'upstream-end'
              : outcome === 'rejected-before-upstream'
                ? 'budget-rejected'
                : closeCause ?? activeCloseCause)
          const termination: RequestTerminationEvidence = {
            phase,
            terminalEventSeen,
            doneMarkerSeen: Boolean(captured?.sawDoneMarker),
            ...(captured?.finishReason ? { finishReasonObserved: captured.finishReason } : {}),
            toolCallsObserved: captured?.toolCallNames?.length ?? 0,
            textObserved: Boolean(captured?.sawTextContent),
            upstreamFinished,
            consumerClosed: resolvedCloseCause === 'client-abort' || resolvedCloseCause === 'stream-cancel',
            closeCause: resolvedCloseCause,
            bytesForwarded,
            usageCaptured: Boolean(usage),
            proxyOutcome: outcome,
          }
          const info: ProxyRequestCompletion = {
            index,
            ...(reservationId ? { reservationId } : {}),
            ...(providerRequestId ? { providerRequestId } : {}),
            usage,
            outcome,
            ...(status !== undefined ? { status } : {}),
            ...(error ? { error: redactErrorSummary(error) } : {}),
            firstTokenLatencyMs,
            durationMs: Math.max(0, completedAt - startedAt),
            finishReason: captured?.finishReason ?? null,
            toolCallNames: captured?.toolCallNames ?? [],
            requestKind,
            localRequestId,
            startedAt,
          }
          if (providerRequestId) diagnostic.requestId = providerRequestId
          diagnostic.completedAt = completedAt
          diagnostic.durationMs = info.durationMs ?? null
          diagnostic.firstTokenLatencyMs = firstTokenLatencyMs
          diagnostic.upstreamStatus = status ?? null
          diagnostic.finishReason = captured?.finishReason ?? null
          diagnostic.toolCallNames = captured?.toolCallNames ?? []
          diagnostic.toolExecutions = (captured?.toolCallNames ?? []).map((name) => ({
            name,
            success: 'UNKNOWN' as const,
            durationMs: null,
          }))
          diagnostic.outcome = outcome
          diagnostic.termination = termination
          if (error) diagnostic.error = redactErrorSummary(error)
          if (usage) {
            diagnostic.inputTokens = usage.inputTokens
            diagnostic.outputTokens = usage.outputTokens
            diagnostic.reasoningTokens = usage.reasoningTokens
            diagnostic.cacheReadTokens = usage.cacheReadTokens
            diagnostic.cacheWriteTokens = usage.cacheWriteTokens
            if (usage.cacheWrite5mTokens !== undefined) {
              diagnostic.cacheWrite5mTokens = usage.cacheWrite5mTokens
            }
            if (usage.cacheWrite1hTokens !== undefined) {
              diagnostic.cacheWrite1hTokens = usage.cacheWrite1hTokens
            }
            if (usage.meteringValues && Object.keys(usage.meteringValues).length > 0) {
              diagnostic.meteringValues = usage.meteringValues
            }
            const reports = usage.costInfo?.reports ?? []
            const reported = reports.find((item) => item.source === 'provider-reported')
            const list = reports.find((item) => item.source === 'provider-list-price')
            diagnostic.costSource = reported?.source ?? (reports.length > 0 ? reports[0]!.source : 'unknown')
            diagnostic.costCurrency = reported?.currency ?? 'UNKNOWN'
            diagnostic.costAmount = reported?.amount ?? null
            diagnostic.costCny = usage.providerCostCny ?? null
            diagnostic.localEstimatedCostCny = diagnostic.localEstimatedCostCny ?? null
            diagnostic.providerListCost = list ?? null
            diagnostic.subscriptionAllowance = usage.costInfo?.allowance ?? null
            if (usage.unknownBillingItems && usage.unknownBillingItems.length > 0) {
              diagnostic.unknownBillingItems = usage.unknownBillingItems
            }
            const unknownDiagnostics =
              usage.unknownBillingDiagnostics ?? usage.costInfo?.unknownBillingDiagnostics
            if (unknownDiagnostics && unknownDiagnostics.length > 0) {
              diagnostic.unknownBillingDiagnostics = unknownDiagnostics
            }
          }
          const complete = async (): Promise<void> => {
            if (options.onRequestComplete) {
              const result = await options.onRequestComplete(info)
              if (result) {
                if (result.settledCostCny !== undefined) diagnostic.budgetSettlementCny = result.settledCostCny
                if (result.reservedCostCny !== undefined) diagnostic.budgetReservationCny = result.reservedCostCny
                if (result.localEstimatedCostCny !== undefined) {
                  diagnostic.localEstimatedCostCny = result.localEstimatedCostCny
                }
                if (result.providerReportedCostCny !== undefined) {
                  diagnostic.costCny = result.providerReportedCostCny
                }
                if (result.costBasis === 'local-price-estimate' && result.settledCostCny !== undefined) {
                  diagnostic.costSource = 'local-price-estimate'
                  diagnostic.costCurrency = 'CNY'
                  diagnostic.costAmount = result.settledCostCny
                  diagnostic.costCny = result.settledCostCny
                }
                diagnostic.budgetOutcome = result.usageMissing
                  ? 'settled-usage-missing'
                  : outcome === 'completed'
                    ? 'settled'
                    : `settled-${outcome}`
                if (result.stopReason) diagnostic.notes = [...(diagnostic.notes ?? []), `预算停止：${result.stopReason}`]
                if (result.code) diagnostic.rejectionRule = diagnostic.rejectionRule ?? result.code
                if (result.costBasis) diagnostic.costSource = result.costBasis as RequestDiagnostic['costSource']
              } else {
                diagnostic.budgetOutcome = outcome === 'completed' ? 'settled' : `settled-${outcome}`
              }
            }
            emitDiagnostic(diagnostic, 'completed')
          }
          trackCompletion(complete)
          notifyIdle()
        }
        cancelFinish = () => finish('cancelled', undefined, '代理停止', 'proxy-stop')
        activeFinishers.add(cancelFinish)

        // 透明转发：路径保持原样（渠道 baseUrl 是 代理地址 + 上游路径前缀）。
        const target = `${upstream.origin}${url.pathname}${url.search}`
        const headers = new Headers()
        req.headers.forEach((value, key) => {
          const lower = key.toLowerCase()
          if (lower === 'host' || lower === 'content-length') return
          // 评测来源追踪头只在本地闸门使用，绝不泄漏给真实上游。
          if (lower.startsWith(EVAL_TRACE_HEADER_PREFIX)) return
          headers.set(key, value)
        })
        const init: RequestInit = { method: req.method, headers, signal: req.signal }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          // 转发（可能已限制输出上限的）请求体；保证上游拿到完整内容。
          init.body = forwardedBody
        }
        let upstreamResponse: Response
        try {
          upstreamResponse = await fetch(target, init)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const aborted = req.signal.aborted
          finish(aborted ? 'cancelled' : 'error', undefined, message, aborted ? 'client-abort' : 'upstream-error')
          return new Response(JSON.stringify({ error: { message: `PROXY_UPSTREAM_ERROR: ${message}` } }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          })
        }

        const responseHeaders = new Headers()
        upstreamResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase()
          if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding') {
            return
          }
          responseHeaders.set(key, value)
        })

        if (!upstreamResponse.body) {
          finish('completed', upstreamResponse.status)
          return new Response(null, {
            status: upstreamResponse.status,
            statusText: upstreamResponse.statusText,
            headers: responseHeaders,
          })
        }

        collector = new ResponseUsageCollector({ usageContext: options.usageContext })
        reader = upstreamResponse.body.getReader()
        abortListener = () => {
          if (completed) return
          activeCloseCause = 'client-abort'
          finish('aborted', upstreamResponse.status, '客户端请求已中止', 'client-abort')
          try {
            void reader?.cancel('request-aborted').catch(() => undefined)
          } catch {
            // ignore
          }
        }
        try {
          req.signal.addEventListener('abort', abortListener, { once: true })
        } catch {
          // ignore
        }

        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader!.read()
              if (done) {
                upstreamFinished = true
                finish('completed', upstreamResponse.status, undefined, 'upstream-end')
                controller.close()
                return
              }
              if (value) {
                collector!.feed(value)
                controller.enqueue(value)
                bytesForwarded += value.byteLength
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              const cause = req.signal.aborted ? 'client-abort' : 'upstream-error'
              activeCloseCause = cause
              finish(req.signal.aborted ? 'cancelled' : 'error', upstreamResponse.status, message, cause)
              try {
                controller.error(error)
              } catch {
                // ignore
              }
            }
          },
          async cancel(reason) {
            activeCloseCause = 'stream-cancel'
            finish(
              'cancelled',
              upstreamResponse.status,
              typeof reason === 'string' ? reason : '响应流被取消',
              'stream-cancel',
            )
            try {
              await reader!.cancel(reason)
            } catch {
              // ignore
            }
          },
        })

        return new Response(stream, {
          status: upstreamResponse.status,
          statusText: upstreamResponse.statusText,
          headers: responseHeaders,
        })
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`录制代理本机端口监听失败（127.0.0.1:0）：${message}`, { cause: error })
  }

  const proxyBaseUrl = `${server.url.origin}${prefix}`
  return {
    baseUrl: proxyBaseUrl,
    requests,
    diagnostics,
    stop() {
      for (const finish of [...activeFinishers]) {
        try {
          finish()
        } catch {
          // ignore
        }
      }
      activeFinishers.clear()
      try {
        server.stop(true)
      } catch {
        // 已停止。
      }
    },
    waitForIdle(timeoutMs = 2000) {
      if (activeRequests === 0 && pendingCompletions.size === 0) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        let settled = false
        const done = (value: boolean): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          completionResolvers.delete(check)
          resolve(value)
        }
        const check = (): void => {
          if (activeRequests === 0 && pendingCompletions.size === 0) done(true)
        }
        completionResolvers.add(check)
        const timer = setTimeout(() => done(activeRequests === 0 && pendingCompletions.size === 0), timeoutMs)
      })
    },
  }
}
