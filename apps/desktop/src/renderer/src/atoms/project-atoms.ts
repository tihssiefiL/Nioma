import { atom } from 'jotai'
import type { ProjectInfo } from '@nioma/protocol'

export const projectsAtom = atom<ProjectInfo[]>([])
export const activeProjectIdAtom = atom<string | null>(null)
