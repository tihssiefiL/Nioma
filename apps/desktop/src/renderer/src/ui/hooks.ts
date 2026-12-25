import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'

/* ------------------------------------------------------------------ */
/* Controlled state                                                    */
/* ------------------------------------------------------------------ */

/**
 * Lets a component behave controlled (`value` provided) or uncontrolled
 * (`defaultValue` only) with one implementation. `undefined` means "not
 * controlled", which is why callers should avoid passing `value={undefined}`
 * to mean "empty".
 */
export function useControllableState<T>(options: {
  value?: T
  defaultValue: T
  onChange?: (next: T) => void
}): [T, (next: T) => void] {
  const { value, defaultValue, onChange } = options
  const [inner, setInner] = useState<T>(defaultValue)
  const controlled = value !== undefined
  const current = controlled ? (value as T) : inner
  const currentRef = useRef(current)
  currentRef.current = current
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const set = useCallback(
    (next: T) => {
      if (!controlled) setInner(next)
      // Skip a redundant emit so a controlled parent that ignores the change
      // does not desync from what the user just clicked.
      if (Object.is(currentRef.current, next)) return
      onChangeRef.current?.(next)
    },
    [controlled],
  )

  return [current, set]
}

/* ------------------------------------------------------------------ */
/* Layer stack: topmost dialog/popover owns Escape                      */
/* ------------------------------------------------------------------ */

interface Layer {
  id: number
  dismiss: () => void
}

const layers: Layer[] = []
let layerSequence = 0
let escapeBound = false
/** Body scroll lock is reference counted: nested modal + drawer both hold one. */
let scrollLocks = 0
let previousOverflow = ''

function onDocumentKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing) return
  const top = layers[layers.length - 1]
  if (!top) return
  // Only the top layer reacts: a select inside a modal closes itself first.
  event.preventDefault()
  event.stopPropagation()
  top.dismiss()
}

function bindEscape(): void {
  if (escapeBound) return
  escapeBound = true
  document.addEventListener('keydown', onDocumentKeyDown, true)
}

/**
 * Registers an Escape handler that only fires while this layer is on top.
 * Nesting is handled by registration order: later mounts sit above earlier
 * ones, so a picker opened inside a dialog wins over the dialog.
 */
export function useDismissLayer(active: boolean, onDismiss: () => void): void {
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useEffect(() => {
    if (!active) return
    const layer: Layer = {
      id: ++layerSequence,
      dismiss: () => dismissRef.current(),
    }
    layers.push(layer)
    bindEscape()
    return () => {
      const index = layers.indexOf(layer)
      if (index >= 0) layers.splice(index, 1)
    }
  }, [active])
}

/** Freezes background scrolling while a modal or drawer is mounted. */
export function useScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return
    if (scrollLocks === 0) {
      previousOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    scrollLocks += 1
    return () => {
      scrollLocks -= 1
      if (scrollLocks === 0) document.body.style.overflow = previousOverflow
    }
  }, [active])
}

/* ------------------------------------------------------------------ */
/* Outside click                                                       */
/* ------------------------------------------------------------------ */

/**
 * Fires when a pointer goes down outside every provided element. Looking at
 * both trigger and popup keeps the trigger from counting as "outside" when
 * the popup is portalled to `<body>`.
 */
/**
 * 当前开着的下拉 / 菜单的「关掉自己」回调。
 *
 * 模态浮层打开时统一触发：菜单的 z-index 比模态高，不关掉的话它会悬在模态上面
 * 被误点，用户以为在点菜单、实际点到遮罩，或者相反。
 */
const popoverDismissers = new Set<() => void>()

function dismissOpenPopovers(): void {
  for (const dismiss of [...popoverDismissers]) {
    try {
      dismiss()
    } catch {
      // 单个浮层关不掉不影响其它浮层。
    }
  }
}

export function useOutsideClick(
  refs: Array<RefObject<HTMLElement | null>>,
  active: boolean,
  onOutside: () => void,
): void {
  const handlerRef = useRef(onOutside)
  handlerRef.current = onOutside

  useEffect(() => {
    if (!active) return

    function onPointerDown(event: PointerEvent): void {
      const target = event.target as Node | null
      if (!target) return
      const inside = refs.some((ref) => ref.current?.contains(target))
      if (!inside) handlerRef.current()
    }

    const dismiss = (): void => handlerRef.current()
    popoverDismissers.add(dismiss)

    // Capture so a stopPropagation inside the page cannot hide the click.
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      popoverDismissers.delete(dismiss)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
    // refs are stable ref objects; the array literal is recreated per render,
    // so depend on identity of each entry instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ...refs])
}

/* ------------------------------------------------------------------ */
/* Anchored popover position                                           */
/* ------------------------------------------------------------------ */

export type PopoverPlacement = 'bottom-start' | 'bottom-center' | 'bottom-end' | 'right-start'

export interface AnchoredPositionOptions {
  open: boolean
  triggerRef: RefObject<HTMLElement | null>
  popupRef: RefObject<HTMLElement | null>
  placement?: PopoverPlacement
  /** Gap between trigger and popup, in px. */
  gap?: number
  /** Popup width follows the trigger width. */
  matchWidth?: boolean
  minWidth?: number
  maxWidth?: number
  /** Upper bound for the popup's scrollable area. */
  maxHeight?: number
  /** Viewport padding kept free on every side. */
  viewportPadding?: number
}

const HIDDEN: CSSProperties = {
  position: 'fixed',
  top: 0,
  left: 0,
  visibility: 'hidden',
}

/**
 * Fixed-position placement for a portalled popup. Flips above the trigger
 * when the space below cannot fit the measured content, and clamps
 * horizontally so a right-aligned trigger near the window edge never pushes
 * the popup off-screen.
 */
export function useAnchoredPosition(options: AnchoredPositionOptions): CSSProperties {
  const {
    open,
    triggerRef,
    popupRef,
    placement = 'bottom-start',
    gap = 6,
    matchWidth = false,
    minWidth = 0,
    maxWidth,
    maxHeight = 320,
    viewportPadding = 8,
  } = options
  const [style, setStyle] = useState<CSSProperties>(HIDDEN)

  useLayoutEffect(() => {
    if (!open) {
      setStyle(HIDDEN)
      return
    }

    function update(): void {
      const trigger = triggerRef.current
      const popup = popupRef.current
      if (!trigger) return

      const rect = trigger.getBoundingClientRect()
      const measured = popup?.offsetHeight ?? 0
      const spaceBelow = window.innerHeight - rect.bottom - gap - viewportPadding
      const spaceAbove = rect.top - gap - viewportPadding
      const openBelow = measured === 0 ? spaceBelow >= maxHeight : spaceBelow >= measured || spaceBelow >= spaceAbove
      const sideways = placement === 'right-start'
      const available = sideways
        ? Math.max(0, window.innerHeight - 2 * viewportPadding)
        : Math.max(96, openBelow ? spaceBelow : spaceAbove)
      const limit = Math.min(maxHeight, available)
      const width = matchWidth
        ? rect.width
        : Math.max(minWidth, popup?.offsetWidth || rect.width)
      let left =
        placement === 'bottom-end'
          ? rect.right - width
          : placement === 'bottom-center'
            ? rect.left + rect.width / 2 - width / 2
            : rect.left
      const maxLeft = window.innerWidth - width - viewportPadding
      let top = openBelow ? rect.bottom + gap : undefined
      if (sideways) {
        left = rect.right + gap
        if (left > maxLeft && rect.left - gap - width >= viewportPadding) {
          left = rect.left - gap - width
        }
        const maxTop = window.innerHeight - viewportPadding - Math.min(measured, limit)
        top = Math.max(viewportPadding, Math.min(rect.top, maxTop))
      }
      left = Math.min(Math.max(viewportPadding, left), Math.max(viewportPadding, maxLeft))

      setStyle({
        position: 'fixed',
        // 向上展开时固定底边，异步加载更多条目只会向上增长，不会盖住触发器。
        top,
        bottom: sideways || openBelow ? undefined : window.innerHeight - rect.top + gap,
        left,
        // 至少与触发器同宽；选项更宽时弹层被内容撑开（受 maxWidth 限制），
        // 否则长选项会被截断成省略号。
        minWidth: matchWidth ? Math.max(rect.width, popup ? popup.scrollWidth : 0) : width,
        maxWidth,
        maxHeight: limit,
        visibility: 'visible',
      })
    }

    update()
    // Content (tags, async options) can change height after paint; measure again.
    const frame = window.requestAnimationFrame(update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    if (observer) {
      if (triggerRef.current) observer.observe(triggerRef.current)
      if (popupRef.current) observer.observe(popupRef.current)
    }
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      observer?.disconnect()
    }
  }, [open, triggerRef, popupRef, placement, gap, matchWidth, minWidth, maxWidth, maxHeight, viewportPadding])

  return style
}

/* ------------------------------------------------------------------ */
/* Presence (mount while closing so exit animations can play)           */
/* ------------------------------------------------------------------ */

export interface PresenceState {
  /** Render the layer at all. */
  mounted: boolean
  /** True while the exit animation runs; add `is-closing` to the layer. */
  closing: boolean
}

export function usePresence(open: boolean, exitMs: number): PresenceState {
  const [mounted, setMounted] = useState(open)
  const [closing, setClosing] = useState(false)

  useEffect(() => {
    if (open) {
      setMounted(true)
      setClosing(false)
      return
    }
    if (!mounted) return
    setClosing(true)
    const timer = window.setTimeout(() => {
      setMounted(false)
      setClosing(false)
    }, exitMs)
    return () => window.clearTimeout(timer)
  }, [open, exitMs, mounted])

  return { mounted, closing }
}

/* ------------------------------------------------------------------ */
/* Focus trap                                                          */
/* ------------------------------------------------------------------ */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Keeps Tab inside a dialog and restores focus to the opener on close.
 * Focuses the first marked element (`[data-autofocus]`) or the container.
 */
export function useFocusTrap(active: boolean, containerRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!active) return
    const container = containerRef.current
    if (!container) return

    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const autoFocus = container.querySelector<HTMLElement>('[data-autofocus]')
    const firstFocusable = container.querySelector<HTMLElement>(FOCUSABLE)
    ;(autoFocus ?? firstFocusable ?? container).focus()

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Tab') return
      const node = containerRef.current
      if (!node) return
      const focusable = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      )
      if (focusable.length === 0) {
        event.preventDefault()
        node.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) return
      const activeElement = document.activeElement

      if (event.shiftKey && (activeElement === first || activeElement === node)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    container.addEventListener('keydown', onKeyDown)
    return () => {
      container.removeEventListener('keydown', onKeyDown)
      opener?.focus?.()
    }
  }, [active, containerRef])
}

/* ------------------------------------------------------------------ */
/* Blocking overlays                                                   */
/* ------------------------------------------------------------------ */

/**
 * 全局计数：当前有多少「会盖住整块界面」的浮层（模态框 / 抽屉 / 审批弹窗）。
 *
 * 存在的唯一理由是右侧页面用的是原生 `WebContentsView` —— 它永远绘制在 DOM
 * 之上，CSS 的 z-index 管不了它。不隐藏就会出现「模态框被页面压住半边」。
 *
 * 刻意不统计 tooltip / 下拉菜单：它们由同一个 Portal 渲染，但把页面藏起来
 * 再显示会闪，而且它们很少压在页面区域上。取舍见设计文档第 23 节。
 */
let blockingOverlayCount = 0
const blockingOverlayListeners = new Set<(count: number) => void>()

export function getBlockingOverlayCount(): number {
  return blockingOverlayCount
}

export function subscribeBlockingOverlays(listener: (count: number) => void): () => void {
  blockingOverlayListeners.add(listener)
  return () => {
    blockingOverlayListeners.delete(listener)
  }
}

function setBlockingOverlayCount(next: number): void {
  blockingOverlayCount = Math.max(0, next)
  // 诊断用：E2E 需要在渲染层读到这个值。Node 环境（单测/主进程）没有 window。
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __niomaOverlayCount?: number }).__niomaOverlayCount = blockingOverlayCount
  }
  for (const listener of blockingOverlayListeners) listener(blockingOverlayCount)
}

/**
 * 浮层打开期间占用一个计数；关闭或卸载时归还。
 *
 * `dismissPopovers: false` 用于「只是需要临时藏起原生页面视图」的交互（例如
 * 悬停/拖动分隔条）：页面视图一样会盖住分隔条的描线与提示，但没必要顺手把
 * 用户已经打开的下拉 / 菜单关掉。
 */
export function useBlockingOverlay(active: boolean, options: { dismissPopovers?: boolean } = {}): void {
  const dismissPopovers = options.dismissPopovers !== false
  useEffect(() => {
    if (!active) return
    const wasEmpty = blockingOverlayCount === 0
    setBlockingOverlayCount(blockingOverlayCount + 1)
    // 新的模态浮层打开：先把仍开着的下拉 / 菜单关掉。否则它们（z-index 更高）会
    // 悬在模态上面，用户点菜单时实际点到遮罩，或反过来——这正是「弹框一来、
    // 点菜单就把正在等的授权/审批误判掉」的场景。
    if (wasEmpty && dismissPopovers) dismissOpenPopovers()
    return () => setBlockingOverlayCount(blockingOverlayCount - 1)
  }, [active, dismissPopovers])
}

/** 仅测试用：把计数归零，避免用例之间互相污染。 */
export function resetBlockingOverlaysForTest(): void {
  setBlockingOverlayCount(0)
}
