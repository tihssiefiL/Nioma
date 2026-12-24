// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Menu } from './Menu'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('opens on sustained hover without stealing focus and tolerates the gap to the popup', () => {
  vi.useFakeTimers()
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  const choose = vi.fn()
  render(<Menu openOnHover label="操作" items={[{ id: 'rename', label: '重命名', onSelect: choose }]} />)
  const trigger = screen.getByRole('button')
  fireEvent.click(trigger, { detail: 1 })
  fireEvent.mouseEnter(trigger)
  tick(80)
  fireEvent.mouseLeave(trigger)
  tick(200)
  expect(screen.queryByRole('menu')).toBeNull()
  const originalFocus = document.activeElement
  fireEvent.mouseEnter(trigger)
  tick(200)
  tick(30)
  expect(document.activeElement).toBe(originalFocus)
  fireEvent.mouseLeave(trigger)
  tick(60)
  fireEvent.mouseEnter(screen.getByRole('menu'))
  tick(200)
  fireEvent.mouseLeave(screen.getByRole('menu'))
  tick(200)
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.mouseEnter(trigger)
  tick(200)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(choose).not.toHaveBeenCalled()
})

it('keeps hover menus accessible by keyboard and respects disabled triggers', () => {
  vi.useFakeTimers()
  const props = { openOnHover: true, label: '操作', items: [{ id: 'a', label: '操作项', onSelect: vi.fn() }] }
  const { rerender } = render(<Menu {...props} disabled />)
  const trigger = screen.getByRole('button')
  fireEvent.mouseEnter(trigger)
  act(() => { vi.advanceTimersByTime(300) })
  expect(screen.queryByRole('menu')).toBeNull()
  rerender(<Menu {...props} />)
  fireEvent.keyDown(trigger, { key: 'Enter' })
  act(() => { vi.advanceTimersByTime(30) })
  expect(document.activeElement).toBe(screen.getByRole('menu'))
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
})

it('opens beside the trigger and shifts up or flips left at the viewport edges', () => {
  render(<Menu side="right" label="行操作" items={[{ id: 'a', label: '操作项', onSelect: vi.fn() }]} />)
  const trigger = screen.getByRole('button')
  const rect = vi.spyOn(trigger, 'getBoundingClientRect')
  rect.mockReturnValue(new DOMRect(100, 50, 28, 28))
  fireEvent.click(trigger)
  const menu = screen.getByRole('menu')
  expect(menu.style.left).toBe('132px')
  expect(menu.style.top).toBe('50px')
  Object.defineProperty(menu, 'offsetHeight', { value: 160 })
  const x = window.innerWidth - 40
  rect.mockReturnValue(new DOMRect(x, window.innerHeight - 40, 28, 28))
  fireEvent.resize(window)
  expect(menu.style.left).toBe(`${x - 4 - 168}px`)
  expect(menu.style.top).toBe(`${window.innerHeight - 8 - 160}px`)
})

it.each([1, -1])('protects a diagonal approach across a sibling trigger (direction %i)', (direction) => {
  vi.useFakeTimers()
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  const items = [{ id: 'a', label: '操作项', onSelect: vi.fn() }]
  render(<>
    <Menu openOnHover side="right" label="甲" items={items} />
    <Menu openOnHover side="right" label="乙" items={items} />
  </>)
  const first = screen.getByRole('button', { name: '甲' })
  const second = screen.getByRole('button', { name: '乙' })
  fireEvent.mouseEnter(first, { clientX: 300, clientY: 100 })
  tick(200)
  const popup = screen.getByRole('menu')
  vi.spyOn(popup, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(direction === 1 ? 320 : 100, 90, 180, 180),
  )
  fireEvent.mouseLeave(first)
  fireEvent.mouseEnter(second)
  for (let i = 1; i <= 3; i++) {
    tick(80)
    fireEvent.mouseMove(second, { clientX: 300 + direction * i * 4, clientY: 120 + i * 5 })
  }
  expect(screen.getAllByRole('menu')).toEqual([popup])
  fireEvent.mouseLeave(second)
  fireEvent.mouseEnter(popup)
  tick(300)
  expect(screen.getByRole('menu')).toBe(popup)
  fireEvent.mouseLeave(popup)
  tick(160)
  expect(screen.queryByRole('menu')).toBeNull()
})

it('allows a vertical move straight to the next menu', () => {
  vi.useFakeTimers()
  const items = [{ id: 'a', label: '操作项', onSelect: vi.fn() }]
  render(<>
    <Menu openOnHover side="right" label="甲" items={items} />
    <Menu openOnHover side="right" label="乙" items={items} />
  </>)
  const first = screen.getByRole('button', { name: '甲' })
  const second = screen.getByRole('button', { name: '乙' })
  fireEvent.mouseEnter(first, { clientX: 100, clientY: 100 })
  act(() => { vi.advanceTimersByTime(200) })
  vi.spyOn(screen.getByRole('menu'), 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 90, 180, 200))
  fireEvent.mouseLeave(first)
  fireEvent.mouseEnter(second)
  fireEvent.mouseMove(second, { clientX: 100, clientY: 140 })
  act(() => { vi.advanceTimersByTime(200) })
  expect(screen.getByRole('menu').getAttribute('aria-label')).toBe('乙')
})
