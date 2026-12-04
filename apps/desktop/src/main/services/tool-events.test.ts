import { describe, expect, it } from 'vitest'
import { compactToolInput, summarizeToolResult } from './tool-events'

describe('compactToolInput', () => {
  it('keeps the bash command but truncates long input', () => {
    const long = 'x'.repeat(500)
    expect(compactToolInput('bash', { command: long })).toEqual({
      command: `${'x'.repeat(300)}…`,
    })
  })

  it('reduces write to path + byte count instead of full content', () => {
    expect(compactToolInput('write', { path: '/p/a.txt', content: 'hello\n' })).toEqual({
      path: '/p/a.txt',
      bytes: 6,
    })
  })

  it('reduces edit to path + edit count', () => {
    expect(
      compactToolInput('edit', { path: '/p/a.txt', edits: [{ oldText: 'a', newText: 'b' }] }),
    ).toEqual({ path: '/p/a.txt', edits: 1 })
  })

  it('keeps grep pattern and path', () => {
    expect(compactToolInput('grep', { pattern: 'foo', path: '/p' })).toEqual({
      pattern: 'foo',
      path: '/p',
    })
  })

  it('keeps web_fetch url and truncates long input', () => {
    expect(compactToolInput('web_fetch', { url: 'https://example.com/a' })).toEqual({
      url: 'https://example.com/a',
    })
    const long = `https://example.com/${'x'.repeat(500)}`
    expect(compactToolInput('web_fetch', { url: long })).toEqual({
      url: `${long.slice(0, 300)}…`,
    })
  })

  it('falls back to primitive fields for unknown tools', () => {
    expect(compactToolInput('custom', { a: '1', b: 2, c: true, d: { nested: 1 } })).toEqual({
      a: '1',
      b: 2,
      c: true,
    })
  })
})

describe('summarizeToolResult', () => {
  it('reads a plain string', () => {
    expect(summarizeToolResult('done')).toBe('done')
  })

  it('joins text content blocks', () => {
    expect(
      summarizeToolResult({ content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] }),
    ).toBe('line1\nline2')
  })

  it('unwraps a content string', () => {
    expect(summarizeToolResult({ content: 'ok' })).toBe('ok')
  })

  it('truncates very long output', () => {
    const out = summarizeToolResult('y'.repeat(5000))
    expect(out.length).toBe(2001)
    expect(out.endsWith('…')).toBe(true)
  })

  it('returns empty for nullish results', () => {
    expect(summarizeToolResult(null)).toBe('')
    expect(summarizeToolResult(undefined)).toBe('')
  })
})