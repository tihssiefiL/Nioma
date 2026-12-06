import { atomWithStorage } from 'jotai/utils'
import type { TaskCue } from '../lib/task-sound'

export type TaskCueSettings = Partial<Record<TaskCue, boolean>>

export interface TaskSoundSettings {
  enabled: boolean
  systemNotification: boolean
  /** Missing entries stay enabled, so older saved settings keep every cue. */
  cues?: TaskCueSettings
  /** Missing entries use that state's first tone. */
  tones?: Partial<Record<TaskCue, string>>
}

/** Renderer-local preference: the setting is used only by the UI. */
export const taskSoundSettingsAtom = atomWithStorage<TaskSoundSettings>(
  'nioma.taskSound',
  { enabled: false, systemNotification: false, cues: {} },
)

/** Quick mute overrides both alert channels without changing their settings. */
export const taskAlertsMutedAtom = atomWithStorage<boolean>('nioma.taskAlertsMuted', false)

export function isTaskCueEnabled(settings: TaskSoundSettings, cue: TaskCue): boolean {
  return settings.enabled && settings.cues?.[cue] !== false
}
