import { menuAimPending, trackMenuAim } from './menu-aim'
import { useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Portal } from './Portal'
import { MoreIcon } from './icons'
import { useAnchoredPosition, useOutsideClick } from './hooks'

export interface MenuItem {
  id: string
  label: string
  /** 图标或短前缀，纯装饰。 */
  icon?: ReactNode
  /** 次级说明，同时用作禁用原因。 */
  hint?: string
  /** 破坏性动作：红色文字，且排在菜单末尾。 */
  danger?: boolean
  disabled?: boolean
  onSelect: () => void
}

export interface MenuProps {
  items: MenuItem[]
  /** 无障碍名称，通常带上对象名，如「notes.md 的更多操作」。 */
  label: string
  /** 弹出方向对齐：行尾的三点按钮用 end，避免菜单超出窗口。 */
  align?: 'start' | 'end'
  side?: 'bottom' | 'right'
  /** 触发按钮的额外类名（例如控制 hover 显示）。 */
  triggerClassName?: string
  triggerTitle?: string
  openOnHover?: boolean
  /**
   * 触发器内容。缺省是行尾的三点图标；标题栏这类入口传自己的图标/文字，
   * 免得为了一个 `+` 再写一遍菜单交互。
   */
  triggerContent?: ReactNode
  /** 按需读取菜单数据，鼠标与键盘打开时均触发。 */
  onOpen?: () => void
  disabled?: boolean
}

/** 从 `from` 开始按 delta 找下一个可用项；全禁时原地不动。 */
export function stepEnabledIndex(
  disabled: ReadonlyArray<boolean>,
  from: number,
  delta: number,
): number {
  const total = disabled.length
  if (total === 0) return -1
  let next = from
  for (let guard = 0; guard < total; guard += 1) {
    next = (next + delta + total) % total
    if (!disabled[next]) return next
  }
  return from
}

/** Home / End：跳到第一个或最后一个可用项。 */
export function edgeEnabledIndex(
  disabled: ReadonlyArray<boolean>,
  edge: 'first' | 'last',
): number {
  const total = disabled.length
  const ordered = Array.from({ length: total }, (_, index) =>
    edge === 'first' ? index : total - 1 - index,
  )
  return ordered.find((index) => !disabled[index]) ?? -1
}

/**
 * 行尾「更多操作」菜单。
 *
 * 行内只留一个三点按钮：文件名再长也不会把动作挤出行外，动作数量也不再受行宽限制。
 * 键盘：↑↓/Home/End 移动，Enter/Space 选择，Esc 关闭并把焦点还给触发按钮。
 */
export function Menu({
  items,
  label,
  align = 'end',
  side = 'bottom',
  triggerClassName,
  triggerTitle,
  openOnHover = false,
  triggerContent,
  onOpen,
  disabled = false,
}: MenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const position = useAnchoredPosition({
    open,
    triggerRef,
    popupRef,
    placement: side === 'right' ? 'right-start' : align === 'end' ? 'bottom-end' : 'bottom-start',
    gap: 4,
    minWidth: 168,
    maxWidth: 280,
    maxHeight: 320,
  })

  useOutsideClick([triggerRef, popupRef], open, () => setOpen(false))

  const timer = useRef<number | undefined>(undefined)
  const hoverOpened = useRef(false)
  const lastPoint = useRef<{ clientX: number; clientY: number } | null>(null)
  const stopAim = useRef<(() => void) | undefined>(undefined)
  function cancelTimer(): void {
    stopAim.current?.()
    stopAim.current = undefined
    window.clearTimeout(timer.current)
  }

  useEffect(() => {
    if (disabled) setOpen(false)
    return cancelTimer
  }, [disabled, openOnHover])

  useEffect(() => {
    if (open) return cancelTimer
  }, [open])

  function rememberPoint(event: React.MouseEvent): void {
    lastPoint.current = { clientX: event.clientX, clientY: event.clientY }
  }

  function enterTrigger(event: React.MouseEvent): void {
    if (!openOnHover || disabled) return
    cancelTimer()
    rememberPoint(event)
    if (open) return
    function show(): void {
      if (side === 'right' && menuAimPending(document)) {
        timer.current = window.setTimeout(show, 40)
        return
      }
      hoverOpened.current = true
      onOpen?.()
      setOpen(true)
    }
    timer.current = window.setTimeout(show, 180)
  }

  function scheduleClose(): void {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      cancelTimer()
      setOpen(false)
    }, 150)
  }

  function leaveMenu(event: React.MouseEvent): void {
    if (!openOnHover) return
    cancelTimer()
    if (open && hoverOpened.current) {
      scheduleClose()
      if (side === 'right' && event.currentTarget === triggerRef.current && popupRef.current && lastPoint.current) {
        stopAim.current = trackMenuAim(lastPoint.current, popupRef.current, scheduleClose)
      }
    }
  }

  // 悬停浏览不抢输入框焦点；Esc 只关闭当前菜单。
  useEffect(() => {
    if (!open || !hoverOpened.current) return
    function dismiss(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || !hoverOpened.current) return
      event.stopPropagation()
      event.preventDefault()
      setOpen(false)
    }
    window.addEventListener('keydown', dismiss, true)
    return () => window.removeEventListener('keydown', dismiss, true)
  }, [open])

  // 打开后把焦点交给菜单本身，方向键才能立刻生效。
  useEffect(() => {
    if (!open) return
    const first = items.findIndex((item) => !item.disabled)
    setActiveIndex(first >= 0 ? first : 0)
    if (hoverOpened.current) return
    const frame = requestAnimationFrame(() => popupRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
    // items 的身份每次渲染都会变，只在打开瞬间定位一次即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  function close(): void {
    setOpen(false)
    requestAnimationFrame(() => triggerRef.current?.focus())
  }

  function step(delta: number): void {
    const next = stepEnabledIndex(
      items.map((item) => item.disabled === true),
      activeIndex,
      delta,
    )
    if (next >= 0) setActiveIndex(next)
  }

  function jump(to: 'first' | 'last'): void {
    const next = edgeEnabledIndex(
      items.map((item) => item.disabled === true),
      to,
    )
    if (next >= 0) setActiveIndex(next)
  }

  function choose(item: MenuItem | undefined): void {
    if (!item || item.disabled) return
    setOpen(false)
    requestAnimationFrame(() => triggerRef.current?.focus())
    item.onSelect()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        step(1)
        return
      case 'ArrowUp':
        event.preventDefault()
        step(-1)
        return
      case 'Home':
        event.preventDefault()
        jump('first')
        return
      case 'End':
        event.preventDefault()
        jump('last')
        return
      case 'Enter':
      case ' ':
        event.preventDefault()
        choose(items[activeIndex])
        return
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      case 'Tab':
        // 菜单不是焦点陷阱：Tab 直接关掉，交给浏览器继续走焦点顺序。
        setOpen(false)
        return
      default:
    }
  }

  const activeId = items[activeIndex] ? `${listId}-item-${activeIndex}` : undefined
  useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeId])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ui-menu-trigger${triggerClassName ? ` ${triggerClassName}` : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={openOnHover ? undefined : triggerTitle ?? label}
        onMouseEnter={enterTrigger}
        onMouseMove={openOnHover && side === 'right' ? rememberPoint : undefined}
        onMouseLeave={leaveMenu}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation()
          if (openOnHover && event.detail > 0 && (event.nativeEvent as PointerEvent).pointerType !== 'touch') return
          cancelTimer()
          hoverOpened.current = false
          if (!open) onOpen?.()
          setOpen((value) => !value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            cancelTimer()
            hoverOpened.current = false
            if (open) popupRef.current?.focus()
            else onOpen?.()
            setOpen(true)
          }
        }}
      >
        {triggerContent ?? <MoreIcon />}
      </button>

      {open ? (
        <Portal>
          <div
            ref={popupRef}
            className="ui-popover ui-menu"
            style={position as CSSProperties}
            role="menu"
            id={listId}
            aria-label={label}
            aria-activedescendant={activeId}
            tabIndex={-1}
            onMouseEnter={cancelTimer}
            onMouseLeave={leaveMenu}
            onKeyDown={handleKeyDown}
            onClick={(event) => event.stopPropagation()}
          >
            {items.map((item, index) => (
              <button
                key={item.id}
                id={`${listId}-item-${index}`}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={[
                  'ui-menu-item',
                  index === activeIndex ? 'is-active' : '',
                  item.danger ? 'is-danger' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-disabled={item.disabled || undefined}
                disabled={item.disabled}
                title={item.disabled ? item.hint : undefined}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(item)}
              >
                {item.icon ? (
                  <span className="ui-menu-item-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                ) : null}
                <span className="ui-menu-item-text">
                  <span className="ui-menu-item-label">{item.label}</span>
                  {item.hint && item.disabled ? (
                    <span className="ui-menu-item-hint">{item.hint}</span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
        </Portal>
      ) : null}
    </>
  )
}
