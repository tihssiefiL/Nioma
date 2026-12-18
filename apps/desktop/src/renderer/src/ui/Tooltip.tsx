import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Portal } from './Portal'

export interface TooltipProps {
  /** One short line naming the action; rendered only while hovering/focused. */
  label: ReactNode
  children: React.ReactElement
  /** Preferred side; flips to the other one when there is no room. */
  placement?: 'top' | 'bottom'
  /** Hover delay in ms so sweeping the mouse across rows stays quiet. */
  delay?: number
  /** Suppress the bubble entirely, e.g. while the trigger's own popover is open. */
  disabled?: boolean
  /**
   * `label` 是短语（动作说明）时用默认气泡；`detail` 用于多行明细，卡片更宽、
   * 左对齐——260px 的窄气泡会把长路径拆成一堆碎片。
   */
  variant?: 'label' | 'detail'
}

interface BubblePosition {
  top: number
  left: number
  side: 'top' | 'bottom'
}

const GAP = 6
const EDGE = 4
/** 明细卡片可交互（选文字、滚动），移开后留一点余量再收起，让指针能跨过间隙。 */
const DETAIL_HIDE_DELAY = 160

/**
 * Hover/focus tooltip for icon-only controls. The bubble lives in a portal and
 * is positioned against the trigger rect, so a clipped sidebar or an
 * `overflow: hidden` row cannot cut it off. It is decorative on purpose: the
 * control already carries its own `aria-label`, so screen readers must not hear
 * the same sentence twice.
 */
export function Tooltip({
  label,
  children,
  placement = 'top',
  delay = 120,
  disabled = false,
  variant = 'label',
}: TooltipProps): React.JSX.Element {
  const anchorRef = useRef<HTMLSpanElement>(null)
  const timerRef = useRef<number | null>(null)
  const hideTimerRef = useRef<number | null>(null)
  // A mouse click focuses the button right after pointerdown dismissed the
  // bubble. Without this flag the focus handler would re-show it 120ms later,
  // on top of whatever popover the click just opened.
  const pointerFocusRef = useRef(false)
  const [open, setOpen] = useState(false)
  // The bubble rides in a portal whose host element is created in an effect, so
  // the node arrives one commit later than `open`. Holding it in state lets the
  // measuring effect re-run exactly when it mounts.
  const [bubble, setBubble] = useState<HTMLDivElement | null>(null)
  const [position, setPosition] = useState<BubblePosition | null>(null)

  function clearTimer(): void {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  function clearHideTimer(): void {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }

  function show(): void {
    if (disabled) return
    clearTimer()
    clearHideTimer()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setOpen(true)
    }, delay)
  }

  function hide(): void {
    clearTimer()
    clearHideTimer()
    setOpen(false)
    setPosition(null)
  }

  function scheduleHide(): void {
    clearTimer()
    clearHideTimer()
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null
      hide()
    }, DETAIL_HIDE_DELAY)
  }

  useEffect(
    () => () => {
      clearTimer()
      clearHideTimer()
    },
    [],
  )

  // Turning disabled on (the trigger's popover opened) drops a pending or
  // already-visible bubble so it cannot cover the popover's own text.
  useEffect(() => {
    if (!disabled) return
    clearTimer()
    clearHideTimer()
    setOpen(false)
    setPosition(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled])

  // Measure after paint: the bubble has to exist in the DOM to know its size.
  useEffect(() => {
    if (!open || !bubble) return
    const anchor = anchorRef.current?.firstElementChild
    if (!(anchor instanceof HTMLElement)) return

    const target = anchor.getBoundingClientRect()
    const box = bubble.getBoundingClientRect()
    const roomAbove = target.top - box.height - GAP >= EDGE
    const roomBelow = target.bottom + box.height + GAP <= window.innerHeight - EDGE
    const side: 'top' | 'bottom' =
      placement === 'top' ? (roomAbove || !roomBelow ? 'top' : 'bottom') : roomBelow || !roomAbove ? 'bottom' : 'top'
    // 首选方向也放不下时（例如底部的胶囊 + 130% 界面缩放 + 高明细卡）
    // 继续往那个方向画就会顶出窗口，所以两端都夹在视口内。
    const preferredTop = side === 'top' ? target.top - box.height - GAP : target.bottom + GAP
    const top = Math.min(
      Math.max(EDGE, preferredTop),
      Math.max(EDGE, window.innerHeight - box.height - EDGE),
    )
    const left = Math.min(
      Math.max(EDGE, target.left + target.width / 2 - box.width / 2),
      Math.max(EDGE, window.innerWidth - box.width - EDGE),
    )
    setPosition({ top, left, side })
  }, [open, bubble, label, placement])

  // Escape dismisses without moving focus, matching the app's other overlays.
  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') hide()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  return (
    <>
      <span
        ref={anchorRef}
        className="ui-tooltip-anchor"
        onMouseEnter={() => {
          clearHideTimer()
          show()
        }}
        onMouseLeave={() => {
          pointerFocusRef.current = false
          if (variant === 'detail') scheduleHide()
          else hide()
        }}
        onFocusCapture={() => {
          // Pointer-driven focus stays quiet; keyboard focus still shows.
          if (pointerFocusRef.current) return
          show()
        }}
        onBlurCapture={() => {
          pointerFocusRef.current = false
          hide()
        }}
        onPointerDown={() => {
          hide()
          pointerFocusRef.current = true
        }}
      >
        {children}
      </span>
      {open ? (
        <Portal>
          <div
            ref={setBubble}
            role="tooltip"
            aria-hidden="true"
            className={`ui-tooltip${variant === 'detail' ? ' is-detail' : ''}${position ? ` is-${position.side}` : ' is-measuring'}`}
            style={position ? { top: position.top, left: position.left } : undefined}
            onMouseEnter={variant === 'detail' ? clearHideTimer : undefined}
            onMouseLeave={variant === 'detail' ? scheduleHide : undefined}
          >
            {label}
          </div>
        </Portal>
      ) : null}
    </>
  )
}
