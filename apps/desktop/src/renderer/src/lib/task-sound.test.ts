import { expect, it } from 'vitest'
import { finishedTaskCue, resolveTaskTone, TASK_TONES } from './task-sound'

const defaults = { done: 'bright', waiting: 'ask', failed: 'fall', stopped: 'short' }

for (const cue of Object.keys(defaults) as Array<keyof typeof defaults>) {
  it(`preserves the default and resolves every ${cue} tone`, () => {
    expect(resolveTaskTone(cue, undefined).id).toBe(defaults[cue])
    for (const tone of TASK_TONES[cue]) {
      expect(resolveTaskTone(cue, tone.id)).toBe(tone)
      const { partials, duration, attack, frequencies, gap } = tone.spec
      if (!partials) continue
      expect(partials.reduce((sum, [, weight]) => sum + weight, 0)).toBeCloseTo(1)
      for (const [, , length] of partials) {
        expect(duration * length).toBeGreaterThan(attack!)
      }
      expect(duration + gap * (frequencies.length - 1)).toBeLessThan(1.2)
    }
  })
}

it('uses the child settlement even when the raw response is empty', () => {
  const event = { kind: 'event', type: 'run.finished', runId: 'r', sessionId: 's', status: 'done' } as const
  expect(finishedTaskCue({ ...event, childStatus: 'done' }, false)).toBe('done')
  expect(finishedTaskCue({ ...event, childStatus: 'failed' }, true)).toBe('failed')
  expect(finishedTaskCue({ ...event, childStatus: 'stopped' }, false)).toBe('stopped')
  expect(finishedTaskCue(event, false)).toBe('failed')
})
