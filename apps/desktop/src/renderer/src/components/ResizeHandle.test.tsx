// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ResizeHandle } from './ResizeHandle'

afterEach(() => {
  cleanup()
  document.body.classList.remove('is-resizing')
})

function renderVertical(overrides: Partial<React.ComponentProps<typeof ResizeHandle>> = {}) {
  const onChange = vi.fn()
  render(
    <ResizeHandle
      edge="right"
      width={260}
      min={200}
      max={400}
      defaultWidth={300}
      label="调整宽度"
      clamp={(value) => Math.min(Math.max(value, 200), 400)}
      onChange={onChange}
      {...overrides}
    />,
  )
  return onChange
}

function renderHorizontal(overrides: Partial<React.ComponentProps<typeof ResizeHandle>> = {}) {
  const onChange = vi.fn()
  render(
    <ResizeHandle
      edge="top"
      width={240}
      min={150}
      max={500}
      defaultWidth={260}
      label="调整高度"
      clamp={(value) => Math.min(Math.max(value, 150), 500)}
      onChange={onChange}
      {...overrides}
    />,
  )
  return onChange
}

describe('ResizeHandle', () => {
  it('exposes separator ARIA for left/right and top edges', () => {
    renderVertical()
    const vertical = screen.getByRole('separator', { name: '调整宽度' })
    expect(vertical.getAttribute('aria-orientation')).toBe('vertical')
    expect(vertical.getAttribute('aria-valuenow')).toBe('260')
    expect(vertical.getAttribute('aria-valuemin')).toBe('200')
    expect(vertical.getAttribute('aria-valuemax')).toBe('400')
    cleanup()

    renderHorizontal()
    const horizontal = screen.getByRole('separator', { name: '调整高度' })
    expect(horizontal.getAttribute('aria-orientation')).toBe('horizontal')
    expect(horizontal.getAttribute('aria-valuenow')).toBe('240')
  })

  it('steps with arrow keys, jumps with Home/End and resets on double click', () => {
    const onChange = renderVertical()
    const handle = screen.getByRole('separator', { name: '调整宽度' })
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith(276)
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true })
    expect(onChange).toHaveBeenLastCalledWith(212)
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith(200)
    fireEvent.keyDown(handle, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith(400)
    fireEvent.doubleClick(handle)
    expect(onChange).toHaveBeenLastCalledWith(300)
  })

  it('uses vertical arrow semantics on the top edge and drags upward to grow', () => {
    const onChange = renderHorizontal()
    const handle = screen.getByRole('separator', { name: '调整高度' })
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(onChange).toHaveBeenLastCalledWith(256)
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(onChange).toHaveBeenLastCalledWith(224)

    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 300 })
    expect(document.body.classList.contains('is-resizing')).toBe(true)
    fireEvent.pointerMove(window, { clientX: 10, clientY: 260 })
    expect(onChange).toHaveBeenLastCalledWith(280)
    fireEvent.pointerMove(window, { clientX: 10, clientY: 900 })
    expect(onChange).toHaveBeenLastCalledWith(150)
    fireEvent.pointerUp(window)
    expect(document.body.classList.contains('is-resizing')).toBe(false)
  })
})
