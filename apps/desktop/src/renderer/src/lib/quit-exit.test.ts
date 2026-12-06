import { describe, expect, it } from 'vitest'
import { QUIT_CONFIRM_MS } from '@nioma/protocol'
import { isQuitExitKey, quitConfirmProgress, quitHoldProgress } from './quit-exit'

const plainCmdQ = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'q' }

describe('isQuitExitKey', () => {
  it('matches a plain Cmd+Q press', () => {
    expect(isQuitExitKey(plainCmdQ)).toBe(true)
    expect(isQuitExitKey({ ...plainCmdQ, key: 'Q' })).toBe(true)
  })

  it('requires the command modifier', () => {
    expect(isQuitExitKey({ ...plainCmdQ, metaKey: false })).toBe(false)
  })

  it('rejects combinations with other modifiers', () => {
    expect(isQuitExitKey({ ...plainCmdQ, shiftKey: true })).toBe(false)
    expect(isQuitExitKey({ ...plainCmdQ, altKey: true })).toBe(false)
    expect(isQuitExitKey({ ...plainCmdQ, ctrlKey: true })).toBe(false)
  })

  it('rejects other keys', () => {
    expect(isQuitExitKey({ ...plainCmdQ, key: 'w' })).toBe(false)
    expect(isQuitExitKey({ ...plainCmdQ, key: 'Meta' })).toBe(false)
  })
})

describe('quitHoldProgress', () => {
  it('starts at zero and fills linearly to one', () => {
    expect(quitHoldProgress(0, 1000)).toBe(0)
    expect(quitHoldProgress(500, 1000)).toBeCloseTo(0.5)
    expect(quitHoldProgress(1000, 1000)).toBe(1)
    expect(quitHoldProgress(1500, 1000)).toBe(1)
  })

  it('survives bad numbers without exceeding the track', () => {
    expect(quitHoldProgress(-100, 1000)).toBe(0)
    expect(quitHoldProgress(Number.NaN, 1000)).toBe(0)
    expect(quitHoldProgress(100, Number.NaN)).toBe(0)
    expect(quitHoldProgress(100, 0)).toBe(0)
  })
})

describe('quitConfirmProgress', () => {
  it('counts down from one and clamps', () => {
    expect(quitConfirmProgress(QUIT_CONFIRM_MS)).toBe(1)
    expect(quitConfirmProgress(QUIT_CONFIRM_MS * 2)).toBe(1)
    expect(quitConfirmProgress(QUIT_CONFIRM_MS / 2)).toBeCloseTo(0.5)
  })

  it('is zero once the window expired', () => {
    expect(quitConfirmProgress(0)).toBe(0)
    expect(quitConfirmProgress(-20)).toBe(0)
    expect(quitConfirmProgress(Number.NaN)).toBe(0)
  })
})
