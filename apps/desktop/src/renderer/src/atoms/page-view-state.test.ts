import { createStore } from 'jotai'
import { describe, expect, it } from 'vitest'
import type { PageViewState } from '@nioma/protocol'
import { activeSessionIdAtom } from './session-atoms'
import { pageViewStateAtom, pageViewStatesAtom } from './ui-atoms'

function state(sessionId: string, title: string): PageViewState {
  return {
    sessionId,
    activePageId: `page-${sessionId}`,
    tabs: [{ pageId: `page-${sessionId}`, title, url: `http://x/${sessionId}`, loading: false, active: true }],
    url: `http://x/${sessionId}`,
    title,
    loading: false,
    open: true,
  }
}

/**
 * 用户报过「点不同会话页面都是同一个」。
 *
 * 页面状态必须按会话存：切会话时派生值要么换成那个会话的，要么变 null，
 * 绝不能继续显示上一个会话的页面。
 */
describe('pageViewStateAtom · session scoping', () => {
  it('follows the active session instead of showing the previous one', () => {
    const store = createStore()
    store.set(pageViewStatesAtom, new Map([
      ['s1', state('s1', '页面A')],
      ['s2', state('s2', '页面B')],
    ]))

    store.set(activeSessionIdAtom, 's1')
    expect(store.get(pageViewStateAtom)?.title).toBe('页面A')

    store.set(activeSessionIdAtom, 's2')
    expect(store.get(pageViewStateAtom)?.title).toBe('页面B')
  })

  it('is null for a session that has no page open', () => {
    const store = createStore()
    store.set(pageViewStatesAtom, new Map([['s1', state('s1', '页面A')]]))
    store.set(activeSessionIdAtom, 's2')
    // 关键：新会话没有页面时必须是 null，不能沿用 s1 的页面。
    expect(store.get(pageViewStateAtom)).toBeNull()
  })

  it('is null when no session is selected', () => {
    const store = createStore()
    store.set(pageViewStatesAtom, new Map([['s1', state('s1', '页面A')]]))
    store.set(activeSessionIdAtom, null)
    expect(store.get(pageViewStateAtom)).toBeNull()
  })
})
