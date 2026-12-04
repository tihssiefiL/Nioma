import { atom, getDefaultStore } from 'jotai'
import type { InteractionRequest } from '@nioma/protocol'

/** Interactions awaiting a user answer, oldest first. */
export const pendingInteractionsAtom = atom<InteractionRequest[]>([])

function store() {
  return getDefaultStore()
}

export function addInteraction(request: InteractionRequest): void {
  const current = store().get(pendingInteractionsAtom)
  if (current.some((item) => item.interactionId === request.interactionId)) return
  store().set(pendingInteractionsAtom, [...current, request])
}

export function removeInteraction(interactionId: string): void {
  const current = store().get(pendingInteractionsAtom)
  const next = current.filter((item) => item.interactionId !== interactionId)
  if (next.length === current.length) return
  store().set(pendingInteractionsAtom, next)
}

/** Recover outstanding dialogs after a renderer reload (merge, don't wipe). */
export function mergeInteractions(requests: InteractionRequest[]): void {
  const current = store().get(pendingInteractionsAtom)
  const seen = new Set(current.map((item) => item.interactionId))
  const merged = [...current]
  for (const request of requests) {
    if (!seen.has(request.interactionId)) merged.push(request)
  }
  store().set(pendingInteractionsAtom, merged)
}