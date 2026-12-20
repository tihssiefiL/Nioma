import { expect, it, vi } from 'vitest'
import { clampTaskSoundVolume, volumePercentToMultiplier } from './task-sound-atoms'
import { playTaskCue } from '../lib/task-sound'

it('preserves zero and skips audio initialization when muted', async () => {
  const volume = clampTaskSoundVolume(0)
  expect(volume).toBe(0)
  expect(volumePercentToMultiplier(volume)).toBe(0)
  const AudioContext = vi.fn()
  vi.stubGlobal('window', { AudioContext })
  vi.stubGlobal('AudioContext', AudioContext)
  try {
    await playTaskCue('done', undefined, volumePercentToMultiplier(volume))
    expect(AudioContext).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('uses the default for missing or invalid volume', () => {
  expect(clampTaskSoundVolume(undefined)).toBe(10)
  expect(clampTaskSoundVolume(NaN)).toBe(10)
})
