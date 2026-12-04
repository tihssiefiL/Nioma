import { atom } from 'jotai'
import type { SessionInfo } from '@nioma/protocol'

export const sessionsAtom = atom<SessionInfo[]>([])
export const activeSessionIdAtom = atom<string | null>(null)