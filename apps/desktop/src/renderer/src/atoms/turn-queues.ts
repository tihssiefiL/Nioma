import { atom } from 'jotai'

export interface Queue {
  items: string[]
  paused: boolean
  resume?: boolean
}
type Queues = Record<string, Queue>
const storageKey = 'nioma.turnQueues.v1'

// 只保存正文和顺序。意外退出时队首可能已经发出，恢复后必须由用户确认。
export function loadTurnQueues(): Queues {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).flatMap(([key, items]) => {
      if (!Array.isArray(items) || !items.length || !items.every(t => typeof t === 'string' && t.trim())) return []
      return [[key, { items, paused: true }]]
    }))
  } catch {
    return {}
  }
}

const current = atom<Queues>(loadTurnQueues())
export const queueSaveFailedAtom = atom(false)
export const turnQueuesAtom = atom(
  get => get(current),
  (get, set, update: (previous: Queues) => Queues) => {
    const next = Object.fromEntries(Object.entries(update(get(current))).filter(([, q]) => q.items.length))
    set(current, next)
    try {
      const entries = Object.entries(next).map(([key, q]) => [key, q.items])
      if (entries.length) localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)))
      else localStorage.removeItem(storageKey)
      set(queueSaveFailedAtom, false)
    } catch {
      set(queueSaveFailedAtom, true)
    }
  },
)

export const dropTurnQueueAtom = atom(null, (get, set, id: string) => {
  if (!get(current)[id]) return
  set(turnQueuesAtom, previous => {
    const next = { ...previous }
    delete next[id]
    return next
  })
})
