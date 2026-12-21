import { describe, expect, it } from 'vitest'
import { QUIT_CONFIRM_MS } from '@nioma/protocol'
import {
  isQuitExitKey,
  isQuitReleaseKey,
  quitConfirmProgress,
  quitHoldProgress,
  quitKeyLabel,
  quitPromptLabel,
} from './quit-exit'

const plainCmdQ = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'q' }
const plainCtrlQ = { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: 'q' }

describe('isQuitExitKey', () => {
  it('matches a plain Cmd+Q press on macOS', () => {
    expect(isQuitExitKey(plainCmdQ, 'darwin')).toBe(true)
    expect(isQuitExitKey(plainCmdQ)).toBe(true)
    expect(isQuitExitKey({ ...plainCmdQ, key: 'Q' }, 'darwin')).toBe(true)
  })

  it('matches Ctrl+Q instead of Cmd+Q off macOS', () => {
    for (const platform of ['win32', 'linux']) {
      expect(isQuitExitKey(plainCtrlQ, platform)).toBe(true)
      expect(isQuitExitKey({ ...plainCtrlQ, key: 'Q' }, platform)).toBe(true)
      expect(isQuitExitKey(plainCmdQ, platform)).toBe(false)
    }
    // 反过来也一样：Windows 的 Ctrl+Q 在 macOS 上是别的快捷键。
    expect(isQuitExitKey(plainCtrlQ, 'darwin')).toBe(false)
  })

  it('requires the platform modifier', () => {
    expect(isQuitExitKey({ ...plainCmdQ, metaKey: false }, 'darwin')).toBe(false)
    expect(isQuitExitKey({ ...plainCtrlQ, ctrlKey: false }, 'win32')).toBe(false)
    // 两个修饰键一起按下不认为是退出键，避免和 ⌘⌃Q 这类组合混淆。
    expect(isQuitExitKey({ ...plainCmdQ, ctrlKey: true }, 'darwin')).toBe(false)
    expect(isQuitExitKey({ ...plainCtrlQ, metaKey: true }, 'win32')).toBe(false)
  })

  it('rejects combinations with other modifiers', () => {
    expect(isQuitExitKey({ ...plainCmdQ, shiftKey: true }, 'darwin')).toBe(false)
    expect(isQuitExitKey({ ...plainCmdQ, altKey: true }, 'darwin')).toBe(false)
    expect(isQuitExitKey({ ...plainCtrlQ, shiftKey: true }, 'win32')).toBe(false)
    expect(isQuitExitKey({ ...plainCtrlQ, altKey: true }, 'win32')).toBe(false)
  })

  it('rejects other keys', () => {
    expect(isQuitExitKey({ ...plainCmdQ, key: 'w' }, 'darwin')).toBe(false)
    expect(isQuitExitKey({ ...plainCmdQ, key: 'Meta' }, 'darwin')).toBe(false)
    expect(isQuitExitKey({ ...plainCtrlQ, key: 'w' }, 'win32')).toBe(false)
  })
})

describe('isQuitReleaseKey', () => {
  it('accepts the quit key and the platform modifier', () => {
    expect(isQuitReleaseKey({ key: 'q' }, 'darwin')).toBe(true)
    expect(isQuitReleaseKey({ key: 'Q' }, 'win32')).toBe(true)
    expect(isQuitReleaseKey({ key: 'Meta' }, 'darwin')).toBe(true)
    expect(isQuitReleaseKey({ key: 'Control' }, 'win32')).toBe(true)
  })

  it('ignores keys that did not start the hold', () => {
    expect(isQuitReleaseKey({ key: 'Control' }, 'darwin')).toBe(false)
    expect(isQuitReleaseKey({ key: 'Meta' }, 'win32')).toBe(false)
    expect(isQuitReleaseKey({ key: 'a' }, 'darwin')).toBe(false)
  })
})

describe('quitKeyLabel', () => {
  it('spells the key the way each platform shows it', () => {
    expect(quitKeyLabel('darwin')).toBe('⌘Q')
    expect(quitKeyLabel('win32')).toBe('Ctrl+Q')
    expect(quitKeyLabel('linux')).toBe('Ctrl+Q')
  })
})

describe('quitPromptLabel', () => {
  it('matches the wording to the quit mode and key', () => {
    expect(quitPromptLabel('confirm', '⌘Q')).toBe('再按一次 ⌘Q 退出')
    expect(quitPromptLabel('hold', '⌘Q')).toBe('继续按住 ⌘Q 退出')
    expect(quitPromptLabel('confirm', 'Ctrl+Q')).toBe('再按一次 Ctrl+Q 退出')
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
