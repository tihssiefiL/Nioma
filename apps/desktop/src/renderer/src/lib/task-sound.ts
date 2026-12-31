import type { RuntimeEvent } from '@nioma/protocol'

type FinishedEvent = Extract<RuntimeEvent, { type: 'run.finished' }>

export function finishedTaskCue(event: FinishedEvent, succeeded: boolean): TaskCue | undefined {
  if (event.status === 'running') return undefined
  return event.childStatus ?? (event.status === 'done' && !succeeded ? 'failed' : event.status)
}

export type TaskCue = 'done' | 'waiting' | 'failed' | 'stopped'

// Higher partials fade faster than the fundamental for a softer tail.
type PartialTone = [ratio: number, amplitude: number, length: number]
const timbres = {
  piano: [[1, 0.72, 1], [2, 0.21, 0.58], [3, 0.07, 0.32]],
  bell: [[1, 0.76, 1], [2.01, 0.16, 0.68], [3.98, 0.08, 0.42]],
  wood: [[1, 0.74, 1], [4, 0.2, 0.31], [9, 0.06, 0.18]],
  harp: [[1, 0.65, 1], [2, 0.23, 0.7], [3, 0.12, 0.52]],
} satisfies Record<string, PartialTone[]>

interface CueSpec {
  partials?: PartialTone[]
  attack?: number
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

function melody(
  id: string, label: string, voice: keyof typeof timbres, frequencies: number[], gap: number,
): TaskToneOption {
  const envelopes = {
    piano: [0.012, 0.72, 0.052],
    bell: [0.008, 0.84, 0.041],
    wood: [0.004, 0.32, 0.058],
    harp: [0.006, 0.58, 0.048],
  } as const
  const [attack, duration, gain] = envelopes[voice]
  return { id, label, spec: { type: 'sine', frequencies, gap, partials: timbres[voice], attack, duration, gain } }
}

let audioContext: AudioContext | null = null

export const TASK_TONES: Record<TaskCue, readonly TaskToneOption[]> = {
  done: [
    { id: 'bright', label: '清亮', spec: { frequencies: [523.25, 659.25, 783.99], type: 'sine', gap: 0.11, gain: 0.05, duration: 0.22 } },
    { id: 'soft', label: '柔和', spec: { frequencies: [392, 493.88, 587.33], type: 'sine', gap: 0.14, gain: 0.04, duration: 0.28 } },
    { id: 'chime', label: '铃音', spec: { frequencies: [784, 1046.5], type: 'triangle', gap: 0.12, gain: 0.045, duration: 0.34 } },
    melody('dawn', '晨光琴音', 'piano', [392, 493.88, 587.33, 783.99], 0.095),
    melody('crystal', '水晶风铃', 'bell', [659.25, 987.77], 0.15),
    melody('hop', '木琴跳跃', 'wood', [523.25, 783.99, 1046.5], 0.11),
    melody('starlight', '星光竖琴', 'harp', [440, 554.37, 659.25, 987.77], 0.085),
  ],
  waiting: [
    { id: 'ask', label: '询问', spec: { frequencies: [494, 392, 494], type: 'sine', gap: 0.16, gain: 0.045, duration: 0.22 } },
    { id: 'tap', label: '轻敲', spec: { frequencies: [587.33, 587.33], type: 'triangle', gap: 0.18, gain: 0.04, duration: 0.12 } },
    { id: 'rise', label: '上扬', spec: { frequencies: [349.23, 440, 523.25], type: 'sine', gap: 0.13, gain: 0.045, duration: 0.2 } },
    melody('hello', '琴声轻唤', 'piano', [440, 659.25], 0.2),
    melody('dew', '露珠铃', 'bell', [783.99, 880], 0.19),
    melody('knock', '木琴叩门', 'wood', [493.88, 493.88, 659.25], 0.14),
    melody('ripple', '涟漪竖琴', 'harp', [587.33, 440, 659.25], 0.12),
  ],
  failed: [
    { id: 'fall', label: '下行', spec: { frequencies: [392, 311.13, 233.08], type: 'triangle', gap: 0.12, gain: 0.06, duration: 0.24 } },
    { id: 'alert', label: '警示', spec: { frequencies: [311.13, 233.08, 311.13], type: 'square', gap: 0.1, gain: 0.028, duration: 0.16 } },
    { id: 'low', label: '低沉', spec: { frequencies: [196, 146.83], type: 'sine', gap: 0.16, gain: 0.07, duration: 0.32 } },
    melody('dusk', '暮色琴音', 'piano', [440, 349.23, 293.66], 0.15),
    melody('echo', '回声钟', 'bell', [493.88, 369.99], 0.21),
    melody('double', '木琴双击', 'wood', [392, 293.66], 0.14),
    melody('rain', '雨落竖琴', 'harp', [659.25, 523.25, 440, 329.63], 0.1),
  ],
  stopped: [
    { id: 'short', label: '短音', spec: { frequencies: [440], type: 'sine', gap: 0, gain: 0.035, duration: 0.14 } },
    { id: 'drop', label: '落下', spec: { frequencies: [523.25, 349.23], type: 'triangle', gap: 0.1, gain: 0.04, duration: 0.16 } },
    { id: 'tick', label: '轻点', spec: { frequencies: [880], type: 'sine', gap: 0, gain: 0.03, duration: 0.08 } },
    melody('rest', '琴音休止', 'piano', [329.63], 0),
    melody('night', '晚钟', 'bell', [392], 0),
    melody('pebble', '木琴轻落', 'wood', [587.33, 392], 0.085),
    melody('return', '归弦', 'harp', [493.88, 329.63], 0.115),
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
 * `volume` is a gain multiplier (0–10); each sample stays clamped to the 0–1 range. */
export async function playTaskCue(cue: TaskCue, toneId?: string, volume?: number): Promise<void> {
  if (volume === 0) return
  if (typeof window === 'undefined' || !('AudioContext' in window)) return
  try {
    await unlockTaskSound()
    if (!audioContext || audioContext.state !== 'running') return
    const spec = resolveTaskTone(cue, toneId).spec
    const context = audioContext
    const now = context.currentTime
    const partials = spec.partials ?? [[1, 1, 1]]
    spec.frequencies.forEach((frequency, index) => {
      const start = now + index * spec.gap
      for (const [ratio, amplitude, length] of partials) {
        const end = start + spec.duration * length
        const oscillator = context.createOscillator()
        const gain = context.createGain()
        oscillator.type = spec.type
        oscillator.frequency.value = frequency * ratio
        const peak = Math.min(1, spec.gain * (volume ?? 1)) * amplitude
        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.exponentialRampToValueAtTime(peak, start + (spec.attack ?? 0.018))
        gain.gain.exponentialRampToValueAtTime(0.0001, end)
        oscillator.connect(gain)
        gain.connect(context.destination)
        oscillator.start(start)
        oscillator.stop(end + 0.02)
      }
    })
  } catch {
    // Audio is an enhancement; a blocked or unavailable audio device must not
    // affect task execution or the rest of the renderer.
  }
}
