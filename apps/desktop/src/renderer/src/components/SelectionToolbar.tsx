import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { normalizeSelectionQuoteText, selectionQuoteSourceLabel } from '@nioma/protocol'
import { Portal, notify } from '../ui'
import { CheckIcon, CopyIcon, QuoteIcon } from './ChatChrome'

/** 一次划词捕获到的选区信息；传给 ChatView 后才能落成引用草稿。 */
export interface SelectionSnapshot {
  text: string
  /** 选区落在同一条消息里时带的来源信息；跨消息选段时缺省。 */
  messageId?: string
  role?: 'user' | 'assistant'
  turnId?: string
  turnNumber?: number
  /** 选区完全落在代码块里：复制按钮改成「复制代码」。 */
  code: boolean
}

export interface SelectionToolbarProps {
  containerRef: RefObject<HTMLElement | null>
  onQuote: (selection: SelectionSnapshot) => void
  onSearch: (text: string) => void
}

interface AnchorRect {
  top: number
  bottom: number
  left: number
  width: number
  height: number
}

function elementOf(node: Node | null): HTMLElement | null {
  if (!node) return null
  return node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
}

/**
 * 从当前选区读出文本、来源消息与锚点位置。
 *
 * 只接受落在 `container` 内且有实际内容的选区；其它区域（输入框、侧栏）
 * 的选区不归这里管，返回 null 让工具条收起。
 */
function readSelection(
  container: HTMLElement,
): { snapshot: SelectionSnapshot; anchor: AnchorRect } | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = normalizeSelectionQuoteText(selection.toString())
  if (!text) return null

  const range = selection.getRangeAt(0)
  const startEl = elementOf(range.startContainer)
  const endEl = elementOf(range.endContainer)
  if (!startEl || !endEl) return null
  if (!container.contains(startEl) || !container.contains(endEl)) return null

  const startMessage = startEl.closest<HTMLElement>('[data-message-id]')
  const endMessage = endEl.closest<HTMLElement>('[data-message-id]')
  const sameMessage = startMessage !== null && startMessage === endMessage
  const rawRole = sameMessage ? startMessage.dataset.messageRole : undefined
  const rawTurnNumber = sameMessage ? Number(startMessage.dataset.turnNumber) : NaN
  const turnNumber =
    Number.isInteger(rawTurnNumber) && rawTurnNumber > 0 ? rawTurnNumber : undefined

  const snapshot: SelectionSnapshot = {
    text,
    ...(sameMessage && startMessage.dataset.messageId
      ? { messageId: startMessage.dataset.messageId }
      : {}),
    ...(rawRole === 'user' || rawRole === 'assistant' ? { role: rawRole } : {}),
    ...(sameMessage && startMessage.dataset.turnId
      ? { turnId: startMessage.dataset.turnId }
      : {}),
    ...(turnNumber ? { turnNumber } : {}),
    code: Boolean(startEl.closest('pre') && endEl.closest('pre')),
  }

  // 锚点取选区最后一个非空行的矩形：多行选段时工具条跟着选区末尾，
  // 不横跨整段遮住正文。测试环境里没有布局，退回到选区外框（可能是 0）。
  const rects =
    typeof range.getClientRects === 'function'
      ? Array.from(range.getClientRects()).filter((rect) => rect.width > 0 || rect.height > 0)
      : []
  const anchor =
    rects[rects.length - 1] ??
    (typeof range.getBoundingClientRect === 'function'
      ? range.getBoundingClientRect()
      : { top: 0, bottom: 0, left: 0, width: 0, height: 0 })
  return {
    snapshot,
    anchor: {
      top: anchor.top,
      bottom: anchor.bottom,
      left: anchor.left,
      width: anchor.width,
      height: anchor.height,
    },
  }
}

/**
 * 会话消息的划词工具条。
 *
 * 在消息区拖选（或键盘选区）文字后，在选区末尾上方弹出三个动作：
 * 引用到输入框、复制、在对话中搜索。点按钮时用 `mousedown` 阻止默认行为，
 * 避免选区在 click 之前先被浏览器塌缩掉。
 */
export function SelectionToolbar({
  containerRef,
  onQuote,
  onSearch,
}: SelectionToolbarProps): React.JSX.Element | null {
  const [snapshot, setSnapshot] = useState<SelectionSnapshot | null>(null)
  const [anchor, setAnchor] = useState<AnchorRect | null>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const [copied, setCopied] = useState(false)
  // Portal 的宿主节点比本组件晚一个 commit 建好，用 state 接住节点，
  // 等它挂载后再量尺寸定位（与 Popover 同一套策略）。
  const [toolbarNode, setToolbarNode] = useState<HTMLDivElement | null>(null)
  const snapshotRef = useRef<SelectionSnapshot | null>(null)
  const copyTimer = useRef<number | null>(null)

  const applySnapshot = useCallback(
    (next: SelectionSnapshot | null, nextAnchor: AnchorRect | null) => {
      snapshotRef.current = next
      setSnapshot(next)
      setAnchor(nextAnchor)
      setCopied(false)
      setPosition(null)
    },
    [],
  )

  const clearCopyTimer = useCallback(() => {
    if (copyTimer.current === null) return
    window.clearTimeout(copyTimer.current)
    copyTimer.current = null
  }, [])

  const clearSelection = useCallback(() => {
    clearCopyTimer()
    window.getSelection()?.removeAllRanges()
    applySnapshot(null, null)
  }, [applySnapshot, clearCopyTimer])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const evaluate = (): void => {
      const next = readSelection(container)
      if (!next) {
        if (snapshotRef.current) applySnapshot(null, null)
        return
      }
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current)
        copyTimer.current = null
      }
      applySnapshot(next.snapshot, next.anchor)
    }

    const onMouseUp = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || !container.contains(event.target)) return
      // 等浏览器把选区落定（双击选词、三击选段也走 mouseup）。
      window.requestAnimationFrame(evaluate)
    }

    const onKeyUp = (event: KeyboardEvent): void => {
      if (
        !event.shiftKey &&
        event.key !== 'Shift' &&
        !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
      ) {
        return
      }
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) return
      window.requestAnimationFrame(evaluate)
    }

    const onSelectionChange = (): void => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        if (snapshotRef.current) applySnapshot(null, null)
        return
      }
      // 已有工具条时选区内容变了（例如继续拖选）：先收起旧位置，等 mouseup/keyup 重算。
      if (
        snapshotRef.current &&
        normalizeSelectionQuoteText(selection.toString()) !== snapshotRef.current.text
      ) {
        applySnapshot(null, null)
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !snapshotRef.current) return
      clearSelection()
    }

    const hide = (): void => {
      if (snapshotRef.current) applySnapshot(null, null)
    }

    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('keyup', onKeyUp)
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', hide)
    container.addEventListener('scroll', hide, { passive: true })

    return () => {
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('keyup', onKeyUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', hide)
      container.removeEventListener('scroll', hide)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [containerRef, applySnapshot, clearSelection])

  // 工具条尺寸要挂载后才能量：先隐藏渲染，量完再定位，避免闪到左上角。
  useLayoutEffect(() => {
    if (!snapshot || !anchor || !toolbarNode || !toolbarNode.isConnected) {
      setPosition(null)
      return
    }
    const box = toolbarNode.getBoundingClientRect()
    const gap = 8
    const edge = 8
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight

    let top = anchor.top - box.height - gap
    if (top < edge) top = anchor.bottom + gap
    if (top + box.height > viewportHeight - edge) {
      top = Math.max(edge, viewportHeight - edge - box.height)
    }
    const center = anchor.left + anchor.width / 2
    const left = Math.min(
      Math.max(edge, center - box.width / 2),
      Math.max(edge, viewportWidth - box.width - edge),
    )
    setPosition({ left, top })
  }, [snapshot, anchor, toolbarNode])

  if (!snapshot) return null

  function quoteSelection(): void {
    const current = snapshotRef.current
    if (!current) return
    clearSelection()
    onQuote(current)
  }

  function searchSelection(): void {
    const current = snapshotRef.current
    if (!current) return
    const text = current.text
    clearSelection()
    onSearch(text)
  }

  async function copySelection(): Promise<void> {
    const current = snapshotRef.current
    if (!current) return
    try {
      if (window.nioma?.clipboard?.write) {
        await window.nioma.clipboard.write(current.text)
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(current.text)
      } else {
        throw new Error('剪贴板不可用')
      }
    } catch (cause) {
      notify.error({
        title: '复制失败',
        description: cause instanceof Error ? cause.message : undefined,
      })
      return
    }
    setCopied(true)
    clearCopyTimer()
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null
      clearSelection()
    }, 900)
  }

  const copyLabel = copied ? '已复制' : snapshot.code ? '复制代码' : '复制'
  const sourceLabel = selectionQuoteSourceLabel(snapshot)

  return (
    <Portal>
      <div
        ref={setToolbarNode}
        className="selection-toolbar"
        role="toolbar"
        aria-label="所选文字的操作"
        data-source={sourceLabel}
        style={{
          left: position?.left ?? 0,
          top: position?.top ?? 0,
          visibility: position ? 'visible' : 'hidden',
        }}
        onMouseDown={(event) => {
          // 保住当前选区：否则 mousedown 先把选区塌缩，click 就找不到内容了。
          event.preventDefault()
        }}
      >
        <button
          type="button"
          className="selection-action primary"
          onClick={quoteSelection}
        >
          <QuoteIcon />
          引用到输入框
        </button>
        <button
          type="button"
          className="selection-action"
          onClick={() => void copySelection()}
          aria-label={copyLabel}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copyLabel}
        </button>
        <button type="button" className="selection-action" onClick={searchSelection}>
          在对话中搜索
        </button>
      </div>
    </Portal>
  )
}
