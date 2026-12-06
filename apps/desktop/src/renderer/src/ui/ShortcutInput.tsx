import { useCallback, useEffect, useRef, useState } from 'react'
import { formatAccelerator } from '@nioma/protocol'
import { acceleratorFromKeyEvent } from '../lib/shortcuts'

export interface ShortcutInputProps {
  /** 规范化的 accelerator；空串表示没有绑定。 */
  value: string
  /** 用于把 accelerator 渲染成平台习惯的写法（macOS 用符号连写）。 */
  platform?: string
  /** 录到合法组合时回调；传入的是规范化后的 accelerator。 */
  onChange: (accelerator: string) => void
  /**
   * 进入/退出录制。主进程据此临时摘掉菜单加速键——菜单加速键由系统先分发，
   * 不摘的话按 ⌘N 会直接执行命令，控件永远录不到这一组键。
   */
  onRecordingChange?: (recording: boolean) => void | Promise<void>
  disabled?: boolean
  /** 与别的动作冲突时标红，具体文案由调用方给出。 */
  invalid?: boolean
  'aria-label'?: string
  className?: string
}

/**
 * 快捷键录制控件。
 *
 * 交互抄的是 macOS 系统设置：点一下进入录制，按下组合键即生效，Esc 退出。
 * 只接受带 Cmd/Ctrl/Alt 的组合（纯字母或 Shift+字母会吃掉正常打字），
 * 录制期间不吃 Tab/Enter/Esc，键盘用户能正常离开。
 */
export function ShortcutInput({
  value,
  platform,
  onChange,
  onRecordingChange,
  disabled = false,
  invalid = false,
  'aria-label': ariaLabel,
  className,
}: ShortcutInputProps): React.JSX.Element {
  const [recording, setRecording] = useState(false)
  const [hint, setHint] = useState('')
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  // 录制状态同时存在 ref 里：stopRecording 会被 onClick/onBlur/keydown 反复调用，
  // 只靠 state 无法在副作用里判断“是不是已经在录”，会重复通知主进程。
  const recordingRef = useRef(false)

  const resolvedPlatform =
    platform ?? (typeof window === 'undefined' ? 'darwin' : window.nioma?.platform ?? 'darwin')

  const stopRecording = useCallback((): void => {
    if (!recordingRef.current) return
    recordingRef.current = false
    setRecording(false)
    setHint('')
    void onRecordingChange?.(false)
  }, [onRecordingChange])

  // 组件被卸载（切走设置分区、关掉设置页）时必须把加速键还回去。
  useEffect(() => {
    return () => {
      if (!recordingRef.current) return
      recordingRef.current = false
      void onRecordingChange?.(false)
    }
  }, [onRecordingChange])

  async function startRecording(): Promise<void> {
    if (disabled || recording) return
    setHint('')
    // 先让主进程摘掉菜单加速键，再开始收键，顺序反了会漏掉第一组。
    await onRecordingChange?.(true)
    recordingRef.current = true
    setRecording(true)
    buttonRef.current?.focus()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void {
    if (!recording) return

    // 录制期间所有按键都归控件，不能漏给全局（否则会顺带切侧栏、建会话）。
    event.preventDefault()
    event.stopPropagation()

    if (event.key === 'Escape' || event.key === 'Tab' || event.key === 'Enter') {
      stopRecording()
      return
    }
    if ((event.key === 'Backspace' || event.key === 'Delete') && !event.metaKey && !event.ctrlKey && !event.altKey) {
      stopRecording()
      return
    }

    const accelerator = acceleratorFromKeyEvent({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    })

    if (!accelerator) {
      // 只按了修饰键：继续等主键，不报错也不退出。
      if (event.key === 'Meta' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Shift') {
        return
      }
      setHint('需要 ⌘ / ⌃ / ⌥ 组合键')
      return
    }

    onChange(accelerator)
    stopRecording()
  }

  const label = value ? formatAccelerator(value, resolvedPlatform) : '未设置'

  return (
    <span className={`ui-shortcut-field${className ? ` ${className}` : ''}`}>
      <button
        ref={buttonRef}
        type="button"
        className={[
          'ui-shortcut-input',
          recording ? 'recording' : '',
          invalid ? 'invalid' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        disabled={disabled}
        aria-label={ariaLabel ?? `快捷键：${label}，点击后按下新组合键`}
        aria-live="polite"
        data-recording={recording ? 'true' : 'false'}
        onClick={() => {
          if (recording) stopRecording()
          else void startRecording()
        }}
        onKeyDown={handleKeyDown}
        onBlur={stopRecording}
      >
        {recording ? <span className="ui-shortcut-capture">按下组合键…</span> : <kbd>{label}</kbd>}
      </button>
      {hint ? <span className="ui-shortcut-hint">{hint}</span> : null}
    </span>
  )
}
