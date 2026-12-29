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
} from './round22/usage-capture'
import { applyRequestOutputLimit } from './round22/token-estimate'
import { extractEvalTraceHeaders, EVAL_TRACE_HEADER_PREFIX } from '../../../apps/desktop/src/main/services/eval-request-trace'
import { serveLocalHttp, type LocalHttpServeOptions, type LocalHttpServerHandle } from './local-http-server'

export interface RecordingProxy {
  /** 替换渠道 baseUrl 用的代理地址（保留上游路径前缀）。 */
  baseUrl: string
  requests: MockRequestRecord[]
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
  reservationId?: string
}

export interface ProxyRequestCompletion {
  index: number
  reservationId?: string
  providerRequestId?: string
  usage: CapturedProviderUsage | null
  outcome: 'completed' | 'error' | 'cancelled' | 'aborted'
  status?: number
  error?: string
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
  onRequestComplete?: (info: ProxyRequestCompletion) => void | Promise<void>
  /** 若设置，会把实际发送给上游的请求体输出上限收敛到该值。 */
  outputTokenCap?: number
  /** 测试可注入监听实现以模拟端口占用等失败；默认使用 Bun.serve（Node 回退 node:http）。 */
  serve?: (options: RecordingProxyServeOptions) => RecordingProxyServer
}

export function createRecordingProxy(upstreamBaseUrl: string, options: RecordingProxyOptions = {}): RecordingProxy {
  const upstream = new URL(upstreamBaseUrl)
  const requests: MockRequestRecord[] = []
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
        const traceHeaders = extractEvalTraceHeaders(req.headers)
        const gate = options.beforeRequest?.({
          index,
          path: url.pathname,
          bodyText,
          body,
          ...(Object.keys(traceHeaders).length > 0 ? { traceHeaders } : {}),
        })
        if (gate && !gate.allowed) {
          return new Response(JSON.stringify({ error: { message: `BUDGET_STOP: ${gate.reason ?? '预算上限'}` } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        const reservationId = gate && 'reservationId' in gate ? gate.reservationId : undefined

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
        const finish = (
          outcome: ProxyRequestCompletion['outcome'],
          status?: number,
          error?: string,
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
          const captured = collector?.finish()
          const info: ProxyRequestCompletion = {
            index,
            ...(reservationId ? { reservationId } : {}),
            ...(captured?.usage ? { usage: captured.usage } : { usage: null }),
            ...(captured?.providerRequestId ? { providerRequestId: captured.providerRequestId } : {}),
            outcome,
            ...(status !== undefined ? { status } : {}),
            ...(error ? { error } : {}),
          }
          if (options.onRequestComplete) trackCompletion(() => options.onRequestComplete!(info))
          notifyIdle()
        }
        cancelFinish = () => finish('cancelled', undefined, '代理停止')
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
          finish(aborted ? 'cancelled' : 'error', undefined, message)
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

        collector = new ResponseUsageCollector()
        reader = upstreamResponse.body.getReader()
        abortListener = () => {
          if (completed) return
          finish('aborted', upstreamResponse.status, '客户端请求已中止')
          try {
            void reader?.cancel('request-aborted')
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
                finish('completed', upstreamResponse.status)
                controller.close()
                return
              }
              if (value) {
                collector!.feed(value)
                controller.enqueue(value)
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              finish(req.signal.aborted ? 'cancelled' : 'error', upstreamResponse.status, message)
              try {
                controller.error(error)
              } catch {
                // ignore
              }
            }
          },
          async cancel(reason) {
            finish('cancelled', upstreamResponse.status, typeof reason === 'string' ? reason : '响应流被取消')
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
