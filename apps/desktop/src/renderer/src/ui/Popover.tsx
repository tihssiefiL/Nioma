import { cloneElement, useEffect, useId, useRef, useState } from 'react'
import type { ReactElement, ReactNode, RefObject } from 'react'
import { Portal } from './Portal'
import { useOutsideClick } from './hooks'

type TriggerProps = {
  onClick?: (event: React.MouseEvent) => void
  'aria-expanded'?: boolean
  'aria-haspopup'?: 'dialog'
  'aria-controls'?: string
  disabled?: boolean
}
type TriggerElement = ReactElement<TriggerProps>

export interface PopoverProps {
  /** 无障碍名称，同时作为触发按钮的默认 title。 */
  label: string
  /** 气泡内容。 */
  children: ReactNode
  /** 触发元素（通常是图标按钮）；Popover 只负责开关与定位。 */
  trigger: TriggerElement
  /** 首选弹出方向；空间不足时自动翻到另一侧。 */
  placement?: 'top' | 'bottom'
  /** 气泡宽度上限。 */
  maxWidth?: number
  disabled?: boolean
  /** 受控打开状态；传入时开关由调用方控制（配合 `onOpenChange`）。 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

interface BubblePosition {
  top: number
  left: number
}

const GAP = 6
const EDGE = 4

/**
 * 点击触发的锚定气泡（帮助说明、次级解释等非菜单内容）。
 *
 * 与 Menu 的差别：内容是自由 JSX 而不是条目列表，不接管键盘导航，
 * 但保留同一套关闭约定 —— Esc / 点击气泡与触发器之外 / 再次点击触发器。
 * 气泡走 portal 并在挂载后再量（Portal 宿主晚一个 commit 才建好，
 * 和 Tooltip 同一套「节点进 state、挂载后重测」的策略）。
 */
export function Popover({
  label,
  children,
  trigger,
  placement = 'bottom',
  maxWidth = 320,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
}: PopoverProps): React.JSX.Element {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const anchorRef = useRef<HTMLSpanElement>(null)
  const [bubble, setBubble] = useState<HTMLDivElement | null>(null)
  const [position, setPosition] = useState<BubblePosition | null>(null)
  const contentId = useId()

  // 气泡本体不算「外部」：否则在气泡里选中文字都会把气泡点掉。
  //
  // 两个 ref 组成**定长**数组：useOutsideClick 把 refs 展开进 effect 依赖，
  // 以前按气泡是否挂载在 1 项与 2 项之间切换，React 会报「deps 长度变化」
  // 并每帧重订阅一次。气泡节点晚一个 commit 才有值不影响判断：
  // 未挂载时 contains() 就是 false。
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const outsideRefs = useRef<Array<RefObject<HTMLElement | null>>>([anchorRef, bubbleRef])
  useOutsideClick(outsideRefs.current, open, () => setOpen(false))

  // 气泡必须先进 DOM 才能量尺寸；bubble 进 state 让这个 effect 在挂载后重跑。
  //
  // 只量一次不够：锚点所在容器可能还在播入场动画（设置面板的
  // `settings-panel-in` 从 translateY(6px) 开始，180ms），那时量到的锚点位置
  // 比静止时低几个像素，气泡就定在错的位置不动——「第一次点偏、第二次点正常」
  // 就是这个原因（第二次动画早已结束）。所以连续两帧量值一致才停。
  useEffect(() => {
    if (!open || !bubble) return
    const anchor = anchorRef.current?.firstElementChild
    if (!(anchor instanceof HTMLElement)) return

    let frame = 0
    let stableFrames = 0
    let lastKey = ''
    let applied: BubblePosition | null = null

    const apply = (): void => {
      const target = anchor.getBoundingClientRect()
      const box = bubble.getBoundingClientRect()
      const roomAbove = target.top - box.height - GAP >= EDGE
      const roomBelow = target.bottom + box.height + GAP <= window.innerHeight - EDGE
      const side: 'top' | 'bottom' =
        placement === 'top' ? (roomAbove || !roomBelow ? 'top' : 'bottom') : roomBelow || !roomAbove ? 'bottom' : 'top'
      const top = side === 'top' ? target.top - box.height - GAP : target.bottom + GAP
      const left = Math.min(
        Math.max(EDGE, target.left + target.width / 2 - box.width / 2),
        window.innerWidth - box.width - EDGE,
      )
      // 逐帧重量时大部分帧的结果是一样的，差半个像素内就不再 setState。
      if (applied && Math.abs(applied.top - top) < 0.5 && Math.abs(applied.left - left) < 0.5) return
      applied = { top, left }
      setPosition({ top, left })
    }

    // 稳定判据只看锚点位置与气泡尺寸：气泡自己的 top 会随 setPosition 变化，
    // 把它算进去会永远「不稳定」。
    const measureKey = (): string => {
      const target = anchor.getBoundingClientRect()
      const box = bubble.getBoundingClientRect()
      return [target.left, target.top, target.width, target.height, box.width, box.height].join(',')
    }

    const tick = (): void => {
      const next = measureKey()
      stableFrames = next === lastKey ? stableFrames + 1 : 0
      lastKey = next
      apply()
      if (stableFrames >= 2) return
      frame = requestAnimationFrame(tick)
    }

    // 先同步量一次，避免气泡在左上角闪一帧。
    apply()
    lastKey = measureKey()
    frame = requestAnimationFrame(tick)

    // 列表滚动、窗口尺寸变化后锚点会移动；气泡是 position: fixed，不重量就会飘在原地。
    const onViewportChange = (): void => apply()
    window.addEventListener('scroll', onViewportChange, true)
    window.addEventListener('resize', onViewportChange)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onViewportChange, true)
      window.removeEventListener('resize', onViewportChange)
    }
  }, [open, bubble, children, placement])

  // Esc 关闭，焦点不动（气泡内容非交互时 Esc 足够）。
  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  return (
    <>
      <span className="ui-popover-anchor" ref={anchorRef}>
        {cloneElement(trigger, {
          onClick: (event: React.MouseEvent) => {
            trigger.props.onClick?.(event)
            if (disabled) return
            event.stopPropagation()
            setOpen(!open)
          },
          'aria-expanded': open || trigger.props['aria-expanded'] === true,
          'aria-haspopup': 'dialog' as const,
          'aria-controls': open ? contentId : undefined,
          disabled: disabled || trigger.props.disabled === true,
        })}
      </span>
      {open ? (
        <Portal>
          <div
            ref={(node) => {
              setBubble(node)
              bubbleRef.current = node
            }}
            id={contentId}
            className="ui-popover ui-popover-plain"
            style={
              position
                ? { position: 'fixed', top: position.top, left: position.left, maxWidth }
                : { position: 'fixed', visibility: 'hidden' }
            }
            role="dialog"
            aria-label={label}
          >
            {children}
          </div>
        </Portal>
      ) : null}
    </>
  )
}
