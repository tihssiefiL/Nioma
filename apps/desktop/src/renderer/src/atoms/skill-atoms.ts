import { atom } from 'jotai'
import type { SkillInfo } from '@nioma/protocol'

export interface SkillsSnapshotState {
  skills: SkillInfo[]
  /** False until the first read finished, so consumers can avoid a flash. */
  loaded: boolean
}

/**
 * One shared view of the skill library.
 *
 * The library page and the composer picker are different windows onto the same
 * store: importing or removing a skill on the library page has to show up in
 * the composer without a reload. Keeping the snapshot in an atom (instead of
 * one fetch per component) also means a single read per change.
 */
export const skillsSnapshotAtom = atom<SkillsSnapshotState>({ skills: [], loaded: false })

/** Re-read the library; safe to call on mount and after any mutation. */
export const refreshSkillsAtom = atom(null, async (_get, set): Promise<void> => {
  const skills = await window.nioma.skills.list()
  set(skillsSnapshotAtom, { skills, loaded: true })
})