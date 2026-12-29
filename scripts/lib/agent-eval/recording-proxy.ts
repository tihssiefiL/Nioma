/**
 * 真实模型评测用的受控录制代理（只记录请求体，绝不记录 Authorization 等请求头）。
 *
 * 隔离 home 的渠道 `baseUrl` 被改写到本代理；代理把请求透明转发给真实上游并把
 * 响应流式回传。这样 C1 等用例可以在真实模型模式下断言「最终发送给模型的上下文」
 * （系统提示 / 记忆区块），而不需要读取模型凭据。
 *
 * 请求体在记录前做脱敏：删除 api_key / authorization / token / secret / password
 * 之类的字段。记录只保存在内存里（与 mock 服务器的 requests 同结构），不落盘。
 */

import type { MockRequestRecord } from './types'

export interface RecordingProxy {
  /** 替换渠道 baseUrl 用的代理地址（保留上游路径前缀）。 */
  baseUrl: string
  requests: MockRequestRecord[]
  stop(): void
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

export interface RecordingProxyOptions {
  /** 真实模型调用前的预算/授权闸门：返回不允许时直接 429，不向上游转发（不产生费用）。 */
  beforeRequest?: (info: { index: number; bodyText: string; body: Record<string, unknown> | null }) => {
    allowed: boolean
    reason?: string
  }
}

export function createRecordingProxy(upstreamBaseUrl: string, options: RecordingProxyOptions = {}): RecordingProxy {
  const upstream = new URL(upstreamBaseUrl)
  const requests: MockRequestRecord[] = []
  const prefix = upstream.pathname.replace(/\/+$/, '')

  const server = (globalThis as unknown as {
    Bun: {
      serve: (options: {
        hostname: string
        port: number
        fetch: (req: Request) => Promise<Response>
      }) => { url: URL; stop: (closeActiveConnections?: boolean) => void }
    }
  }).Bun.serve({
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
      } catch {
        bodyText = ''
      }
      const gate = options.beforeRequest?.({ index: requests.length, bodyText, body })
      if (gate && !gate.allowed) {
        return new Response(JSON.stringify({ error: { message: `BUDGET_STOP: ${gate.reason ?? '预算上限'}` } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const index = requests.length
      requests.push({ index, raw: bodyText, bodyText, body, receivedAt: Date.now() })

      // 透明转发：路径保持原样（渠道 baseUrl 是 代理地址 + 上游路径前缀）。
      const target = `${upstream.origin}${url.pathname}${url.search}`
      const headers = new Headers()
      req.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'host' || key.toLowerCase() === 'content-length') return
        headers.set(key, value)
      })
      const init: RequestInit = { method: req.method, headers, signal: req.signal }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // 转发原始请求体（不是脱敏后的记录副本），保证上游拿到的请求不被改动。
        init.body = rawBody
      }
      const upstreamResponse = await fetch(target, init)
      const responseHeaders = new Headers()
      upstreamResponse.headers.forEach((value, key) => {
        const lower = key.toLowerCase()
        if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding') {
          return
        }
        responseHeaders.set(key, value)
      })
      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      })
    },
  })

  const proxyBaseUrl = `${server.url.origin}${prefix}`
  return {
    baseUrl: proxyBaseUrl,
    requests,
    stop() {
      try {
        server.stop(true)
      } catch {
        // 已停止。
      }
    },
  }
}
