import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { atom, getDefaultStore, useAtom } from 'jotai'
import { CloseIcon, ErrorIcon, InfoIcon, SuccessIcon, WarnIcon } from './icons'
import { notifyDurationMsAtom, notifyPlacementAtom } from '../atoms/ui-atoms'

export type NotificationTone = 'info' | 'success' | 'warn' | 'error'
export type NotificationPlacement = 'top-right' | 'bottom-right' | 'top-left' | 'bottom-left'

export interface NotificationAction {
  label: string
  onClick?: () => void
  /** Keep the card open after the action runs. Defaults to closing. */
  closeOnClick?: boolean
}

export interface NotificationInput {
  title: ReactNode
  description?: ReactNode
  tone?: NotificationTone
  /** 0 keeps the card until it is dismissed. */
  durationMs?: number
  placement?: NotificationPlacement
  action?: NotificationAction
  /** 悬浮暂停倒计时。带副作用的操作（如废纸篓撤回）应关掉：悬浮延长的是展示时间，
   * 不是真实的撤销窗口，让按钮在过期后还能点只会误导。默认 true。 */
  pauseOnHover?: boolean
  /** 进度条单独的时长：卡片可以比操作窗口停留更久，条只反映可操作的剩余时间。 */
  progressMs?: number
  /** 进度条的重启键：配合 update 改变它可以让条以新的 progressMs 重新起跑
   * （如撤回过期后改显示卡片剩余停留时间）。 */
  progressKey?: number
}

export interface AppNotification extends NotificationInput {
  id: string
  tone: NotificationTone
  placement: NotificationPlacement
  durationMs: number
  /** Bumped on re-emit so the countdown restarts. */
  createdAt: number
}

// 错误通知默认一直停留，等用户自己关；其余 tone 走设置里的展示时长。
const ERROR_PERSIST_MS = 0

const MAX_VISIBLE = 6

export const notificationsAtom = atom<AppNotification[]>([])

function store() {
  return getDefaultStore()
}

function nextId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export function openNotification(input: NotificationInput): string {
  const tone = input.tone ?? 'info'
  const current = store().get(notificationsAtom)
  const id = nextId()
  const item: AppNotification = {
    ...input,
    id,
    tone,
    placement: input.placement ?? store().get(notifyPlacementAtom),
    durationMs: input.durationMs ?? (tone === 'error' ? ERROR_PERSIST_MS : store().get(notifyDurationMsAtom)),
    createdAt: Date.now(),
  }
  store().set(notificationsAtom, [...current, item].slice(-MAX_VISIBLE))
  return id
}

export function closeNotification(id: string): void {
  const current = store().get(notificationsAtom)
  if (!current.some((item) => item.id === id)) return
  store().set(
    notificationsAtom,
    current.filter((item) => item.id !== id),
  )
}

/** 原地更新一条还在展示的通知：换动作、改文案。通知已关闭时静默忽略。 */
export function updateNotification(id: string, patch: Partial<NotificationInput>): void {
  const current = store().get(notificationsAtom)
  if (!current.some((item) => item.id === id)) return
  store().set(
    notificationsAtom,
    current.map((item) => (item.id === id ? { ...item, ...patch } : item)),
  )
}

export function destroyNotifications(): void {
  store().set(notificationsAtom, [])
}

/**
 * Imperative notification API. Unlike the top-center toast stack (single-line
 * operation feedback), a notification carries a title, a body and an optional
 * action, and can stay open until dismissed.
 */
export const notify = {
  open: openNotification,
  close: closeNotification,
  update: updateNotification,
  destroyAll: destroyNotifications,
  info(input: Omit<NotificationInput, 'tone'>): string {
    return openNotification({ ...input, tone: 'info' })
  },
  success(input: Omit<NotificationInput, 'tone'>): string {
    return openNotification({ ...input, tone: 'success' })
  },
  warn(input: Omit<NotificationInput, 'tone'>): string {
    return openNotification({ ...input, tone: 'warn' })
  },
  error(input: Omit<NotificationInput, 'tone'>): string {
    return openNotification({ ...input, tone: 'error' })
  },
}

/** Countdown that banks elapsed time while hovered, then resumes. */
function useAutoDismiss(
  durationMs: number,
  paused: boolean,
  resetKey: number,
  onElapsed: () => void,
): void {
  const remaining = useRef(durationMs)
  const startedAt = useRef<number | null>(null)
  const callback = useRef(onElapsed)
  callback.current = onElapsed

  useEffect(() => {
    remaining.current = durationMs
    startedAt.current = null
  }, [durationMs, resetKey])

  useEffect(() => {
    if (durationMs <= 0) return undefined
    if (paused) {
      if (startedAt.current !== null) {
        remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current))
        startedAt.current = null
      }
      return undefined
    }
    startedAt.current = Date.now()
    const timer = window.setTimeout(() => callback.current(), remaining.current)
    return () => window.clearTimeout(timer)
  }, [paused, durationMs, resetKey])
}

function toneIcon(tone: NotificationTone): ReactNode {
  if (tone === 'success') return <SuccessIcon />
  if (tone === 'warn') return <WarnIcon />
  if (tone === 'error') return <ErrorIcon />
  return <InfoIcon />
}

const EXIT_MS = 180

function NotificationCard({ item }: { item: AppNotification }): React.JSX.Element {
  const [paused, setPaused] = useState(false)
  const [leaving, setLeaving] = useState(false)

  const close = useCallback(() => setLeaving(true), [])
  const pauseOnHover = item.pauseOnHover ?? true
  useAutoDismiss(item.durationMs, pauseOnHover && paused, item.createdAt, close)

  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => closeNotification(item.id), EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [leaving, item.id])

  return (
    <div
      className={`ui-notify tone-${item.tone}${leaving ? ' is-leaving' : ''}${pauseOnHover ? '' : ' no-pause'}`}
      role={item.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => pauseOnHover && setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <span className="ui-notify-icon" aria-hidden="true">
        {toneIcon(item.tone)}
      </span>
      <div className="ui-notify-body">
        <div className="ui-notify-title">{item.title}</div>
        {item.description !== undefined ? <div className="ui-notify-desc">{item.description}</div> : null}
        {item.action ? (
          <button
            type="button"
            className="ui-notify-action"
            onClick={() => {
              item.action?.onClick?.()
              if (item.action?.closeOnClick !== false) close()
            }}
          >
            {item.action.label}
          </button>
        ) : null}
      </div>
      <button type="button" className="ui-notify-close" aria-label="关闭通知" title="关闭" onClick={close}>
        <CloseIcon />
      </button>
      {item.durationMs > 0 ? (
        <span
          key={item.progressKey ?? item.createdAt}
          className="ui-notify-progress"
          style={{ animationDuration: `${item.progressMs ?? item.durationMs}ms` }}
          aria-hidden="true"
        />
      ) : null}
    </div>
  )
}

const PLACEMENTS: NotificationPlacement[] = ['top-right', 'top-left', 'bottom-right', 'bottom-left']

/** Single mount point for corner notifications, above every view. */
export function NotificationHost(): React.JSX.Element {
  const [items] = useAtom(notificationsAtom)
  return (
    <>
      {PLACEMENTS.map((placement) => {
        const stack = items.filter((item) => item.placement === placement)
        if (stack.length === 0) return null
        return (
          <div
            key={placement}
            className={`ui-notify-stack placement-${placement}`}
            aria-label="通知"
            aria-live="polite"
          >
            {stack.map((item) => (
              <NotificationCard key={item.id} item={item} />
            ))}
          </div>
        )
      })}
    </>
  )
}
