import { afterEach, describe, expect, it, vi } from 'vitest'
import { clampScrollTop, createScrollWriter, isNearBottom } from './session-scroll'

describe('clampScrollTop', () => {
  it('keeps a position that fits the container', () => {
    expect(clampScrollTop(1200, 5000, 800)).toBe(1200)
  })

  it('clamps to the maximum scrollable offset', () => {
    // 内容只有 3000 高、视口 800：最多只能滚到 2200。
    expect(clampScrollTop(99_999, 3000, 800)).toBe(2200)
  })

  it('floors at zero for negative or non-finite input', () => {
    expect(clampScrollTop(-40, 3000, 800)).toBe(0)
    expect(clampScrollTop(Number.NaN, 3000, 800)).toBe(0)
    expect(clampScrollTop(Number.POSITIVE_INFINITY, 3000, 800)).toBe(0)
  })

  it('returns 0 when the content fits without scrolling', () => {
    expect(clampScrollTop(500, 600, 800)).toBe(0)
  })
})

describe('isNearBottom', () => {
  it('treats the last pixels as following the output', () => {
    expect(isNearBottom(2200, 3000, 800)).toBe(true)
    expect(isNearBottom(2120, 3000, 800)).toBe(true)
  })

  it('treats a reader scrolled further up as pinned', () => {
    expect(isNearBottom(2119, 3000, 800)).toBe(false)
    expect(isNearBottom(0, 3000, 800)).toBe(false)
  })

  it('accepts a custom threshold', () => {
    expect(isNearBottom(2000, 3000, 800, 300)).toBe(true)
  })
})

describe('createScrollWriter', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes only the latest position per session after the delay', () => {
    vi.useFakeTimers()
    const save = vi.fn()
    const writer = createScrollWriter(save, 400)

    writer.remember('s1', 10)
    writer.remember('s1', 20)
    writer.remember('s2', 30)
    expect(save).not.toHaveBeenCalled()

    vi.advanceTimersByTime(400)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenCalledWith('s1', 20)
    expect(save).toHaveBeenCalledWith('s2', 30)
  })

  it('flushes immediately on demand and clears the queue', () => {
    vi.useFakeTimers()
    const save = vi.fn()
    const writer = createScrollWriter(save, 400)

    writer.remember('s1', 42)
    writer.flush()
    expect(save).toHaveBeenCalledWith('s1', 42)

    // 已经刷过，定时器不该再写一次。
    vi.advanceTimersByTime(1000)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('rounds and floors positions before they reach the disk', () => {
    vi.useFakeTimers()
    const save = vi.fn()
    const writer = createScrollWriter(save, 10)

    writer.remember('s1', 12.6)
    writer.remember('s2', -5)
    vi.advanceTimersByTime(10)
    expect(save).toHaveBeenCalledWith('s1', 13)
    expect(save).toHaveBeenCalledWith('s2', 0)
  })

  it('does nothing when nothing was remembered', () => {
    vi.useFakeTimers()
    const save = vi.fn()
    const writer = createScrollWriter(save, 10)

    writer.flush()
    vi.advanceTimersByTime(100)
    expect(save).not.toHaveBeenCalled()
  })
})
