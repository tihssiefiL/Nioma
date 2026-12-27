import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage } from '../atoms/chat-atoms'

export interface MessageNavProps {
  /** 当前会话的消息（含正在流式输出的那条）。 */
  messages: ChatMessage[]
  /** 关掉后整个入口不渲染；由设置里的开关决定。 */
  enabled: boolean
  /** 消息数超过它才出现：短对话里列表比内容还长。 */
  minCount: number
  /** 点某一条：由对话视图负责滚动与高亮。 */
  onJump: (messageId: string) => void
}

/** 单行摘要上限：导航只用来定位，不搬运正文。 */
const EXCERPT_MAX = 56
/** 固定虚拟行高（px）：与 `.message-nav-item` 的单行高度匹配。 */
export const MESSAGE_NAV_ROW_HEIGHT = 32
/** 视口上下多挂几行，避免快速滚动白屏。 */
const OVERSCAN_ROWS = 6
/** 拿不到布局高度时的视口估算（也用于 jsdom/首帧）。 */
const FALLBACK_VIEWPORT_HEIGHT = 480

/**
 * 一条消息在导航里的标签。
 *
 * 空正文不等于没内容：只选了元素、只带附件、只跑了工具、只有思维链，都是
 * 真实发生过的一轮。这些情况给出可辨识的短标签，否则列表里会连着几行空白，
 * 谁也不知道该点哪一条。
 */
function excerptOf(message: ChatMessage): string {
  const text = message.text.replace(/\s+/g, ' ').trim()
  if (text) return text
  const picked = message.pickedElements ?? []
  if (picked.length > 0) {
    const first = picked[0]
    const label = first ? first.label || first.selector : '元素'
    return picked.length === 1 ? `看这个元素：${label}` : `看这 ${picked.length} 个元素：${label} 等`
  }
  const quotes = message.quotes ?? []
  if (quotes.length > 0) {
    const first = quotes[0]
    const text = first ? first.text.replace(/\s+/g, ' ').trim() : ''
    if (text) return `引用：${text}`
    return quotes.length === 1 ? '1 段引用' : `${quotes.length} 段引用`
  }
  if (message.attachments && message.attachments.length > 0) {
    return `${message.attachments.length} 个附件`
  }
  if (message.role === 'user') return '（空消息）'
  if (message.steps && message.steps.length > 0) return '（工具调用）'
  if (message.status === 'streaming') return '思考中…'
  if (message.thinking || (message.thinkingChars ?? 0) > 0) return '（思考过程）'
  return '（空回复）'
}

function clip(text: string): string {
  return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX)}…` : text
}

/**
 * 对话右上角的消息导航。
 *
 * 悬停展开，点一条跳过去。它解决的问题是“这段对话里翻不到刚才那轮”，所以
 * 入口只在消息足够多时出现（阈值可配，默认 10 条）：短对话里列表本身就是
 * 噪音，右下角还有回到最新的按钮。
 *
 * 浮层是绝对定位的，不参与布局：展开时不能把对话推下去，阅读位置一移动，
 * 用户回头就找不到自己刚才看到的那句了。
 *
 * 第十五轮：列表行级虚拟化（固定行高 + overscan），只挂载视口附近的行；
 * 摘要文本只为可见行计算，5000 条消息导航打开时也不会一次性创建 DOM/扫描全文。
 */
export function MessageNav({
  messages,
  enabled,
  minCount,
  onJump,
}: MessageNavProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT)
  const activeIndexRef = useRef(-1)
  const panelId = useId()
  const closeTimer = useRef<number | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)

  // 鼠标从入口移到浮层上的那一瞬会跨过一条窄缝，立刻判成“移出”就会闪，
  // 所以收起留一小段宽限（与输入框上方步骤浮层同一套手感）。
  const cancelClose = useCallback((): void => {
    if (closeTimer.current === null) return
    window.clearTimeout(closeTimer.current)
    closeTimer.current = null
  }, [])

  const closeSoon = useCallback((): void => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setOpen(false)
    }, 120)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  // 会话被清空或切走时收起：浮层里指着的是上一个会话的消息，留着会跳错地方。
  const empty = messages.length === 0
  useEffect(() => {
    if (empty) setOpen(false)
  }, [empty])

  // 打开时测量可视高度（面板有 max-height）；滚动位置重置到顶部，避免沿用旧会话位置。
  useLayoutEffect(() => {
    if (!open) return
    setScrollTop(0)
    if (listRef.current) listRef.current.scrollTop = 0
    const measured = listRef.current?.clientHeight ?? 0
    setViewportHeight(measured > 0 ? measured : FALLBACK_VIEWPORT_HEIGHT)
  }, [open])

  const total = messages.length
  const range = useMemo(() => {
    if (total === 0) return { start: 0, end: 0 }
    const firstVisible = Math.floor(Math.max(0, scrollTop) / MESSAGE_NAV_ROW_HEIGHT)
    const visibleRows = Math.ceil(viewportHeight / MESSAGE_NAV_ROW_HEIGHT)
    const start = Math.max(0, firstVisible - OVERSCAN_ROWS)
    const end = Math.min(total, firstVisible + visibleRows + OVERSCAN_ROWS)
    return { start, end }
  }, [total, scrollTop, viewportHeight])

  // 只对可见行计算摘要（CLI 长消息全文 replace 很贵）。
  const rows = useMemo(() => {
    const list: Array<{ index: number; id: string; full: string; role: ChatMessage['role'] }> = []
    for (let index = range.start; index < range.end; index += 1) {
      const message = messages[index]
      if (!message) continue
      list.push({ index, id: message.id, full: excerptOf(message), role: message.role })
    }
    return list
  }, [messages, range.start, range.end])

  if (!enabled || messages.length <= minCount) return null

  function jump(id: string): void {
    // 跳完就收起：浮层盖在对话顶部，留着会挡住刚落位的那条消息。
    cancelClose()
    setOpen(false)
    onJump(id)
  }

  /** 滚到某一行并聚焦它（虚拟化后目标行可能尚未挂载）。 */
  function focusRow(index: number): void {
    const clamped = Math.min(Math.max(index, 0), total - 1)
    if (clamped < 0) return
    activeIndexRef.current = clamped
    const list = listRef.current
    if (list) {
      const top = clamped * MESSAGE_NAV_ROW_HEIGHT
      const bottom = top + MESSAGE_NAV_ROW_HEIGHT
      const viewTop = list.scrollTop
      const viewBottom = viewTop + (list.clientHeight || viewportHeight)
      if (top < viewTop) {
        list.scrollTop = top
        setScrollTop(top)
      } else if (bottom > viewBottom) {
        const next = bottom - (list.clientHeight || viewportHeight)
        list.scrollTop = next
        setScrollTop(next)
      }
    }
    window.requestAnimationFrame(() => {
      const target = listRef.current?.querySelector<HTMLButtonElement>(
        `[data-nav-index="${clamped}"]`,
      )
      target?.focus()
    })
  }

  /** 在列表里移动焦点：列表本身就是按钮序列，Tab 之外的键只在打开时补。 */
  function moveFocus(step: 1 | -1 | 'first' | 'last'): void {
    if (total <= 0) return
    let current = activeIndexRef.current
    const focused = document.activeElement
    if (focused instanceof HTMLElement) {
      const raw = focused.getAttribute('data-nav-index')
      if (raw !== null && Number.isFinite(Number(raw))) current = Number(raw)
    }
    let next: number
    if (step === 'first') next = 0
    else if (step === 'last') next = total - 1
    else if (current < 0) next = step === 1 ? 0 : total - 1
    else next = current + step
    focusRow(next)
  }

  return (
    <div
      className="message-nav"
      onPointerEnter={() => {
        cancelClose()
        setOpen(true)
      }}
      onPointerLeave={(event) => {
        // 指针从入口移到浮层上时仍在这段子树里，不能算移出。
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        closeSoon()
      }}
      onFocus={() => {
        cancelClose()
        setOpen(true)
      }}
      onBlur={(event) => {
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        closeSoon()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return
        event.stopPropagation()
        cancelClose()
        setOpen(false)
        triggerRef.current?.focus()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ghost message-nav-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`消息导航（共 ${messages.length} 条）`}
        title={open ? '收起消息导航' : '展开消息导航'}
        onPointerEnter={() => {
          cancelClose()
          setOpen(true)
        }}
        onClick={(event) => {
          cancelClose()
          const next = !open
          setOpen(next)
          // 键盘激活（detail 为 0）没有悬停辅助，直接把焦点送进列表，
          // 否则按回车后还要再 Tab 一次才选得到条目。
          if (next && event.detail === 0) {
            window.requestAnimationFrame(() => moveFocus('first'))
          }
        }}
      >
        <span className="message-nav-glyph" aria-hidden="true">
          ☰
        </span>
        导航
      </button>

      {open ? (
        <div className="message-nav-panel" id={panelId} role="group" aria-label="消息列表">
          <ul
            className="message-nav-list"
            ref={listRef}
            style={{
              height: total * MESSAGE_NAV_ROW_HEIGHT + 8,
              maxHeight: 'min(56vh, 480px)',
              position: 'relative',
              overflowY: 'auto',
            }}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                moveFocus(1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                moveFocus(-1)
              } else if (event.key === 'Home') {
                event.preventDefault()
                moveFocus('first')
              } else if (event.key === 'End') {
                event.preventDefault()
                moveFocus('last')
              }
            }}
          >
            {rows.map(({ index, id, full, role }) => (
              <li
                key={id}
                style={{
                  position: 'absolute',
                  top: 4 + index * MESSAGE_NAV_ROW_HEIGHT,
                  left: 4,
                  right: 4,
                  height: MESSAGE_NAV_ROW_HEIGHT,
                }}
              >
                <button
                  type="button"
                  className={`message-nav-item is-${role}`}
                  data-nav-index={index}
                  title={full}
                  style={{ height: MESSAGE_NAV_ROW_HEIGHT }}
                  onClick={() => jump(id)}
                >
                  <span className="message-nav-index" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="message-nav-role">{role === 'user' ? '你' : 'Nioma'}</span>
                  <span className="message-nav-text">{clip(full)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
