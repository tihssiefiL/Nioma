import { useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import { QUIT_CONFIRM_MS, type QuitMode } from '@nioma/protocol'
import { quitHoldMsAtom, quitModeAtom, shortcutRecordingAtom } from '../atoms/ui-atoms'
import { isQuitExitKey, isQuitReleaseKey, quitConfirmProgress, quitHoldProgress, quitKeyLabel } from '../lib/quit-exit'

/**
 * 退出守卫：按设置里的方式决定“什么时候真的退出”。
 *
 * 键位是 ⌘Q（macOS）/ Ctrl+Q（Windows、Linux）。菜单里的「退出 Nioma」不挂
 * accelerator：macOS 会把菜单加速键交给 NSMenu 先行处理，挂了按键根本到不了
 * 渲染层（见 app-menu.ts）。不挂之后退出键作为普通 keydown 进来，这里按偏好
 * 分两种处理：
 *
 * - `confirm`：第一次只弹提示和倒计时条，窗口内再按一次才退出；
 * - `hold`：按住到设定时长才退出，松手/失焦即取消。
 *
 * 两种方式都以 keydown 为主；hold 模式额外用 keyup 取消，但对 keyup 丢失的
 * 环境（注入的合成按键）也会在到点时退出，不会卡死。
 */
export function QuitExitGuard(): React.JSX.Element | null {
  const [active, setActive] = useState(false)
  const [progress, setProgress] = useState(0)
  const mode = useAtomValue(quitModeAtom)
  const holdMs = useAtomValue(quitHoldMsAtom)
  const recording = useAtomValue(shortcutRecordingAtom)
  const platform = window.nioma.platform
  const quitKey = quitKeyLabel(platform)

  // 监听只注册一次，动态设置要跟着 renders 更新到 ref 里才能被读到。
  const modeRef = useRef(mode)
  modeRef.current = mode
  const holdRef = useRef(holdMs)
  holdRef.current = holdMs
  const recordingRef = useRef(recording)
  recordingRef.current = recording

  // 计时状态全部放在组件顶层：hook 不能出现在 useEffect 回调里。
  const kind = useRef<QuitMode>('confirm')
  const startedAt = useRef(0)
  const deadline = useRef(0)
  const frame = useRef(0)

  useEffect(() => {
    const stop = (): void => {
      if (frame.current) cancelAnimationFrame(frame.current)
      frame.current = 0
      startedAt.current = 0
      deadline.current = 0
      setActive(false)
      setProgress(0)
    }

    const tick = (): void => {
      const now = performance.now()
      if (kind.current === 'hold') {
        const elapsed = now - startedAt.current
        if (elapsed >= deadline.current - startedAt.current) {
          stop()
          void window.nioma.ui.quit()
          return
        }
        setProgress(quitHoldProgress(elapsed, deadline.current - startedAt.current))
      } else {
        const remaining = deadline.current - now
        if (remaining <= 0) {
          stop()
          return
        }
        setProgress(quitConfirmProgress(remaining))
      }
      frame.current = requestAnimationFrame(tick)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isQuitExitKey(event, platform)) return
      // 设置页正在录制快捷键：退出键可能是要录成别的动作，不能当成退出确认。
      if (recordingRef.current) return
      // 按住不放会连续发 keydown(repeat)：不能让长按变成“第二次按下”。
      if (event.repeat) return

      const now = performance.now()
      // confirm 模式下的第二次按下：真的退出。
      if (kind.current === 'confirm' && deadline.current !== 0 && now < deadline.current) {
        stop()
        void window.nioma.ui.quit()
        return
      }
      // 已经在计时（长按进行中）时忽略重复按下。
      if (deadline.current !== 0) return

      const nextKind = modeRef.current
      kind.current = nextKind
      startedAt.current = now
      deadline.current = now + (nextKind === 'hold' ? holdRef.current : QUIT_CONFIRM_MS)
      setActive(true)
      setProgress(nextKind === 'hold' ? 0 : 1)
      frame.current = requestAnimationFrame(tick)
    }

    const onKeyUp = (event: KeyboardEvent): void => {
      // 长按模式松手即取消；连按模式不看 keyup（窗口自然过期）。
      if (kind.current === 'hold' && isQuitReleaseKey(event, platform)) {
        stop()
      }
    }

    // 切到别的应用后计时没有意义，直接复位。
    const onBlur = (): void => stop()

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      if (frame.current) cancelAnimationFrame(frame.current)
    }
  }, [platform])

  if (!active) return null

  return (
    <div className="quit-exit" role="status" aria-live="polite">
      <span className="quit-exit-label">
        {mode === 'hold' ? `继续按住 ${quitKey} 退出` : `再按一次 ${quitKey} 退出`}
      </span>
      <span className="quit-exit-track" aria-hidden="true">
        <span className="quit-exit-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
      </span>
    </div>
  )
}
