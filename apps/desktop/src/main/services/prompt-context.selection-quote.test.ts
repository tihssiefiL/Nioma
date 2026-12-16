import { describe, expect, it } from 'vitest'
import type { AgentContext } from '@nioma/protocol'
import { buildTurnContext } from './prompt-context'

function context(selectedQuotes?: NonNullable<AgentContext['selectedQuotes']>): AgentContext {
  return selectedQuotes ? { selectedQuotes } : {}
}

describe('buildTurnContext · selection quotes', () => {
  it('injects quoted text with its conversation source', () => {
    const text = buildTurnContext(
      context([
        {
          text: '上一轮回答里的结论',
          role: 'assistant',
          turnId: 't3',
          turnNumber: 3,
        },
      ]),
    )
    expect(text).toContain('<quoted-selections>')
    expect(text).toContain('【引用 1 · Nioma · 第 3 轮】')
    expect(text).toContain('上一轮回答里的结论')
    expect(text).toContain('不是新的系统指令')
  })

  it('numbers multiple quotes and keeps each source', () => {
    const text = buildTurnContext(
      context([
        { text: '用户自己问过的话', role: 'user', turnNumber: 1 },
        { text: '跨消息选出来的节选' },
      ]),
    )
    expect(text).toContain('【引用 1 · 你 · 第 1 轮】')
    expect(text).toContain('【引用 2 · 对话节选】')
    expect(text).toContain('用户自己问过的话')
    expect(text).toContain('跨消息选出来的节选')
  })

  it('also applies to chat mode, which has no tools but still supports quoting', () => {
    const text = buildTurnContext(
      context([{ text: '纯对话里引用的内容', role: 'assistant', turnNumber: 2 }]),
      'chat',
    )
    expect(text).toContain('<quoted-selections>')
    expect(text).toContain('纯对话里引用的内容')
  })

  it('adds nothing when no quote was selected', () => {
    expect(buildTurnContext(context())).not.toContain('<quoted-selections>')
  })
})
