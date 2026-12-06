import { useEffect, useRef, useState } from 'react'
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react'
import { GripIcon } from './icons'

/** 行状态。手柄由列表自己渲染，调用方只管行内容。 */
export interface SortableItemState {
  /** 这一行正在被拖。 */
  dragging: boolean
  /** 组内位置（0 起）与总数，用于行内展示或播报。 */
  position: number
  total: number
}

export interface SortableListProps<T> {
  items: readonly T[]
  getId: (item: T) => string
  /** 行的人类可读名称，进入手柄的 aria-label 与播报。 */
  getItemLabel: (item: T) => string
  /** 行的类名（选中态、状态色条等由调用方决定）。 */
  getItemClassName?: (item: T) => string
  /** 手柄按钮额外类名（图标尺寸、刚露出的时机由使用处决定）。 */
  handleClassName?: string
  onReorder: (ids: string[]) => void
  renderItem: (item: T, state: SortableItemState) => ReactNode
  /** 列表的无障碍名称，如「星标会话」。 */
  label: string
  className?: string
  disabled?: boolean
}

interface RowMetrics {
  top: number
  height: number
}

/** 手柄属性：列表内部用的中间结构，不对外暴露。 */
interface SortableHandleProps {
  className: string
  title: string
  'aria-label': string
  'aria-roledescription': string
  'aria-keyshortcuts': string
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
}

interface DragState {
  id: string
  startIndex: number
  startY: number
  deltaY: number
  /** 落点插入位置，0..items.length（相对拖动前的布局）。 */
  overIndex: number
  /** 拖动开始时量的行位置：拖动过程中行在移动，实时量会自相矛盾。 */
  metrics: RowMetrics[]
  listTop: number
  listScroll: number
  /** 是否已经越过阈值并播报过「已抓起」：单纯点一下手柄不该说话。 */
  announced: boolean
}

const HANDLE_CLASS = 'ui-sortable-handle'

/**
 * 把 `from` 位置的元素移到 `to` 位置，返回新数组（不改入参）。
 * 越界或原地移动时原样返回一份拷贝：调用方可以无脑写回结果。
 */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(from, 1)
  if (moved === undefined) return [...items]
  next.splice(to, 0, moved)
  return next
}
const DRAG_THRESHOLD = 4

/**
 * 可拖动排序的列表。
 *
 * 只允许组内重排：拖动只改顺序，不跨组搬行（跨组等于一次隐含的状态变更，
 * 由调用方自己决定要不要做）。拖动是增强，键盘是主路径：手柄上按
 * ⌥↑ / ⌥↓ 上下一格，⌥Home / ⌥End 到组首尾，并有 aria-live 播报。
 *
 * 坐标一律用 `getBoundingClientRect()`：列表在 `overflow: auto` 容器里滚动，
 * `offsetTop` 相对定位祖先，滚动后和视口坐标就对不上了。
 */
export function SortableList<T>({
  items,
  getId,
  getItemLabel,
  getItemClassName,
  handleClassName,
  onReorder,
  renderItem,
  label,
  className,
  disabled = false,
}: SortableListProps<T>): React.JSX.Element {
  const listRef = useRef<HTMLUListElement>(null)
  const rowRefs = useRef(new Map<string, HTMLLIElement>())
  const itemsRef = useRef(items)
  itemsRef.current = items
  const getIdRef = useRef(getId)
  getIdRef.current = getId
  const labelRef = useRef(getItemLabel)
  labelRef.current = getItemLabel
  const reorderRef = useRef(onReorder)
  reorderRef.current = onReorder

  const dragRef = useRef<DragState | null>(null)
  const [drag, setDrag] = useState<DragState | null>(null)
  const [announcement, setAnnouncement] = useState('')

  function commit(next: DragState | null): void {
    dragRef.current = next
    setDrag(next)
  }

  function currentIds(): string[] {
    return itemsRef.current.map((item) => getIdRef.current(item))
  }

  /** 指针落在哪两行之间：与拖动前量的行中线比较，返回 0..length。 */
  function insertionIndex(state: DragState, clientY: number): number {
    let index = state.metrics.length
    for (let i = 0; i < state.metrics.length; i += 1) {
      const row = state.metrics[i]
      if (!row) continue
      if (clientY < row.top + row.height / 2) {
        index = i
        break
      }
    }
    return Math.max(0, Math.min(index, state.metrics.length))
  }

  function startDrag(id: string, event: ReactPointerEvent<HTMLElement>): void {
    if (disabled || event.button !== 0) return
    const list = listRef.current
    if (!list) return
    const startIndex = currentIds().indexOf(id)
    if (startIndex === -1 || itemsRef.current.length < 2) return
    // 阻止文字选中与原生拖拽：指针按下后由 window 上的监听接管。
    event.preventDefault()

    const listRect = list.getBoundingClientRect()
    const metrics = currentIds().map((itemId) => {
      const rect = rowRefs.current.get(itemId)?.getBoundingClientRect()
      return { top: rect?.top ?? 0, height: rect?.height ?? 0 }
    })

    commit({
      id,
      startIndex,
      startY: event.clientY,
      deltaY: 0,
      overIndex: startIndex,
      metrics,
      listTop: listRect.top,
      listScroll: list.scrollTop,
      announced: false,
    })
  }

  const dragging = drag !== null

  useEffect(() => {
    if (!dragging) return

    function onMove(event: PointerEvent): void {
      const current = dragRef.current
      if (!current) return
      const deltaY = event.clientY - current.startY
      // 没超过阈值就当点击：手柄上的一次轻触不该把列表挪一格。
      if (Math.abs(deltaY) < DRAG_THRESHOLD) {
        commit({ ...current, deltaY, overIndex: current.startIndex })
        return
      }
      if (!current.announced) {
        const grabbed = itemsRef.current[current.startIndex]
        setAnnouncement(
          `已抓起「${grabbed ? labelRef.current(grabbed) : ''}」，移动到目标位置后松开；按 Esc 取消`,
        )
      }
      commit({
        ...current,
        deltaY,
        overIndex: insertionIndex(current, event.clientY),
        announced: true,
      })
    }

    function finish(apply: boolean): void {
      const current = dragRef.current
      if (!current) return
      const ids = currentIds()
      commit(null)
      if (!apply) {
        if (current.announced) setAnnouncement('已取消移动')
        return
      }
      const { startIndex, overIndex } = current
      // overIndex 是「插到第几行之前」，往后拖时要扣掉自己占的那一格。
      const target = overIndex > startIndex ? overIndex - 1 : overIndex
      if (target === startIndex) return
      const nextIds = moveItem(ids, startIndex, target)
      if (nextIds.join('\u0000') === ids.join('\u0000')) return
      const moved = itemsRef.current[startIndex]
      setAnnouncement(
        moved === undefined
          ? ''
          : `「${labelRef.current(moved)}」已移动到第 ${target + 1} 位，共 ${ids.length} 条`,
      )
      reorderRef.current(nextIds)
    }

    function onPointerUp(): void {
      finish(true)
    }

    function onPointerCancel(): void {
      finish(false)
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return
      event.preventDefault()
      finish(false)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onKeyDown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging])

  /** 键盘路径：没有拖动，直接按目标位置重排，焦点跟着行回去。 */
  function moveByKeyboard(id: string, event: ReactKeyboardEvent<HTMLElement>): void {
    if (disabled || !event.altKey) return
    const ids = currentIds()
    const index = ids.indexOf(id)
    if (index === -1) return
    const last = ids.length - 1
    let target = index
    if (event.key === 'ArrowUp') target = Math.max(0, index - 1)
    else if (event.key === 'ArrowDown') target = Math.min(last, index + 1)
    else if (event.key === 'Home') target = 0
    else if (event.key === 'End') target = last
    else return

    event.preventDefault()
    const moved = itemsRef.current[index]
    if (moved === undefined) return
    if (target === index) {
      setAnnouncement(`「${labelRef.current(moved)}」已经在第 ${index + 1} 位，共 ${ids.length} 条`)
      return
    }

    const nextIds = moveItem(ids, index, target)
    setAnnouncement(
      `「${labelRef.current(moved)}」已移动到第 ${target + 1} 位，共 ${ids.length} 条`,
    )
    reorderRef.current(nextIds)
    // 行是重新渲染出来的：等一帧再按 id 找回手柄，焦点不会掉到 body 上。
    window.requestAnimationFrame(() => {
      rowRefs.current.get(id)?.querySelector<HTMLElement>(`.${HANDLE_CLASS}`)?.focus()
    })
  }

  function handleFor(item: T, index: number): SortableHandleProps {
    const id = getId(item)
    const name = getItemLabel(item)
    return {
      className: HANDLE_CLASS,
      title: '拖动调整顺序，或按 ⌥↑ / ⌥↓ 移动',
      'aria-label': `调整「${name}」的顺序，当前第 ${index + 1} 位`,
      'aria-roledescription': '可拖动排序',
      'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End',
      onPointerDown: (event) => startDrag(id, event),
      onKeyDown: (event) => moveByKeyboard(id, event),
    }
  }

  /** 插入线落在两行之间；拖到末尾就画在最后一行下面。 */
  function lineOffset(state: DragState): number {
    const index = Math.min(state.overIndex, state.metrics.length)
    const row = state.metrics[index] ?? state.metrics[state.metrics.length - 1]
    const base = row
      ? index < state.metrics.length
        ? row.top
        : row.top + row.height
      : 0
    return base - state.listTop + state.listScroll
  }

  const classes = ['ui-sortable', dragging ? 'is-sorting' : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <>
      <ul ref={listRef} className={classes} aria-label={label}>
        {items.map((item, index) => {
          const id = getId(item)
          const isDragging = drag?.id === id
          const rowClasses = [
            'ui-sortable-item',
            getItemClassName?.(item) ?? '',
            isDragging ? 'is-dragging' : '',
          ]
            .filter(Boolean)
            .join(' ')
          const offset = isDragging && drag ? `translateY(${drag.deltaY}px)` : undefined
          const handle = handleFor(item, index)
          return (
            <li
              key={id}
              ref={(node) => {
                if (node) rowRefs.current.set(id, node)
                else rowRefs.current.delete(id)
              }}
              className={rowClasses}
              data-sortable-id={id}
              style={offset ? { transform: offset } : undefined}
            >
              <button
                type="button"
                className={`${handle.className} ${handleClassName ?? ''}`.trim()}
                title={handle.title}
                aria-label={handle['aria-label']}
                aria-roledescription={handle['aria-roledescription']}
                aria-keyshortcuts={handle['aria-keyshortcuts']}
                onPointerDown={handle.onPointerDown}
                onKeyDown={handle.onKeyDown}
              >
                <GripIcon />
              </button>
              {renderItem(item, {
                dragging: isDragging,
                position: index,
                total: items.length,
              })}
            </li>
          )
        })}
        {drag && Math.abs(drag.deltaY) >= DRAG_THRESHOLD ? (
          <li
            className="ui-sortable-line"
            style={{ top: lineOffset(drag) }}
            role="presentation"
            aria-hidden="true"
          />
        ) : null}
      </ul>
      <p className="ui-sortable-live" role="status" aria-live="polite">
        {announcement}
      </p>
    </>
  )
}
