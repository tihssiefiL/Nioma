import { describe, expect, it } from 'vitest'
import {
  clampSelectionQuoteText,
  MAX_SELECTION_QUOTE_CHARS,
  MAX_SELECTION_QUOTES,
  normalizeSelectionQuoteText,
  sanitizeSelectionQuotes,
  selectionQuoteSourceLabel,
} from './quote'

describe('selection quotes protocol', () => {
  it('normalizes newlines and trims only the outer whitespace', () => {
    expect(normalizeSelectionQuoteText('  第一行\r\n  第二行  \r\n')).toBe('第一行\n  第二行')
  })

  it('clamps overlong selections and reports truncation', () => {
    const short = clampSelectionQuoteText('  短文本  ')
    expect(short).toEqual({ text: '短文本', truncated: false })

    const long = clampSelectionQuoteText('字'.repeat(MAX_SELECTION_QUOTE_CHARS + 5))
    expect(long.truncated).toBe(true)
    expect(long.text.endsWith('…')).toBe(true)
    // 截断后内容长度只比上限多一个省略号。
    expect(long.text.length).toBe(MAX_SELECTION_QUOTE_CHARS + 1)
  })

  it('sanitizes untrusted payloads, drops junk and enforces protocol limits', () => {
    const quotes = sanitizeSelectionQuotes([
      null,
      { text: 123 },
      { text: '   ' },
      { text: '  一段原文  ', role: 'assistant', turnId: ' t3 ', turnNumber: 3 },
      { text: '未知角色', role: 'system', turnNumber: 0 },
      { text: '坏轮次', turnNumber: 1.5 },
      ...Array.from({ length: MAX_SELECTION_QUOTES }, (_, index) => ({ text: `第 ${index} 段` })),
    ])

    expect(quotes).toHaveLength(MAX_SELECTION_QUOTES)
    expect(quotes[0]).toEqual({
      text: '一段原文',
      role: 'assistant',
      turnId: 't3',
      turnNumber: 3,
    })
    // 未知角色与非整数轮次被忽略，但文本本身仍可作为对话节选引用。
    expect(quotes[1]).toEqual({ text: '未知角色' })
    expect(quotes[2]).toEqual({ text: '坏轮次' })
  })

  it('rejects non-array payloads', () => {
    expect(sanitizeSelectionQuotes(null)).toEqual([])
    expect(sanitizeSelectionQuotes('text')).toEqual([])
    expect(sanitizeSelectionQuotes({ text: 'x' })).toEqual([])
  })

  it('labels terminal selections as their own source', () => {
    expect(selectionQuoteSourceLabel({ source: 'terminal' })).toBe('终端选中')
    const sanitized = sanitizeSelectionQuotes([
      { text: '  npm ERR! code ENOENT  ', source: 'terminal' },
      { text: 'plain' },
    ])
    expect(sanitized).toEqual([
      { text: 'npm ERR! code ENOENT', source: 'terminal' },
      { text: 'plain' },
    ])
  })

  it('labels quote sources for both UI and prompt', () => {
    expect(selectionQuoteSourceLabel({ role: 'assistant', turnNumber: 3 })).toBe('Nioma · 第 3 轮')
    expect(selectionQuoteSourceLabel({ role: 'user', turnNumber: 1 })).toBe('你 · 第 1 轮')
    expect(selectionQuoteSourceLabel({})).toBe('对话节选')
    expect(selectionQuoteSourceLabel({ role: 'assistant' })).toBe('Nioma')
  })
})
