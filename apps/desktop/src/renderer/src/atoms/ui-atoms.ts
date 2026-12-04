import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import type { SessionMode, ThemeMode } from '@nioma/protocol'

/** Selected theme mode; App applies it and watches system changes. */
export const themeModeAtom = atom<ThemeMode>('dark')

/** Right side panel: active tab (agent mode only). */
export type SidePanelTab = 'files' | 'changes' | 'memory' | 'todos'

export const sidePanelTabAtom = atomWithStorage<SidePanelTab>('nioma.sidePanelTab', 'files')

/** Right side panel: collapsed state persists across launches. */
export const sidePanelCollapsedAtom = atomWithStorage<boolean>('nioma.sidePanelCollapsed', false)

/** Composer drafts kept separately per mode, so switching Agent/Chat never
 *  carries half-written text across modes. */
export const draftsAtom = atom<Record<SessionMode, string>>({ agent: '', chat: '' })

export function readDraft(mode: SessionMode, drafts: Record<SessionMode, string>): string {
  return drafts[mode] ?? ''
}
