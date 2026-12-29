/**
 * 可脚本化的 OpenAI 兼容 SSE mock 模型服务器。
 *
 * 复用 scripts/e2e-turn-actions.ts 已验证的机制：临时 home 的渠道改成
 * `provider: 'openai-compatible'` + 本地 `baseUrl`，真实 Electron 应用 +
 * 真实 Agent 运行时 + 真实工具在不调用真实模型的情况下被脚本驱动。
 *
 * 这里只负责「记录每个请求体」和「按脚本回放响应」；不执行任何断言。
 */

import type { MockRequestRecord, MockResponder, MockStep } from './types'
import {
  normalizeMockUsage,
  type CapturedProviderUsage,
  type UsageParseContext,
} from './round22/usage-capture'
import { extractEvalTraceHeaders, EVAL_TRACE_HEADER_PREFIX } from '../../../apps/desktop/src/main/services/eval-request-trace'
import { serveLocalHttp, type LocalHttpServeOptions, type LocalHttpServerHandle } from './local-http-server'

export type { MockRequestRecord }

/** 生成一次模型响应的 SSE 文本（纯函数，便于单测）。 */
export function buildSseBody(step: MockStep, index: number): string {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string =>
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-eval-${index}`,
      object: 'chat.completion.chunk',
      model: 'nioma-eval-mock',
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) +
    '\n\n'
  const usageChunk = (usage: Record<string, unknown> | undefined): string =>
    usage
      ? 'data: ' +
        JSON.stringify({
          id: `chatcmpl-eval-${index}`,
          object: 'chat.completion.chunk',
          model: 'nioma-eval-mock',
          created: 1,
          choices: [],
          usage,
        }) +
        '\n\n'
      : ''

  if (step.type === 'text') {
    return (
      chunk({ role: 'assistant', content: step.text }, null) +
      chunk({}, 'stop') +
      usageChunk(step.usage) +
      'data: [DONE]\n\n'
    )
  }

  if (step.type === 'raw') {
    let body = ''
    for (const item of step.deltas) {
      body += chunk(item.delta, item.finishReason ?? null)
    }
    return body + usageChunk(step.usage) + 'data: [DONE]\n\n'
  }

  if (step.type === 'tool_calls') {
    const toolCalls = step.calls.map((call, callIndex) => ({
      index: callIndex,
      id: call.id ?? `call_${index}_${callIndex}`,
      type: 'function',
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
      },
    }))
    return (
      chunk({ role: 'assistant', tool_calls: toolCalls }, null) +
      chunk({}, 'tool_calls') +
      usageChunk(step.usage) +
      'data: [DONE]\n\n'
    )
  }

  throw new Error(`mock error 步骤不应走 SSE 渲染：${String(step.status ?? 500)}`)
}

export interface MockModelServer {
  url: string
  requests: MockRequestRecord[]
  stop(): void
  /** 等待已收到的模型请求数达到 count（超时抛错）。 */
  waitForRequests(count: number, timeoutMs?: number): Promise<void>
  /** 等待已接受请求的预算结算回调完成（超时返回 false）。 */
  waitForIdle?(timeoutMs?: number): Promise<boolean>
}

export interface MockRequestCompletion {
  index: number
  reservationId?: string
  providerRequestId?: string
  usage: CapturedProviderUsage | null
  outcome: 'completed' | 'error' | 'cancelled' | 'aborted'
  status?: number
  error?: string
}

export type MockModelServerOptions = LocalHttpServerHandle

export type MockModelServeOptions = LocalHttpServeOptions

const DEFAULT_WAIT_MS = 30_000

async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`等待超时：${label}`)
}

/**
 * 启动 mock 服务器。responder 按请求序号（从 0 开始）决定怎么回答；
 * 它可以返回 Promise（用例借此持有「闸门」阻塞某次响应）。
 */
export interface MockModelOptions {
  /** 第二十二轮：请求进入 responder 前检查（预算守卫）；返回不允许时直接 429 且不计入完成请求。 */
  beforeRequest?: (info: {
    index: number
    path?: string
    bodyText: string
    body: Record<string, unknown> | null
    /** 评测运行时来源追踪头（仅 x-nioma-eval-*）。 */
    traceHeaders?: Record<string, string>
  }) => {
    allowed: boolean
    reason?: string
    reservationId?: string
  }
  /** 请求完成（含错误/缺失 usage）后的结算回调；同一请求最多调用一次。 */
  onRequestComplete?: (info: MockRequestCompletion) => void | Promise<void>
  /** 测试可注入监听实现以模拟端口占用等失败；默认使用 Bun.serve（Node 回退 node:http）。 */
  serve?: (options: MockModelServeOptions) => MockModelServerOptions
  /** Provider 上下文（用于扩展 usage/费用单位解析，Round 22.2 第五阶段）。 */
  usageContext?: UsageParseContext
}

export function createMockModel(responder: MockResponder, options: MockModelOptions = {}): MockModelServer {
  const requests: MockRequestRecord[] = []
  const pendingCompletions = new Set<Promise<void>>()
  const completionResolvers = new Set<() => void>()
  let activeRequests = 0
  const activeFinishers = new Set<() => void>()
  const notifyIdle = (): void => {
    if (activeRequests > 0 || pendingCompletions.size > 0) return
    for (const resolve of [...completionResolvers]) resolve()
  }
  const serve = options.serve ?? serveLocalHttp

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

  let server: MockModelServerOptions
  try {
    server = serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req: Request) {
        const raw = await req.text()
        const index = requests.length
        let body: Record<string, unknown> | null = null
        try {
          const parsed: unknown = JSON.parse(raw)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          }
        } catch {
          body = null
        }
        const bodyText = body ? JSON.stringify(body) : raw
        let pathname = '/'
        try {
          pathname = new URL(req.url).pathname
        } catch {
          pathname = '/'
        }
        const traceHeaders = extractEvalTraceHeaders(req.headers)
        const gate = options.beforeRequest?.({
          index,
          path: pathname,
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
        const reservationId = gate?.reservationId
        requests.push({ index, raw, bodyText, body, receivedAt: Date.now() })
        activeRequests += 1

        let completed = false
        let cancelFinish: (() => void) | undefined
        let abortListener: (() => void) | undefined
        const finish = (
          outcome: MockRequestCompletion['outcome'],
          usage: CapturedProviderUsage | null,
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
          const info: MockRequestCompletion = {
            index,
            ...(reservationId ? { reservationId } : {}),
            usage,
            outcome,
            ...(status !== undefined ? { status } : {}),
            ...(error ? { error } : {}),
          }
          if (options.onRequestComplete) trackCompletion(() => options.onRequestComplete!(info))
          notifyIdle()
        }
        cancelFinish = () => finish('cancelled', null, undefined, '服务停止')
        activeFinishers.add(cancelFinish)
        abortListener = () => finish('cancelled', null, undefined, '客户端中止')
        try {
          if (req.signal.aborted) abortListener()
          else req.signal.addEventListener('abort', abortListener, { once: true })
        } catch {
          // ignore
        }

        let step: MockStep
        try {
          step = await responder({ index, bodyText, body })
        } catch (error) {
          step = {
            type: 'error',
            status: 500,
            message: error instanceof Error ? error.message : String(error),
          }
        }

        if (completed) return new Response('', { status: 499 })
        if (step.type === 'error') {
          const status = step.status ?? 500
          const message = step.message ?? 'mock model error'
          // 上游错误且未返回 usage：不按 0 处理，交给预算按缺失 usage 保守结算。
          finish('error', null, status, message)
          return new Response(JSON.stringify({ error: { message } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (step.type === 'stream_abort') {
          const status = step.status ?? 200
          const message = step.message ?? 'mock stream interrupted'
          finish('error', null, status, message)
          const encoder = new TextEncoder()
          const partial = `data: ${JSON.stringify({
            id: `chatcmpl-eval-abort-${index}`,
            object: 'chat.completion.chunk',
            model: 'nioma-eval-mock',
            created: 1,
            choices: [{ index: 0, delta: { role: 'assistant', content: step.partialText ?? '部分输出' }, finish_reason: null }],
          })}\n\n`
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(partial))
              setTimeout(() => {
                try {
                  controller.error(new Error(message))
                } catch {
                  // 流已关闭。
                }
              }, 15)
            },
          })
          return new Response(stream, {
            status,
            headers: { 'Content-Type': 'text/event-stream' },
          })
        }
        const usage = normalizeMockUsage(step.usage, options.usageContext)
        let sse: string
        try {
          sse = buildSseBody(step, index)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          finish('error', null, 500, message)
          return new Response(JSON.stringify({ error: { message } }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        // Mock Provider 在响应生成时即可确定 usage；按该请求实际用量结算。
        finish('completed', usage, 200)
        try {
          return new Response(sse, {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        } catch {
          // 客户端已离开（例如应用在闸门期间被关闭）：回一个占位响应即可。
          return new Response('', { status: 499 })
        }
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Mock Provider 本机端口监听失败（127.0.0.1:0）：${message}`, { cause: error })
  }

  return {
    url: server.url.href,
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
        // 已停止 / 仍有挂起请求时忽略。
      }
    },
    waitForRequests(count: number, timeoutMs = DEFAULT_WAIT_MS) {
      return waitUntil(() => requests.length >= count, timeoutMs, `mock 模型请求数 >= ${count}（当前 ${requests.length}）`)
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
