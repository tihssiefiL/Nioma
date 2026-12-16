import { useCallback, useEffect, useId, useRef, useState } from 'react'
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
 */
export function MessageNav({
  messages,
  enabled,
  minCount,
  onJump,
}: MessageNavProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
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

  if (!enabled || messages.length <= minCount) return null

  function jump(id: string): void {
    // 跳完就收起：浮层盖在对话顶部，留着会挡住刚落位的那条消息。
    cancelClose()
    setOpen(false)
    onJump(id)
  }

  /** 在列表里移动焦点：列表本身就是按钮序列，Tab 之外的键只在打开时补。 */
  function moveFocus(step: 1 | -1 | 'first' | 'last'): void {
    const list = listRef.current
    if (!list) return
    const items = Array.from(list.querySelectorAll<HTMLButtonElement>('button'))
    if (items.length === 0) return
    const current = items.findIndex((item) => item === document.activeElement)
    let next: number
    if (step === 'first') next = 0
    else if (step === 'last') next = items.length - 1
    else if (current === -1) next = step === 1 ? 0 : items.length - 1
    else next = current + step
    items[Math.min(Math.max(next, 0), items.length - 1)]?.focus()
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
            {messages.map((message, index) => {
              const full = excerptOf(message)
              return (
                <li key={message.id}>
                  <button
                    type="button"
                    className={`message-nav-item is-${message.role}`}
                    title={full}
                    onClick={() => jump(message.id)}
                  >
                    <span className="message-nav-index" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="message-nav-role">{message.role === 'user' ? '你' : 'Nioma'}</span>
                    <span className="message-nav-text">{clip(full)}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
