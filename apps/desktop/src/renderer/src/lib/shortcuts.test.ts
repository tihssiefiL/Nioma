import { describe, expect, it } from 'vitest'
import { acceleratorFromKeyEvent, mainKeyFromKeyboardEvent } from './shortcuts'

function key(
  value: string,
  modifiers: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {},
): { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean } {
  return {
    key: value,
    metaKey: modifiers.meta ?? false,
    ctrlKey: modifiers.ctrl ?? false,
    altKey: modifiers.alt ?? false,
    shiftKey: modifiers.shift ?? false,
  }
}

describe('mainKeyFromKeyboardEvent', () => {
  it('normalises letters, digits and function keys', () => {
    expect(mainKeyFromKeyboardEvent('w')).toBe('W')
    expect(mainKeyFromKeyboardEvent('W')).toBe('W')
    expect(mainKeyFromKeyboardEvent('7')).toBe('7')
    expect(mainKeyFromKeyboardEvent('F9')).toBe('F9')
  })

  it('maps browser key names onto accelerator names', () => {
    expect(mainKeyFromKeyboardEvent(' ')).toBe('Space')
    expect(mainKeyFromKeyboardEvent('ArrowLeft')).toBe('Left')
    expect(mainKeyFromKeyboardEvent('Escape')).toBe('Escape')
    expect(mainKeyFromKeyboardEvent('+')).toBe('Plus')
    expect(mainKeyFromKeyboardEvent('-')).toBe('Minus')
  })

  it('ignores modifiers on their own and keys it cannot express', () => {
    expect(mainKeyFromKeyboardEvent('Meta')).toBeNull()
    expect(mainKeyFromKeyboardEvent('Shift')).toBeNull()
    expect(mainKeyFromKeyboardEvent('CapsLock')).toBeNull()
    expect(mainKeyFromKeyboardEvent('中')).toBeNull()
    expect(mainKeyFromKeyboardEvent('')).toBeNull()
  })
})

describe('acceleratorFromKeyEvent', () => {
  it('records the modifier combination the user pressed', () => {
    expect(acceleratorFromKeyEvent(key('w', { meta: true }))).toBe('CmdOrCtrl+W')
    expect(acceleratorFromKeyEvent(key('w', { meta: true, shift: true }))).toBe(
      'CmdOrCtrl+Shift+W',
    )
    expect(acceleratorFromKeyEvent(key('j', { ctrl: true, alt: true }))).toBe('CmdOrCtrl+Alt+J')
    expect(acceleratorFromKeyEvent(key('1', { meta: true }))).toBe('CmdOrCtrl+1')
  })

  it('refuses modifiers-only presses so recording keeps waiting', () => {
    expect(acceleratorFromKeyEvent(key('Meta', { meta: true }))).toBeNull()
    expect(acceleratorFromKeyEvent(key('Shift', { shift: true }))).toBeNull()
  })

  it('refuses combos without ⌘/⌃/⌥ so plain typing stays untouched', () => {
    expect(acceleratorFromKeyEvent(key('w'))).toBeNull()
    expect(acceleratorFromKeyEvent(key('w', { shift: true }))).toBeNull()
  })
})
