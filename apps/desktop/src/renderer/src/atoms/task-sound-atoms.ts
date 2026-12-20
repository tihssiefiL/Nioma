import { atomWithStorage } from 'jotai/utils'
import type { TaskCue } from '../lib/task-sound'

export type TaskCueSettings = Partial<Record<TaskCue, boolean>>

export interface TaskSoundSettings {
  enabled: boolean
  systemNotification: boolean
  /** Volume percent (0–100); 100% reaches full-scale peak gain. */
  volume?: number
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

/** Volume percent. 10% ≈ the original built-in loudness, 100% reaches full scale. */
export const TASK_SOUND_DEFAULT_VOLUME = 10
/** Upper bound of the percent slider; per-sample output is still clamped to 1. */
export const TASK_SOUND_MAX_VOLUME = 100
/** Legacy loudness (multiplier 1) corresponds to this percent. */
export const TASK_SOUND_BASE_PERCENT = 10

export function clampTaskSoundVolume(volume: number | undefined): number {
  if (volume === undefined || Number.isNaN(volume)) return TASK_SOUND_DEFAULT_VOLUME
  return Math.min(TASK_SOUND_MAX_VOLUME, Math.max(0, volume))
}

/** Convert a volume percent to the gain multiplier used by the synth. */
export function volumePercentToMultiplier(volume: number | undefined): number {
  return clampTaskSoundVolume(volume) / TASK_SOUND_BASE_PERCENT
}

/** Quick mute overrides both alert channels without changing their settings. */
export const taskAlertsMutedAtom = atomWithStorage<boolean>('nioma.taskAlertsMuted', false)

export function isTaskCueEnabled(settings: TaskSoundSettings, cue: TaskCue): boolean {
  return settings.enabled && settings.cues?.[cue] !== false
}
