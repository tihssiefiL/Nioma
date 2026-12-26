import { beforeEach, describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import { createSessionChat, markLoaded } from '../lib/chat-reducer'
import { sessionChatsAtom, trimSessionChatCache, updateSessionChat } from './chat-atoms'

describe('session chat LRU cache', () => {
  beforeEach(() => {
    getDefaultStore().set(sessionChatsAtom, new Map())
  })

  it('超过上限时淘汰最旧的已完成会话，保留活动、加载中与流式会话', () => {
    for (let i = 0; i < 12; i += 1) {
      updateSessionChat(`s${i}`, (state) => markLoaded({ ...createSessionChat(), ...state }))
    }
    // 把 s1 标记为后台流式输出，不能淘汰
    updateSessionChat('s1', (state) => ({ ...state, status: 'streaming' }))
    const removed = trimSessionChatCache('s11', 5)
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(removed).toBeGreaterThan(0)
    expect(map.size).toBeLessThanOrEqual(5)
    expect(map.has('s11')).toBe(true)
    expect(map.has('s1')).toBe(true)
    // 最近访问的会话优先保留
    expect(map.has('s10')).toBe(true)
    expect(map.has('s0')).toBe(false)
  })

  it('更新会刷新 Map 顺序（最近使用在后）', () => {
    updateSessionChat('a', (state) => markLoaded(state))
    updateSessionChat('b', (state) => markLoaded(state))
    updateSessionChat('c', (state) => markLoaded(state))
    updateSessionChat('a', (state) => ({ ...state, error: '' }))
    expect([...getDefaultStore().get(sessionChatsAtom).keys()]).toEqual(['b', 'c', 'a'])
  })
})
