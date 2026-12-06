import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useAtom } from 'jotai'
import type { MessageTone } from '../lib/app-message'
import { dismissMessage, messagesAtom, type AppMessage } from '../atoms/message-atoms'
import { Tooltip } from '../ui'

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

/** Keep in sync with `.toast-card.is-leaving` in index.css. */
const EXIT_MS = 180
const FLIP_MS = 220
const FLIP_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)'

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/** One stroke icon per tone: the shape carries the severity, not just color. */
function MessageIcon({ tone }: { tone: MessageTone }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="2.2" {...STROKE} aria-hidden="true">
      {tone === 'success' ? (
        <path d="m4.5 12.5 4.5 4.5 10-10" />
      ) : tone === 'error' ? (
        <>
          <circle cx="12" cy="12" r="8.6" />
          <path d="m9.2 9.2 5.6 5.6" />
          <path d="m14.8 9.2-5.6 5.6" />
        </>
      ) : tone === 'warn' ? (
        <>
          <path d="M12 4.5 2.8 20h18.4L12 4.5Z" />
          <path d="M12 10v4.5" />
          <path d="M12 17.4v.1" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="8.6" />
          <path d="M12 11v5.2" />
          <path d="M12 7.9v.1" />
        </>
      )}
    </svg>
  )
}

/**
 * Countdown that survives hovering: pausing banks the elapsed time, resuming
 * spends the rest. `resetKey` restarts it when the same toast is re-emitted.
 * The CSS progress bar follows the same pause flag, so bar and timer agree.
 */
function useDismissCountdown(
  durationMs: number,
  paused: boolean,
  resetKey: number,
  onElapsed: () => void,
): void {
  const remaining = useRef(durationMs)
  const startedAt = useRef<number | null>(null)
  const elapsed = useRef(onElapsed)
  elapsed.current = onElapsed

  useEffect(() => {
    remaining.current = durationMs
    startedAt.current = null
  }, [durationMs, resetKey])

  useEffect(() => {
    if (paused) {
      if (startedAt.current !== null) {
        remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current))
        startedAt.current = null
      }
      return
    }

    startedAt.current = Date.now()
    const timer = window.setTimeout(() => elapsed.current(), remaining.current)
    return () => window.clearTimeout(timer)
  }, [paused, resetKey, durationMs])
}

/** One toast: enters, waits, then fades out before it leaves the list. */
function MessageCard({ item }: { item: AppMessage }): React.JSX.Element {
  const [paused, setPaused] = useState(false)
  const [leaving, setLeaving] = useState(false)

  const close = useCallback(() => setLeaving((current) => current || true), [])
  useDismissCountdown(item.durationMs, paused, item.createdAt, close)

  // A repeat of the same notice refreshes the card instead of leaving it.
  useEffect(() => {
    setLeaving(false)
  }, [item.createdAt])

  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => dismissMessage(item.id), EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [leaving, item.id])

  return (
    <div
      className={`toast-card tone-${item.tone}${leaving ? ' is-leaving' : ''}`}
      data-message-id={item.id}
      data-paused={paused}
      role={item.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <span className="toast-icon" aria-hidden="true">
        <MessageIcon tone={item.tone} />
      </span>
      <div className="toast-body">
        <span className="toast-text">{item.text}</span>
        {item.detail ? <span className="toast-detail">{item.detail}</span> : null}
      </div>
      {item.code ? (
        <code className="toast-code" title={`协议错误码：${item.code}`}>
          {item.code}
        </code>
      ) : null}
      <Tooltip label="关闭提示">
        <button type="button" className="toast-close" aria-label="关闭提示" onClick={close}>
          ✕
        </button>
      </Tooltip>
      {/* Keyed by createdAt so a re-emitted toast restarts the bar from full. */}
      <span
        key={item.createdAt}
        className="toast-progress"
        style={{ animationDuration: `${item.durationMs}ms` }}
        aria-hidden="true"
      />
    </div>
  )
}

/**
 * Single mount point for transient messages, above every view so settings and
 * the chat shell share one stack. The region is always mounted so a new toast
 * is announced by screen readers.
 *
 * When a card leaves, the ones below would jump up a row. A small FLIP pass
 * (measure, then animate from the old offset) makes it glide instead.
 */
export function MessageHost(): React.JSX.Element {
  const [messages] = useAtom(messagesAtom)
  const stackRef = useRef<HTMLDivElement>(null)
  const boxes = useRef(new Map<string, { left: number; top: number }>())

  useLayoutEffect(() => {
    const nodes = stackRef.current?.querySelectorAll<HTMLElement>('[data-message-id]')
    if (!nodes) return

    const previous = boxes.current
    const next = new Map<string, { left: number; top: number }>()
    const animate = !prefersReducedMotion()

    for (const node of nodes) {
      const id = node.dataset.messageId ?? ''
      const rect = node.getBoundingClientRect()
      next.set(id, { left: rect.left, top: rect.top })

      const before = previous.get(id)
      if (!animate || before === undefined) continue
      const dx = before.left - rect.left
      const dy = before.top - rect.top
      if (dx === 0 && dy === 0) continue
      node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        { duration: FLIP_MS, easing: FLIP_EASING },
      )
    }

    boxes.current = next
  }, [messages])

  return (
    <div className="toast-stack" role="region" aria-label="提示消息" aria-live="polite" ref={stackRef}>
      {messages.map((item) => (
        <MessageCard key={item.id} item={item} />
      ))}
    </div>
  )
}
