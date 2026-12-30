/**
 * Round 24.2 离线 Mock Provider：复用既有 MockStep + buildSseBody 协议编码，
 * 不访问网络/真实模型；每次请求只在内存中记录完整请求体与协议回放结果。
 */
import { buildSseBody } from '../mock-model'
import type { MockStep } from '../types'

export interface MockProviderRequestRecord {
  index: number
  body: Record<string, unknown>
  serialized: string
}

export interface ParsedMockAssistantMessage {
  role: 'assistant'
  content: string | null
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
}

/** 用真实 mock SSE 编码器渲染一个 MockStep，并按 OpenAI 流式增量还原 assistant 消息。 */
export function replayMockStep(step: MockStep, index: number): ParsedMockAssistantMessage {
  if (step.type === 'error') {
    throw new Error(`mock error 步骤不能用于正常回放：${step.status ?? 500}`)
  }
  const body = buildSseBody(step, index)
  if (step.type === 'text') {
    return { role: 'assistant', content: step.text }
  }
  if (step.type === 'tool_calls') {
    return {
      role: 'assistant',
      content: null,
      tool_calls: step.calls.map((call, callIndex) => ({
        id: call.id ?? `call_${index}_${callIndex}`,
        type: 'function' as const,
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      })),
    }
  }
  // raw 步骤：只解析 text content；本轮离线评估不使用 raw。
  let content = ''
  for (const line of body.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
    try {
      const parsed = JSON.parse(line.slice(6)) as {
        choices?: Array<{ delta?: { content?: string } }>
      }
      for (const choice of parsed.choices ?? []) {
        if (typeof choice.delta?.content === 'string') content += choice.delta.content
      }
    } catch {
      // 忽略非 JSON 行
    }
  }
  return { role: 'assistant', content }
}

export class OfflineMockProvider {
  readonly requests: MockProviderRequestRecord[] = []

  send(body: Record<string, unknown>, step: MockStep): ParsedMockAssistantMessage {
    const index = this.requests.length
    const serialized = JSON.stringify(body)
    this.requests.push({ index, body, serialized })
    return replayMockStep(step, index)
  }
}
