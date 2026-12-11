// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getBlockingOverlayCount,
  resetBlockingOverlaysForTest,
  subscribeBlockingOverlays,
} from './hooks'
import { Modal } from './Modal'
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

  it('stays at zero for a closed modal', () => {
    render(
      <Modal open={false} onClose={() => undefined} title="关闭">
        内容
      </Modal>,
    )
    expect(getBlockingOverlayCount()).toBe(0)
  })
})
