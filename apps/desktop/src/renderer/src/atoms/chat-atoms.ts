import { atom } from 'jotai'
import type { ChangedFile, ToolStep } from '@nioma/protocol'

export type ChatStatus = 'idle' | 'running' | 'streaming' | 'done' | 'stopped' | 'failed'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  status?: ChatStatus
}

let messageSeq = 0

export function nextMessageId(): string {
  messageSeq += 1
  return `msg-${messageSeq}`
}

export const chatMessagesAtom = atom<ChatMessage[]>([])
export const chatStatusAtom = atom<ChatStatus>('idle')
export const chatErrorAtom = atom('')
export const lastChangesAtom = atom<ChangedFile[]>([])
export const lastTurnIdAtom = atom<string | null>(null)
export const toolStepsAtom = atom<ToolStep[]>([])
export const historyLoadedAtom = atom(false)
