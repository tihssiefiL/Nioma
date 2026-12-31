import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveLocalHttp, type LocalHttpServerHandle } from '../local-http-server'
import {
  analyzeDeepSeekCacheFields,
  isDeepSeekModel,
  resolveOpenAiCompatExtras,
} from './deepseek-provider'
import {
  createHttpProviderClient,
  parseProviderResponseBody,
  serializeProviderRequestBody,
} from './provider-http'
import { runRealEval } from './runner'
import { resolveRunStatePaths } from './checkpoint'
import type { RealEvalConfig } from './config'

const servers: LocalHttpServerHandle[] = []
const tmpDirs: string[] = []
afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true)
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r2431-deepseek-'))
  tmpDirs.push(dir)
  return dir
}

function startServer(handler: (body: unknown, hit: number) => Response) {
  const bodies: Array<Record<string, unknown>> = []
  let hits = 0
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      hits += 1
      const text = await req.text()
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      bodies.push(parsed)
      return handler(parsed, hits)
    },
  })
  servers.push(server)
  return { baseUrl: `${server.url.origin}/v1`, bodies, hits: () => hits }
}

function baseConfig(overrides: Partial<RealEvalConfig>): RealEvalConfig {
  const dir = tempDir()
  const runId = overrides.runId ?? `deepseek-test-${Math.random().toString(36).slice(2, 10)}`
  const stateDir = overrides.stateDir ?? dir
  const paths = resolveRunStatePaths(stateDir, runId)
  return {
    dryRun: false,
    authorized: true,
    modes: ['A'],
    provider: 'openai-compatible',
    model: 'deepseek-flash',
    scenarios: ['simple_qa'],
    maxRequests: 10,
    maxInputTokens: 500_000,
    maxOutputTokens: 50_000,
    maxTotalTokens: 1_000_000,
    maxCost: null,
    price: null,
    strictBudget: true,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 2000,
    failStop: true,
    resume: false,
    stateDir,
    checkpointPath: paths.checkpointPath,
    reportPath: paths.reportPath,
    workspaceRoot: null,
    runId,
    repeat: 1,
    costGuarantee: 'none',
    ...overrides,
  }
}

function usageBody(usage: Record<string, unknown> | undefined, content = '这个项目使用 Bun 运行时。') {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function toolCallBody(calls: Array<{ id: string; name: string; arguments: string }>, usage?: Record<string, unknown>) {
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
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: 'tool_calls',
        },
      ],
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

describe('DeepSeek 协议适配（Provider 隔离）', () => {
  it('模型家族识别仅匹配 DeepSeek，不误伤其他模型', () => {
    expect(isDeepSeekModel('deepseek-flash')).toBe(true)
    expect(isDeepSeekModel('deepseek-chat')).toBe(true)
    expect(isDeepSeekModel('deepseek/deepseek-reasoner')).toBe(true)
    expect(isDeepSeekModel('gpt-4o')).toBe(false)
    expect(isDeepSeekModel('qwen-plus')).toBe(false)
    expect(isDeepSeekModel('my-deepseek')).toBe(false)
    expect(isDeepSeekModel(undefined)).toBe(false)
  })

  it('思考模式显式配置只注入 OpenAI 兼容的 DeepSeek 模型', () => {
    expect(resolveOpenAiCompatExtras('openai-compatible', 'deepseek-flash')).toEqual({
      thinking: { type: 'disabled' },
    })
    expect(resolveOpenAiCompatExtras('openai-compatible', 'deepseek-flash', { thinkingMode: 'enabled' })).toEqual({
      thinking: { type: 'enabled' },
    })
    expect(resolveOpenAiCompatExtras('openai-compatible', 'deepseek-flash', { thinkingMode: 'auto' })).toEqual({})
    expect(resolveOpenAiCompatExtras('openai-compatible', 'gpt-4o')).toEqual({})
    expect(resolveOpenAiCompatExtras('anthropic-messages', 'deepseek-flash')).toEqual({})
  })

  it('序列化请求体：DeepSeek 带 thinking=disabled，其他 OpenAI 兼容模型与 Anthropic 不受影响', () => {
    const base = {
      system: 'sys',
      tools: [],
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 100,
    }
    const deepseek = JSON.parse(
      serializeProviderRequestBody({ ...base, provider: 'openai-compatible', model: 'deepseek-flash' }),
    ) as Record<string, unknown>
    expect(deepseek.thinking).toEqual({ type: 'disabled' })

    const otherOpenAi = JSON.parse(
      serializeProviderRequestBody({ ...base, provider: 'openai-compatible', model: 'gpt-4o-mini' }),
    ) as Record<string, unknown>
    expect('thinking' in otherOpenAi).toBe(false)

    const anthropic = JSON.parse(
      serializeProviderRequestBody({ ...base, provider: 'anthropic-messages', model: 'deepseek-flash' }),
    ) as Record<string, unknown>
    expect('thinking' in anthropic).toBe(false)
  })

  it('缓存字段归一：hit+miss、details 一致性、缺失推导与冲突保守处理', () => {
    const valid = analyzeDeepSeekCacheFields(
      {
        prompt_cache_hit_tokens: 70,
        prompt_cache_miss_tokens: 30,
        prompt_tokens_details: { cached_tokens: 70 },
      },
      100,
    )
    expect(valid.anomalies).toEqual([])
    expect(valid.cacheReadTokens).toBe(70)

    // 只有 hit：仍可与 prompt 校验。
    expect(analyzeDeepSeekCacheFields({ prompt_cache_hit_tokens: 40 }, 100).cacheReadTokens).toBe(40)
    // 只有 miss：可推导命中数。
    expect(analyzeDeepSeekCacheFields({ prompt_cache_miss_tokens: 25 }, 100).cacheReadTokens).toBe(75)
    // hit + miss 不等于 prompt：冲突 → 丢弃缓存拆分 + 异常。
    const sumMismatch = analyzeDeepSeekCacheFields(
      { prompt_cache_hit_tokens: 70, prompt_cache_miss_tokens: 20 },
      100,
    )
    expect(sumMismatch.cacheReadTokens).toBeNull()
    expect(sumMismatch.anomalies).toContain('deepseek_cache_sum_mismatch')
    // hit 与 details.cached_tokens 不一致：冲突。
    const detailConflict = analyzeDeepSeekCacheFields(
      {
        prompt_cache_hit_tokens: 70,
        prompt_cache_miss_tokens: 30,
        prompt_tokens_details: { cached_tokens: 60 },
      },
      100,
    )
    expect(detailConflict.cacheReadTokens).toBeNull()
    expect(detailConflict.anomalies).toContain('deepseek_cache_details_conflict')
    // 非法值：负数/字符串。
    const invalid = analyzeDeepSeekCacheFields({ prompt_cache_hit_tokens: -1 }, 100)
    expect(invalid.cacheReadTokens).toBeNull()
    expect(invalid.anomalies).toContain('deepseek_cache_hit_invalid')
    // 超过 prompt_tokens。
    const exceed = analyzeDeepSeekCacheFields({ prompt_cache_hit_tokens: 120 }, 100)
    expect(exceed.cacheReadTokens).toBeNull()
    expect(exceed.anomalies).toContain('deepseek_cache_hit_exceeds_prompt')
  })

  it('解析层：DeepSeek usage 归一不重复计费；冲突/缺失标记异常保守记账', () => {
    const ok = parseProviderResponseBody(
      'openai-compatible',
      {
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_cache_hit_tokens: 70,
          prompt_cache_miss_tokens: 30,
          prompt_tokens_details: { cached_tokens: 70 },
        },
      },
      { model: 'deepseek-flash' },
    )
    expect(ok.usage.usageAnomaly).toBe(false)
    expect(ok.usage.inputTokens).toBe(100)
    expect(ok.usage.cacheReadTokens).toBe(70)
    expect(ok.usage.inputTokenSemantics).toBe('includes-cache-tokens')

    const conflict = parseProviderResponseBody(
      'openai-compatible',
      {
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_cache_hit_tokens: 70,
          prompt_cache_miss_tokens: 10,
        },
      },
      { model: 'deepseek-flash' },
    )
    expect(conflict.usage.usageAnomaly).toBe(true)
    expect(conflict.usage.cacheReadTokens).toBeNull()

    const missing = parseProviderResponseBody(
      'openai-compatible',
      { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] },
      { model: 'deepseek-flash' },
    )
    expect(missing.usage.providerUsagePresent).toBe(false)

    // Provider 隔离：非 DeepSeek 模型出现 DeepSeek 专属字段仍按未知计费字段处理（不得静默归一）。
    const nonDeepseek = parseProviderResponseBody(
      'openai-compatible',
      {
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_cache_hit_tokens: 70,
          prompt_cache_miss_tokens: 30,
        },
      },
      { model: 'gpt-4o-mini' },
    )
    expect(nonDeepseek.usage.usageAnomaly).toBe(true)
    expect(nonDeepseek.usage.cacheReadTokens).toBeNull()
  })

  it('本地 Mock HTTP Server：DeepSeek 非思考模式多轮工具调用 + 缓存不重复计费', async () => {
    let hit = 0
    const server = startServer((body) => {
      hit += 1
      expect(body.thinking).toEqual({ type: 'disabled' })
      if (hit === 1) {
        return toolCallBody(
          [{ id: 'call_1', name: 'read', arguments: JSON.stringify({ path: 'src/discount.ts' }) }],
          {
            prompt_tokens: 1000,
            completion_tokens: 50,
            total_tokens: 1050,
            prompt_cache_hit_tokens: 600,
            prompt_cache_miss_tokens: 400,
            prompt_tokens_details: { cached_tokens: 600 },
          },
        )
      }
      // 第二轮应收到 tool 结果消息（多轮工具回传）。
      const messages = body.messages as Array<{ role: string; tool_call_id?: string }>
      const toolMessage = messages.find((item) => item.role === 'tool')
      expect(toolMessage?.tool_call_id).toBe('call_1')
      return usageBody({
        prompt_tokens: 1400,
        completion_tokens: 80,
        total_tokens: 1480,
        prompt_cache_hit_tokens: 1200,
        prompt_cache_miss_tokens: 200,
        prompt_tokens_details: { cached_tokens: 1200 },
      })
    })

    const config = baseConfig({
      model: 'deepseek-flash',
      scenarios: ['simple_qa'],
      maxRequests: 10,
      price: {
        inputPerMillionTokens: 2,
        outputPerMillionTokens: 8,
        currency: 'CNY',
        cacheReadPerMillionTokens: 0.04,
        cacheWritePerMillionTokens: 0,
      },
    })
    const report = await runRealEval(config, {
      env: {
        NIOMA_EVAL_API_KEY: 'sk-deepseek-test-secret-1234567890',
        NIOMA_EVAL_BASE_URL: server.baseUrl,
        HOME: '/Users/deepseek-test-user',
      },
    })
    expect(server.hits()).toBe(2)
    expect(report.realModelCalls).toBe(2)
    expect(report.summary?.tasksCompleted).toBe(1)
    expect(report.tasks?.[0]?.goalAchieved).toBe(true)

    const requests = report.requests as Array<Record<string, unknown>>
    expect(requests[0]?.inputTokens).toBe(1000)
    expect(requests[0]?.cacheReadTokens).toBe(600)
    expect(requests[1]?.inputTokens).toBe(1400)
    expect(requests[1]?.cacheReadTokens).toBe(1200)
    // 不重复计费：按 nonCached = input - cacheRead 计费。
    // req1: 400*2/1e6 + 600*0.04/1e6 + 50*8/1e6
    // req2: 200*2/1e6 + 1200*0.04/1e6 + 80*8/1e6
    const expected = (400 * 2 + 600 * 0.04 + 50 * 8 + 200 * 2 + 1200 * 0.04 + 80 * 8) / 1_000_000
    const budget = report.summary?.budget as { cost: { amount: number; exact: boolean } }
    expect(budget.cost.exact).toBe(true)
    expect(budget.cost.amount).toBeCloseTo(expected, 10)
    expect(JSON.stringify(report)).not.toContain('sk-deepseek-test-secret-1234567890')
  })

  it('本地 Mock HTTP Server：usage 冲突/缺失时保守记账（不低于预留上界口径）', async () => {
    const server = startServer((_body, hit) => {
      if (hit === 1) {
        // 冲突字段：hit+miss != prompt_tokens。
        return usageBody({
          prompt_tokens: 1000,
          completion_tokens: 20,
          prompt_cache_hit_tokens: 700,
          prompt_cache_miss_tokens: 100,
        })
      }
      // usage 缺失。
      return usageBody(undefined)
    })
    const config = baseConfig({
      model: 'deepseek-flash',
      scenarios: ['simple_qa'],
      modes: ['A', 'D'],
      maxRetries: 0,
    })
    const report = await runRealEval(config, {
      env: {
        NIOMA_EVAL_API_KEY: 'sk-deepseek-test-secret-1234567890',
        NIOMA_EVAL_BASE_URL: server.baseUrl,
        HOME: '/Users/deepseek-test-user',
      },
    })
    const requests = report.requests as Array<Record<string, unknown>>
    expect(requests.length).toBeGreaterThanOrEqual(2)
    for (const request of requests) {
      expect(request.usageSource).toBe('conservative_reservation')
      expect(request.inputTokenUpperBound).toBeGreaterThan(1000)
      expect(request.chargedInputTokens).toBe(request.inputTokenUpperBound)
      expect(request.cacheReadTokens).toBeNull()
    }
    // 冲突 usage：显式异常；缺失 usage：providerUsagePresent=false。
    expect(requests.some((request) => request.usageAnomaly === true)).toBe(true)
    expect(requests.some((request) => request.providerUsagePresent === false)).toBe(true)
    const budget = report.summary?.budget as {
      cumulative: { usageUnavailableRequests: number; inputTokens: number }
    }
    expect(budget.cumulative.usageUnavailableRequests).toBeGreaterThanOrEqual(2)
    const upperBoundSum = requests.reduce(
      (sum, request) => sum + Number(request.inputTokenUpperBound),
      0,
    )
    // 保守记账不得低于预留上界口径（也不低于 provider 报告的 prompt_tokens）。
    expect(budget.cumulative.inputTokens).toBe(upperBoundSum)
    expect(budget.cumulative.inputTokens).toBeGreaterThanOrEqual(1000 * requests.length)
  })

  it('本地 Mock HTTP Server：Anthropic 请求体不带 DeepSeek thinking 字段且 usage 解析不受影响', async () => {
    const server = startServer((body) => {
      expect('thinking' in body).toBe(false)
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 60,
            cache_creation_input_tokens: 10,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const client = createHttpProviderClient()
    const response = await client.complete({
      provider: 'anthropic-messages',
      model: 'deepseek-flash',
      system: 'sys',
      tools: [],
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 100,
      timeoutMs: 2000,
      baseUrl: server.baseUrl,
      apiKey: 'sk-anthropic-test-1234567890',
    })
    expect(response.usage.inputTokenSemantics).toBe('includes-cache-tokens')
    expect(response.usage.inputTokens).toBe(170)
    expect(response.usage.cacheReadTokens).toBe(60)
    expect(response.usage.cacheWriteTokens).toBe(10)
  })
})
