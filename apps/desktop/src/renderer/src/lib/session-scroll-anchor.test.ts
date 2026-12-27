import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createScrollWriter,
  flushScroll,
  forgetScrollPosition,
  hasLegacyScrollPosition,
  rememberScrollAnchor,
  rememberScrollPosition,
  resetScrollTablesForTests,
  scrollAnchorFor,
  scrollPositionFor,
} from './session-scroll'

describe('createScrollWriter 锚点与像素兼容', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('同一会话连续滚动只写最后一次锚点', () => {
    vi.useFakeTimers()
    const save = vi.fn()
    const saveAnchor = vi.fn()
    const writer = createScrollWriter(save, 400, saveAnchor)
    writer.rememberAnchor('s1', { messageId: 'm1', offset: -10, nearBottom: false, layoutVersion: 'v1', scrollTop: 100, updatedAt: 1 })
    writer.rememberAnchor('s1', { messageId: 'm2', offset: -20, nearBottom: false, layoutVersion: 'v1', scrollTop: 200, updatedAt: 2 })
    expect(saveAnchor).not.toHaveBeenCalled()
    vi.advanceTimersByTime(400)
    expect(saveAnchor).toHaveBeenCalledTimes(1)
    expect(saveAnchor.mock.calls[0]?.[1]).toMatchObject({ messageId: 'm2', scrollTop: 200 })
    expect(save).not.toHaveBeenCalled()
  })

  it('没有锚点通道时退回像素写入', () => {
    vi.useFakeTimers()
    const save = vi.fn()
    const writer = createScrollWriter(save, 10)
    writer.rememberAnchor('s1', { messageId: 'm1', offset: 0, nearBottom: false, layoutVersion: 'v1', scrollTop: 42, updatedAt: 1 })
    vi.advanceTimersByTime(10)
    expect(save).toHaveBeenCalledWith('s1', 42)
  })

  it('写入 null 表示停在底部，触发删除', () => {
    vi.useFakeTimers()
    const saveAnchor = vi.fn()
    const writer = createScrollWriter(vi.fn(), 10, saveAnchor)
    writer.rememberAnchor('s1', null)
    vi.advanceTimersByTime(10)
    expect(saveAnchor).toHaveBeenCalledWith('s1', null)
  })
})

describe('锚点内存表与旧像素回退', () => {
  const originalWindow = globalThis.window

  beforeEach(() => {
    resetScrollTablesForTests()
    vi.stubGlobal('window', {
      nioma: {
        ui: {
          bootstrap: () => ({
            scrollPositions: { legacySession: 320 },
            scrollAnchors: {
              anchored: {
                messageId: 'm-anchor',
                offset: -24,
                nearBottom: false,
                layoutVersion: '800:1100',
                scrollTop: 1200,
                updatedAt: 10,
              },
            },
          }),
          setScroll: undefined,
          setScrollAnchor: undefined,
        },
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (originalWindow) vi.stubGlobal('window', originalWindow)
    resetScrollTablesForTests()
  })

  it('优先返回锚点；旧像素记录作为回退', () => {
    expect(scrollAnchorFor('anchored')).toMatchObject({ messageId: 'm-anchor', offset: -24 })
    expect(scrollPositionFor('anchored')).toBe(1200)
    expect(scrollPositionFor('legacySession')).toBe(320)
    expect(hasLegacyScrollPosition('legacySession')).toBe(true)
    expect(hasLegacyScrollPosition('anchored')).toBe(false)
  })

  it('写锚点后清掉旧像素；贴近底部写 null 同时清两份', () => {
    rememberScrollAnchor('legacySession', {
      messageId: 'm1',
      offset: 12,
      nearBottom: false,
      layoutVersion: 'v1',
      scrollTop: 400,
    })
    expect(scrollAnchorFor('legacySession')?.messageId).toBe('m1')
    expect(scrollPositionFor('legacySession')).toBe(400)
    // 旧接口写的像素不再覆盖新锚点
    rememberScrollPosition('legacySession', 50)
    expect(scrollAnchorFor('legacySession')?.messageId).toBe('m1')
    expect(scrollPositionFor('legacySession')).toBe(400)
  })

  it('会话删除/忘掉位置清除锚点与像素', () => {
    forgetScrollPosition('anchored')
    expect(scrollAnchorFor('anchored')).toBeUndefined()
    expect(scrollPositionFor('anchored')).toBeUndefined()
    flushScroll()
  })

  it('锚点表容量有界（最多 100 个会话，超出的最早会话被淘汰）', () => {
    resetScrollTablesForTests()
    vi.stubGlobal('window', {})
    for (let i = 0; i < 120; i += 1) {
      rememberScrollAnchor(`sess-${i}`, {
        messageId: `m-${i}`,
        offset: 0,
        nearBottom: false,
        layoutVersion: 'v1',
        scrollTop: i,
      })
    }
    expect(scrollAnchorFor('sess-0')).toBeUndefined()
    expect(scrollAnchorFor('sess-119')?.messageId).toBe('m-119')
  })
})
