import { describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import {
  draftsAtom,
  restoreComposerDraftAtom,
  DEFAULT_SIDE_PANEL_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MAX_SIDE_PANEL_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MIN_SIDE_PANEL_WIDTH,
  clampSidePanelWidth,
  clampSidebarWidth,
} from './ui-atoms'

describe('clampSidePanelWidth', () => {
  it('keeps a normal width on a roomy viewport', () => {
    expect(clampSidePanelWidth(460, 1440)).toBe(460)
  })

  it('never drops below the minimum', () => {
    expect(clampSidePanelWidth(120, 1440)).toBe(MIN_SIDE_PANEL_WIDTH)
  })

  it('never exceeds the configured maximum', () => {
    expect(clampSidePanelWidth(4000, 2400)).toBe(MAX_SIDE_PANEL_WIDTH)
  })

  it('leaves room for the conversation when the window is narrow', () => {
    // 900 宽的窗口：最多 520（900 - 380 对话区），仍高于最小宽度。
    expect(clampSidePanelWidth(600, 900)).toBe(520)
    // 660 宽的窗口：连最小宽度都保不住对话区，此时退到最小宽度。
    expect(clampSidePanelWidth(600, 660)).toBe(MIN_SIDE_PANEL_WIDTH)
  })

  it('keeps a 360 default even when the sidebar consumes 220 of a 1200 window', () => {
    expect(clampSidePanelWidth(DEFAULT_SIDE_PANEL_WIDTH, 1200 - 220)).toBe(DEFAULT_SIDE_PANEL_WIDTH)
  })

  it('rounds fractional drags and recovers from junk stored values', () => {
    expect(clampSidePanelWidth(412.6, 1440)).toBe(413)
    expect(clampSidePanelWidth(Number.NaN, 1440)).toBe(DEFAULT_SIDE_PANEL_WIDTH)
  })
})

describe('clampSidebarWidth', () => {
  it('keeps a normal width on a roomy viewport', () => {
    expect(clampSidebarWidth(300, 1440)).toBe(300)
  })

  it('respects the minimum and maximum', () => {
    expect(clampSidebarWidth(80, 1440)).toBe(MIN_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(900, 1440)).toBe(MAX_SIDEBAR_WIDTH)
  })

  it('shrinks on a narrow window so the conversation keeps its room', () => {
    // 1000 宽：最多 300；900 宽：最多 200，已低于最小宽度，退到最小宽度。
    expect(clampSidebarWidth(400, 1000)).toBe(300)
    expect(clampSidebarWidth(400, 900)).toBe(MIN_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(400, 820)).toBe(MIN_SIDEBAR_WIDTH)
  })

  it('keeps the minimum wide enough for the brand row', () => {
    // 品牌行（Nioma 标识 + Agent/Chat 切换）实测约 184px，加左右各 14px 内边距
    // 约需 212px；低于它 Chat 按钮会被顶出侧栏右边框。行尾三个 26px 按钮（星标 /
    // 归档 / 移除）在 216 时还留约 78px 给标题，够放省略后的五六字。
    expect(MIN_SIDEBAR_WIDTH).toBeGreaterThanOrEqual(212)
    expect(MIN_SIDEBAR_WIDTH).toBeLessThanOrEqual(DEFAULT_SIDEBAR_WIDTH)
  })

  it('rounds fractional drags and recovers from junk values', () => {
    expect(clampSidebarWidth(263.4, 1440)).toBe(263)
    expect(clampSidebarWidth(Number.NaN, 1440)).toBe(DEFAULT_SIDEBAR_WIDTH)
  })
})

describe('restoreComposerDraftAtom', () => {
  // 顾问咨询阶段按停止 = 这一轮没起跑：话要还回输入框，而不是随回显一起消失。
  it('puts the unsent text back into its bucket', () => {
    const store = getDefaultStore()
    store.set(draftsAtom, {})
    store.set(restoreComposerDraftAtom, { key: 'sess-1', value: '装个 nginx' })
    expect(store.get(draftsAtom)['sess-1']).toBe('装个 nginx')
  })

  it('never overwrites text the user already typed', () => {
    const store = getDefaultStore()
    store.set(draftsAtom, { 'sess-1': '下一句' })
    store.set(restoreComposerDraftAtom, { key: 'sess-1', value: '装个 nginx' })
    expect(store.get(draftsAtom)['sess-1']).toBe('下一句')
  })

  it('writes nothing for an empty value', () => {
    const store = getDefaultStore()
    store.set(draftsAtom, {})
    store.set(restoreComposerDraftAtom, { key: 'sess-1', value: '' })
    expect(store.get(draftsAtom)['sess-1']).toBeUndefined()
  })
})
