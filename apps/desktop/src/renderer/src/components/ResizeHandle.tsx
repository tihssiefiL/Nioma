import { useState } from 'react'
import { useBlockingOverlay } from '../ui/hooks'

/**
 * 容器边缘的尺寸拖拽手柄：左右两侧与底部面板的上边缘共用。
 *
 * `edge` 表示手柄贴在容器的哪条边，因此决定了拖动方向与方向键语义：
 * - `right`：容器在左（左侧会话列表），向右拖变宽。
 * - `left`：容器在右（右侧文件栏），向左拖变宽。
 * - `top`：容器在下（底部终端面板），向上拖变高。
 *
 * 拖动期间会给 `body` 加 `is-resizing` 类：禁掉文字选中，并让调用方的
 * 布局过渡临时失效，否则每帧位移都会被动画拖慢。上下限与窗口夹取由调用方
 * 通过 `clamp` 传入，组件本身不假设任何像素范围。
 *
 * 键盘：方向键步进（Shift 加大步长），Home/End 到上下限，双击恢复默认值。
 */
export function ResizeHandle({
  edge,
  width,
  min,
  max,
  defaultWidth,
  label,
  clamp,
  onChange,
}: {
  edge: 'left' | 'right' | 'top'
  /** 受控轴的尺寸：左右边为宽度，上边为高度。 */
  width: number
  min: number
  max: number
  defaultWidth: number
  label: string
  clamp: (width: number) => number
  onChange: (width: number) => void
}): React.JSX.Element {
  const [dragging, setDragging] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const vertical = edge === 'top'
  // 右侧「页面」是原生 WebContentsView，永远压在 DOM 之上：不藏起来的话，
  // 分隔条的悬停/拖动描线与原生 title 提示会被它盖掉半截。悬停、聚焦、拖动
  // 期间临时隐藏页面视图；这里只为显示描线，不关闭已打开的下拉与菜单。
  useBlockingOverlay(hovered || focused || dragging, { dismissPopovers: false })

  /** 指针位移换算成尺寸：手柄在右边界时同向，在左边界时反向，在上边界时向上变大。 */
  function sizeAt(startSize: number, deltaPrimary: number): number {
    if (edge === 'right') return clamp(startSize + deltaPrimary)
    return clamp(startSize - deltaPrimary)
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return
    // 不能在 pointerdown 上 preventDefault：Chromium 会连带吞掉 dblclick，
    // 双击复位就失效了。这里改为同步加 body 类来禁止选中文字。
    document.body.classList.add('is-resizing')
    setDragging(true)
    const startX = event.clientX
    const startY = event.clientY
    const startSize = width

    const move = (moveEvent: PointerEvent): void => {
      const delta = vertical ? moveEvent.clientY - startY : moveEvent.clientX - startX
      onChange(sizeAt(startSize, delta))
    }
    const finish = (): void => {
      setDragging(false)
      document.body.classList.remove('is-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    const step = event.shiftKey ? 48 : 16
    // 方向键的方向跟着视觉走：上边界 → 向上变大；右边界 → 向右变宽；左边界 → 向左变宽。
    const increaseKey = vertical ? 'ArrowUp' : 'ArrowRight'
    const decreaseKey = vertical ? 'ArrowDown' : 'ArrowLeft'
    if (event.key === increaseKey) onChange(clamp(width + step))
    else if (event.key === decreaseKey) onChange(clamp(width - step))
    else if (event.key === 'Home') onChange(clamp(min))
    else if (event.key === 'End') onChange(clamp(max))
    else return
    event.preventDefault()
  }

  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      tabIndex={0}
      data-edge={edge}
      className={`resize-handle${vertical ? ' resize-handle-horizontal' : ''}${dragging ? ' dragging' : ''}`}
      title={`${label}，双击恢复默认`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDragStart={(event) => event.preventDefault()}
      onDoubleClick={() => onChange(clamp(defaultWidth))}
    />
  )
}
