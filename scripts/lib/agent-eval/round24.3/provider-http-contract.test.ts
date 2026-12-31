import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveLocalHttp, type LocalHttpServerHandle } from '../local-http-server'
import { createHttpProviderClient } from './provider-http'
import { runRealEval } from './runner'
import type { RealEvalConfig } from './config'
import { resolveRunStatePaths } from './checkpoint'

const servers: LocalHttpServerHandle[] = []
const tmpDirs: string[] = []
afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true)
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r243-http-'))
  tmpDirs.push(dir)
  return dir
}

function startServer(handler: (req: Request, body: unknown, hit: number) => Response | Promise<Response>) {
  const bodies: unknown[] = []
  let hits = 0
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      hits += 1
      const text = await req.text()
      let parsed: unknown = null
      try {
        parsed = text ? JSON.parse(text) : null
      } catch {
        parsed = text
      }
      bodies.push({ url: new URL(req.url).pathname, headers: Object.fromEntries(req.headers.entries()), body: parsed })
      return await handler(req, parsed, hits)
    },
  })
  servers.push(server)
  return { baseUrl: `${server.url.origin}/v1`, bodies, hits: () => hits }
}

function baseConfig(overrides: Partial<RealEvalConfig> = {}): RealEvalConfig {
  const dir = tempDir()
  const runId = overrides.runId ?? `http-test-${Math.random().toString(36).slice(2, 10)}`
  const stateDir = overrides.stateDir ?? dir
  const paths = resolveRunStatePaths(stateDir, runId)
  return {
    dryRun: false,
    authorized: true,
    modes: ['A'],
    provider: 'openai-compatible',
    model: 'mock-model',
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
    timeoutMs: 1000,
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

function envFor(baseUrl: string) {
  return {
    NIOMA_EVAL_API_KEY: 'sk-http-test-secret-1234567890',
    NIOMA_EVAL_BASE_URL: baseUrl,
    HOME: '/Users/http-test-user',
  }
}

function openAiTextResponse(text: string, usage: Record<string, unknown> | null = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      ...(usage === null ? {} : { usage }),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function openAiToolResponse(
  calls: Array<{ id?: string; name: string; arguments: string }>,
  usage: Record<string, unknown> | undefined = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: calls.map((call, index) => ({
              id: call.id ?? `call_${index}`,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: 'tool_calls',
        },
      ],
      ...(usage === null ? {} : { usage }),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function anthropicResponse(content: unknown[], stopReason: string, usage: Record<string, unknown> | undefined) {
  return new Response(
    JSON.stringify({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      content,
      stop_reason: stopReason,
      ...(usage === null ? {} : { usage }),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

describe('Round 24.3 Provider HTTP 协议兼容性（本地 Mock Server，无外部网络）', () => {
  it('OpenAI Chat Completions 序列化系统提示/消息/工具并解析 usage 与缓存统计', async () => {
    const server = startServer(() =>
      openAiTextResponse('pong', {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 40 },
      }),
    )
    const client = createHttpProviderClient()
    const response = await client.complete({
      provider: 'openai-compatible',
      model: 'mock-openai',
      system: 'SYS-PROMPT',
      tools: [
        {
          type: 'function',
          function: {
            name: 'read',
            description: 'read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
      messages: [{ role: 'user', content: 'hello' }],
      maxOutputTokens: 123,
      timeoutMs: 1000,
      baseUrl: server.baseUrl,
      apiKey: 'sk-http-test-secret-1234567890',
    })
    expect(response.content).toBe('pong')
    expect(response.toolCalls).toEqual([])
    expect(response.finishReason).toBe('stop')
    expect(response.usage.inputTokens).toBe(100)
    expect(response.usage.outputTokens).toBe(20)
    expect(response.usage.cacheReadTokens).toBe(40)
    expect(response.usage.providerUsagePresent).toBe(true)
    expect(response.usage.usageAnomaly).toBe(false)
    expect(server.hits()).toBe(1)
    const captured = server.bodies[0] as { url: string; headers: Record<string, string>; body: Record<string, unknown> }
    expect(captured.url).toBe('/v1/chat/completions')
    expect(captured.headers.authorization).toBe('Bearer sk-http-test-secret-1234567890')
    expect(captured.body.model).toBe('mock-openai')
    expect(captured.body.stream).toBe(false)
    expect(captured.body.max_tokens).toBe(123)
    const messages = captured.body.messages as Array<Record<string, unknown>>
    expect(messages[0]).toEqual({ role: 'system', content: 'SYS-PROMPT' })
    expect(messages[1]).toEqual({ role: 'user', content: 'hello' })
    const tools = captured.body.tools as Array<{ function: { name: string; parameters: unknown } }>
    expect(tools[0]?.function.name).toBe('read')
    expect(tools[0]?.function.parameters).toEqual({ type: 'object', properties: { path: { type: 'string' } } })
  })

  it('真实 runner 经 HTTP 执行 OpenAI：记录实际 usage/cache/费用并脱敏', async () => {
    const server = startServer(() => openAiTextResponse('这个项目使用 Bun 运行时。'))
    const config = baseConfig({
      price: {
        inputPerMillionTokens: 10,
        outputPerMillionTokens: 20,
        currency: 'CNY',
        cacheReadPerMillionTokens: 5,
        cacheWritePerMillionTokens: 10,
      },
    })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(report.realModelCalls).toBe(1)
    expect(report.summary?.providerActualUsage).toBe(true)
    expect(report.tasks?.[0]?.goalAchieved).toBe(true)
    const request = report.requests?.[0] as Record<string, unknown>
    expect(request.inputTokens).toBe(100)
    expect(request.outputTokens).toBe(20)
    expect(request.cacheReadTokens).toBeNull()
    // 缓存明细：prompt_tokens_details.cached_tokens 未提供 → null 记录，但基础 usage 可用。
    expect(request.providerUsagePresent).toBe(true)
    expect(JSON.stringify(report)).not.toContain('sk-http-test-secret-1234567890')
    expect(JSON.stringify(report)).not.toContain('这个项目使用 Bun 运行时')
  })

  it('多工具调用与 tool_call_id 关联：OpenAI 回传两个工具结果', async () => {
    const server = startServer((_req, _body, hit) => {
      if (hit === 1) {
        return openAiToolResponse([
          { id: 'call_read', name: 'read', arguments: JSON.stringify({ path: 'src/service.ts' }) },
          { id: 'call_grep', name: 'grep', arguments: JSON.stringify({ pattern: 'interface', path: 'src' }) },
        ])
      }
      return openAiTextResponse('已读取并搜索。')
    })
    const config = baseConfig({ scenarios: ['multi_file_refactor'], modes: ['A'] })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(2)
    const secondRequest = server.bodies[1] as { body: { messages: Array<Record<string, unknown>> } }
    const messages = secondRequest.body.messages
    const assistant = messages.find((item) => item.role === 'assistant') as {
      tool_calls?: Array<{ id: string; type: string; function: { name: string } }>
    }
    expect(assistant?.tool_calls?.map((call) => call.id)).toEqual(['call_read', 'call_grep'])
    expect(assistant?.tool_calls?.map((call) => call.function.name)).toEqual(['read', 'grep'])
    const toolMessages = messages.filter((item) => item.role === 'tool')
    expect(toolMessages.map((item) => item.tool_call_id)).toEqual(['call_read', 'call_grep'])
    expect(String(toolMessages[0]?.content)).toContain('src/service.ts')
    const firstRequestRecord = report.requests?.[0] as Record<string, unknown>
    expect(firstRequestRecord.toolCallCount).toBe(2)
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.toolCallAttempts).toBe(2)
    expect(task.toolCallSuccesses).toBe(2)
  })

  it('Anthropic Messages 序列化/解析、多工具 tool_use 与 tool_result/tool_use_id 回传', async () => {
    const server = startServer((_req, _body, hit) => {
      if (hit === 1) {
        return anthropicResponse(
          [
            { type: 'text', text: '读取中' },
            { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'src/service.ts' } },
            { type: 'tool_use', id: 'tu_2', name: 'grep', input: { pattern: 'interface', path: 'src' } },
          ],
          'tool_use',
          {
            input_tokens: 100,
            output_tokens: 30,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 10,
          },
        )
      }
      return anthropicResponse(
        [{ type: 'text', text: '已完成。' }],
        'end_turn',
        { input_tokens: 150, output_tokens: 10 },
      )
    })
    const config = baseConfig({
      provider: 'anthropic-messages',
      scenarios: ['multi_file_refactor'],
      modes: ['A'],
    })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(2)
    const first = server.bodies[0] as {
      url: string
      headers: Record<string, string>
      body: {
        model: string
        system: string
        max_tokens: number
        messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>
        tools: Array<{ name: string; description: string; input_schema: unknown }>
      }
    }
    expect(first.url).toBe('/v1/messages')
    expect(first.headers['x-api-key']).toBe('sk-http-test-secret-1234567890')
    expect(first.headers['anthropic-version']).toBe('2023-06-01')
    expect(typeof first.body.system).toBe('string')
    expect(first.body.system.length).toBeGreaterThan(0)
    expect(first.body.max_tokens).toBeGreaterThan(0)
    expect(first.body.messages[0]?.role).toBe('user')
    expect(first.body.tools.some((tool) => tool.name === 'read' && 'input_schema' in tool)).toBe(true)
    expect(first.body.tools[0]).toHaveProperty('description')

    const second = server.bodies[1] as {
      body: { messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> }
    }
    const assistant = second.body.messages.find((item) => item.role === 'assistant')
    expect(Array.isArray(assistant?.content)).toBe(true)
    const assistantBlocks = assistant?.content as Array<Record<string, unknown>>
    const toolUses = assistantBlocks.filter((block) => block.type === 'tool_use')
    expect(toolUses.map((block) => block.id)).toEqual(['tu_1', 'tu_2'])
    expect(toolUses.map((block) => block.name)).toEqual(['read', 'grep'])
    const last = second.body.messages[second.body.messages.length - 1]
    expect(last?.role).toBe('user')
    const toolResults = (last?.content as Array<Record<string, unknown>>).filter(
      (block) => block.type === 'tool_result',
    )
    expect(toolResults.map((block) => block.tool_use_id)).toEqual(['tu_1', 'tu_2'])
    expect(String(toolResults[0]?.content)).toContain('src/service.ts')

    const request0 = report.requests?.[0] as Record<string, unknown>
    expect(request0.inputTokens).toBe(130) // input_tokens 100 + cache_read 20 + cache_creation 10
    expect(request0.outputTokens).toBe(30)
    expect(request0.cacheReadTokens).toBe(20)
    expect(request0.cacheWriteTokens).toBe(10)
    const request1 = report.requests?.[1] as Record<string, unknown>
    expect(request1.inputTokens).toBe(150)
  })

  it('动态工具集更新：发现失败回退后重建下一次 Provider 工具声明', async () => {
    const server = startServer((_req, _body, hit) => {
      if (hit === 1) {
        return openAiToolResponse([
          {
            id: 'call_search',
            name: 'tool_search',
            arguments: JSON.stringify({ query: '记住这个项目统一使用 bun 运行测试', limit: 4 }),
          },
        ])
      }
      if (hit === 2) {
        return openAiToolResponse([
          {
            id: 'call_memory',
            name: 'memory_add',
            arguments: JSON.stringify({ text: '项目统一使用 bun 运行测试' }),
          },
        ])
      }
      return openAiTextResponse('已记住这个项目的测试约定。')
    })
    const config = baseConfig({ scenarios: ['discovery_failure_fallback'], modes: ['B'] })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(3)
    const first = server.bodies[0] as { body: { tools?: Array<{ function: { name: string } }> } }
    const second = server.bodies[1] as { body: { tools?: Array<{ function: { name: string } }> } }
    const firstTools = (first.body.tools ?? []).map((tool) => tool.function.name)
    const secondTools = (second.body.tools ?? []).map((tool) => tool.function.name)
    expect(firstTools).toContain('tool_search')
    expect(firstTools).not.toContain('memory_add')
    expect(secondTools).toContain('memory_add')
    expect(secondTools).not.toContain('tool_search')
    expect(secondTools.length).toBeGreaterThan(firstTools.length)
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.goalAchieved).toBe(true)
    expect(task.discoveryAttempts).toBe(1)
    expect(task.fallbackReasons).toContain('discovery_failed')
    expect(Number(task.activeToolCount)).toBeGreaterThan(firstTools.length)
    expect(task.extraModelRoundTrips).toBeGreaterThanOrEqual(1)
  })

  it('空响应（空 choices / 空内容）不崩溃且标记 empty_response', async () => {
    const server = startServer(() =>
      new Response(JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 0 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const config = baseConfig({ scenarios: ['simple_qa'], modes: ['A'] })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(1)
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.stopReason).toBe('empty_response')
    expect(task.goalAchieved).toBe(false)
    const request = report.requests?.[0] as Record<string, unknown>
    expect(request.emptyResponse).toBe(true)
    expect(request.protocolAnomalies).toContain('empty_choices')
  })

  it('非法 JSON 工具参数不执行工具并回传错误结果', async () => {
    const server = startServer((_req, _body, hit) => {
      if (hit === 1) {
        return openAiToolResponse([{ id: 'call_bad', name: 'read', arguments: '{"path":' }])
      }
      return openAiTextResponse('无法读取文件。')
    })
    const config = baseConfig({ scenarios: ['single_file_read'], modes: ['A'] })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(2)
    const second = server.bodies[1] as { body: { messages: Array<Record<string, unknown>> } }
    const toolMessage = second.body.messages.find((item) => item.role === 'tool')
    expect(toolMessage?.tool_call_id).toBe('call_bad')
    expect(String(toolMessage?.content)).toContain('invalid_tool_arguments')
    const firstRecord = report.requests?.[0] as Record<string, unknown>
    expect(
      (firstRecord.protocolAnomalies as string[]).some((item) =>
        item.startsWith('invalid_tool_arguments_json'),
      ),
    ).toBe(true)
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.toolCallAttempts).toBe(0)
  })

  it('finish_reason/stop_reason 异常显式失败', async () => {
    const cases: Array<{
      provider: RealEvalConfig['provider']
      response: Response
      expected: string
    }> = [
      {
        provider: 'openai-compatible',
        response: new Response(
          JSON.stringify({
            choices: [{ message: { content: 'partial' }, finish_reason: 'length' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
        expected: 'finish_reason:length',
      },
      {
        provider: 'openai-compatible',
        response: new Response(
          JSON.stringify({
            choices: [{ message: { content: 'none' }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
        expected: 'finish_reason_mismatch:tool_calls_without_calls',
      },
      {
        provider: 'anthropic-messages',
        response: anthropicResponse([{ type: 'text', text: 'cut' }], 'max_tokens', {
          input_tokens: 10,
          output_tokens: 5,
        }),
        expected: 'finish_reason:max_tokens',
      },
    ]
    for (const testCase of cases) {
      const server = startServer(() => testCase.response.clone())
      const config = baseConfig({
        provider: testCase.provider,
        scenarios: ['simple_qa'],
        modes: ['A'],
      })
      const report = await runRealEval(config, {
        env: envFor(server.baseUrl),
        sleep: async () => undefined,
      })
      const task = report.tasks?.[0] as Record<string, unknown>
      expect(task.failureReason).toBe(testCase.expected)
      expect(task.stopReason).toBe('error')
      expect(server.hits()).toBe(1)
    }
  })

  it('重复调用/重复响应触发 repetition 保护并停止', async () => {
    const server = startServer(() =>
      openAiToolResponse([{ id: 'call_rep', name: 'read', arguments: JSON.stringify({ path: 'src/a.ts' }) }]),
    )
    const config = baseConfig({ scenarios: ['empty_response_duplicate'], modes: ['A'] })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(3)
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.failureReason).toBe('repetition')
    expect(task.stopReason).toBe('error')
    expect(task.status).toBe('failed')
  })

  it('429/5xx 重试全部经过同一预算管理器并最终成功', async () => {
    const server = startServer((_req, _body, hit) => {
      if (hit === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
      }
      if (hit === 2) {
        return new Response('upstream error', { status: 503 })
      }
      return openAiTextResponse('这个项目使用 Bun 运行时。')
    })
    const config = baseConfig({
      scenarios: ['simple_qa'],
      modes: ['A'],
      maxRetries: 2,
      retryBaseDelayMs: 1,
      maxOutputTokens: 20_000,
    })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    expect(server.hits()).toBe(3)
    const requests = report.requests as Array<Record<string, unknown>>
    expect(requests).toHaveLength(3)
    expect(requests.map((item) => item.status)).toEqual(['error', 'error', 'ok'])
    expect(requests.map((item) => item.errorCode)).toEqual([
      'provider_http_429',
      'provider_http_503',
      undefined,
    ])
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.status).toBe('completed')
    expect(task.requests).toBe(3)
    expect(task.usageUnavailableRequests).toBe(2)
    expect(task.chargedOutputTokens).toBeGreaterThan(4096)
    const budget = report.summary?.budget as {
      cumulative: { requests: number; usageUnavailableRequests: number }
    }
    expect(budget.cumulative.requests).toBe(3)
    expect(budget.cumulative.usageUnavailableRequests).toBe(2)
  })

  it('超时与取消：保守记账、不按零成本继续、取消立即停止', async () => {
    const timeoutServer = startServer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120))
      return openAiTextResponse('too late')
    })
    const timeoutConfig = baseConfig({
      scenarios: ['simple_qa', 'pure_chat'],
      modes: ['A'],
      timeoutMs: 25,
      maxRetries: 2,
    })
    const timeoutReport = await runRealEval(timeoutConfig, {
      env: envFor(timeoutServer.baseUrl),
      sleep: async () => undefined,
    })
    expect(timeoutServer.hits()).toBe(1)
    const timeoutTask = timeoutReport.tasks?.[0] as Record<string, unknown>
    expect(timeoutTask.failureReason).toBe('timeout')
    expect(timeoutTask.status).toBe('failed')
    expect(timeoutReport.summary?.stoppedByFailStop).toBe(true)
    expect(timeoutReport.summary?.tasksFailed).toBe(1)
    const timeoutRequest = timeoutReport.requests?.[0] as Record<string, unknown>
    expect(timeoutRequest.errorCode).toBe('provider_timeout')
    expect(timeoutRequest.chargedInputTokens).toBeGreaterThan(0)
    expect(timeoutRequest.chargedOutputTokens).toBeGreaterThan(0)
    expect(timeoutReport.summary?.providerActualUsage).toBe(false)

    const controller = new AbortController()
    const cancelServer = startServer(async (_req, _body, hit) => {
      if (hit === 1) setTimeout(() => controller.abort(new Error('cancelled')), 5)
      await new Promise((resolve) => setTimeout(resolve, 120))
      return openAiTextResponse('cancelled late')
    })
    const cancelConfig = baseConfig({
      scenarios: ['simple_qa', 'pure_chat'],
      modes: ['A'],
      timeoutMs: 1000,
      maxRetries: 2,
    })
    const cancelReport = await runRealEval(cancelConfig, {
      env: envFor(cancelServer.baseUrl),
      signal: controller.signal,
      sleep: async () => undefined,
    })
    expect(cancelServer.hits()).toBe(1)
    expect(cancelReport.summary?.cancelled).toBe(true)
    const cancelRequest = cancelReport.requests?.[0] as Record<string, unknown>
    expect(cancelRequest.errorCode).toBe('provider_cancelled')
    expect(cancelRequest.usageSource).toBe('conservative_reservation')
    expect(cancelRequest.chargedOutputTokens).toBeGreaterThan(0)
  })

  it('usage 缺失/异常保守记账；缓存统计可正确计价', async () => {
    const missingServer = startServer(() => openAiTextResponse('这个项目使用 Bun 运行时。', null))
    const missingConfig = baseConfig({
      scenarios: ['simple_qa'],
      modes: ['A'],
      maxOutputTokens: 100,
      price: {
        inputPerMillionTokens: 1,
        outputPerMillionTokens: 2,
        currency: 'CNY',
        cacheReadPerMillionTokens: null,
        cacheWritePerMillionTokens: null,
      },
    })
    const missingReport = await runRealEval(missingConfig, {
      env: envFor(missingServer.baseUrl),
      sleep: async () => undefined,
    })
    const missingRequest = missingReport.requests?.[0] as Record<string, unknown>
    expect(missingRequest.providerUsagePresent).toBe(false)
    expect(missingRequest.usageSource).toBe('conservative_reservation')
    expect(missingRequest.inputTokens).toBeNull()
    expect(missingRequest.chargedOutputTokens).toBe(100)
    expect(Number(missingRequest.chargedInputTokens)).toBeGreaterThan(0)
    const missingBudget = missingReport.summary?.budget as {
      cost: { known: boolean; amount: number; upperBound: boolean }
      usageUnavailableRequests: number
    }
    expect(missingBudget.usageUnavailableRequests).toBe(1)
    expect(missingBudget.cost.known).toBe(false)
    expect(missingBudget.cost.upperBound).toBe(true)
    expect(missingBudget.cost.amount).toBeGreaterThan(0)

    const anomalyServer = startServer(() =>
      openAiTextResponse('这个项目使用 Bun 运行时。', {
        prompt_tokens: 100,
        completion_tokens: -5,
      }),
    )
    const anomalyReport = await runRealEval(baseConfig({ scenarios: ['simple_qa'], modes: ['A'] }), {
      env: envFor(anomalyServer.baseUrl),
      sleep: async () => undefined,
    })
    const anomalyRequest = anomalyReport.requests?.[0] as Record<string, unknown>
    expect(anomalyRequest.usageAnomaly).toBe(true)
    expect(anomalyRequest.usageSource).toBe('conservative_reservation')
    expect(anomalyRequest.providerUsagePresent).toBe(false)

    // 未建模的其他计费项（如音频 Token）无法确定单价时按安全上界（异常→预留上界保守记账）。
    const otherBillingServer = startServer(() =>
      openAiTextResponse('这个项目使用 Bun 运行时。', {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        completion_tokens_details: { reasoning_tokens: 5, audio_tokens: 7 },
      }),
    )
    const otherBillingReport = await runRealEval(
      baseConfig({ scenarios: ['simple_qa'], modes: ['A'] }),
      { env: envFor(otherBillingServer.baseUrl), sleep: async () => undefined },
    )
    const otherBillingRequest = otherBillingReport.requests?.[0] as Record<string, unknown>
    expect(otherBillingRequest.usageAnomaly).toBe(true)
    expect(otherBillingRequest.usageSource).toBe('conservative_reservation')

    const cacheServer = startServer(() =>
      openAiTextResponse('这个项目使用 Bun 运行时。', {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 40 },
      }),
    )
    const cacheReport = await runRealEval(
      baseConfig({
        scenarios: ['simple_qa'],
        modes: ['A'],
        price: {
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20,
          currency: 'CNY',
          cacheReadPerMillionTokens: 5,
          cacheWritePerMillionTokens: null,
        },
      }),
      { env: envFor(cacheServer.baseUrl), sleep: async () => undefined },
    )
    const cacheRequest = cacheReport.requests?.[0] as Record<string, unknown>
    expect(cacheRequest.inputTokens).toBe(100)
    expect(cacheRequest.outputTokens).toBe(20)
    expect(cacheRequest.cacheReadTokens).toBe(40)
    const cacheBudget = cacheReport.summary?.budget as {
      cost: { amount: number; known: boolean }
      cacheReadTokens: number
    }
    expect(cacheBudget.cacheReadTokens).toBe(40)
    // noncached=60*10 + cacheRead40*5 + output20*20 = 1200 /1e6
    expect(cacheBudget.cost.amount).toBeCloseTo(0.0012, 10)
    expect(cacheBudget.cost.known).toBe(true)
  })

  it('非法 JSON 响应标记 provider_invalid_json 并保守记账', async () => {
    const server = startServer(
      () => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    const config = baseConfig({ scenarios: ['simple_qa'], modes: ['A'] })
    const report = await runRealEval(config, {
      env: envFor(server.baseUrl),
      sleep: async () => undefined,
    })
    const task = report.tasks?.[0] as Record<string, unknown>
    expect(task.failureReason).toBe('provider_invalid_json')
    const request = report.requests?.[0] as Record<string, unknown>
    expect(request.errorCode).toBe('provider_invalid_json')
    expect(request.usageSource).toBe('conservative_reservation')
  })

  it('缓存与输入 Token 不重复计费：cached_tokens 超过 prompt_tokens 判为异常；Anthropic 归一后按非缓存输入计费', async () => {
    // OpenAI：cached_tokens 是 prompt_tokens 的子集，超过 prompt_tokens 说明口径不一致
    const overlapServer = startServer(() =>
      openAiTextResponse('这个项目使用 Bun 运行时。', {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 120 },
      }),
    )
    const overlapReport = await runRealEval(
      baseConfig({
        scenarios: ['simple_qa'],
        modes: ['A'],
        price: {
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20,
          currency: 'CNY',
          cacheReadPerMillionTokens: 5,
          cacheWritePerMillionTokens: null,
        },
      }),
      { env: envFor(overlapServer.baseUrl), sleep: async () => undefined },
    )
    const overlapRequest = overlapReport.requests?.[0] as Record<string, unknown>
    expect(overlapRequest.usageAnomaly).toBe(true)
    expect(overlapRequest.usageSource).toBe('conservative_reservation')
    const overlapBudget = overlapReport.summary?.budget as {
      cost: { known: boolean; upperBound: boolean }
    }
    expect(overlapBudget.cost.known).toBe(false)
    expect(overlapBudget.cost.upperBound).toBe(true)

    // Anthropic：input_tokens 不含缓存，归一为 totalInput 后
    // nonCached = totalInput - cacheRead - cacheWrite = input_tokens，不重复计费
    const anthropicServer = startServer(() =>
      anthropicResponse([{ type: 'text', text: '完成。' }], 'end_turn', {
        input_tokens: 60,
        output_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 10,
      }),
    )
    const anthropicReport = await runRealEval(
      baseConfig({
        provider: 'anthropic-messages',
        scenarios: ['simple_qa'],
        modes: ['A'],
        price: {
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20,
          currency: 'CNY',
          cacheReadPerMillionTokens: 5,
          cacheWritePerMillionTokens: 8,
        },
      }),
      { env: envFor(anthropicServer.baseUrl), sleep: async () => undefined },
    )
    const anthropicRequest = anthropicReport.requests?.[0] as Record<string, unknown>
    expect(anthropicRequest.inputTokens).toBe(100)
    expect(anthropicRequest.cacheReadTokens).toBe(30)
    expect(anthropicRequest.cacheWriteTokens).toBe(10)
    expect(anthropicRequest.usageSource).toBe('provider_usage')
    const anthropicBudget = anthropicReport.summary?.budget as {
      cost: { amount: number; known: boolean; exact: boolean }
    }
    // nonCached=60*10 + cacheRead30*5 + cacheWrite10*8 + output20*20 = 600+150+80+400=1230 /1e6
    expect(anthropicBudget.cost.amount).toBeCloseTo(0.00123, 12)
    expect(anthropicBudget.cost.exact).toBe(true)
  })
})
