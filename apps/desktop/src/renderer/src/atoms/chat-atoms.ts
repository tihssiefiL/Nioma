import { atom } from 'jotai'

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
