import { describe, expect, it } from 'vitest'
import { createLazyHistoryIndex } from './chat-history-index'

describe('createLazyHistoryIndex（O9 会话历史索引惰性缓存）', () => {
  it('首次查询才构建，同一数组引用复用同一 Map', () => {
    const index = createLazyHistoryIndex<{ id: string }>()
    const messages = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(index.builds()).toBe(0)

    const map = index.getIndex(messages)
    expect(index.builds()).toBe(1)
    expect(map.get('a')).toBe(0)
    expect(map.get('b')).toBe(1)
    expect(map.get('c')).toBe(2)
    expect(index.getIndex(messages)).toBe(map)
    expect(index.builds()).toBe(1)
  })

  it('数组引用变化后首次查询重建并反映最新顺序', () => {
    const index = createLazyHistoryIndex<{ id: string }>()
    const first = [{ id: 'a' }, { id: 'b' }]
    expect(index.getIndex(first).get('b')).toBe(1)

    const second = [{ id: 'b' }, { id: 'a' }, { id: 'c' }]
    const rebuilt = index.getIndex(second)
    expect(index.builds()).toBe(2)
    expect(rebuilt.get('b')).toBe(0)
    expect(rebuilt.get('a')).toBe(1)
    expect(rebuilt.get('c')).toBe(2)
    // 旧数组再次查询会重建，不会返回已过期的 Map。
    expect(index.getIndex(first).get('b')).toBe(1)
    expect(index.builds()).toBe(3)
  })
})
