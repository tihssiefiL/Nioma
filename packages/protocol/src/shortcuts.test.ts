import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SHORTCUTS,
  findShortcutConflict,
  formatAccelerator,
  normalizeAccelerator,
  pasteNeedsConfirmation,
  resolveShortcuts,
  sanitizeShortcuts,
  SHORTCUTS,
  terminalShortcutAction,
} from './shortcuts'

describe('normalizeAccelerator', () => {
  it('canonicalises modifier aliases and ordering', () => {
    expect(normalizeAccelerator('shift+cmd+w')).toBe('Cmd+Shift+W')
    expect(normalizeAccelerator('cmdorctrl+alt+shift+K')).toBe('CmdOrCtrl+Alt+Shift+K')
    expect(normalizeAccelerator('Option+Command+P')).toBe('Cmd+Alt+P')
    expect(normalizeAccelerator(' Control + Shift + F5 ')).toBe('Ctrl+Shift+F5')
  })

  it('keeps named keys and function keys in their canonical spelling', () => {
    expect(normalizeAccelerator('Cmd+escape')).toBe('Cmd+Escape')
    expect(normalizeAccelerator('Cmd+ArrowLeft')).toBeNull()
    expect(normalizeAccelerator('Cmd+Left')).toBe('Cmd+Left')
    expect(normalizeAccelerator('Cmd+f12')).toBe('Cmd+F12')
    expect(normalizeAccelerator('Cmd+,')).toBe('Cmd+,')
  })

  it('rejects combinations that would swallow plain typing', () => {
    // 没有 Cmd/Ctrl/Alt：单按字母或只加 Shift 都会让正常输入失效。
    expect(normalizeAccelerator('W')).toBeNull()
    expect(normalizeAccelerator('Shift+W')).toBeNull()
    expect(normalizeAccelerator('CmdOrCtrl')).toBeNull()
    expect(normalizeAccelerator('')).toBeNull()
    expect(normalizeAccelerator(undefined)).toBeNull()
  })

  it('rejects duplicates and unknown keys', () => {
    expect(normalizeAccelerator('Cmd+Cmd+W')).toBeNull()
    // 双修饰键本身是合法的（⌘⌃W），只是少见；真正无效的是同一个写到两次或没主键。
    expect(normalizeAccelerator('Cmd+Ctrl+W')).toBe('Cmd+Ctrl+W')
    expect(normalizeAccelerator('Cmd+W+K')).toBeNull()
    expect(normalizeAccelerator('Cmd+Foo')).toBeNull()
  })
})

describe('formatAccelerator', () => {
  it('uses glyphs on macOS and words elsewhere', () => {
    expect(formatAccelerator('CmdOrCtrl+Shift+W', 'darwin')).toBe('⌘⇧W')
    expect(formatAccelerator('CmdOrCtrl+Shift+W', 'win32')).toBe('Ctrl+Shift+W')
    expect(formatAccelerator('CmdOrCtrl+,', 'darwin')).toBe('⌘,')
    expect(formatAccelerator('CmdOrCtrl+Plus', 'darwin')).toBe('⌘+')
    expect(formatAccelerator('CmdOrCtrl+Enter', 'darwin')).toBe('⌘↩')
  })

  it('falls back to the raw string for values it cannot parse', () => {
    expect(formatAccelerator('nonsense', 'darwin')).toBe('nonsense')
  })
})

describe('resolveShortcuts', () => {
  it('returns defaults when nothing is overridden', () => {
    expect(resolveShortcuts()).toEqual(DEFAULT_SHORTCUTS)
    expect(resolveShortcuts({})).toEqual(DEFAULT_SHORTCUTS)
  })

  it('applies valid overrides and ignores unusable ones', () => {
    const effective = resolveShortcuts({
      'new-session': 'cmdorctrl+j',
      'close-preview': 'W',
      unknown: 'Cmd+U',
    })
    expect(effective['new-session']).toBe('CmdOrCtrl+J')
    expect(effective['close-preview']).toBe(DEFAULT_SHORTCUTS['close-preview'])
  })

  it('keeps one owner per accelerator when two overrides collide', () => {
    const effective = resolveShortcuts({
      'new-session': 'CmdOrCtrl+J',
      'close-preview': 'CmdOrCtrl+J',
    })
    // 目录顺序在前的新建会话拿到这组键，关闭预览退回默认 ⌘W。
    expect(effective['new-session']).toBe('CmdOrCtrl+J')
    expect(effective['close-preview']).toBe(DEFAULT_SHORTCUTS['close-preview'])
  })

  it('backs an override off when it would steal a default key', () => {
    const effective = resolveShortcuts({ 'new-session': DEFAULT_SHORTCUTS['toggle-side-panel'] })
    expect(effective['new-session']).toBe(DEFAULT_SHORTCUTS['new-session'])
    expect(effective['toggle-side-panel']).toBe(DEFAULT_SHORTCUTS['toggle-side-panel'])
  })
})

describe('sanitizeShortcuts', () => {
  it('drops unknown ids, invalid accelerators and no-op overrides', () => {
    expect(
      sanitizeShortcuts({
        'new-session': 'CmdOrCtrl+J',
        'close-preview': 'j',
        mystery: 'CmdOrCtrl+M',
        'open-settings': DEFAULT_SHORTCUTS['open-settings'],
      }),
    ).toEqual({ 'new-session': 'CmdOrCtrl+J' })
  })

  it('drops an override that takes another action’s default key', () => {
    expect(sanitizeShortcuts({ 'new-session': DEFAULT_SHORTCUTS['focus-composer'] })).toEqual({})
  })

  it('returns an empty table for non-objects', () => {
    expect(sanitizeShortcuts(null)).toEqual({})
    expect(sanitizeShortcuts('Cmd+W')).toEqual({})
    expect(sanitizeShortcuts([1, 2])).toEqual({})
  })
})

describe('findShortcutConflict', () => {
  it('reports the other action holding the same keys', () => {
    const effective = resolveShortcuts()
    expect(findShortcutConflict('CmdOrCtrl+B', 'new-session', effective)).toBe('toggle-side-panel')
    expect(findShortcutConflict('cmdorctrl+j', 'new-session', effective)).toBeNull()
    expect(findShortcutConflict('not-a-key', 'new-session', effective)).toBeNull()
  })
})

describe('shortcut catalog', () => {
  it('ships unique defaults that all normalise', () => {
    const defaults = SHORTCUTS.map((item) => item.defaultAccelerator)
    expect(new Set(defaults).size).toBe(defaults.length)
    for (const item of SHORTCUTS) {
      expect(normalizeAccelerator(item.defaultAccelerator)).toBe(item.defaultAccelerator)
    }
  })

  it('marks the global summon hotkey as a system-wide binding', () => {
    const summon = SHORTCUTS.find((item) => item.id === 'summon')
    expect(summon?.scope).toBe('global')
    expect(DEFAULT_SHORTCUTS.summon).toBe('Alt+Space')
    expect(SHORTCUTS.filter((item) => item.scope === 'menu')).toHaveLength(SHORTCUTS.length - 1)
  })

  it('keeps ⌘W for closing the preview and ⇧⌘W for the window', () => {
    expect(DEFAULT_SHORTCUTS['close-preview']).toBe('CmdOrCtrl+W')
    expect(DEFAULT_SHORTCUTS['close-window']).toBe('CmdOrCtrl+Shift+W')
  })
})


describe('terminalShortcutAction', () => {
  it('maps macOS terminal shortcuts while focus is in the terminal', () => {
    expect(
      terminalShortcutAction({ key: '`', code: 'Backquote', ctrlKey: true }, 'darwin'),
    ).toBe('toggle-terminal')
    expect(
      terminalShortcutAction({ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }, 'darwin'),
    ).toBe('new-terminal')
    expect(terminalShortcutAction({ key: 'c', metaKey: true }, 'darwin')).toBe('copy')
    expect(terminalShortcutAction({ key: 'v', metaKey: true }, 'darwin')).toBe('paste')
    expect(terminalShortcutAction({ key: 'f', metaKey: true }, 'darwin')).toBe('search')
    expect(terminalShortcutAction({ key: 'F6' }, 'darwin')).toBe('return-workspace')
    // Ctrl+C 必须留给前台程序；Cmd+A 等不归终端
    expect(terminalShortcutAction({ key: 'c', ctrlKey: true }, 'darwin')).toBeNull()
    expect(terminalShortcutAction({ key: 'a', metaKey: true }, 'darwin')).toBeNull()
  })

  it('maps Windows terminal shortcuts with Ctrl+Shift', () => {
    expect(
      terminalShortcutAction({ key: '`', code: 'Backquote', ctrlKey: true }, 'win32'),
    ).toBe('toggle-terminal')
    expect(
      terminalShortcutAction({ key: '`', code: 'Backquote', ctrlKey: true, shiftKey: true }, 'win32'),
    ).toBe('new-terminal')
    expect(terminalShortcutAction({ key: 'c', ctrlKey: true, shiftKey: true }, 'win32')).toBe('copy')
    expect(terminalShortcutAction({ key: 'v', ctrlKey: true, shiftKey: true }, 'win32')).toBe('paste')
    expect(terminalShortcutAction({ key: 'f', ctrlKey: true, shiftKey: true }, 'win32')).toBe('search')
    // Ctrl+C 中断前台程序，不能被当作复制
    expect(terminalShortcutAction({ key: 'c', ctrlKey: true }, 'win32')).toBeNull()
    expect(terminalShortcutAction({ key: 'r', ctrlKey: true }, 'win32')).toBeNull()
  })

  it('ignores keys during IME composition', () => {
    expect(
      terminalShortcutAction({ key: 'v', metaKey: true, isComposing: true }, 'darwin'),
    ).toBeNull()
  })
})

describe('pasteNeedsConfirmation', () => {
  it('flags multiline, trailing newline and abnormal control characters', () => {
    expect(pasteNeedsConfirmation('echo hi')).toBe(false)
    expect(pasteNeedsConfirmation('a\tb')).toBe(false)
    expect(pasteNeedsConfirmation('echo a\necho b')).toBe(true)
    expect(pasteNeedsConfirmation('echo a\r')).toBe(true)
    expect(pasteNeedsConfirmation('\u0003')).toBe(true)
    expect(pasteNeedsConfirmation('\u001b[31m')).toBe(true)
    expect(pasteNeedsConfirmation('')).toBe(false)
  })
})
