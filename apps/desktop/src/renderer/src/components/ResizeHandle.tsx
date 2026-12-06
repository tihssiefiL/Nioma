import { useState } from 'react'

/**
 * 容器边缘的宽度拖拽手柄，左右两侧共用。
 *
 * `edge` 表示手柄贴在容器的哪条边，因此决定了拖动方向：
 * - `right`：容器在左（左侧会话列表），向右拖变宽。
 * - `left`：容器在右（右侧文件栏），向左拖变宽。
 *
 * 拖动期间会给 `body` 加 `is-resizing` 类：禁掉文字选中，并让调用方的
 * 布局过渡临时失效，否则每帧位移都会被动画拖慢。上下限与窗口夹取由调用方
 * 通过 `clamp` 传入，组件本身不假设任何像素范围。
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
  edge: 'left' | 'right'
  width: number
  min: number
  max: number
  defaultWidth: number
  label: string
  clamp: (width: number) => number
  onChange: (width: number) => void
}): React.JSX.Element {
  const [dragging, setDragging] = useState(false)

  /** 指针位移换算成宽度：手柄在右边界时同向，在左边界时反向。 */
  function widthAt(startWidth: number, deltaX: number): number {
    return clamp(edge === 'right' ? startWidth + deltaX : startWidth - deltaX)
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return
    // 不能在 pointerdown 上 preventDefault：Chromium 会连带吞掉 dblclick，
    // 双击复位就失效了。这里改为同步加 body 类来禁止选中文字。
    document.body.classList.add('is-resizing')
    setDragging(true)
    const startX = event.clientX
    const startWidth = width

    const move = (moveEvent: PointerEvent): void => {
      onChange(widthAt(startWidth, moveEvent.clientX - startX))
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
    // 方向键的方向跟着视觉走：右边界 → 向右变宽；左边界 → 向左变宽。
    const grow = edge === 'right' ? step : -step
    if (event.key === 'ArrowRight') onChange(clamp(width + grow))
    else if (event.key === 'ArrowLeft') onChange(clamp(width - grow))
    else if (event.key === 'Home') onChange(clamp(min))
    else if (event.key === 'End') onChange(clamp(max))
    else return
    event.preventDefault()
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-edge={edge}
      className={`resize-handle${dragging ? ' dragging' : ''}`}
      title={`${label}，双击恢复默认`}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDragStart={(event) => event.preventDefault()}
      onDoubleClick={() => onChange(clamp(defaultWidth))}
    />
  )
}
