// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getBlockingOverlayCount,
  resetBlockingOverlaysForTest,
  subscribeBlockingOverlays,
} from './hooks'
import { Modal } from './Modal'
import { Menu } from './Menu'
import { Drawer } from './Drawer'

afterEach(() => {
  resetBlockingOverlaysForTest()
})

/**
 * 原生页面视图（WebContentsView）永远绘制在 DOM 之上，CSS 的 z-index 管不了它。
 * 所以「模态框打开时把页面藏起来」必须靠这个计数，计数错了就会看到
 * 「对话框被页面压住半边」。这里钉住它的加/减与订阅。
 */
describe('blocking overlay counter', () => {
  it('counts an open modal and releases it on unmount', () => {
    expect(getBlockingOverlayCount()).toBe(0)

    const { unmount } = render(
      <Modal open onClose={() => undefined} title="测试对话框">
        内容
      </Modal>,
    )
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(getBlockingOverlayCount()).toBe(1)

    unmount()
    expect(getBlockingOverlayCount()).toBe(0)
  })

  it('counts a drawer too', () => {
    const { unmount } = render(
      <Drawer open onClose={() => undefined} title="抽屉">
        内容
      </Drawer>,
    )
    expect(getBlockingOverlayCount()).toBe(1)
    unmount()
    expect(getBlockingOverlayCount()).toBe(0)
  })

  it('notifies subscribers so the page panel can hide itself', () => {
    const seen: number[] = []
    const unsubscribe = subscribeBlockingOverlays((count) => seen.push(count))

    const { unmount } = render(
      <Modal open onClose={() => undefined} title="订阅">
        内容
      </Modal>,
    )
    unmount()
    unsubscribe()

    expect(seen).toEqual([1, 0])
  })

  it('closes an open popover when a modal opens (不会悬在模态上面被误点)', () => {
    const items = [{ id: 'rename', label: '重命名', onSelect: () => undefined }]
    const { rerender } = render(<Menu items={items} label="更多操作" />)

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByRole('menu')).toBeTruthy()

    rerender(
      <>
        <Menu items={items} label="更多操作" />
        <Modal open onClose={() => undefined} title="弹框">
          内容
        </Modal>
      </>,
    )
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('stays at zero for a closed modal', () => {
    render(
      <Modal open={false} onClose={() => undefined} title="关闭">
        内容
      </Modal>,
    )
    expect(getBlockingOverlayCount()).toBe(0)
  })
})
