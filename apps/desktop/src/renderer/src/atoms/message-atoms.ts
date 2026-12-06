import { atom, getDefaultStore } from 'jotai'
import { formatIpcError } from '../lib/ipc-error'
import { parseAppMessage, toneForCode, type MessageTone } from '../lib/app-message'

/**
 * Transient feedback for one-shot operations (compaction, background work).
 * Kept out of the chat transcript on purpose: it is not conversation content,
 * and it should never push the composer or the message list around.
 */
export interface AppMessage {
  id: string
  tone: MessageTone
  text: string
  /** Protocol code, rendered as a muted badge next to the sentence. */
  code?: string
  /** Extra detail the handler attached, rendered on its own line. */
  detail?: string
  /** Bumped on every re-emit so the card restarts its dismiss timer. */
  createdAt: number
  durationMs: number
}

export const messagesAtom = atom<AppMessage[]>([])

/** Newest last; older toasts are dropped rather than queued. */
const MAX_VISIBLE = 4

const DEFAULT_DURATION: Record<MessageTone, number> = {
  info: 4200,
  success: 3200,
  warn: 5200,
  error: 7000,
}

function store() {
  return getDefaultStore()
}

function nextId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export function pushMessage(input: {
  tone: MessageTone
  text: string
  code?: string
  detail?: string
  durationMs?: number
}): string {
  const text = input.text.trim()
  if (!text) return ''

  const current = store().get(messagesAtom)
  // Repeats are allowed on purpose: a second click is a second signal, and a
  // silently refreshed timer reads as "nothing happened". The stack is capped
  // instead, so spamming cannot fill the screen.
  const id = nextId()
  const next: AppMessage = {
    id,
    tone: input.tone,
    text,
    ...(input.code ? { code: input.code } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
    createdAt: Date.now(),
    durationMs: input.durationMs ?? DEFAULT_DURATION[input.tone],
  }

  store().set(messagesAtom, [...current, next].slice(-MAX_VISIBLE))
  return id
}

export function dismissMessage(id: string): void {
  const current = store().get(messagesAtom)
  if (!current.some((item) => item.id === id)) return
  store().set(
    messagesAtom,
    current.filter((item) => item.id !== id),
  )
}

/**
 * Ant-Design-style entry points so call sites read as intent, not as plumbing.
 * `protocol` is for stable `CODE: 说明（细节）` strings from the runtime: it
 * keeps the code as a badge and picks a tone the code deserves.
 */
export const message = {
  info(text: string, durationMs?: number): string {
    return pushMessage({ tone: 'info', text, durationMs })
  },
  success(text: string, durationMs?: number): string {
    return pushMessage({ tone: 'success', text, durationMs })
  },
  warn(text: string, durationMs?: number): string {
    return pushMessage({ tone: 'warn', text, durationMs })
  },
  /** For thrown errors: strips the Electron IPC wrapper on the way in. */
  error(cause: unknown, fallback = '操作失败'): string {
    return pushMessage({ tone: 'error', text: formatIpcError(cause, fallback) })
  },
  protocol(raw: string): string {
    const parsed = parseAppMessage(raw)
    return pushMessage({ tone: toneForCode(parsed.code), ...parsed })
  },
}
