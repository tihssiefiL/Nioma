// @vitest-environment jsdom
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SelectionToolbar, type SelectionSnapshot } from './SelectionToolbar'

function Harness({
  onQuote = vi.fn(),
  onSearch = vi.fn(),
}: {
  onQuote?: (selection: SelectionSnapshot) => void
  onSearch?: (text: string) => void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div>
      <div ref={ref}>
        <article
          data-message-id="m1"
          data-message-role="assistant"
          data-turn-id="t3"
          data-turn-number="3"
        >
          <p data-testid="answer">一段可选的回答</p>
          <pre>
            <code data-testid="code">const x = 1</code>
          </pre>
        </article>
        <article
          data-message-id="m2"
          data-message-role="user"
          data-turn-id="t4"
          data-turn-number="4"
        >
          <p data-testid="question">另一个气泡</p>
        </article>
      </div>
      <button type="button">外部按钮</button>
      <SelectionToolbar containerRef={ref} onQuote={onQuote} onSearch={onSearch} />
    </div>
  )
}

/** 用假选区替代真实 Selection：jsdom 没有布局，拿不到真实矩形。 */
function fakeSelection(startNode: Node, endNode: Node, text: string): void {
  const rect = {
    top: 200,
    bottom: 220,
    left: 300,
    right: 420,
    width: 120,
    height: 20,
  } as DOMRect
  const range = {
    startContainer: startNode,
    endContainer: endNode,
    getClientRects: () => [rect],
    getBoundingClientRect: () => rect,
  } as unknown as Range
  let removed = false
  const selection = {
    get isCollapsed() {
      return removed
    },
    get rangeCount() {
      return removed ? 0 : 1
    },
    toString: () => (removed ? '' : text),
    getRangeAt: () => range,
    removeAllRanges: () => {
      removed = true
    },
  } as unknown as Selection
  vi.spyOn(window, 'getSelection').mockReturnValue(selection)
}

beforeEach(() => {
  // 选区落定后的重算走 requestAnimationFrame；测试里同步执行，省去等帧。
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0)
    return 1
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete (window as { nioma?: unknown }).nioma
})

describe('SelectionToolbar', () => {
  it('quotes the selected text with its message source metadata', async () => {
    const onQuote = vi.fn()
    render(<Harness onQuote={onQuote} />)
    const paragraph = screen.getByTestId('answer')
    const textNode = paragraph.firstChild!

    fakeSelection(textNode, textNode, paragraph.textContent ?? '')
    fireEvent.mouseUp(paragraph)

    const toolbar = await screen.findByRole('toolbar', { name: '所选文字的操作' })
    // Portal 宿主晚一帧挂载；量完尺寸后工具条必须从隐藏变为可见。
    await waitFor(() => expect((toolbar as HTMLElement).style.visibility).toBe('visible'))
    fireEvent.click(screen.getByRole('button', { name: /引用到输入框/ }))

    expect(onQuote).toHaveBeenCalledWith({
      text: '一段可选的回答',
      messageId: 'm1',
      role: 'assistant',
      turnId: 't3',
      turnNumber: 3,
      code: false,
    })
    expect(screen.queryByRole('toolbar')).toBeNull()
  })

  it('labels code selections as code copy and writes to the clipboard', async () => {
    const write = vi.fn(async () => undefined)
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: { clipboard: { write } },
    })
    render(<Harness />)
    const code = screen.getByTestId('code')
    const textNode = code.firstChild!

    fakeSelection(textNode, textNode, code.textContent ?? '')
    fireEvent.mouseUp(code)

    fireEvent.click(await screen.findByRole('button', { name: '复制代码' }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('const x = 1'))
    expect(await screen.findByText('已复制')).toBeTruthy()
  })

  it('searches the conversation with the selected text', async () => {
    const onSearch = vi.fn()
    render(<Harness onSearch={onSearch} />)
    const paragraph = screen.getByTestId('answer')
    const textNode = paragraph.firstChild!

    fakeSelection(textNode, textNode, paragraph.textContent ?? '')
    fireEvent.mouseUp(paragraph)

    fireEvent.click(await screen.findByRole('button', { name: '在对话中搜索' }))
    expect(onSearch).toHaveBeenCalledWith('一段可选的回答')
  })

  it('omits source metadata when the selection spans two messages', async () => {
    const onQuote = vi.fn()
    render(<Harness onQuote={onQuote} />)
    const start = screen.getByTestId('answer').firstChild!
    const end = screen.getByTestId('question').firstChild!

    fakeSelection(start, end, '跨消息的节选')
    fireEvent.mouseUp(screen.getByTestId('answer'))
    fireEvent.click(await screen.findByRole('button', { name: /引用到输入框/ }))

    const snapshot = onQuote.mock.calls[0]?.[0] as SelectionSnapshot
    expect(snapshot.text).toBe('跨消息的节选')
    expect(snapshot.messageId).toBeUndefined()
    expect(snapshot.role).toBeUndefined()
    expect(snapshot.turnNumber).toBeUndefined()
  })

  it('ignores selections outside the conversation container', async () => {
    render(<Harness />)
    const outside = screen.getByText('外部按钮')
    fakeSelection(outside.firstChild!, outside.firstChild!, '外部文字')
    fireEvent.mouseUp(outside)
    expect(screen.queryByRole('toolbar')).toBeNull()
  })

  it('hides on Escape', async () => {
    render(<Harness />)
    const paragraph = screen.getByTestId('answer')
    fakeSelection(paragraph.firstChild!, paragraph.firstChild!, paragraph.textContent ?? '')
    fireEvent.mouseUp(paragraph)
    expect(await screen.findByRole('toolbar')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull())
  })
})
