import { atom } from 'jotai'
import type { ThemeMode } from '@nioma/protocol'

/** Selected theme mode; App applies it and watches system changes. */
export const themeModeAtom = atom<ThemeMode>('dark')