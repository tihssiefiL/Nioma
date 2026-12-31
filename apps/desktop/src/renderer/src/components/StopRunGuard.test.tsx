// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { StopRunGuard } from './StopRunGuard'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const escape = () => fireEvent.keyDown(window, { key: 'Escape' })

it('第一次仅提示，长按不会确认，三秒后重新计时', () => {
  vi.useFakeTimers()
  const stop = vi.fn()
  render(<StopRunGuard onStop={stop} />)
  escape()
  expect(screen.getByRole('status').textContent).toContain('再按一次 Esc')
  fireEvent.keyDown(window, { key: 'Escape', repeat: true })
  act(() => vi.advanceTimersByTime(3000))
  expect(screen.queryByRole('status')).toBeNull()
  escape()
  expect(stop).not.toHaveBeenCalled()
  escape()
  expect(stop).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('status')).toBeNull()
})

it('失焦、切换会话和已消费的 Esc 不会延续确认', () => {
  const stop = vi.fn()
  const view = render(<StopRunGuard key="a" onStop={stop} />)
  escape()
  fireEvent.blur(window)
  escape()
  view.rerender(<StopRunGuard key="b" onStop={stop} />)
  escape()
  const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
  event.preventDefault()
  fireEvent(window, event)
  escape()
  expect(stop).not.toHaveBeenCalled()
})
