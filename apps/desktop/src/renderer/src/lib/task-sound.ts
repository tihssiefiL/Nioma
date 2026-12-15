export type TaskCue = 'done' | 'waiting' | 'failed' | 'stopped'

interface CueSpec {
  frequencies: number[]
  type: OscillatorType
  gap: number
  gain: number
  duration: number
}

export interface TaskToneOption {
  id: string
  label: string
  spec: CueSpec
}

let audioContext: AudioContext | null = null

export const TASK_TONES: Record<TaskCue, readonly TaskToneOption[]> = {
  done: [
    { id: 'bright', label: '清亮', spec: { frequencies: [523.25, 659.25, 783.99], type: 'sine', gap: 0.11, gain: 0.05, duration: 0.22 } },
    { id: 'soft', label: '柔和', spec: { frequencies: [392, 493.88, 587.33], type: 'sine', gap: 0.14, gain: 0.04, duration: 0.28 } },
    { id: 'chime', label: '铃音', spec: { frequencies: [784, 1046.5], type: 'triangle', gap: 0.12, gain: 0.045, duration: 0.34 } },
  ],
  waiting: [
    { id: 'ask', label: '询问', spec: { frequencies: [494, 392, 494], type: 'sine', gap: 0.16, gain: 0.045, duration: 0.22 } },
    { id: 'tap', label: '轻敲', spec: { frequencies: [587.33, 587.33], type: 'triangle', gap: 0.18, gain: 0.04, duration: 0.12 } },
    { id: 'rise', label: '上扬', spec: { frequencies: [349.23, 440, 523.25], type: 'sine', gap: 0.13, gain: 0.045, duration: 0.2 } },
  ],
  failed: [
    { id: 'fall', label: '下行', spec: { frequencies: [392, 311.13, 233.08], type: 'triangle', gap: 0.12, gain: 0.06, duration: 0.24 } },
    { id: 'alert', label: '警示', spec: { frequencies: [311.13, 233.08, 311.13], type: 'square', gap: 0.1, gain: 0.028, duration: 0.16 } },
    { id: 'low', label: '低沉', spec: { frequencies: [196, 146.83], type: 'sine', gap: 0.16, gain: 0.07, duration: 0.32 } },
  ],
  stopped: [
    { id: 'short', label: '短音', spec: { frequencies: [440], type: 'sine', gap: 0, gain: 0.035, duration: 0.14 } },
    { id: 'drop', label: '落下', spec: { frequencies: [523.25, 349.23], type: 'triangle', gap: 0.1, gain: 0.04, duration: 0.16 } },
    { id: 'tick', label: '轻点', spec: { frequencies: [880], type: 'sine', gap: 0, gain: 0.03, duration: 0.08 } },
  ],
}

export function resolveTaskTone(cue: TaskCue, toneId: string | undefined): TaskToneOption {
  const tones = TASK_TONES[cue]
  return tones.find((tone) => tone.id === toneId) ?? tones[0]!
}

/** Unlock audio during an explicit user gesture so later task events can play. */
export async function unlockTaskSound(): Promise<void> {
  if (typeof window === 'undefined' || !('AudioContext' in window)) return
  try {
    audioContext ??= new AudioContext()
    if (audioContext.state === 'suspended') await audioContext.resume()
  } catch {
    // Audio is optional; unsupported devices must not affect the app.
  }
}

/** Play a synthesized cue. Unknown tone ids fall back to that state's first option.
 * `volume` is a gain multiplier (0–4); each sample stays clamped to the 0–1 range. */
export async function playTaskCue(cue: TaskCue, toneId?: string, volume?: number): Promise<void> {
  if (typeof window === 'undefined' || !('AudioContext' in window)) return
  try {
    await unlockTaskSound()
    if (!audioContext || audioContext.state !== 'running') return
    const spec = resolveTaskTone(cue, toneId).spec
    const now = audioContext.currentTime
    spec.frequencies.forEach((frequency, index) => {
      const start = now + index * spec.gap
      const oscillator = audioContext!.createOscillator()
      const gain = audioContext!.createGain()
      oscillator.type = spec.type
      oscillator.frequency.value = frequency
      const peak = Math.min(1, spec.gain * (volume ?? 1))
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(peak, start + 0.018)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + spec.duration)
      oscillator.connect(gain)
      gain.connect(audioContext!.destination)
      oscillator.start(start)
      oscillator.stop(start + spec.duration + 0.02)
    })
  } catch {
    // Audio is an enhancement; a blocked or unavailable audio device must not
    // affect task execution or the rest of the renderer.
  }
}
