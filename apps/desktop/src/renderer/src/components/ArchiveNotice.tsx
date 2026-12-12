import { useEffect, useRef } from 'react'

/**
 * 归档提示的驻留时长。
 *
 * 同一份时长同时交给 JS（自动退场）与倒计时条的 CSS 动画：两边各写一个数字，
 * 只要有一边改了另一边就会跟着骗人（条走完了提示还在，或反过来）。
 */
export const ARCHIVE_NOTICE_MS = 6000

/** 一次归档操作的事实，供 {@link ArchiveNotice} 渲染与撤销使用。 */
export interface ArchiveNoticeData {
  /** 被归档 / 取消归档的对象 id（撤销时用）。 */
  id: string
  title: string
  archived: boolean
  /** 生成时刻：既做 key（重播动画），也让同一目标连续操作时重置计时。 */
  at: number
}

/**
 * 归档 / 取消归档后在列表顶部留下的一条说明。
 *
 * 归档会把行从最近列表挪进归档组，行会“消失”一下；不告知去向的话，用户很容易
 * 以为对象被删了。带撤销把这一步变成可逆的顺手操作，倒计时条让“它什么时候消失”
 * 可见。会话面板与项目面板共用这一份，避免两处各写一套文案与计时。
 */
export function ArchiveNotice({
  notice,
  onDismiss,
  onUndo,
}: {
  notice: ArchiveNoticeData | null
  onDismiss: () => void
  /** 只在“刚归档”时提供：取消归档已经把行放回去了，不需要后悔路。 */
  onUndo?: (notice: ArchiveNoticeData) => void
}): React.JSX.Element | null {
  // onDismiss 每次渲染都是新函数；放进 ref，计时器只跟随 notice，不会被无关的
  // 重渲染反复重置。
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => dismissRef.current(), ARCHIVE_NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [notice])

  if (!notice) return null

  return (
    // key 用时间戳：连续操作时重挂元素，入场动画与倒计时都会从头开始。
    <div className="archive-notice" role="status" key={notice.at}>
      <span className="archive-notice-text" title={notice.title}>
        {notice.archived
          ? `已归档「${notice.title}」，可在下方「归档」里找回`
          : `已取消归档「${notice.title}」，已放回最近列表`}
      </span>
      {notice.archived && onUndo ? (
        <button type="button" className="ghost archive-notice-action" onClick={() => onUndo(notice)}>
          撤销
        </button>
      ) : null}
      {/* 倒计时条：与 JS 的自动退场用同一个时长，让用户看得到还剩多久。 */}
      <span
        className="archive-notice-countdown"
        aria-hidden="true"
        style={{ animationDuration: `${ARCHIVE_NOTICE_MS}ms` }}
      />
    </div>
  )
}
