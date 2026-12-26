import { expect, it } from 'vitest'
import { PromptInspector } from './prompt-inspector'

it('keeps immutable request bodies scoped to a session and run, omitting credentials and media', () => {
  const store = new PromptInspector()
  const payload = { input: '你好', authorization: 'Bearer xyz', nested: ['secret-value'], image: 'data:image/png;base64,abcd' }
  store.capture('s', 'r', 1, payload, 'secret-value')
  payload.input = 'next'
  store.capture('s', 'r', 2, payload, 'secret-value')
  const first = store.read({ sessionId: 's', runId: 'r' })
  expect(first.requests).toHaveLength(2)
  expect(first.json).toContain('你好')
  expect(first.json).not.toMatch(/xyz|secret-value|base64/)
  expect(store.read({ sessionId: 's', runId: 'r', index: 2 }).json).toContain('next')
  expect(store.read({ sessionId: 'other', runId: 'r' }).requests).toEqual([])
  expect(store.read({ sessionId: 's', runId: 'other' }).requests).toEqual([])
})

it('limits bytes and count without throwing on circular payloads', () => {
  const store = new PromptInspector(10, 2)
  const query = { sessionId: 's', runId: 'r' }
  store.capture('s', 'r', 1, '你好', '')
  store.capture('s', 'r', 2, '你好', '')
  expect(store.read(query).selected).toBe(2)
  store.capture('s', 'r', 3, 'oversized value', '')
  expect(store.read({ ...query, index: 3 }).json).toBeUndefined()
  const cycle: unknown[] = []
  cycle.push(cycle)
  store.capture('s', 'r', 4, cycle, '')
  store.capture('s', 'r', 5, {}, '')
  expect(store.read(query).requests.map(r => r.index)).toEqual([3, 5])
})
