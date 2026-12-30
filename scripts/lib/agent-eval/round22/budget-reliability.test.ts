/**
 * 第二十二轮补强（Round 22.1）永久回归测试：B1–B17。
 *
 * 同时覆盖预算控制器单元测试与经过实际 Recording Proxy / Mock Provider 的离线集成测试，
 * 不依赖真实凭据、不调用真实付费模型。
 */
import { describe, expect, it } from 'vitest'
import { BudgetController, normalizeUsageRecords } from './budget'
import { createBudgetGate } from './budget-gate'
import {
  DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
  IMAGE_TOKEN_ALLOWANCE,
  applyRequestOutputLimit,
  estimateRequestInputTokens,
  resolveRequestOutputLimit,
} from './token-estimate'
import { createRecordingProxy } from '../recording-proxy'
import { createMockModel, type MockModelOptions } from '../mock-model'
import { getTask } from './catalog'
import { executeTask } from './runner'
import { serveLocalHttp } from '../local-http-server'
import { extractUsageFromObject } from './usage-capture'

const pricing = {
  inputPerMillionCny: 1000,
  outputPerMillionCny: 1000,
  cacheReadPerMillionCny: 100,
  cacheWritePerMillionCny: 1000,
  reasoningPerMillionCny: 1000,
}

const cheapPricing = { inputPerMillionCny: 4, outputPerMillionCny: 16 }

function upstreamServer(handler: (req: Request) => Response | Promise<Response>) {
  let hits = 0
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      hits += 1
      return await handler(req)
    },
  })
  return {
    baseUrl: `${server.url.origin}/v1`,
    hits: () => hits,
    stop: () => server.stop(true),
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

function chatBody(extra: Record<string, unknown> = {}, maxTokens = 300): Record<string, unknown> {
  return {
    model: 'mock-model',
    messages: [{ role: 'user', content: 'hello world' }],
    max_tokens: maxTokens,
    ...extra,
  }
}

function requestBody(maxTokens = 32, content = 'hello world') {
  return JSON.stringify({
    model: 'mock-model',
    messages: [{ role: 'user', content }],
    max_tokens: maxTokens,
  })
}

async function fetchProxy(
  url: string,
  body: string,
): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  const text = await res.text().catch((error) => `READ_ERROR:${error instanceof Error ? error.message : String(error)}`)
  return { status: res.status, text }
}

function wireProxy(
  budget: BudgetController,
  upstreamBaseUrl: string,
  taskId: string,
  options: { maxOutputTokensPerRequest?: number } = {},
) {
  const gate = createBudgetGate(budget, { taskId, ...options })
  const proxy = createRecordingProxy(upstreamBaseUrl, {
    beforeRequest: (info) => gate.beforeRequest(info),
    onRequestComplete: (info) => gate.onRequestComplete(info),
    outputTokenCap: gate.outputTokenCap,
  })
  return { proxy, gate }
}

describe('Round 22.1 预算可靠性永久回归（B1–B17）', () => {
  it('B1 1500 Token 上限下连续两次预占 1200，第二次必须拒绝（新预占 + 旧调用链）', () => {
    const budget = new BudgetController({ maxTotalInputTokens: 1500, pricing }, () => 1000)
    const first = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1200, estimatedOutputTokens: 0 })
    expect(first.allowed).toBe(true)
    expect(first.reservationId).toBeTruthy()
    const second = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1200, estimatedOutputTokens: 0 })
    expect(second.allowed).toBe(false)
    expect(second.code).toBe('TOTAL_INPUT_LIMIT')
    expect(budget.stopped).toBe(true)
    expect(budget.snapshot().inFlight.inputTokens).toBe(1200)
    expect(budget.snapshot().requestsStarted).toBe(1)

    const legacy = new BudgetController({ maxTotalInputTokens: 1500, pricing }, () => 1000)
    expect(legacy.beforeRequest({ taskId: 'A1', estimatedInputTokens: 1200 }).allowed).toBe(true)
    legacy.recordRequestStart('A1')
    const denied = legacy.beforeRequest({ taskId: 'A1', estimatedInputTokens: 1200 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('TOTAL_INPUT_LIMIT')
  })

  it('B2 多个并发请求竞争最后一笔可用预算：只有一个原子预占成功', async () => {
    const budget = new BudgetController({ maxTotalInputTokens: 1000, pricing }, () => 1000)
    const first = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 700, estimatedOutputTokens: 0 })
    expect(first.allowed).toBe(true)
    const decisions = await Promise.all([
      Promise.resolve().then(() =>
        budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 300, estimatedOutputTokens: 0 }),
      ),
      Promise.resolve().then(() =>
        budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 300, estimatedOutputTokens: 0 }),
      ),
      Promise.resolve().then(() =>
        budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 300, estimatedOutputTokens: 0 }),
      ),
    ])
    expect(decisions.filter((item) => item.allowed)).toHaveLength(1)
    expect(decisions.filter((item) => !item.allowed).every((item) => item.code === 'TOTAL_INPUT_LIMIT')).toBe(true)
    expect(budget.snapshot().inFlight.inputTokens).toBe(1000)
    expect(budget.snapshot().requestsStarted).toBe(2)
    expect(budget.stopped).toBe(true)
  })

  it('B3 单任务预算耗尽，全局预算仍有剩余时其他任务可继续', () => {
    const budget = new BudgetController(
      {
        maxTokensPerTaskByTask: { A1: { input: 1000 } },
        maxTotalInputTokens: 5000,
        pricing,
      },
      () => 1000,
    )
    expect(budget.acquireTaskSlot('A1').allowed).toBe(true)
    const first = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 900, estimatedOutputTokens: 0 })
    expect(first.allowed).toBe(true)
    budget.settleRequest(first.reservationId!, { usage: { inputTokens: 900, outputTokens: 0 } })
    const denied = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 200, estimatedOutputTokens: 0 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('TASK_TOKEN_LIMIT')
    budget.releaseTaskSlot('A1')

    expect(budget.acquireTaskSlot('B1').allowed).toBe(true)
    const other = budget.reserveRequest({ taskId: 'B1', estimatedInputTokens: 200, estimatedOutputTokens: 0 })
    expect(other.allowed).toBe(true)
    expect(budget.stopped).toBe(false)
    expect(budget.snapshot().taskUsage.A1?.stopped).toBeTruthy()
  })

  it('B4 全局预算耗尽后所有任务停止新增请求', () => {
    const budget = new BudgetController({ maxTotalInputTokens: 1000, pricing }, () => 1000)
    expect(budget.acquireTaskSlot('A1').allowed).toBe(true)
    expect(budget.acquireTaskSlot('A2').allowed).toBe(true)
    const first = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 400, estimatedOutputTokens: 0 })
    budget.settleRequest(first.reservationId!, { usage: { inputTokens: 900, outputTokens: 0 } })
    const denied = budget.reserveRequest({ taskId: 'A2', estimatedInputTokens: 200, estimatedOutputTokens: 0 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('TOTAL_INPUT_LIMIT')
    expect(budget.stopped).toBe(true)
    expect(budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1, estimatedOutputTokens: 0 }).code).toBe(
      'TOTAL_INPUT_LIMIT',
    )
    expect(budget.acquireTaskSlot('A3').allowed).toBe(false)
  })

  it('B5 流式响应中途断开：保守按预占结算、标记 usage 缺失且不留在途', async () => {
    const upstream = upstreamServer(() => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"id":"cut-1","choices":[{"delta":{"content":"半截"}}]}\n\n'))
          setTimeout(() => controller.error(new Error('upstream stream cut')), 10)
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    try {
      const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
      const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1', { maxOutputTokensPerRequest: 128 })
      const body = requestBody(64)
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, body)
      expect(res.status).toBe(200)
      expect(await proxy.waitForIdle(3000)).toBe(true)
      const snapshot = budget.snapshot()
      expect(snapshot.activeRequests).toBe(0)
      expect(snapshot.inFlight.inputTokens).toBe(0)
      expect(snapshot.inFlight.outputTokens).toBe(0)
      expect(snapshot.usage.countedRecords).toBe(1)
      expect(snapshot.usage.usageMissingRecordIds).toHaveLength(1)
      expect(snapshot.usage.costUnknown).toBe(true)
      expect(snapshot.usage.inputTokens).toBeGreaterThan(0)
      expect(snapshot.usage.outputTokens).toBeGreaterThan(0)
      expect(upstream.hits()).toBe(1)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B6 Provider 未返回 usage：不按 0 处理，严格模式停止后续请求', async () => {
    const upstream = upstreamServer(
      () =>
        new Response('data: {"id":"no-usage","choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    )
    try {
      const budget = new BudgetController(
        {
          maxTotalInputTokens: 100_000,
          maxTotalOutputTokens: 100_000,
          maxCostPerTaskCny: 100,
          maxTotalCostCny: 100,
          strictCostCap: true,
          pricing,
        },
        () => 1000,
      )
      const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1', { maxOutputTokensPerRequest: 64 })
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, requestBody(64))
      expect(res.status).toBe(200)
      expect(await proxy.waitForIdle(3000)).toBe(true)
      const snapshot = budget.snapshot()
      expect(snapshot.activeRequests).toBe(0)
      expect(snapshot.usage.usageMissingRecordIds).toHaveLength(1)
      expect(snapshot.usage.costUnknown).toBe(true)
      expect(snapshot.usage.effectiveCostCny).toBeGreaterThan(0)
      expect(snapshot.usage.inputTokens).toBeGreaterThan(0)
      expect(snapshot.usage.outputTokens).toBeGreaterThan(0)
      expect(snapshot.stopped).toBe(true)
      expect(snapshot.stopReason).toContain('usage')
      const next = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 10, estimatedOutputTokens: 10 })
      expect(next.allowed).toBe(false)
      expect(next.code).toBe('COST_UNKNOWN')
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B7 相同请求重复结算幂等：不会重复累计 token/费用', () => {
    const budget = new BudgetController({ maxTotalInputTokens: 10_000, pricing }, () => 1000)
    const reserved = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 500, estimatedOutputTokens: 100 })
    expect(reserved.allowed).toBe(true)
    const first = budget.settleRequest(reserved.reservationId!, {
      usage: { inputTokens: 300, outputTokens: 50 },
      usageReported: true,
    })
    expect(first.settled).toBe(true)
    expect(first.duplicate).toBe(false)
    const second = budget.settleRequest(reserved.reservationId!, {
      usage: { inputTokens: 9999, outputTokens: 9999 },
      usageReported: true,
    })
    expect(second.settled).toBe(false)
    expect(second.duplicate).toBe(true)
    const snapshot = budget.snapshot()
    expect(snapshot.usage.inputTokens).toBe(300)
    expect(snapshot.usage.outputTokens).toBe(50)
    expect(snapshot.usage.countedRecords).toBe(1)
    expect(snapshot.duplicateSettlements).toBe(1)
    expect(snapshot.settledRequests).toBe(1)
  })

  it('B8 请求取消与预占释放：额度恢复、重复释放/迟到结算幂等', () => {
    const budget = new BudgetController({ maxTotalInputTokens: 1000, maxRequests: 1, pricing }, () => 1000)
    const first = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 900, estimatedOutputTokens: 0 })
    expect(first.allowed).toBe(true)
    expect(budget.snapshot().activeRequests).toBe(1)
    const released = budget.releaseRequest(first.reservationId!, '用户取消')
    expect(released.released).toBe(true)
    expect(budget.snapshot().activeRequests).toBe(0)
    expect(budget.snapshot().inFlight.inputTokens).toBe(0)
    expect(budget.snapshot().requestsStarted).toBe(0)
    const duplicateRelease = budget.releaseRequest(first.reservationId!)
    expect(duplicateRelease.released).toBe(false)
    expect(duplicateRelease.duplicate).toBe(true)
    const lateSettle = budget.settleRequest(first.reservationId!, {
      usage: { inputTokens: 900, outputTokens: 0 },
      usageReported: true,
    })
    expect(lateSettle.settled).toBe(false)
    expect(lateSettle.duplicate).toBe(true)
    expect(budget.snapshot().usage.countedRecords).toBe(0)
    const again = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 900, estimatedOutputTokens: 0 })
    expect(again.allowed).toBe(true)
  })

  it('B9 父子 Agent 同时消耗预算：共享全局/任务额度且不重复统计', () => {
    const budget = new BudgetController(
      { maxTotalInputTokens: 2000, maxTokensPerTask: { input: 5000 }, pricing },
      () => 1000,
    )
    const parent = budget.reserveRequest({
      taskId: 'F1',
      agentId: 'main',
      ownership: 'parent',
      estimatedInputTokens: 700,
      estimatedOutputTokens: 50,
    })
    const child = budget.reserveRequest({
      taskId: 'F1',
      agentId: 'child-1',
      ownership: 'child',
      estimatedInputTokens: 600,
      estimatedOutputTokens: 50,
    })
    expect(parent.allowed).toBe(true)
    expect(child.allowed).toBe(true)
    const third = budget.reserveRequest({
      taskId: 'F1',
      agentId: 'main',
      ownership: 'main',
      estimatedInputTokens: 800,
      estimatedOutputTokens: 50,
    })
    expect(third.allowed).toBe(false)
    expect(third.code).toBe('TOTAL_INPUT_LIMIT')
    budget.settleRequest(parent.reservationId!, { usage: { inputTokens: 700, outputTokens: 50 }, usageReported: true })
    budget.settleRequest(child.reservationId!, { usage: { inputTokens: 600, outputTokens: 50 }, usageReported: true })
    const summary = normalizeUsageRecords(budget.recordsForTask('F1'), pricing)
    expect(summary.inputTokens).toBe(1300)
    expect(summary.childInputTokens).toBe(600)
    expect(summary.costUnknown).toBe(false)
  })

  it('B10 自动重试消耗预算：每次重试请求独立预占与结算', () => {
    const budget = new BudgetController(
      { maxTotalInputTokens: 2000, maxRetries: 1, pricing },
      () => 1000,
    )
    expect(budget.consumeRetry('A1')).toBe(true)
    const first = budget.reserveRequest({
      taskId: 'A1',
      ownership: 'main',
      estimatedInputTokens: 400,
      estimatedOutputTokens: 0,
    })
    expect(first.allowed).toBe(true)
    budget.settleRequest(first.reservationId!, { usage: { inputTokens: 400, outputTokens: 20 }, usageReported: true })
    expect(budget.consumeRetry('A1')).toBe(false)
    const retry = budget.reserveRequest({
      taskId: 'A1',
      ownership: 'retry',
      estimatedInputTokens: 400,
      estimatedOutputTokens: 0,
    })
    expect(retry.allowed).toBe(true)
    const settled = budget.settleRequest(retry.reservationId!, {
      usage: { inputTokens: 500, outputTokens: 30 },
      usageReported: true,
    })
    expect(settled.settled).toBe(true)
    const summary = budget.snapshot().usage
    expect(summary.inputTokens).toBe(900)
    expect(summary.retryInputTokens).toBe(500)
    expect(budget.snapshot().requestsStarted).toBe(2)
    expect(summary.reportedCostCny + summary.effectiveCostCny).toBeGreaterThan(0)
  })

  it('B11 长上下文/多模态/工具定义估算与输出上限：超过剩余预算在发往上游前拒绝', async () => {
    const longBody = {
      model: 'm',
      messages: [{ role: 'user', content: '上下文'.repeat(40_000) }],
      tools: [{ type: 'function', function: { name: 'write', description: '写文件', parameters: { type: 'object' } } }],
    }
    const estimate = estimateRequestInputTokens(longBody, JSON.stringify(longBody))
    expect(estimate.reliable).toBe(true)
    expect(estimate.tokens).toBeGreaterThan(5000)
    const imageBody = {
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(2000) } },
          ],
        },
      ],
    }
    const imageEstimate = estimateRequestInputTokens(imageBody)
    expect(imageEstimate.breakdown.images).toBe(IMAGE_TOKEN_ALLOWANCE)
    expect(imageEstimate.tokens).toBeGreaterThanOrEqual(IMAGE_TOKEN_ALLOWANCE)
    expect(imageEstimate.reliable).toBe(false)
    expect(imageEstimate.reason).toContain('图片')

    const unknownMedia = {
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'abc' } }] }],
    }
    expect(estimateRequestInputTokens(unknownMedia).reliable).toBe(false)

    const limit = resolveRequestOutputLimit({ max_tokens: 9000 }, 512)
    expect(limit.tokens).toBe(512)
    expect(limit.capped).toBe(true)
    const rewritten = applyRequestOutputLimit(JSON.stringify({ max_tokens: 9000, messages: [] }), 512)
    expect(rewritten.applied).toBe(true)
    expect(JSON.parse(rewritten.bodyText).max_tokens).toBe(512)
    expect(resolveRequestOutputLimit({}, DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST).tokens).toBe(
      DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
    )

    const upstream = upstreamServer(() => new Response('should-not-receive', { status: 500 }))
    try {
      const budget = new BudgetController({ maxTotalInputTokens: 1500, pricing }, () => 1000)
      const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1')
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, JSON.stringify(longBody))
      expect(res.status).toBe(429)
      expect(res.text).toContain('BUDGET_STOP')
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      expect(budget.snapshot().stopped).toBe(true)
      expect(budget.snapshot().requestsStarted).toBe(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B12 缺少模型价格/未知计费项/不可靠估算：严格模式拒绝且不按 0 费用放行', () => {
    const noPrice = new BudgetController({ strictCostCap: true }, () => 1000)
    const denied = noPrice.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('COST_UNKNOWN')
    expect(noPrice.stopped).toBe(true)

    const unknownBilling = new BudgetController(
      { strictCostCap: true, maxTotalCostCny: 10, pricing },
      () => 1000,
    )
    const ok = unknownBilling.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    expect(ok.allowed).toBe(true)
    const settled = unknownBilling.settleRequest(ok.reservationId!, {
      usage: { inputTokens: 100, outputTokens: 10, unknownBillingItems: ['provider_extra_fee'] },
      usageReported: true,
    })
    expect(settled.stopped).toBe(true)
    const snapshot = unknownBilling.snapshot()
    expect(snapshot.usage.unknownBillingRecordIds).toHaveLength(1)
    expect(snapshot.usage.costUnknown).toBe(true)
    expect(unknownBilling.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1, estimatedOutputTokens: 1 }).code).toBe(
      'COST_UNKNOWN',
    )

    const unreliable = new BudgetController({ strictCostCap: true, pricing }, () => 1000)
    const rejected = unreliable.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 100,
      estimatedOutputTokens: 10,
      reliable: false,
      estimateReason: '不支持的请求内容类型：input_audio',
    })
    expect(rejected.allowed).toBe(false)
    expect(rejected.code).toBe('ESTIMATE_UNAVAILABLE')
    expect(unreliable.stopReason).toContain('input_audio')

    const webSearch = estimateRequestInputTokens({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      web_search_options: {},
    })
    expect(webSearch.reliable).toBe(false)
    expect(webSearch.reason).toContain('web_search_options')
    const unknownUsage = extractUsageFromObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, audio_tokens: 2 },
    })
    expect(unknownUsage?.unknownBillingItems).toContain('unclassified-usage:audio_tokens')
    const separateReasoning = extractUsageFromObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 8 } },
    })
    expect(separateReasoning?.unknownBillingItems).toContain('reasoning-tokens-exceed-output')
    expect(separateReasoning?.outputTokens).toBe(13)
  })

  it('B13 不同任务各自独立费用上限（不被所有任务中的最大限额替代）', () => {
    const budget = new BudgetController(
      {
        maxCostPerTaskCnyByTask: { A1: 0.5, B1: 3 },
        maxCostPerTaskCny: 5,
        maxTotalCostCny: 10,
        pricing,
      },
      () => 1000,
    )
    const denied = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1000, estimatedOutputTokens: 100 })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('TASK_COST_LIMIT')
    const allowed = budget.reserveRequest({ taskId: 'B1', estimatedInputTokens: 1000, estimatedOutputTokens: 100 })
    expect(allowed.allowed).toBe(true)
    // 统一费用上界：input 1000×max(1000, cacheWrite 1h 2000) + output 100×1000 = 2.1
    expect(allowed.reservation?.reservedCostCny).toBeGreaterThan(2)
    expect(allowed.reservation?.reservedCostCny).toBeLessThan(3)
  })

  it('B14 同一任务多次重复运行/相同 requestId：记录不因错误去重而被吞掉', () => {
    const budget = new BudgetController({ maxTotalInputTokens: 10_000, pricing }, () => 1000)
    const first = budget.reserveRequest({
      taskId: 'A1',
      requestId: 'same-provider-request-id',
      estimatedInputTokens: 400,
      estimatedOutputTokens: 50,
    })
    const second = budget.reserveRequest({
      taskId: 'A1',
      requestId: 'same-provider-request-id',
      estimatedInputTokens: 400,
      estimatedOutputTokens: 50,
    })
    expect(first.allowed && second.allowed).toBe(true)
    expect(first.reservationId).not.toBe(second.reservationId)
    budget.settleRequest(first.reservationId!, { usage: { inputTokens: 300, outputTokens: 10 }, usageReported: true })
    budget.settleRequest(second.reservationId!, { usage: { inputTokens: 300, outputTokens: 10 }, usageReported: true })
    const summary = budget.snapshot().usage
    expect(summary.countedRecords).toBe(2)
    expect(summary.inputTokens).toBe(600)
    expect(summary.duplicateRecordIds).toEqual([])
    // 再次结算同一预占仍幂等。
    const duplicate = budget.settleRequest(first.reservationId!, {
      usage: { inputTokens: 300, outputTokens: 10 },
      usageReported: true,
    })
    expect(duplicate.duplicate).toBe(true)
    expect(budget.snapshot().usage.inputTokens).toBe(600)
  })

  it('B15 预算拒绝后上游实际收到的请求数为零', async () => {
    const upstream = upstreamServer(() => new Response('unexpected', { status: 200 }))
    try {
      const budget = new BudgetController({ maxTotalInputTokens: 50, pricing }, () => 1000)
      const { proxy, gate } = wireProxy(budget, upstream.baseUrl, 'A1')
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, requestBody(64, 'x'.repeat(200)))
      expect(res.status).toBe(429)
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      expect(gate.stats().blockedCount).toBe(1)
      expect(gate.stats().requestCount).toBe(0)
      expect(budget.snapshot().requestsStarted).toBe(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B16 Mock Provider 返回的实际用量超过预估：按实际入账并触发预算停止', async () => {
    const budget = new BudgetController(
      {
        maxTotalInputTokens: 200,
        maxTotalOutputTokens: 500,
        maxTotalCostCny: 10,
        strictCostCap: true,
        maxOutputTokensPerRequest: 64,
        pricing,
      },
      () => 1000,
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', maxOutputTokensPerRequest: 64 })
    const mock = createMockModel(
      () => ({
        type: 'text',
        text: 'actual usage much larger than estimate',
        usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
      }),
      {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
      },
    )
    try {
      const body = requestBody(64)
      const res = await fetchProxy(`${mock.url}/v1/chat/completions`, body)
      expect(res.status).toBe(200)
      expect(await mock.waitForIdle(2000)).toBe(true)
      const snapshot = budget.snapshot()
      expect(snapshot.activeRequests).toBe(0)
      expect(snapshot.settledRequests).toBe(1)
      expect(snapshot.usage.inputTokens).toBe(500)
      expect(snapshot.usage.outputTokens).toBe(100)
      expect(snapshot.stopped).toBe(true)
      expect(snapshot.stopReason).toContain('总输入 Token')
      expect(gate.stats().requestCount).toBe(1)
    } finally {
      mock.stop()
    }
  })

  it('B17 本机端口监听失败：快速抛出并报告原因，运行器不误判 completed', async () => {
    const failingServe = (): never => {
      throw Object.assign(new Error('EADDRINUSE: address already in use 127.0.0.1:0'), { code: 'EADDRINUSE' })
    }
    const started = Date.now()
    expect(() =>
      createRecordingProxy('http://127.0.0.1:9/v1', { serve: failingServe as never }),
    ).toThrow(/录制代理本机端口监听失败.*EADDRINUSE/)
    expect(Date.now() - started).toBeLessThan(500)

    expect(() =>
      createMockModel(() => ({ type: 'text', text: 'x' }), {
        serve: failingServe as MockModelOptions['serve'],
      }),
    ).toThrow(/Mock Provider 本机端口监听失败.*EADDRINUSE/)

    const task = getTask('A1')
    const budget = new BudgetController({ maxTasks: 1, pricing: cheapPricing }, () => Date.now())
    expect(budget.acquireTaskSlot(task.id).allowed).toBe(true)
    const runnerStarted = Date.now()
    const result = await executeTask(task, {
      mode: 'offline',
      pricing: cheapPricing,
      budget,
      skipCommands: true,
      mockServe: failingServe as MockModelOptions['serve'],
    })
    budget.releaseTaskSlot(task.id)
    expect(Date.now() - runnerStarted).toBeLessThan(5000)
    expect(result.evidence.environmentError).toContain('本机端口监听失败')
    expect(result.evidence.notes?.join('\n')).toContain('端口监听失败')
    expect(result.evaluation?.status).toBe('invalid-evaluation')
    expect(result.evaluation?.completed).toBe(false)
  })
  it('B18 默认运行时（Node/Bun）录制代理与 Mock Provider 通过真实 HTTP 正常工作', async () => {
    const upstream = upstreamServer(
      () =>
        new Response(
          'data: {"id":"b18","choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":20,"completion_tokens":4,"total_tokens":24}}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    )
    try {
      const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
      const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1', { maxOutputTokensPerRequest: 64 })
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, requestBody(32))
      expect(res.status).toBe(200)
      expect(res.text).toContain('data:')
      expect(await proxy.waitForIdle(3000)).toBe(true)
      expect(upstream.hits()).toBe(1)
      expect(proxy.requests).toHaveLength(1)
      expect(budget.snapshot().activeRequests).toBe(0)
      expect(budget.snapshot().usage.inputTokens).toBe(20)
      expect(budget.snapshot().usage.outputTokens).toBe(4)
      proxy.stop()
    } finally {
      upstream.stop()
    }

    const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const gate = createBudgetGate(budget, { taskId: 'A1', maxOutputTokensPerRequest: 64 })
    const mock = createMockModel(
      () => ({
        type: 'text',
        text: 'ok',
        usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
      }),
      {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
      },
    )
    try {
      const res = await fetchProxy(`${mock.url}/v1/chat/completions`, requestBody(32))
      expect(res.status).toBe(200)
      expect(res.text).toContain('data: [DONE]')
      expect(await mock.waitForIdle(2000)).toBe(true)
      expect(mock.requests).toHaveLength(1)
      expect(budget.snapshot().settledRequests).toBe(1)
      expect(budget.snapshot().usage.inputTokens).toBe(30)
      expect(budget.snapshot().usage.outputTokens).toBe(5)
    } finally {
      mock.stop()
    }
  })

  it('B19 n=4、max_tokens=300 不得仅预占 300 后放行，且上游收到 0 请求', async () => {
    const body = chatBody({ n: 4 }, 300)
    const resolution = resolveRequestOutputLimit(body, 4096)
    expect(resolution.candidates).toBe(4)
    expect(resolution.tokens).toBeGreaterThanOrEqual(1200)
    expect(resolution.tokensPerCandidate).toBe(300)

    const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const gate = createBudgetGate(budget, { taskId: 'A1', maxOutputTokensPerRequest: 4096 })
    const decision = gate.beforeRequest({
      bodyText: JSON.stringify(body),
      body,
      path: '/v1/chat/completions',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('多候选')
    expect(budget.snapshot().requestsStarted).toBe(0)
    expect(budget.snapshot().inFlight.outputTokens).toBe(0)

    const upstream = upstreamServer(() => new Response('should-not-receive', { status: 500 }))
    try {
      const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1', { maxOutputTokensPerRequest: 4096 })
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, JSON.stringify(body))
      expect(res.status).toBe(429)
      expect(res.text).toContain('BUDGET_STOP')
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      expect(gate.stats().blockedCount).toBeGreaterThanOrEqual(1)
      expect(budget.snapshot().requestsStarted).toBe(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B20 best_of 参数处理：多候选拒绝，best_of=1 放行，非法值拒绝', async () => {
    const multi = { model: 'mock-model', prompt: 'hello', best_of: 4, max_tokens: 300 }
    const resolution = resolveRequestOutputLimit(multi, 4096, '/v1/completions')
    expect(resolution.candidates).toBe(4)
    expect(resolution.tokens).toBeGreaterThanOrEqual(1200)
    expect(resolution.valid).toBe(true)

    const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const gate = createBudgetGate(budget, { taskId: 'A1' })
    const denied = gate.beforeRequest({ bodyText: JSON.stringify(multi), body: multi, path: '/v1/completions' })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toContain('多候选')
    expect(budget.snapshot().requestsStarted).toBe(0)

    const single = { model: 'mock-model', prompt: 'hello', best_of: 1, max_tokens: 300 }
    const allowed = gate.beforeRequest({ bodyText: JSON.stringify(single), body: single, path: '/v1/completions' })
    expect(allowed.allowed).toBe(true)
    gate.onRequestComplete({
      ...(allowed.reservationId ? { reservationId: allowed.reservationId } : {}),
      usage: { inputTokens: 10, outputTokens: 5 },
    })

    for (const invalid of [0, -1, 1.5, '2', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalidBody = { model: 'mock-model', prompt: 'hello', best_of: invalid, max_tokens: 300 }
      const invalidResolution = resolveRequestOutputLimit(invalidBody, 4096, '/v1/completions')
      expect(invalidResolution.valid).toBe(false)
      const rejected = gate.beforeRequest({
        bodyText: JSON.stringify(invalidBody),
        body: invalidBody,
        path: '/v1/completions',
      })
      expect(rejected.allowed).toBe(false)
    }
  })

  it('B21 多个输出限制字段冲突：转发前拒绝，预占与上游请求均为零', async () => {
    const body = {
      model: 'mock-model',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 300,
      max_completion_tokens: 500,
    }
    const resolution = resolveRequestOutputLimit(body, 4096, '/v1/chat/completions')
    expect(resolution.valid).toBe(false)
    expect(resolution.reason).toContain('多个输出上限字段')

    const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const gate = createBudgetGate(budget, { taskId: 'A1' })
    const denied = gate.beforeRequest({ bodyText: JSON.stringify(body), body, path: '/v1/chat/completions' })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toContain('冲突')
    expect(budget.snapshot().requestsStarted).toBe(0)

    const upstream = upstreamServer(() => new Response('should-not-receive', { status: 500 }))
    try {
      const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1')
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, JSON.stringify(body))
      expect(res.status).toBe(429)
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B22 非法输出上限与候选数量：全部在转发前拒绝且无预占', async () => {
    const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const gate = createBudgetGate(budget, { taskId: 'A1' })
    const invalidOutputValues = [0, -1, 1.5, '100', null, Number.NaN, Number.POSITIVE_INFINITY]
    for (const value of invalidOutputValues) {
      const body = { model: 'mock-model', messages: [{ role: 'user', content: 'x' }], max_tokens: value }
      const resolution = resolveRequestOutputLimit(body, 4096, '/v1/chat/completions')
      expect(resolution.valid).toBe(false)
      expect(resolution.reason).toContain('max_tokens')
      const rejected = gate.beforeRequest({
        bodyText: JSON.stringify(body),
        body,
        path: '/v1/chat/completions',
      })
      expect(rejected.allowed).toBe(false)
    }
    const invalidCandidateValues = [0, -1, 1.5, '2', null, Number.NaN, Number.POSITIVE_INFINITY]
    for (const value of invalidCandidateValues) {
      for (const field of ['n', 'best_of'] as const) {
        const body = {
          model: 'mock-model',
          messages: [{ role: 'user', content: 'x' }],
          max_tokens: 300,
          [field]: value,
        }
        const resolution = resolveRequestOutputLimit(body, 4096, '/v1/chat/completions')
        expect(resolution.valid).toBe(false)
        const rejected = gate.beforeRequest({
          bodyText: JSON.stringify(body),
          body,
          path: '/v1/chat/completions',
        })
        expect(rejected.allowed).toBe(false)
      }
    }
    for (const field of ['max_completion_tokens', 'max_output_tokens'] as const) {
      const body = { model: 'mock-model', messages: [{ role: 'user', content: 'x' }], [field]: 0 }
      expect(resolveRequestOutputLimit(body, 4096).valid).toBe(false)
    }
    expect(budget.snapshot().requestsStarted).toBe(0)
    expect(gate.stats().requestCount).toBe(0)
  })

  it('B23 预算拒绝时上游实际请求数为零（严格费用边界）', async () => {
    const upstream = upstreamServer(() => new Response('unexpected', { status: 200 }))
    try {
      const budget = new BudgetController(
        {
          maxTotalCostCny: 0.0001,
          strictCostCap: true,
          pricing,
        },
        () => 1000,
      )
      const { proxy, gate } = wireProxy(budget, upstream.baseUrl, 'A1')
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, requestBody(64))
      expect(res.status).toBe(429)
      expect(res.text).toContain('BUDGET_STOP')
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      expect(gate.stats().blockedCount).toBe(1)
      expect(gate.stats().requestCount).toBe(0)
      expect(budget.snapshot().requestsStarted).toBe(0)
      expect(budget.snapshot().activeRequests).toBe(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('B24 预占输出上限与实际转发请求一致（含截断与默认补齐）', async () => {
    const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const gate = createBudgetGate(budget, { taskId: 'A1', maxOutputTokensPerRequest: 512 })
    const cases: Array<{ body: Record<string, unknown>; field: string; expected: number }> = [
      { body: chatBody({}, 9000), field: 'max_tokens', expected: 512 },
      { body: chatBody({ max_completion_tokens: 9000 }, 100), field: 'max_completion_tokens', expected: 512 },
      {
        body: { model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] },
        field: 'max_tokens',
        expected: 512,
      },
    ]
    for (const item of cases) {
      if ('max_tokens' in item.body && item.field !== 'max_tokens') {
        delete item.body.max_tokens
      }
      const decision = gate.beforeRequest({
        bodyText: JSON.stringify(item.body),
        body: item.body,
        path: '/v1/chat/completions',
      })
      expect(decision.allowed).toBe(true)
      const reservation = budget
        .snapshot()
        .inFlight.reservations.find((entry) => entry.id === decision.reservationId)
      expect(reservation?.estimatedOutputTokens).toBe(item.expected)
      const rewritten = applyRequestOutputLimit(
        JSON.stringify(item.body),
        512,
        '/v1/chat/completions',
      )
      expect(rewritten.applied).toBe(true)
      const forwarded = JSON.parse(rewritten.bodyText) as Record<string, unknown>
      expect(forwarded[item.field]).toBe(item.expected)
      expect(forwarded[item.field]).toBe(reservation?.estimatedOutputTokens)
      gate.onRequestComplete({
        ...(decision.reservationId ? { reservationId: decision.reservationId } : {}),
        usage: { inputTokens: 10, outputTokens: 10 },
      })
    }

    // 经过真实代理转发：请求体中的输出上限与在途预占一致。
    let releaseUpstream: (() => void) | undefined
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve
    })
    const upstream = upstreamServer(async () => {
      await upstreamGate
      return new Response(
        'data: {"id":"b24","choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    })
    try {
      const budget2 = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
      const { proxy } = wireProxy(budget2, upstream.baseUrl, 'A1', { maxOutputTokensPerRequest: 512 })
      const pending = fetchProxy(`${proxy.baseUrl}/chat/completions`, JSON.stringify(chatBody({}, 9000)))
      await waitForCondition(() => upstream.hits() === 1, 2000, '上游收到请求')
      expect(proxy.requests).toHaveLength(1)
      const forwardedBody = proxy.requests[0]!.body as Record<string, unknown>
      expect(forwardedBody.max_tokens).toBe(512)
      expect(budget2.snapshot().inFlight.reservations[0]?.estimatedOutputTokens).toBe(512)
      releaseUpstream?.()
      const res = await pending
      expect(res.status).toBe(200)
      expect(await proxy.waitForIdle(3000)).toBe(true)
      proxy.stop()
    } finally {
      releaseUpstream?.()
      upstream.stop()
    }
  })

  it('B25 未知请求协议在严格模式下安全拒绝', async () => {
    const body = chatBody({}, 300)
    const budget = new BudgetController(
      { maxTotalInputTokens: 100_000, maxTotalCostCny: 10, strictCostCap: true, pricing },
      () => 1000,
    )
    const gate = createBudgetGate(budget, { taskId: 'A1' })
    const denied = gate.beforeRequest({
      bodyText: JSON.stringify(body),
      body,
      path: '/v1/embeddings',
    })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toContain('协议')
    expect(budget.snapshot().requestsStarted).toBe(0)

    const upstream = upstreamServer(() => new Response('should-not-receive', { status: 500 }))
    try {
      const budget2 = new BudgetController(
        { maxTotalInputTokens: 100_000, maxTotalCostCny: 10, strictCostCap: true, pricing },
        () => 1000,
      )
      const { proxy } = wireProxy(budget2, upstream.baseUrl, 'A1')
      const res = await fetchProxy(`${proxy.baseUrl}/embeddings`, JSON.stringify(body))
      expect(res.status).toBe(429)
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }

    const weirdBudget = new BudgetController(
      { maxTotalInputTokens: 100_000, maxTotalCostCny: 10, strictCostCap: true, pricing },
      () => 1000,
    )
    const weirdGate = createBudgetGate(weirdBudget, { taskId: 'A1' })
    const weird = weirdGate.beforeRequest({
      bodyText: JSON.stringify({ model: 'm', foo: 'bar' }),
      body: { model: 'm', foo: 'bar' },
    })
    expect(weird.allowed).toBe(false)
    expect(weird.reason).toContain('协议')
  })

  it('B26 正常单候选请求不受影响（n=1 与省略输出上限均正常预占转发）', async () => {
    const upstream = upstreamServer(
      () =>
        new Response(
          'data: {"id":"b26","choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    )
    try {
      for (const body of [chatBody({ n: 1 }, 300), { model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] }]) {
        const budget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
        const { proxy } = wireProxy(budget, upstream.baseUrl, 'A1', { maxOutputTokensPerRequest: 512 })
        const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, JSON.stringify(body))
        expect(res.status).toBe(200)
        expect(await proxy.waitForIdle(3000)).toBe(true)
        expect(budget.snapshot().settledRequests).toBe(1)
        expect(budget.snapshot().activeRequests).toBe(0)
        expect(proxy.requests).toHaveLength(1)
        expect(proxy.requests[0]!.body?.n === undefined || proxy.requests[0]!.body?.n === 1).toBe(true)
        proxy.stop()
      }
      expect(upstream.hits()).toBe(2)
    } finally {
      upstream.stop()
    }
  })

  it('B27 并发预占、取消与异常结束后无资源泄漏', async () => {
    // 并发预占：限额竞争只有一个成功，释放/结算后无在途残留。
    const budget = new BudgetController({ maxTotalInputTokens: 250, maxRequests: 2, pricing }, () => 1000)
    const decisions = [
      budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 200, estimatedOutputTokens: 10 }),
      budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 }),
    ]
    expect(decisions.filter((item) => item.allowed)).toHaveLength(1)
    const allowed = decisions.find((item) => item.allowed)!
    expect(budget.snapshot().activeRequests).toBe(1)
    budget.releaseRequest(allowed.reservationId!, '取消测试')
    expect(budget.snapshot().activeRequests).toBe(0)
    expect(budget.snapshot().inFlight.inputTokens).toBe(0)
    expect(budget.snapshot().inFlight.outputTokens).toBe(0)

    // 客户端取消：Mock Provider 收到中止后释放预占，等待空闲不挂起。
    const cancelBudget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const cancelGate = createBudgetGate(cancelBudget, { taskId: 'A1', maxOutputTokensPerRequest: 64 })
    const mock = createMockModel(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        return { type: 'text', text: 'late' }
      },
      {
        beforeRequest: (info) => cancelGate.beforeRequest(info),
        onRequestComplete: (info) => cancelGate.onRequestComplete(info),
      },
    )
    try {
      const controller = new AbortController()
      const pending = fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody(32),
        signal: controller.signal,
      })
      await mock.waitForRequests(1, 2000)
      controller.abort()
      await pending.catch(() => undefined)
      expect(await mock.waitForIdle(2000)).toBe(true)
      expect(cancelBudget.snapshot().activeRequests).toBe(0)
      expect(cancelBudget.snapshot().inFlight.inputTokens).toBe(0)
      expect(cancelBudget.snapshot().inFlight.outputTokens).toBe(0)
    } finally {
      mock.stop()
    }

    // 上游连接异常（端口已关闭）：代理返回 502 并按缺失 usage 保守结算，无在途预占。
    const closedUpstream = upstreamServer(() => new Response('unused', { status: 200 }))
    const closedBaseUrl = closedUpstream.baseUrl
    closedUpstream.stop()
    const errorBudget = new BudgetController({ maxTotalInputTokens: 100_000, pricing }, () => 1000)
    const { proxy } = wireProxy(errorBudget, closedBaseUrl, 'A1', {
      maxOutputTokensPerRequest: 64,
    })
    try {
      const res = await fetchProxy(`${proxy.baseUrl}/chat/completions`, requestBody(32))
      expect(res.status).toBe(502)
      expect(await proxy.waitForIdle(3000)).toBe(true)
      expect(errorBudget.snapshot().activeRequests).toBe(0)
      expect(errorBudget.snapshot().inFlight.inputTokens).toBe(0)
      expect(errorBudget.snapshot().inFlight.outputTokens).toBe(0)
      expect(errorBudget.snapshot().usage.countedRecords).toBe(1)
    } finally {
      proxy.stop()
    }
  })
})
