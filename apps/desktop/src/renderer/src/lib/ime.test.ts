import { describe, expect, it } from 'vitest'
import { isImeConfirmationKey } from './ime'

describe('isImeConfirmationKey', () => {
  const idle = { isComposing: false, keyCode: 13, compositionActive: false, compositionEndedAt: null, now: 1000 }

  it('does not treat a regular Enter as IME confirmation', () => {
    expect(isImeConfirmationKey(idle)).toBe(false)
  })

  it('ignores Enter while the native event is composing', () => {
    expect(isImeConfirmationKey({ ...idle, isComposing: true })).toBe(true)
  })

  it('ignores the legacy IME Process key code', () => {
    expect(isImeConfirmationKey({ ...idle, keyCode: 229 })).toBe(true)
  })

  it('ignores Enter while composition state is active', () => {
    expect(isImeConfirmationKey({ ...idle, compositionActive: true })).toBe(true)
  })

  it('guards the Enter immediately following compositionend', () => {
    expect(isImeConfirmationKey({ ...idle, compositionEndedAt: 950 })).toBe(true)
    expect(isImeConfirmationKey({ ...idle, compositionEndedAt: 800 })).toBe(false)
  })
})
