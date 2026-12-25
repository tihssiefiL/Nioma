import { describe, expect, it } from 'vitest'
import type { PageViewState } from '@nioma/protocol'
import { resolvePagePanelFocus } from './page-panel-focus'

function state(overrides: Partial<PageViewState> = {}): PageViewState {
  return {
    sessionId: 's1',
    activePageId: 'page-1',
    tabs: [{ pageId: 'page-1', title: '页面', url: 'https://example.com', loading: false, active: true }],
    url: 'https://example.com',
    title: '页面',
    loading: false,
    open: true,
    focusToken: 1,
    ...overrides,
  }
}

describe('resolvePagePanelFocus', () => {
  it('新页面打开时自动聚焦到页面标签', () => {
    const decision = resolvePagePanelFocus({
      next: state(),
      activeSessionId: 's1',
      previousPageId: null,
      previousToken: 0,
    })
    expect(decision).toMatchObject({ focus: true, pageId: 'page-1', token: 1 })
  })

  it('page_open 同地址复用已有标签时靠 focusToken 再次聚焦', () => {
    const decision = resolvePagePanelFocus({
      next: state({ focusToken: 2 }),
      activeSessionId: 's1',
      previousPageId: 'page-1',
      previousToken: 1,
    })
    expect(decision.focus).toBe(true)
  })

  it('同一页面的普通状态推送（加载完成、标题变化）不会抢走用户当前标签', () => {
    const decision = resolvePagePanelFocus({
      next: state({ title: '新标题', loading: false, focusToken: 2 }),
      activeSessionId: 's1',
      previousPageId: 'page-1',
      previousToken: 2,
    })
    expect(decision.focus).toBe(false)
  })

  it('别的会话打开页面不切换当前会话的面板', () => {
    const decision = resolvePagePanelFocus({
      next: state({ sessionId: 's2', activePageId: 'page-2', focusToken: 9 }),
      activeSessionId: 's1',
      previousPageId: null,
      previousToken: 0,
    })
    expect(decision.focus).toBe(false)
  })

  it('关闭全部标签后复位', () => {
    const decision = resolvePagePanelFocus({
      next: state({ open: false, activePageId: null, focusToken: 0 }),
      activeSessionId: 's1',
      previousPageId: 'page-1',
      previousToken: 2,
    })
    expect(decision).toEqual({ focus: false, pageId: null, token: 0 })
  })
})
