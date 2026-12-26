import { atom, getDefaultStore } from 'jotai'
import type { InteractionRequest, InteractionTiming } from '@nioma/protocol'
import { dropInteractionDraft } from '../lib/interaction-drafts'
import { forgetInteractionSubmit } from '../lib/interaction-submit'

/** Interactions awaiting a user answer, oldest first. */
export const pendingInteractionsAtom = atom<InteractionRequest[]>([])

/**
 * 主进程回传的权威计时快照：interactionId → 剩余/截止时间。
 *
 * 渲染层只负责按它显示倒计时，不自行决定超时；排队与切走的条目 active=false，
 * 剩余时间冻结在 remainingMs。
 */
export const interactionTimingsAtom = atom<Record<string, InteractionTiming>>({})

function store() {
  return getDefaultStore()
}

export function addInteraction(request: InteractionRequest): void {
  const current = store().get(pendingInteractionsAtom)
  if (current.some((item) => item.interactionId === request.interactionId)) return
  store().set(pendingInteractionsAtom, [...current, request])
}

export function removeInteraction(interactionId: string): void {
  // 清掉所有按请求存放的前端状态：草稿、防重复提交闸门与计时快照。
  dropInteractionDraft(interactionId)
  forgetInteractionSubmit(interactionId)
  const timings = store().get(interactionTimingsAtom)
  if (timings[interactionId]) {
    const next = { ...timings }
    delete next[interactionId]
    store().set(interactionTimingsAtom, next)
  }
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

/** 用主进程返回的完整快照替换渲染层计时表（已不在列表里的条目自然被清掉）。 */
export function applyInteractionTimings(timings: InteractionTiming[]): void {
  const next: Record<string, InteractionTiming> = {}
  for (const timing of timings) next[timing.interactionId] = { ...timing }
  store().set(interactionTimingsAtom, next)
}

/**
 * 会话授权列表的版本号。
 *
 * 审批结案后列表可能多一条（用户点了「本会话」），而列表本身按会话懒加载。
 * 用一次 +1 通知已挂载的列表重新拉取，比在 App 里按会话分发事件简单。
 */
export const grantsRevisionAtom = atom(0)

export function bumpGrantsRevision(): void {
  store().set(grantsRevisionAtom, store().get(grantsRevisionAtom) + 1)
}
