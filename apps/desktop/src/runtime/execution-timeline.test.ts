import { describe, expect, it } from 'vitest'
import type { PromptAssemblyBasis } from '../main/services/execution-timeline-analysis'
import { executionDurations, ExecutionTimelineStore } from './execution-timeline'

const basis: PromptAssemblyBasis = {
  preambleParts: [
    { category: 'nioma_base', label: '身份与边界', text: '你是 Nioma' },
    { category: 'memory', label: '长期记忆', text: '<memory>\n记得测试\n</memory>' },
  ],
  turnParts: {
    context: [],
    separator: '',
    userInputBlock: '用户任务：\n你好',
    full: '用户任务：\n你好',
  },
  piSystemKnown: true,
}

function payload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'demo-model',
    temperature: 0.2,
    max_tokens: 1024,
    messages: [
      { role: 'system', content: '你是 Nioma\n\n<memory>\n记得测试\n</memory>' },
      { role: 'user', content: '用户任务：\n你好' },
    ],
    tools: [{ type: 'function', function: { name: 'read', description: 'read' } }],
    ...extra,
  }
}

function startStore(
  nowRef: { value: number },
  options: ConstructorParameters<typeof ExecutionTimelineStore>[0] = {},
  secret = '',
) {
  const store = new ExecutionTimelineStore({ ...options, now: () => nowRef.value })
  const handle = store.startRun({
    sessionId: 's1',
    runId: 'r1',
    startedAt: nowRef.value,
    input: '你好',
    channel: { provider: 'openai', modelId: 'demo-model' },
    mode: 'agent',
  }, secret)
  handle.setModelContext(200_000)
  return { store, handle }
}

describe('ExecutionTimelineStore', () => {
  it('关闭响应正文时只记录压缩状态和用量', () => {
    const { store, handle } = startStore({ value: 1000 })
    store.applyPolicy({
      recordTimeline: true, requestBodies: false, responseBodies: false,
      toolDetails: false, redactSensitive: true,
    })
    handle.compactionStart('manual', 1100)
    handle.compactionEnd({ ok: true, summary: '私密摘要', tokensBefore: 50000 }, 1200)
    const target = { sessionId: 's1', runId: 'r1' }
    const event = store.snapshot(target)!.events.find(item => item.kind === 'compaction')!
    expect(event.summary).toContain('手动压缩完成 · 压缩前 50000')
    const detail = store.eventDetail({ ...target, eventId: event.id })!
    expect(detail.sections.map(section => section.label)).toEqual(['触发原因', '压缩结果'])
    expect(JSON.stringify(detail)).not.toContain('私密摘要')
  })

  it('records a complete turn: requests, response, thinking, parallel tools, files, interactions and summary', () => {
    const now = { value: 1_000 }
    const { store, handle } = startStore(now)
    handle.contextBuilt({
      toolNames: ['read', 'grep'],
      skillNames: ['demo'],
      memoryCount: 1,
      todoCount: 0,
      taskCount: 0,
      hasProjectInstructions: true,
      pluginCount: 0,
      preambleChars: 100,
    })
    now.value = 1_100
    const req1 = handle.captureRequest(payload(), '', basis)
    expect(req1).toBe(1)
    handle.markFirstToken(1_200)

    // 两次模型请求之间开始两次并行工具：总耗时不能用 400+400 冒充。
    now.value = 1_300
    handle.completeResponse(
      {
        text: '先读取文件',
        thinking: '我需要查看两个文件',
        toolCalls: [
          { id: 'call_a', name: 'read', arguments: { path: 'a.txt' } },
          { id: 'call_b', name: 'read', arguments: { path: 'b.txt' } },
        ],
        stopReason: 'toolUse',
        usage: {
          input: 100,
          output: 20,
          cacheRead: 50,
          cacheWrite: 0,
          totalTokens: 170,
          reasoning: 10,
          cost: { total: 0.002, totalFromProvider: true },
        },
      },
      1_400,
    )
    now.value = 1_500
    handle.toolStart('call_a', 'read', { path: 'a.txt' }, 1_500)
    now.value = 1_520
    handle.toolStart('call_b', 'read', { path: 'b.txt' }, 1_520)
    now.value = 1_900
    handle.toolEnd('call_a', 'read', { path: 'a.txt' }, { durationMs: 400, outputSummary: 'A', result: { content: 'A 内容' } }, 1_900)
    now.value = 1_920
    handle.toolEnd(
      'call_b',
      'read',
      { path: 'b.txt' },
      { durationMs: 400, outputSummary: 'B', result: { content: 'B 内容' } },
      1_920,
    )
    handle.fileChanged([
      { path: 'src/a.txt', added: 2, removed: 1, diff: '-旧\n+新', isNew: false },
    ])
    handle.fileChanged([{ path: 'src/new.txt', added: 5, removed: 0, isNew: true }])
    handle.interactionStart('i1', 'approval', { toolName: 'bash', command: 'rm -rf tmp', sessionId: 's1', runId: 'r1' }, 1_950)
    handle.interactionEnd('i1', { decision: 'once', source: 'user' }, 2_050)
    handle.compactionStart('threshold', 2_060)
    expect(store.snapshot({ sessionId: 's1', runId: 'r1' })!.events.at(-1)?.summary).toContain('正在生成历史摘要')
    handle.compactionEnd({ ok: true, summary: '保留的任务进度', tokensBefore: 17000, tokensAfter: 3000, contextWindow: 200_000 }, 2_160)
    handle.retryStart({ attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'HTTP 500' }, 2_170)
    handle.retryEnd({ success: true, attempt: 1 }, 2_370)
    handle.error('一次可恢复异常', 2_380)
    handle.cancel(2_390)

    now.value = 2_400
    handle.finish({
      status: 'done',
      finishedAt: 2_400,
      usage: {
        input: 100,
        output: 20,
        cacheRead: 50,
        cacheWrite: 0,
        reasoning: 10,
        total: 170,
        billing: { source: 'reported', currency: 'USD', amount: 0.002 },
      },
    })

    const snapshot = store.snapshot({ sessionId: 's1', runId: 'r1' })!
    expect(snapshot.status).toBe('done')
    expect(snapshot.summary.modelRequests).toBe(1)
    expect(snapshot.summary.toolCalls).toBe(2)
    expect(snapshot.summary.totalDurationMs).toBe(1_400)
    expect(snapshot.summary.totalTokens).toBe(170)
    expect(snapshot.summary.cacheHitRate).toBeCloseTo(50 / 150, 6)
    expect(snapshot.summary.cost).toEqual({ source: 'reported', currency: 'USD', amount: 0.002 })
    const compact = snapshot.events.find(event => event.kind === 'compaction')!
    expect(compact.summary).toContain('达到阈值自动压缩完成 · 压缩前 17000 · 压缩后约 3000')
    expect(store.eventDetail({ sessionId: 's1', runId: 'r1', eventId: compact.id })!.sections)
      .toContainEqual(expect.objectContaining({ label: '压缩摘要', text: '保留的任务进度' }))
    const kinds = snapshot.events.map((event) => event.kind)
    expect(kinds).toEqual(expect.arrayContaining([
      'user_input',
      'context_build',
      'system_prompt',
      'model_request',
      'model_response',
      'thinking',
      'tool_call',
      'file_change',
      'interaction',
      'compaction',
      'retry',
      'error',
      'cancel',
      'run_end',
    ]))
    const tools = snapshot.events.filter((event) => event.kind === 'tool_call')
    expect(tools).toHaveLength(2)
    expect(tools.every((event) => event.parallel === true)).toBe(true)
    expect(tools.every((event) => event.durationMs === 400)).toBe(true)

    const request = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'meta' })!
    expect(request.meta.provider).toBe('openai')
    expect(request.meta.firstTokenMs).toBe(100)
    expect(request.meta.durationMs).toBe(300)
    expect(request.meta.outputTokensPerSecond).toBeCloseTo(100, 5)
    expect(request.meta.usage).toMatchObject({
      input: 100,
      output: 20,
      reasoning: 10,
      reasoningReported: true,
      cacheRead: 50,
      cacheWrite: 0,
      total: 170,
    })
    expect(request.meta.cost).toEqual({ source: 'reported', currency: 'USD', amount: 0.002 })
    expect(request.meta.context).toMatchObject({ tokens: 170, window: 200_000 })
    expect(request.meta.context?.percent).toBeCloseTo(0.085, 8)
    expect(request.meta.params).toEqual({ model: 'demo-model', temperature: 0.2, max_tokens: 1024 })

    const response = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'response' })!
    expect(response.text).toContain('先读取文件')
    expect(response.text).toContain('我需要查看两个文件')
    const thinkingEvent = snapshot.events.find((event) => event.kind === 'thinking')!
    const thinkingDetail = store.eventDetail({ sessionId: 's1', runId: 'r1', eventId: thinkingEvent.id })!
    expect(thinkingDetail.sections[0]?.text).toContain('我需要查看两个文件')
    const toolEvent = tools[0]!
    const toolDetail = store.eventDetail({ sessionId: 's1', runId: 'r1', eventId: toolEvent.id })!
    expect(toolDetail.sections.map((section) => section.label)).toEqual(
      expect.arrayContaining(['调用参数', '执行结果', '执行结果摘要']),
    )
  })

  it('keeps actual request body in all views and builds source analysis and adjacent diff', () => {
    const now = { value: 5_000 }
    const { store, handle } = startStore(now)
    const first = payload()
    handle.captureRequest(first, '', basis)
    now.value = 5_100
    handle.completeResponse(
      {
        text: '第一版',
        thinking: '',
        toolCalls: [],
        stopReason: 'stop',
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { total: 0, totalFromProvider: true } },
      },
      5_200,
    )
    now.value = 5_300
    const second = {
      ...payload({ instructions: '系统提示词变化' }),
      temperature: 0.5,
      messages: [
        { role: 'user', content: '用户任务：\n你好' },
        { role: 'assistant', content: [{ type: 'text', text: '第一版' }] },
        { role: 'tool', tool_call_id: 'c1', content: '工具返回内容' },
        { role: 'user', content: '用户任务：\n再问一次' },
      ],
      tools: [
        { type: 'function', function: { name: 'read', description: 'read changed' } },
        { type: 'function', function: { name: 'grep', description: 'grep' } },
      ],
    }
    handle.captureRequest(second, '', basis)
    now.value = 5_400
    handle.completeResponse(
      {
        text: '第二版',
        thinking: '',
        toolCalls: [],
        stopReason: 'stop',
        usage: { input: 200, output: 20, cacheRead: 100, cacheWrite: 0, totalTokens: 320, cost: { total: 0.003, totalFromProvider: false } },
      },
      5_500,
    )
    handle.finish({ status: 'done', finishedAt: 5_600 })

    const raw = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'raw' })!
    expect(JSON.parse(raw.text!)).toEqual(first)
    const messages = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 2, view: 'messages' })!
    expect(messages.blocks?.some((block) => block.label === '工具返回')).toBe(true)
    const tools = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 2, view: 'tools' })!
    expect(tools.text).toContain('grep')
    const params = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 2, view: 'params' })!
    expect(params.text).toContain('"temperature": 0.5')
    expect(params.text).not.toContain('messages')

    const sources = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'sources' })!
    expect(sources.sources?.entries.some((entry) => entry.category === 'memory')).toBe(true)
    expect(sources.sources?.entries.some((entry) => entry.category === 'user_input')).toBe(true)
    expect(sources.sources?.entries.some((entry) => entry.category === 'mcp_tools')).toBe(true)
    expect(sources.sources?.exactPromptTokens).toBe(100)

    const diff = store.diff({ sessionId: 's1', runId: 'r1', fromRequestId: 1, toRequestId: 2 })
    expect(diff.messages.added.length).toBeGreaterThan(0)
    expect(diff.tools.added.map((tool) => tool.name)).toContain('grep')
    expect(diff.tools.changed.map((tool) => tool.key)).toContain('read')
    expect(diff.params.changed.map((item) => item.key)).toContain('temperature')
    expect(diff.contextTokens).toEqual({ before: 110, after: 320, delta: 210 })
    expect(diff.cacheHitRate.before).toBe(0)
    expect(diff.cacheHitRate.after).toBeCloseTo(100 / 300, 6)
    expect(diff.diffText).toContain('本次新增内容与 Token 估算')

    // 兼容旧的「查看提示词」接口：仍能按 index 读取同一份请求体。
    const legacy = store.inspectPrompt({ sessionId: 's1', runId: 'r1', index: 2 })
    expect(legacy.selected).toBe(2)
    expect(JSON.parse(legacy.json!)).toEqual(second)
  })

  it('redacts credentials, channel keys and media from every stored view', () => {
    const now = { value: 9_000 }
    const secretKey = 'channel-secret-key-123456'
    const { store, handle } = startStore(now, {}, secretKey)
    handle.captureRequest(
      payload({
        messages: [
          {
            role: 'user',
            content:
              'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789\ncookie=session=abc\n' +
              `key=${secretKey}\n用户任务：\n你好`,
          },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJDREVGRw==' } }] },
        ],
        authorization: 'Bearer header-secret',
        cookie: 'sid=secret-cookie',
        api_key: 'plain-api-key',
        nested: { password: 'pw-secret' },
      }),
      secretKey,
      basis,
    )
    handle.toolStart('call_1', 'bash', { command: `curl -H "Authorization: Bearer ${secretKey}" https://x` }, 9_100)
    handle.toolEnd(
      'call_1',
      'bash',
      { command: `curl -H "Authorization: Bearer ${secretKey}" https://x` },
      {
        durationMs: 10,
        outputSummary: `Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789`,
        result: { output: `Cookie: session=abc\n${secretKey}` },
      },
      9_200,
    )
    handle.error(`request failed with key ${secretKey}`, 9_300)
    handle.finish({ status: 'failed', finishedAt: 9_400 })
    const snapshot = store.snapshot({ sessionId: 's1', runId: 'r1' })!
    const raw = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'raw' })!
    const messages = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'messages' })!
    const details = snapshot.events.map((event) => store.eventDetail({ sessionId: 's1', runId: 'r1', eventId: event.id }))
    const everything = JSON.stringify({ snapshot, raw, messages, details })
    for (const secret of [
      'sk-abcdefghijklmnopqrstuvwxyz0123456789',
      'header-secret',
      'secret-cookie',
      'plain-api-key',
      'pw-secret',
      secretKey,
      'QUJDREVGRw==',
    ]) {
      expect(everything).not.toContain(secret)
    }
    expect(raw.text).toContain('[已隐藏凭据]')
    expect(raw.text).toContain('[已省略二进制内容]')
  })

  it('bounds runs, events, requests and payload bytes for long-running use', () => {
    const now = { value: 1 }
    const store = new ExecutionTimelineStore({
      maxRuns: 2,
      maxEventsPerRun: 5,
      maxRequestsPerRun: 2,
      maxPayloadBytes: 300,
      maxPayloadRequests: 4,
      now: () => now.value,
    })
    for (let runIndex = 0; runIndex < 4; runIndex += 1) {
      now.value += 100
      const handle = store.startRun({
        sessionId: 's',
        runId: `r${runIndex}`,
        startedAt: now.value,
        input: `第 ${runIndex} 轮`,
        channel: { provider: 'openai', modelId: 'demo-model' },
      })
      for (let request = 0; request < 4; request += 1) {
        handle.captureRequest(payload({ index: request, blob: 'x'.repeat(200) }), '', basis)
        handle.contextBuilt({ toolNames: [] })
        handle.error('e'.repeat(100), now.value)
      }
      handle.toolStart('t1', 'read', { path: 'a' }, now.value)
      handle.toolEnd('t1', 'read', { path: 'a' }, { durationMs: 5, result: { content: 'x'.repeat(500) } }, now.value + 5)
      handle.finish({ status: 'done', finishedAt: now.value + 10 })
    }
    // 循环引用载荷不能让采集抛错或拖垮运行。
    const live = store.startRun({
      sessionId: 's',
      runId: 'cycle',
      startedAt: 10_000,
      input: '循环载荷',
      channel: { provider: 'openai', modelId: 'demo-model' },
    })
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    live.captureRequest(cyclic, '', basis)
    live.finish({ status: 'done', finishedAt: 10_100 })

    const stats = store.debugStats()
    expect(stats.runs).toBeLessThanOrEqual(2)
    const limited = store.snapshot({ sessionId: 's', runId: 'r3' })!
    expect(limited.events.length).toBeLessThanOrEqual(5)
    expect(limited.requests.length).toBeLessThanOrEqual(2)
    expect(limited.truncated).toBe(true)
    // 旧 run 已被淘汰，且请求体超过 300 字节时明确标记未保存而不是挤爆内存。
    expect(store.snapshot({ sessionId: 's', runId: 'r0' })).toBeNull()
    const request = store.requestDetail({ sessionId: 's', runId: 'cycle', requestId: 1, view: 'raw' })!
    expect(request.meta.hasPayload).toBe(false)
    expect(request.text).toContain('未保存')
  })
})

it('并行工具耗时合并并扣除交互等待，模型与工具不重复计时', () => {
  expect(executionDurations([
    { kind: 'tool_call', startedAt: 50, endedAt: 120 },
    { kind: 'tool_call', startedAt: 40, endedAt: 100 },
    { kind: 'model_request', startedAt: 0, endedAt: 40 },
    { kind: 'interaction', startedAt: 70, endedAt: 90 },
  ])).toEqual({ modelMs: 40, toolMs: 60, interactionMs: 20 })
})

describe('Round 24 运行时上下文组成观测', () => {
  it('未开启请求正文记录时也记录脱敏 contextUsage，并在响应后补全 Provider 用量', () => {
    const now = { value: 1_000 }
    const { store, handle } = startStore(now)
    const captured = handle.captureRequest(payload(), '', basis)
    expect(captured).toBe(1)
    handle.completeResponse(
      {
        text: '完成',
        thinking: '',
        toolCalls: [],
        stopReason: 'stop',
        usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 160 },
      },
      1_300,
    )
    const detail = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'meta' })!
    const usage = detail.meta.contextUsage
    expect(usage).toBeTruthy()
    expect(usage!.totals.characters).toBeGreaterThan(0)
    expect(usage!.entries.some((entry) => entry.source === 'long_term_memory')).toBe(true)
    expect(usage!.entries.some((entry) => entry.source === 'tool_schema')).toBe(true)
    expect(usage!.measurements.estimatedTokens).toBe('conservative-estimate')
    expect(usage!.providerUsage.inputTokens).toBe(100)
    expect(usage!.providerUsage.cacheReadTokens).toBe(50)
    expect(usage!.measurements.providerInputTokens).toBe('provider-actual')
    // 脱敏：诊断元数据不含提示词正文。
    expect(JSON.stringify(usage)).not.toContain('记得测试')
  })
})
