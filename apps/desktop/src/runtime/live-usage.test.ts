import { expect, it } from 'vitest'
import type { Usage } from '@nioma/protocol'
import { LiveUsage } from './live-usage'

const usage = {
  input: 60, cacheRead: 40, cacheWrite: 0, output: 20, totalTokens: 120,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

it('replaces streamed estimates at each call and separates context from cumulative usage', () => {
  const seen: Usage[] = []
  const meter = new LiveUsage(1000, 90, snapshot => seen.push(snapshot))
  meter.start()
  meter.append(10, false)
  meter.delta('thinking_delta', 12, 1)
  meter.delta('text_delta', 8, 200)
  expect(seen).toHaveLength(3)
  meter.delta('toolcall_delta', 8, 251)
  expect(seen.at(-1)).toMatchObject({ input: 100, output: 7, total: 107, reasoning: 3, toolCallEstimate: 2, estimated: true })
  meter.finish({ usage: { ...usage, reasoning: 9 }, content: [
    { type: 'thinking', thinking: 'abc' },
    { type: 'toolCall', name: 'read', arguments: {}, id: 'one' },
  ] })
  meter.append(30, true)
  expect(seen.at(-1)).toMatchObject({ total: 120, reasoning: 9, reasoningEstimated: false,
    toolCallEstimate: 2, toolResultEstimate: 30, context: { tokens: 150, percent: 15 } })
  meter.start()
  expect(seen.at(-1)?.total).toBe(270)
  meter.finish({ usage, content: [{ type: 'thinking', thinking: '12345' }] })
  expect(seen.at(-1)).toMatchObject({ total: 240, reasoning: 11, reasoningEstimated: true,
    context: { tokens: 120 }, estimated: false })
  meter.compact(35)
  expect(seen.at(-1)).toMatchObject({ total: 240, context: { tokens: 35 } })
})
