import { useEffect, useRef, useState } from 'react'
import { mediaUrlForAttachment, type AttachmentInfo } from '@nioma/protocol'
import { formatFileSize } from '../lib/attachments'
import { MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, stepIndex, stepZoom } from '../lib/gallery'

function CloseIcon(): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6 18 18M18 6 6 18" />
    </svg>
  )
}

function ChevronIcon({ direction }: { direction: 'prev' | 'next' }): React.JSX.Element {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={direction === 'prev' ? 'm14.5 5-7 7 7 7' : 'm9.5 5 7 7-7 7'} />
    </svg>
  )
}

function GalleryImage({
  sessionId,
  attachment,
  zoom,
  offset,
}: {
  sessionId: string
  attachment: AttachmentInfo
  zoom: number
  offset: { x: number; y: number }
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)

  if (failed || !sessionId) {
    return <p className="lightbox-missing">无法读取这张图片，文件可能已从会话中删除。</p>
  }
  return (
    <img
      className="lightbox-image"
      src={mediaUrlForAttachment(sessionId, attachment.id)}
      onError={() => setFailed(true)}
      alt={attachment.name}
      draggable={false}
      style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})` }}
    />
  )
}

/**
 * Full-screen review of the images selected for the current turn.
 *
 * Paging (← →) never fights zoom: changing the image resets the view. Zoom is
 * quarter-step via buttons, wheel or +/-; dragging pans only while zoomed in,
 * so an untouched image still behaves like a plain picture.
 */
export function AttachmentLightbox({
  sessionId,
  items,
  index,
  onIndexChange,
  onClose,
}: {
  sessionId: string
  items: AttachmentInfo[]
  index: number
  onIndexChange: (index: number) => void
  onClose: () => void
}): React.JSX.Element | null {
  const canvasRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(
    null,
  )
  const [visible, setVisible] = useState(false)
  // fit caps the image to the viewport; actual shows 1:1 pixels and scrolls.
  const [display, setDisplay] = useState<'fit' | 'actual'>('fit')
  const [zoom, setZoom] = useState(MIN_ZOOM)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  const current = items[stepIndex(index, items.length, 0)]
  const multiple = items.length > 1
  const actual = display === 'actual'
  const panned = zoom > MIN_ZOOM || offset.x !== 0 || offset.y !== 0

  useEffect(() => {
    closeRef.current?.focus()
    // One frame of delay keeps the entrance transition from being skipped.
    const frame = requestAnimationFrame(() => setVisible(true))
    return () => cancelAnimationFrame(frame)
  }, [])

  // Each image starts centered at its natural size; switching to 1:1 also
  // clears any zoom so the two display modes never compound.
  useEffect(() => {
    setZoom(MIN_ZOOM)
    setOffset({ x: 0, y: 0 })
  }, [index, display])

  useEffect(() => {
    if (zoom === MIN_ZOOM && (offset.x !== 0 || offset.y !== 0)) setOffset({ x: 0, y: 0 })
  }, [offset.x, offset.y, zoom])

  // React's wheel handler is passive, so preventDefault needs a native listener.
  useEffect(() => {
    const node = canvasRef.current
    if (!node) return
    const handler = (event: WheelEvent): void => {
      // At 1:1 the canvas scrolls; hijacking the wheel would block that.
      if (display === 'actual') return
      event.preventDefault()
      setZoom((currentZoom) => stepZoom(currentZoom, event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP))
    }
    node.addEventListener('wheel', handler, { passive: false })
    return () => node.removeEventListener('wheel', handler)
  }, [display])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (!actual && (event.key === '+' || event.key === '=')) {
        event.preventDefault()
        setZoom((currentZoom) => stepZoom(currentZoom, ZOOM_STEP))
        return
      }
      if (!actual && (event.key === '-' || event.key === '_')) {
        event.preventDefault()
        setZoom((currentZoom) => stepZoom(currentZoom, -ZOOM_STEP))
        return
      }
      if (!actual && event.key === '0') {
        event.preventDefault()
        setZoom(MIN_ZOOM)
        setOffset({ x: 0, y: 0 })
        return
      }
      if (!multiple) return
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        onIndexChange(stepIndex(index, items.length, -1))
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        onIndexChange(stepIndex(index, items.length, 1))
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actual, index, items.length, multiple, onClose, onIndexChange])

  if (!current) return null

  function resetView(): void {
    setZoom(MIN_ZOOM)
    setOffset({ x: 0, y: 0 })
  }

  return (
    <div
      className={`lightbox${visible ? ' visible' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="附件大图预览"
      onMouseDown={(event) => {
        // Only the backdrop closes: clicks on the figure must not.
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="lightbox-figure">
        <div className="lightbox-head">
          <span className="lightbox-name" title={current.name}>
            {current.name}
          </span>
          <span className="lightbox-meta">
            {formatFileSize(current.size)}
            {multiple ? ` · ${stepIndex(index, items.length, 0) + 1} / ${items.length}` : ''}
          </span>

          <button
            type="button"
            className="lightbox-display"
            aria-label={actual ? '适应窗口显示' : '按原始尺寸显示'}
            title={actual ? '适应窗口' : '原始尺寸 (1:1)'}
            onClick={() => setDisplay((current) => (current === 'fit' ? 'actual' : 'fit'))}
          >
            {actual ? '适应' : '原始'}
          </button>

          <span className="lightbox-zoom" role="group" aria-label="缩放">
            <button
              type="button"
              aria-label="缩小"
              title="缩小 (-)"
              disabled={actual || zoom <= MIN_ZOOM}
              onClick={() => setZoom((currentZoom) => stepZoom(currentZoom, -ZOOM_STEP))}
            >
              −
            </button>
            <span className="lightbox-zoom-value">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              aria-label="放大"
              title="放大 (+)"
              disabled={actual || zoom >= MAX_ZOOM}
              onClick={() => setZoom((currentZoom) => stepZoom(currentZoom, ZOOM_STEP))}
            >
              +
            </button>
            <button
              type="button"
              className="lightbox-zoom-reset"
              aria-label="还原大小"
              title="还原 (0)"
              disabled={actual || !panned}
              onClick={resetView}
            >
              1×
            </button>
          </span>

          <button
            ref={closeRef}
            type="button"
            className="lightbox-close"
            aria-label="关闭预览"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>

        <div
          ref={canvasRef}
          className={`lightbox-canvas${actual ? ' actual' : ''}${
            zoom > MIN_ZOOM ? ' zoomed' : ''
          }${dragging ? ' dragging' : ''}`}
          onDoubleClick={() => {
            if (actual) return
            setZoom((currentZoom) => (currentZoom > MIN_ZOOM ? MIN_ZOOM : 2))
            setOffset({ x: 0, y: 0 })
          }}
          onPointerDown={(event) => {
            if (actual || zoom <= MIN_ZOOM) return
            event.currentTarget.setPointerCapture(event.pointerId)
            dragRef.current = {
              startX: event.clientX,
              startY: event.clientY,
              originX: offset.x,
              originY: offset.y,
            }
            setDragging(true)
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current
            if (!drag) return
            setOffset({
              x: drag.originX + (event.clientX - drag.startX),
              y: drag.originY + (event.clientY - drag.startY),
            })
          }}
          onPointerUp={(event) => {
            if (dragRef.current) {
              event.currentTarget.releasePointerCapture(event.pointerId)
              dragRef.current = null
              setDragging(false)
            }
          }}
          onPointerCancel={() => {
            dragRef.current = null
            setDragging(false)
          }}
        >
          <GalleryImage
            key={current.id}
            sessionId={sessionId}
            attachment={current}
            zoom={zoom}
            offset={offset}
          />
        </div>

        {multiple ? (
          <>
            <button
              type="button"
              className="lightbox-nav prev"
              aria-label="上一张"
              onClick={() => onIndexChange(stepIndex(index, items.length, -1))}
            >
              <ChevronIcon direction="prev" />
            </button>
            <button
              type="button"
              className="lightbox-nav next"
              aria-label="下一张"
              onClick={() => onIndexChange(stepIndex(index, items.length, 1))}
            >
              <ChevronIcon direction="next" />
            </button>
          </>
        ) : null}

        <p className="lightbox-hint">
          {multiple ? '← → 翻页 · ' : ''}
          {actual
            ? '原始尺寸 · 滚动查看 · Esc 关闭'
            : '滚轮或 +/− 缩放 · 放大后拖动平移 · 双击切换 · Esc 关闭'}
        </p>
      </div>
    </div>
  )
}
