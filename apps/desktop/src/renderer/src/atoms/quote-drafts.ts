import { atom } from 'jotai'
import { MAX_SELECTION_QUOTES, type SelectionQuote } from '@nioma/protocol'
import { activeSessionIdAtom } from './session-atoms'

/**
 * 会话内的划词引用草稿。
 *
 * 和页面点选草稿一样按会话存放：切到别的会话时各自的引用互不串，切回来还在。
 * 引用只对这一轮成立：随本轮消息发送，成功后清空；发送失败或取消时留在草稿里。
 */
export interface QuoteDraft extends SelectionQuote {
  id: string
}

export type QuoteDraftAddResult = 'added' | 'duplicate' | 'limit' | 'empty' | 'no-session'

const EMPTY: QuoteDraft[] = []

/** 引用草稿按会话 id 存；只有已经有会话的对话里才能划词，所以不需要 `new:*` 桶。 */
export const quoteDraftsStoreAtom = atom<Record<string, QuoteDraft[]>>({})

function withSession(
  store: Record<string, QuoteDraft[]>,
  sessionId: string,
  next: readonly QuoteDraft[],
): Record<string, QuoteDraft[]> {
  const copy = { ...store }
  if (next.length === 0) delete copy[sessionId]
  else copy[sessionId] = [...next]
  return copy
}

function nextId(): string {
  return `quote-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

/** 当前会话的引用草稿；读写都绑定 activeSessionId。 */
export const sessionQuoteDraftsAtom = atom(
  (get) => {
    const sessionId = get(activeSessionIdAtom)
    if (!sessionId) return EMPTY
    return get(quoteDraftsStoreAtom)[sessionId] ?? EMPTY
  },
  (get, set, next: readonly QuoteDraft[]) => {
    const sessionId = get(activeSessionIdAtom)
    if (!sessionId) return
    set(quoteDraftsStoreAtom, withSession(get(quoteDraftsStoreAtom), sessionId, next))
  },
)

/**
 * 加入一段引用。
 *
 * 同一段原文（同来源）重复引用只保留一条；达到上限时返回 `limit`，
 * 由调用方提示先移除旧的，而不是悄悄丢掉新选区。
 */
export const addSessionQuoteDraftAtom = atom(
  null,
  (get, set, quote: SelectionQuote): QuoteDraftAddResult => {
    const sessionId = get(activeSessionIdAtom)
    if (!sessionId) return 'no-session'
    const text = quote.text.trim()
    if (!text) return 'empty'
    const current = get(quoteDraftsStoreAtom)[sessionId] ?? EMPTY
    const duplicate = current.some(
      (item) =>
        item.text === text &&
        item.role === quote.role &&
        item.turnId === quote.turnId &&
        item.source === quote.source,
    )
    if (duplicate) return 'duplicate'
    if (current.length >= MAX_SELECTION_QUOTES) return 'limit'
    const draft: QuoteDraft = { ...quote, text, id: nextId() }
    set(quoteDraftsStoreAtom, withSession(get(quoteDraftsStoreAtom), sessionId, [...current, draft]))
    return 'added'
  },
)

export const removeSessionQuoteDraftAtom = atom(null, (get, set, id: string) => {
  const sessionId = get(activeSessionIdAtom)
  if (!sessionId) return
  const current = get(quoteDraftsStoreAtom)[sessionId]
  if (!current) return
  set(
    quoteDraftsStoreAtom,
    withSession(
      get(quoteDraftsStoreAtom),
      sessionId,
      current.filter((draft) => draft.id !== id),
    ),
  )
})

/** 发送成功后按会话 id 精确清空：等待发送期间切走会话也不能清错桶。 */
export const clearSessionQuoteDraftsAtom = atom(null, (get, set, sessionId: string) => {
  const current = get(quoteDraftsStoreAtom)[sessionId]
  if (!current || current.length === 0) return
  set(quoteDraftsStoreAtom, withSession(get(quoteDraftsStoreAtom), sessionId, EMPTY))
})

/** 草稿 → 发送负载：去掉渲染层用的临时 id，只留协议字段。 */
export function quoteDraftsPayload(drafts: readonly QuoteDraft[]): SelectionQuote[] {
  return drafts.map((draft) => ({
    text: draft.text,
    ...(draft.role ? { role: draft.role } : {}),
    ...(draft.turnId ? { turnId: draft.turnId } : {}),
    ...(draft.turnNumber ? { turnNumber: draft.turnNumber } : {}),
    ...(draft.source ? { source: draft.source } : {}),
  }))
}
