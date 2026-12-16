import { getDefaultStore } from 'jotai'
import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_SELECTION_QUOTES } from '@nioma/protocol'
import { activeSessionIdAtom } from './session-atoms'
import {
  addSessionQuoteDraftAtom,
  clearSessionQuoteDraftsAtom,
  quoteDraftsPayload,
  quoteDraftsStoreAtom,
  removeSessionQuoteDraftAtom,
  sessionQuoteDraftsAtom,
} from './quote-drafts'

beforeEach(() => {
  const store = getDefaultStore()
  store.set(quoteDraftsStoreAtom, {})
  store.set(activeSessionIdAtom, 's1')
})

describe('quote drafts', () => {
  it('keeps drafts per session and drops duplicate selections', () => {
    const store = getDefaultStore()
    const quote = { text: '同一段原文', role: 'assistant' as const, turnId: 't1', turnNumber: 1 }

    store.set(addSessionQuoteDraftAtom, quote)
    store.set(addSessionQuoteDraftAtom, quote)
    expect(store.get(sessionQuoteDraftsAtom)).toHaveLength(1)

    store.set(activeSessionIdAtom, 's2')
    expect(store.get(sessionQuoteDraftsAtom)).toEqual([])
    store.set(addSessionQuoteDraftAtom, { text: '另一个会话的引用' })
    expect(store.get(sessionQuoteDraftsAtom).map((draft) => draft.text)).toEqual([
      '另一个会话的引用',
    ])

    store.set(activeSessionIdAtom, 's1')
    expect(store.get(sessionQuoteDraftsAtom).map((draft) => draft.text)).toEqual(['同一段原文'])
  })

  it('enforces the per-turn cap and supports removing or clearing by session', () => {
    const store = getDefaultStore()
    for (let index = 0; index < MAX_SELECTION_QUOTES + 1; index += 1) {
      store.set(addSessionQuoteDraftAtom, { text: `第 ${index} 段` })
    }
    expect(store.get(sessionQuoteDraftsAtom)).toHaveLength(MAX_SELECTION_QUOTES)

    const first = store.get(sessionQuoteDraftsAtom)[0]
    expect(first).toBeDefined()
    store.set(removeSessionQuoteDraftAtom, first!.id)
    expect(store.get(sessionQuoteDraftsAtom)).toHaveLength(MAX_SELECTION_QUOTES - 1)

    // 等发送成功后按会话 id 精确清空：即使此时切到了别的会话也不会清错桶。
    store.set(activeSessionIdAtom, 's2')
    store.set(addSessionQuoteDraftAtom, { text: '别的会话' })
    store.set(clearSessionQuoteDraftsAtom, 's1')
    expect(store.get(quoteDraftsStoreAtom).s1).toBeUndefined()
    expect(store.get(quoteDraftsStoreAtom).s2).toHaveLength(1)
  })

  it('strips renderer-only draft ids from the send payload', () => {
    const store = getDefaultStore()
    store.set(addSessionQuoteDraftAtom, {
      text: '发给模型的原文',
      role: 'user',
      turnId: 't2',
      turnNumber: 2,
    })
    const payload = quoteDraftsPayload(store.get(sessionQuoteDraftsAtom))
    expect(payload).toEqual([
      { text: '发给模型的原文', role: 'user', turnId: 't2', turnNumber: 2 },
    ])
  })
})
