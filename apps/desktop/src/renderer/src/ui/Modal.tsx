import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { atom, getDefaultStore, useAtom } from 'jotai'
import { Portal } from './Portal'
import { useBlockingOverlay, useDismissLayer, useFocusTrap, usePresence, useScrollLock } from './hooks'
import { CloseIcon } from './icons'

export interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  children?: ReactNode
  /** Pass `null` to hide the footer entirely. */
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg'
  tone?: 'default' | 'danger' | 'warn'
  closeOnBackdrop?: boolean
  closeOnEscape?: boolean
  showClose?: boolean
  className?: string
  'aria-label'?: string
}

const EXIT_MS = 180

/** Centered dialog with presence animation, Escape/backdrop dismissal and a focus trap. */
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  tone = 'default',
  closeOnBackdrop = true,
  closeOnEscape = true,
  showClose = true,
  className,
  'aria-label': ariaLabel,
}: ModalProps): React.JSX.Element | null {
  const { mounted, closing } = usePresence(open, EXIT_MS)
  // 模态层会盖住整块界面：让原生页面视图先让位，否则它压在对话框上面。
  useBlockingOverlay(open)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  useScrollLock(mounted)
  useFocusTrap(open, surfaceRef)
  useDismissLayer(open && closeOnEscape, onClose)

  if (!mounted) return null

  const labelledBy = title !== undefined ? titleId : undefined

  return (
    <Portal>
      <div
        className={`ui-modal-backdrop${closing ? ' is-closing' : ''}`}
        onMouseDown={(event) => {
          if (closeOnBackdrop && event.target === event.currentTarget) onClose()
        }}
      >
        <div
          ref={surfaceRef}
          className={[
            'ui-modal',
            `ui-modal-${size}`,
            tone !== 'default' ? `tone-${tone}` : '',
            closing ? 'is-closing' : '',
            className ?? '',
          ]
            .filter(Boolean)
            .join(' ')}
          role="dialog"
          aria-modal="true"
          aria-label={labelledBy ? undefined : ariaLabel}
          aria-labelledby={labelledBy}
          tabIndex={-1}
        >
          {title !== undefined || showClose ? (
            <header className="ui-modal-head">
              <div className="ui-modal-heading">
                {title !== undefined ? (
                  <h2 id={labelledBy} className="ui-modal-title">
                    {title}
                  </h2>
                ) : null}
                {description !== undefined ? <p className="ui-modal-desc">{description}</p> : null}
              </div>
              {showClose ? (
                <button type="button" className="ui-icon-button" aria-label="关闭" title="关闭" onClick={onClose}>
                  <CloseIcon />
                </button>
              ) : null}
            </header>
          ) : null}

          <div className="ui-modal-body">{children}</div>

          {footer !== undefined && footer !== null ? (
            <footer className="ui-modal-foot">{footer}</footer>
          ) : null}
        </div>
      </div>
    </Portal>
  )
}

/* ------------------------------------------------------------------ */
/* Imperative confirm / alert                                          */
/* ------------------------------------------------------------------ */

export interface ConfirmOptions {
  title: ReactNode
  content?: ReactNode
  okText?: string
  cancelText?: string
  /** Renders the confirm button in the danger color. */
  tone?: 'default' | 'danger' | 'warn'
  /** Alert mode: only the confirm button. */
  alert?: boolean
  size?: 'sm' | 'md'
}

interface ConfirmRequest {
  id: string
  options: ConfirmOptions
  resolve: (value: boolean) => void
}

export const confirmRequestAtom = atom<ConfirmRequest | null>(null)

/** Promise-based confirmation dialog: resolves true on confirm. */
export function confirm(options: ConfirmOptions): Promise<boolean> {
  const id = globalThis.crypto?.randomUUID?.() ?? String(Date.now())
  return new Promise<boolean>((resolve) => {
    getDefaultStore().set(confirmRequestAtom, { id, options, resolve })
  })
}

/** Single-button alert; resolves when dismissed. */
export async function alert(options: Omit<ConfirmOptions, 'alert'>): Promise<void> {
  await confirm({ ...options, alert: true })
}

/** Mount once near the app root; renders the active confirm request. */
export function ConfirmHost(): React.JSX.Element {
  const [request, setRequest] = useAtom(confirmRequestAtom)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (request) setOpen(true)
  }, [request])

  function finish(result: boolean): void {
    if (!request) return
    const current = request
    setOpen(false)
    current.resolve(result)
    // Keep the request mounted until the exit animation finishes, but never
    // clear a newer request that arrived in the meantime.
    window.setTimeout(() => {
      if (getDefaultStore().get(confirmRequestAtom)?.id === current.id) {
        getDefaultStore().set(confirmRequestAtom, null)
      }
    }, 180)
  }

  const options = request?.options
  const alertOnly = options?.alert === true

  return (
    <Modal
      open={open}
      onClose={() => finish(false)}
      title={options?.title}
      size={options?.size ?? 'sm'}
      tone={options?.tone === 'danger' ? 'danger' : 'default'}
      footer={
        options ? (
          <div className="ui-modal-actions">
            {alertOnly ? null : (
              <button type="button" className="ui-button" onClick={() => finish(false)}>
                {options.cancelText ?? '取消'}
              </button>
            )}
            <button
              type="button"
              className={`ui-button ui-button-${options.tone === 'danger' ? 'danger' : 'primary'}`}
              data-autofocus={alertOnly ? true : undefined}
              onClick={() => finish(true)}
            >
              {options.okText ?? '确定'}
            </button>
          </div>
        ) : null
      }
    >
      {options?.content !== undefined ? <div className="ui-confirm-content">{options.content}</div> : null}
    </Modal>
  )
}
