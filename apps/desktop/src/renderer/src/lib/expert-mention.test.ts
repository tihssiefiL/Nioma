import { describe, expect, it } from 'vitest'
import { activeExpertQuery, resolveExpertMention } from './expert-mention'

const experts = [
  { id: 'e-front', name: '前端与交互专家' },
  { id: 'e-front-short', name: '前端专家' },
  { id: 'e-product', name: '产品与需求澄清专家' },
]

describe('resolveExpertMention', () => {
  it('matches the first #expert in the text', () => {
    expect(resolveExpertMention('#前端与交互专家 把这个面板加一下', experts)?.id).toBe('e-front')
  })

  it('prefers the longest name at the same position', () => {
    // 「前端专家」是「前端与交互专家」的前缀陷阱：同位置必须选更长的那个。
    expect(resolveExpertMention('#前端与交互专家 修一下', experts)?.id).toBe('e-front')
  })

  it('returns the earliest mention when several are present', () => {
    const text = '#产品与需求澄清专家 先看范围，再让 #前端与交互专家 实现'
    expect(resolveExpertMention(text, experts)?.id).toBe('e-product')
  })

  it('returns null when the name no longer exists', () => {
    expect(resolveExpertMention('#已删除的专家 改一下', experts)).toBeNull()
  })

  it('ignores plain text without a hash mention', () => {
    expect(resolveExpertMention('改一下这个面板', experts)).toBeNull()
  })
})

describe('activeExpertQuery', () => {
  it('detects a hash token at the caret', () => {
    expect(activeExpertQuery('帮我看看 #前端', 8)).toEqual({ query: '前端', at: 5 })
  })

  it('detects a bare hash at the start', () => {
    expect(activeExpertQuery('#', 1)).toEqual({ query: '', at: 0 })
  })

  it('ignores hashes inside words', () => {
    expect(activeExpertQuery('a#b', 3)).toBeNull()
  })

  it('closes once whitespace follows the token', () => {
    expect(activeExpertQuery('#前端 再改一下', 8)).toBeNull()
  })
})
