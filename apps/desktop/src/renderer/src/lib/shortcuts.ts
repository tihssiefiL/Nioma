import { normalizeAccelerator } from '@nioma/protocol'

/**
 * 把一次按键录成 Electron accelerator。
 *
 * 设置页的录制控件直接收键盘事件，转成和菜单同一套写法的串——菜单只认这种
 * 形式，中间多一层“自定义格式”只会让显示与注册悄悄分叉。
 *
 * 返回 null 的情形：按的只是修饰键（继续等主键）、或者没有 Cmd/Ctrl/Alt
 * （单按字母/Shift+字母会吞掉正常打字，`normalizeAccelerator` 也会拒掉）。
 */
export function acceleratorFromKeyEvent(event: {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}): string | null {
  const mainKey = mainKeyFromKeyboardEvent(event.key)
  if (!mainKey) return null

  const parts: string[] = []
  if (event.metaKey || event.ctrlKey) parts.push('CmdOrCtrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  parts.push(mainKey)

  return normalizeAccelerator(parts.join('+'))
}

/** 事件里的 `key` → 加速键里的主键写法；修饰键与无法表达的键返回 null。 */
export function mainKeyFromKeyboardEvent(key: string): string | null {
  if (!key) return null
  switch (key) {
    case 'Meta':
    case 'Control':
    case 'Alt':
    case 'Shift':
    case 'CapsLock':
    case 'Dead':
    case 'Unidentified':
    case 'Process':
      return null
    case ' ':
    case 'Spacebar':
      return 'Space'
    case 'Enter':
      return 'Enter'
    case 'Tab':
      return 'Tab'
    case 'Escape':
      return 'Escape'
    case 'Backspace':
      return 'Backspace'
    case 'Delete':
      return 'Delete'
    case 'ArrowUp':
      return 'Up'
    case 'ArrowDown':
      return 'Down'
    case 'ArrowLeft':
      return 'Left'
    case 'ArrowRight':
      return 'Right'
    case 'Home':
      return 'Home'
    case 'End':
      return 'End'
    case 'PageUp':
      return 'PageUp'
    case 'PageDown':
      return 'PageDown'
    case '+':
      return 'Plus'
    case '-':
      return 'Minus'
    default:
      break
  }

  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase()
  if (/^[0-9]$/.test(key)) return key
  return null
}
