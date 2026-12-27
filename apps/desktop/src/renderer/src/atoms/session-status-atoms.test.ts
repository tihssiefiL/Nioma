import { beforeEach, describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import { createSessionChat, markLoaded } from '../lib/chat-reducer'
import { sessionChatsAtom, updateSessionChat } from './chat-atoms'
import { pendingInteractionsAtom } from './interaction-atoms'
import { sessionIndicatorAtom, unviewedSessionsAtom, analysisAttentionAtom } from './session-status-atoms'

describe('sessionIndicatorAtom 稳定性（后台流式不重渲染侧栏）', () => {
  beforeEach(() => {
    getDefaultStore().set(sessionChatsAtom, new Map())
    getDefaultStore().set(pendingInteractionsAtom, [])
    getDefaultStore().set(unviewedSessionsAtom, new Set())
    getDefaultStore().set(analysisAttentionAtom, new Map())
  })

  it('后台会话文本增量不改变状态时返回同一 Map 引用', () => {
    updateSessionChat('bg', (state) =>
      markLoaded({ ...createSessionChat(), ...state, status: 'streaming', messages: [{ id: 'a', role: 'assistant', text: '片段', status: 'streaming' }] }),
    )
    const first = getDefaultStore().get(sessionIndicatorAtom)
    expect(first.get('bg')).toBe('running')
    // 流式增量只改文本，不改 status
    for (let i = 0; i < 5; i += 1) {
      updateSessionChat('bg', (state) => ({
        ...state,
        messages: [{ ...state.messages[0]!, text: `片段${i + 1}` }],
      }))
    }
    const second = getDefaultStore().get(sessionIndicatorAtom)
    expect(second).toBe(first)
  })

  it('状态真正变化时返回新 Map 并更新指示', () => {
    updateSessionChat('s1', (state) => markLoaded({ ...state, status: 'streaming' }))
    const first = getDefaultStore().get(sessionIndicatorAtom)
    expect(first.get('s1')).toBe('running')
    updateSessionChat('s1', (state) => ({ ...state, status: 'done' }))
    const second = getDefaultStore().get(sessionIndicatorAtom)
    expect(second).not.toBe(first)
    expect(second.get('s1')).toBeUndefined()
  })

  it('等待交互会话变为 blocked 并返回新 Map', () => {
    const empty = getDefaultStore().get(sessionIndicatorAtom)
    getDefaultStore().set(pendingInteractionsAtom, [
      { interactionId: 'ia', kind: 'approval', approval: { sessionId: 's2' } as never },
    ])
    const next = getDefaultStore().get(sessionIndicatorAtom)
    expect(next).not.toBe(empty)
    expect(next.get('s2')).toBe('blocked')
  })
})
