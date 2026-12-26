import { describe, expect, it } from 'vitest'
import type { ExecutionCapturePolicy, TimelineRunDelta } from '@nioma/protocol'
import type { PromptAssemblyBasis } from '../main/services/execution-timeline-analysis'
import { ExecutionTimelineStore } from './execution-timeline'

const basis: PromptAssemblyBasis = {
  preambleParts: [],
  turnParts: {
    context: [],
    separator: '',
    userInputBlock: '用户任务：\n测试',
    full: '用户任务：\n测试',
  },
  piSystemKnown: true,
}

const MINIMAL_POLICY: ExecutionCapturePolicy = {
  recordTimeline: true,
  requestBodies: false,
  responseBodies: false,
  toolDetails: false,
  redactSensitive: true,
}

function requestPayload(marker: string): Record<string, unknown> {
  return {
    model: 'demo-model',
    temperature: 0.2,
    messages: [
      { role: 'system', content: `系统提示词 ${marker}` },
      { role: 'user', content: `用户任务 ${marker} Authorization: Bearer sk-secretsecretsecret1234567890` },
      { role: 'assistant', content: `历史回复 ${marker}` },
    ],
    tools: [{ type: 'function', function: { name: 'read', description: `工具定义 ${marker}` } }],
  }
}

function collectStore(policy: ExecutionCapturePolicy): {
  store: ExecutionTimelineStore
  deltas: TimelineRunDelta[]
  handle: ReturnType<ExecutionTimelineStore['startRun']>
} {
  const deltas: TimelineRunDelta[] = []
  const store = new ExecutionTimelineStore({ onDelta: (delta) => deltas.push(delta) })
  const handle = store.startRun(
    {
      sessionId: 's1',
      runId: 'r1',
      startedAt: 1_000,
      input: '默认隐私测试',
      channel: { provider: 'openai', modelId: 'demo-model' },
      capture: policy,
    },
    'channel-secret-key-123456',
  )
  return { store, deltas, handle }
}

describe('ExecutionTimelineStore 采集策略', () => {
  it('默认最小采集时不保留请求/响应/工具正文，增量中只出现安全摘要与缺失原因', () => {
    const marker = 'BODY-MARKER-DO-NOT-CAPTURE'
    const secret = 'sk-secretsecretsecret1234567890'
    const { store, deltas, handle } = collectStore(MINIMAL_POLICY)
    handle.contextBuilt({ toolNames: ['read'], skillNames: ['demo'], memoryCount: 1, hasProjectInstructions: true })
    handle.captureRequest(requestPayload(marker), 'channel-secret-key-123456', basis)
    handle.markFirstToken(1_050)
    handle.thinkingDelta(`思考内容 ${marker}`, 1_060)
    handle.completeResponse(
      {
        text: `回复正文 ${marker}`,
        thinking: `思考内容 ${marker}`,
        toolCalls: [{ id: 'call_1', name: 'read', arguments: { path: 'a.txt', content: marker } }],
        stopReason: 'toolUse',
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
      },
      1_200,
    )
    handle.toolStart('call_1', 'read', { path: 'a.txt', content: marker }, 1_210)
    handle.toolEnd(
      'call_1',
      'read',
      { path: 'a.txt', content: marker },
      { durationMs: 15, outputSummary: `输出摘要 ${marker}`, result: { content: marker } },
      1_240,
    )
    handle.finish({ status: 'done', finishedAt: 1_300 })

    const serialized = JSON.stringify(deltas)
    expect(serialized).not.toContain(marker)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('channel-secret-key-123456')
    // 运行中第一个事件（user_input）在正文关闭时也不含完整输入详情。
    expect(deltas[0]?.events?.[0]?.detail).toBeUndefined()
    expect(deltas[0]?.events?.[0]?.detailOmittedReason).toBe('request_body_disabled')
    const requestDeltas = deltas.flatMap((item) => item.requests ?? [])
    expect(requestDeltas.every((item) => item.payloadJson === undefined && item.responseJson === undefined)).toBe(true)
    expect(requestDeltas.every((item) => item.meta.hasPayload === false)).toBe(true)
    expect(requestDeltas[0]?.meta.payloadOmittedReason).toBe('request_body_disabled')
    expect(requestDeltas.at(-1)?.meta.responseOmittedReason).toBe('response_body_disabled')
    const toolEvent = deltas.flatMap((item) => item.events ?? []).find((item) => item.summary.kind === 'tool_call')
    expect(toolEvent?.detail).toBeUndefined()
    expect(toolEvent?.detailOmittedReason).toBe('tool_details_disabled')
    expect(toolEvent?.summary.summary).not.toContain(marker)

    // 运行时内存查询也只返回缺失原因，不残留正文。
    const snapshot = store.snapshot({ sessionId: 's1', runId: 'r1' })
    expect(JSON.stringify(snapshot)).not.toContain(marker)
    expect(JSON.stringify(snapshot)).not.toContain(secret)
    expect(snapshot?.requests[0]?.hasPayload).toBe(false)
    const raw = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'raw' })
    expect(raw?.text).toContain('未保存')
    expect(raw?.text).not.toContain(marker)
    const response = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'response' })
    expect(response?.text).toBe('尚无响应内容（请求可能仍在进行或未收到响应）。')
    expect(response?.text).not.toContain(marker)
  })

  it('按开关分别采集请求正文、响应正文与工具详情', () => {
    const requestOnly: ExecutionCapturePolicy = {
      recordTimeline: true,
      requestBodies: true,
      responseBodies: false,
      toolDetails: false,
      redactSensitive: true,
    }
    const marker = 'REQUEST-ONLY-MARKER'
    const responseMarker = 'RESPONSE-ONLY-CONTENT'
    const toolMarker = 'TOOL-ONLY-CONTENT'
    const { store, deltas, handle } = collectStore(requestOnly)
    handle.captureRequest(requestPayload(marker), 'channel-secret-key-123456', basis)
    handle.completeResponse(
      {
        text: responseMarker,
        thinking: `THINKING-ONLY-CONTENT`,
        toolCalls: [],
        stopReason: 'stop',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      },
      2_000,
    )
    handle.toolStart('call_2', 'read', { path: 'b.txt', content: toolMarker }, 2_010)
    handle.toolEnd('call_2', 'read', { path: 'b.txt', content: toolMarker }, { durationMs: 5, outputSummary: `OUTPUT ${toolMarker}`, result: { content: toolMarker } }, 2_020)
    handle.finish({ status: 'done', finishedAt: 2_100 })

    const requests = deltas.flatMap((item) => item.requests ?? [])
    expect(requests[0]?.payloadJson).toContain(marker)
    expect(requests[0]?.payloadJson).not.toContain('sk-secretsecretsecret1234567890')
    expect(requests.flatMap((item) => item.responseJson ?? []).length).toBe(0)
    expect(JSON.stringify(deltas)).not.toContain(responseMarker)
    expect(JSON.stringify(deltas)).not.toContain('THINKING-ONLY-CONTENT')
    const tool = deltas.flatMap((item) => item.events ?? []).find((item) => item.summary.kind === 'tool_call')
    expect(tool?.detailOmittedReason).toBe('tool_details_disabled')
    expect(JSON.stringify(deltas)).not.toContain(toolMarker)
    const response = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'response' })
    expect(response?.text).not.toContain(responseMarker)
  })

  it('关闭自动扩展脱敏后仍强制移除认证凭据与媒体二进制', () => {
    const policy: ExecutionCapturePolicy = {
      recordTimeline: true,
      requestBodies: true,
      responseBodies: true,
      toolDetails: true,
      redactSensitive: false,
    }
    const { store, deltas, handle } = collectStore(policy)
    const apiKey = 'sk-abcdefghijklmnopqrstuvwxyz0123456789'
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'
    handle.captureRequest(
      {
        model: 'demo-model',
        authorization: 'Bearer header-token-value',
        messages: [
          {
            role: 'user',
            content: `api key: ${apiKey}\nAuthorization: Bearer ${jwt}\nCookie: sid=cookie-secret\nPOSTGRES_PASSWORD=env-secret`,
          },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'QUJD'.repeat(300)}` } }] },
        ],
      },
      'channel-secret-key-123456',
      basis,
    )
    handle.toolStart('call_3', 'bash', { command: `curl -H "Authorization: Bearer ${apiKey}" https://x` }, 3_100)
    handle.toolEnd(
      'call_3',
      'bash',
      { command: `curl -H "Authorization: Bearer ${apiKey}" https://x` },
      { durationMs: 10, result: { output: `Cookie: sid=cookie-secret\n${jwt}` } },
      3_120,
    )
    handle.finish({ status: 'done', finishedAt: 3_200 })

    const snapshot = store.snapshot({ sessionId: 's1', runId: 'r1' })
    const raw = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'raw' })
    const messages = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'messages' })
    const details = snapshot?.events.map((event) =>
      store.eventDetail({ sessionId: 's1', runId: 'r1', eventId: event.id }),
    )
    const all = JSON.stringify({ snapshot, raw, messages, details, deltas })
    for (const secret of [apiKey, jwt, 'header-token-value', 'cookie-secret', 'channel-secret-key-123456', 'QUJDQUJD']) {
      expect(all).not.toContain(secret)
    }
    expect(raw?.text).toContain('[已隐藏凭据]')
    expect(raw?.text).toContain('[已省略二进制内容]')
    // 扩展脱敏关闭时普通环境变量值不作为认证凭据强制移除，但认证字段仍被隐藏。
    expect(raw?.text).toContain('env-secret')
  })

  it('采集回调异常或持久化通道失败时不影响正常模型执行与摘要', () => {
    const throwing = new ExecutionTimelineStore({
      onDelta: () => {
        throw new Error('IPC channel closed')
      },
    })
    const handle = throwing.startRun({
      sessionId: 's1',
      runId: 'r1',
      startedAt: 5_000,
      input: '异常隔离',
      channel: { provider: 'openai', modelId: 'demo-model' },
      capture: MINIMAL_POLICY,
    })
    expect(() => handle.captureRequest(requestPayload('x'), '', basis)).not.toThrow()
    expect(() =>
      handle.completeResponse(
        { text: '正常回复', thinking: '', toolCalls: [], stopReason: 'stop', usage: { input: 1, output: 1 } },
        5_100,
      ),
    ).not.toThrow()
    expect(() => handle.finish({ status: 'done', finishedAt: 5_200 })).not.toThrow()
    expect(throwing.snapshot({ sessionId: 's1', runId: 'r1' })?.status).toBe('done')
  })

  it('设置关闭时立即停止后续采集并清空运行中已保留的正文缓存', () => {
    const full: ExecutionCapturePolicy = {
      recordTimeline: true,
      requestBodies: true,
      responseBodies: true,
      toolDetails: true,
      redactSensitive: true,
    }
    const { store, deltas, handle } = collectStore(full)
    handle.captureRequest(requestPayload('FIRST-CAPTURE'), '', basis)
    handle.completeResponse(
      { text: '第一次回复', thinking: '', toolCalls: [], stopReason: 'stop', usage: { input: 1, output: 1 } },
      1_100,
    )
    const before = deltas.length
    expect(JSON.stringify(deltas)).toContain('FIRST-CAPTURE')

    store.applyPolicy(MINIMAL_POLICY)
    handle.captureRequest(requestPayload('SECOND-CAPTURE'), '', basis)
    handle.completeResponse(
      { text: '第二次回复', thinking: '', toolCalls: [], stopReason: 'stop', usage: { input: 1, output: 1 } },
      1_200,
    )
    // 关闭详细采集后不应再发送包含正文的增量，旧请求缓存也已释放。
    const after = JSON.stringify(deltas.slice(before))
    expect(after).not.toContain('SECOND-CAPTURE')
    expect(after).not.toContain('第二次回复')
    const snapshot = store.snapshot({ sessionId: 's1', runId: 'r1' })
    expect(snapshot?.requests.every((request) => request.hasPayload === false)).toBe(true)
    const oldRaw = store.requestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'raw' })
    expect(oldRaw?.text).not.toContain('FIRST-CAPTURE')

    // 关闭总开关后完全停止增量输出。
    store.applyPolicy({ ...MINIMAL_POLICY, recordTimeline: false })
    const beforeStop = deltas.length
    handle.error('关闭后不再上报', 1_300)
    handle.finish({ status: 'failed', finishedAt: 1_400 })
    expect(deltas.length).toBe(beforeStop)
  })
})
