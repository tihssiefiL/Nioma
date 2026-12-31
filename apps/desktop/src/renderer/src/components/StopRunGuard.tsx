import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { QUIT_CONFIRM_MS } from '@nioma/protocol'
import { getBlockingOverlayCount } from '../ui/hooks'

/** 仅在当前会话可停止时挂载。会话切换或本轮结束时，随组件销毁确认状态。 */
export function StopRunGuard({ onStop }: { onStop: () => void }) {
  const [deadline, setDeadline] = useState(0)

  useEffect(() => {
    let until = 0
    let timer: number | undefined
    function reset(): void {
      window.clearTimeout(timer)
      until = 0
      setDeadline(0)
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.repeat) return
      if (
        event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
        (event.target instanceof Element && event.target.closest('.terminal-dock')) ||
        getBlockingOverlayCount() > 0
      ) {
        reset()
        return
      }

      event.preventDefault()
      const now = performance.now()
      if (now < until) {
        reset()
        onStop()
        return
      }
      window.clearTimeout(timer)
      until = now + QUIT_CONFIRM_MS
      setDeadline(until)
      timer = window.setTimeout(reset, QUIT_CONFIRM_MS)
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', reset)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', reset)
    }
  }, [onStop])

  return deadline ? createPortal(
    <div className="quit-exit" role="status" key={deadline}>
      <span className="quit-exit-label">再按一次 Esc 停止当前运行</span>
      <div className="quit-exit-track" aria-hidden="true">
        <span className="quit-exit-fill stop-run-countdown" style={{ animationDuration: `${QUIT_CONFIRM_MS}ms` }} />
      </div>
    </div>,
    document.body,
  ) : null
}
