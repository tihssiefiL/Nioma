/**
 * 会话绑定的点选元素草稿原子。
 *
 * 独立成文件是因为 ui-atoms 已被 session-atoms 引用，反向 import 会成环；
 * 这里同时引两边做派生没有问题。
 *
 * 为什么按会话存：切到另一个会话再切回来，点选的元素和批注必须还在 ——
 * 「选了几处、每处要改什么」是用户排好的工作清单，不应被切换打断。
 */
import { atom } from 'jotai'
import { activeSessionIdAtom } from './session-atoms'
import { pickedDraftsStoreAtom, type PickedElementDraft } from './ui-atoms'
import type { PickedElement } from '@nioma/protocol'

const EMPTY: PickedElementDraft[] = []

/** 当前会话的草稿列表；读为列表，写为整体替换。 */
export const sessionPickedDraftsAtom = atom(
  (get) => {
    const sessionId = get(activeSessionIdAtom)
    if (!sessionId) return EMPTY
    return get(pickedDraftsStoreAtom)[sessionId] ?? EMPTY
  },
  (get, set, next: readonly PickedElementDraft[]) => {
    const sessionId = get(activeSessionIdAtom)
    if (!sessionId) return
    set(pickedDraftsStoreAtom, { ...get(pickedDraftsStoreAtom), [sessionId]: [...next] })
  },
)

/**
 * 把一次点选加入当前会话草稿（连续点选模式下每次点选都会调用）。
 *
 * 同一选择器重复点选时不新增一行，而是更新它（用户常会点回同一个元素改需求）。
 */
export const addSessionPickedElementAtom = atom(null, (get, set, element: PickedElement) => {
  const sessionId = get(activeSessionIdAtom)
  if (!sessionId) return
  const drafts = get(pickedDraftsStoreAtom)[sessionId] ?? EMPTY
  const existing = drafts.find((draft) => draft.element.selector === element.selector)
  const next = existing
    ? drafts.map((draft) => (draft.id === existing.id ? { ...draft, element } : draft))
    : [
        ...drafts,
        { id: `pick-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, element, note: '' },
      ]
  set(pickedDraftsStoreAtom, { ...get(pickedDraftsStoreAtom), [sessionId]: next })
})

export const removeSessionPickedElementAtom = atom(null, (get, set, id: string) => {
  const sessionId = get(activeSessionIdAtom)
  if (!sessionId) return
  const drafts = get(pickedDraftsStoreAtom)[sessionId]
  if (!drafts) return
  set(pickedDraftsStoreAtom, {
    ...get(pickedDraftsStoreAtom),
    [sessionId]: drafts.filter((draft) => draft.id !== id),
  })
})

export const updateSessionPickedNoteAtom = atom(null, (get, set, id: string, note: string) => {
  const sessionId = get(activeSessionIdAtom)
  if (!sessionId) return
  const drafts = get(pickedDraftsStoreAtom)[sessionId]
  if (!drafts) return
  set(pickedDraftsStoreAtom, {
    ...get(pickedDraftsStoreAtom),
    [sessionId]: drafts.map((draft) => (draft.id === id ? { ...draft, note } : draft)),
  })
})
