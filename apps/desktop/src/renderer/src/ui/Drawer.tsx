import { useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { Portal } from './Portal'
import { useBlockingOverlay, useDismissLayer, useFocusTrap, usePresence, useScrollLock } from './hooks'
import { CloseIcon } from './icons'

export interface DrawerProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  children?: ReactNode
  footer?: ReactNode
  placement?: 'right' | 'left'
  /** Panel width; number is px, string is any CSS length. */
  size?: number | string
  closeOnBackdrop?: boolean
  closeOnEscape?: boolean
  showClose?: boolean
  className?: string
  'aria-label'?: string
}

const EXIT_MS = 220

/**
 * Edge-anchored panel for secondary work that should keep the main view
 * visible (settings, detail inspectors). Same dismissal and focus rules as
 * Modal, but it slides instead of fading.
 */
export function Drawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  placement = 'right',
  size = 420,
  closeOnBackdrop = true,
  closeOnEscape = true,
  showClose = true,
  className,
  'aria-label': ariaLabel,
}: DrawerProps): React.JSX.Element | null {
  const { mounted, closing } = usePresence(open, EXIT_MS)
  // 模态层会盖住整块界面：让原生页面视图先让位，否则它压在对话框上面。
  useBlockingOverlay(open)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const labelledBy = title !== undefined ? titleId : undefined

  useScrollLock(mounted)
  useFocusTrap(open, panelRef)
  useDismissLayer(open && closeOnEscape, onClose)

  if (!mounted) return null

  const width = typeof size === 'number' ? `${size}px` : size

  return (
    <Portal>
      <div
        className={`ui-drawer-backdrop${closing ? ' is-closing' : ''}`}
        onMouseDown={(event) => {
          if (closeOnBackdrop && event.target === event.currentTarget) onClose()
        }}
      >
        <div
          ref={panelRef}
          className={[
            'ui-drawer',
            `placement-${placement}`,
            closing ? 'is-closing' : '',
            className ?? '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ width }}
          role="dialog"
          aria-modal="true"
          aria-label={labelledBy ? undefined : ariaLabel}
          aria-labelledby={labelledBy}
          tabIndex={-1}
        >
          <header className="ui-drawer-head">
            <div className="ui-drawer-heading">
              {title !== undefined ? (
                <h2 id={labelledBy} className="ui-drawer-title">
                  {title}
                </h2>
              ) : null}
              {description !== undefined ? <p className="ui-drawer-desc">{description}</p> : null}
            </div>
            {showClose ? (
              <button type="button" className="ui-icon-button" aria-label="关闭" title="关闭" onClick={onClose}>
                <CloseIcon />
              </button>
            ) : null}
          </header>

          <div className="ui-drawer-body">{children}</div>

          {footer !== undefined ? <footer className="ui-drawer-foot">{footer}</footer> : null}
        </div>
      </div>
    </Portal>
  )
}
