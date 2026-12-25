import { describe, expect, test } from 'vitest'
import { buildSseBody } from './mock-model'
import type { MockStep } from './types'

function parseChunks(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: ') && block !== 'data: [DONE]')
    .map((block) => JSON.parse(block.slice('data: '.length)) as Record<string, unknown>)
}

describe('buildSseBody', () => {
  test('文本响应包含 assistant 内容、stop 结束与 [DONE]', () => {
    const body = buildSseBody({ type: 'text', text: '已完成' }, 0)
    expect(body).toContain('data: [DONE]')
    const chunks = parseChunks(body)
    expect(chunks).toHaveLength(2)
    const first = chunks[0] as { choices: Array<{ delta: Record<string, unknown>; finish_reason: unknown }> }
    expect(first.choices[0]?.delta.content).toBe('已完成')
    expect(first.choices[0]?.finish_reason).toBeNull()
    const second = chunks[1] as { choices: Array<{ finish_reason: unknown }> }
    expect(second.choices[0]?.finish_reason).toBe('stop')
  })

  test('工具调用响应包含 tool_calls delta 与 tool_calls 结束', () => {
    const step: MockStep = {
      type: 'tool_calls',
      calls: [
        { name: 'write', arguments: { path: 'out/a.txt', content: 'ready' } },
        { name: 'read', id: 'custom-id', arguments: { path: 'b.txt' } },
      ],
    }
    const body = buildSseBody(step, 3)
    const chunks = parseChunks(body)
    const first = chunks[0] as {
      choices: Array<{
        delta: { tool_calls: Array<{ index: number; id: string; type: string; function: { name: string; arguments: string } }> }
      }>
    }
    const calls = first.choices[0]?.delta.tool_calls ?? []
    expect(calls).toHaveLength(2)
    expect(calls[0]?.id).toBe('call_3_0')
    expect(calls[0]?.function.name).toBe('write')
    expect(JSON.parse(calls[0]?.function.arguments ?? '{}')).toEqual({
      path: 'out/a.txt',
      content: 'ready',
    })
    expect(calls[1]?.id).toBe('custom-id')
    expect(calls[1]?.function.name).toBe('read')
    const second = chunks[1] as { choices: Array<{ finish_reason: unknown }> }
    expect(second.choices[0]?.finish_reason).toBe('tool_calls')
  })

  test('error 步骤不走 SSE 渲染', () => {
    expect(() => buildSseBody({ type: 'error', status: 500 }, 0)).toThrow()
  })
})
