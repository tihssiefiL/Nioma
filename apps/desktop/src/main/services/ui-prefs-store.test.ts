import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_SCROLL_BUCKETS } from '@nioma/protocol'
import { UiPrefsStore } from './ui-prefs-store'

let tempDir: string | null = null

function storePath(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-ui-'))
  return join(tempDir, 'ui.json')
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('UiPrefsStore', () => {
  it('defaults to dark when the file is missing', () => {
    expect(new UiPrefsStore(storePath()).get()).toEqual({ theme: 'dark' })
  })

  it('persists terminal limits together and rejects invalid or inconsistent pairs', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    const limits = { perProject: 8, perWindow: 30 }
    store.set({ terminalTabLimits: limits })
    store.set({ theme: 'light' })
    for (const perProject of [0, -1, 1.5, 31, Infinity]) {
      expect(() => store.set({ terminalTabLimits: { ...limits, perProject } })).toThrow('终端上限')
    }
    expect(new UiPrefsStore(path).get().terminalTabLimits).toEqual(limits)
    writeFileSync(path, JSON.stringify({ terminalTabLimits: { perProject: 3, perWindow: 0 } }))
    expect(store.get().terminalTabLimits).toBeUndefined()
  })

  it('round-trips a valid theme', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ theme: 'light' })).toEqual({ theme: 'light' })
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'light' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ theme: 'light' })
  })

  it('rejects invalid theme values on set', () => {
    const store = new UiPrefsStore(storePath())
    expect(() => store.set({ theme: 'neon' as never })).toThrow('无效的主题模式')
  })

  it('persists the two column widths and keeps unrelated fields intact', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.set({ theme: 'light', sidebarWidth: 300, sidePanelWidth: 520 })
    // 只改宽度时主题不能被重置成默认值。
    expect(store.set({ sidePanelWidth: 420 })).toEqual({
      theme: 'light',
      sidebarWidth: 300,
      sidePanelWidth: 420,
    })
    expect(new UiPrefsStore(path).get()).toEqual({
      theme: 'light',
      sidebarWidth: 300,
      sidePanelWidth: 420,
    })
  })

  it('rounds fractional widths and ignores out-of-range stored values', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ sidebarWidth: 263.6 }).sidebarWidth).toBe(264)
    writeFileSync(path, JSON.stringify({ theme: 'dark', sidebarWidth: 99999, sidePanelWidth: 520 }))
    // 越界值当作“没有设置”，合法的那一个照常读出。
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark', sidePanelWidth: 520 })
  })

  it('stores the page scale and keeps the other prefs', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ scale: 120 })).toEqual({ theme: 'dark', scale: 120 })
    expect(store.set({ theme: 'light' })).toEqual({ theme: 'light', scale: 120 })
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'light', scale: 120 })
  })

  it('rejects out-of-range or fractional scales on set, and ignores them on read', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(() => store.set({ scale: 40 })).toThrow('无效的界面缩放')
    expect(() => store.set({ scale: 260 })).toThrow('无效的界面缩放')
    expect(() => store.set({ scale: 110.5 })).toThrow('无效的界面缩放')
    writeFileSync(path, JSON.stringify({ theme: 'dark', scale: 400 }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('rejects invalid width values on set', () => {
    const store = new UiPrefsStore(storePath())
    expect(() => store.set({ sidebarWidth: 10 })).toThrow('无效的会话列表宽度')
    expect(() => store.set({ sidePanelWidth: Number.NaN })).toThrow('无效的侧栏宽度')
  })

  it('round-trips the window size and keeps unrelated fields intact', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.set({ theme: 'light', windowBounds: { width: 1440, height: 900 } })
    // 只改尺寸时主题不能被重置；重启后读到同一份尺寸。
    expect(store.set({ windowBounds: { width: 1600, height: 1000 } })).toEqual({
      theme: 'light',
      windowBounds: { width: 1600, height: 1000 },
    })
    expect(new UiPrefsStore(path).get()).toEqual({
      theme: 'light',
      windowBounds: { width: 1600, height: 1000 },
    })
  })

  it('rounds fractional window sizes and ignores out-of-range stored values', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ windowBounds: { width: 1440.6, height: 900.4 } }).windowBounds).toEqual({
      width: 1441,
      height: 900,
    })
    writeFileSync(
      path,
      JSON.stringify({ theme: 'dark', windowBounds: { width: 100, height: 900 } }),
    )
    // 越界/脏尺寸当作“没有设置”，回落到出厂窗口大小。
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
    writeFileSync(path, JSON.stringify({ theme: 'dark', windowBounds: 'wide' }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('round-trips the quit mode and hold duration', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ quitMode: 'hold', quitHoldMs: 1500 })).toEqual({
      theme: 'dark',
      quitMode: 'hold',
      quitHoldMs: 1500,
    })
    // 只改时长时退出方式不能被重置成默认。
    expect(store.set({ quitHoldMs: 2000 })).toEqual({
      theme: 'dark',
      quitMode: 'hold',
      quitHoldMs: 2000,
    })
    expect(new UiPrefsStore(path).get()).toEqual({
      theme: 'dark',
      quitMode: 'hold',
      quitHoldMs: 2000,
    })
  })

  it('rejects invalid quit settings on set, and ignores them on read', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(() => store.set({ quitMode: 'press' as never })).toThrow('无效的退出方式')
    expect(() => store.set({ quitHoldMs: 100 })).toThrow('无效的长按时长')
    expect(() => store.set({ quitHoldMs: 9000 })).toThrow('无效的长按时长')
    expect(() => store.set({ quitHoldMs: 1200.5 })).toThrow('无效的长按时长')
    writeFileSync(
      path,
      JSON.stringify({ theme: 'dark', quitMode: 'press', quitHoldMs: 100 }),
    )
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('rejects invalid window sizes on set', () => {
    const store = new UiPrefsStore(storePath())
    expect(() => store.set({ windowBounds: { width: 10, height: 900 } })).toThrow('无效的窗口尺寸')
    expect(() =>
      store.set({ windowBounds: { width: 1440, height: Number.NaN } }),
    ).toThrow('无效的窗口尺寸')
  })

  it('falls back to dark on corrupt or invalid files', () => {
    const path = storePath()
    writeFileSync(path, '{not json')
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
    writeFileSync(path, JSON.stringify({ theme: 'neon' }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
    writeFileSync(path, JSON.stringify(null))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })
  it('persists composer drafts and keeps them across unrelated patches', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.setComposerDraft('new:agent', '半截草稿')
    // 只改主题时草稿不能被顺手抹掉。
    expect(store.set({ theme: 'light' }).composerDrafts).toEqual({ 'new:agent': '半截草稿' })
    expect(new UiPrefsStore(path).get().composerDrafts).toEqual({ 'new:agent': '半截草稿' })
  })

  it('deletes a bucket when its text is emptied and drops the field when none remain', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.setComposerDraft('3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f', '发出去之后清空')
    store.setComposerDraft('3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f', '')
    expect(store.get().composerDrafts).toBeUndefined()
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ theme: 'dark' })
  })

  it('truncates an oversized draft before it reaches the disk', () => {
    const store = new UiPrefsStore(storePath())
    store.setComposerDraft('new:chat', 'x'.repeat(1_200_000))
    expect(store.get().composerDrafts?.['new:chat']?.length).toBe(1_000_000)
  })

  it('rejects an unknown draft key', () => {
    expect(() => new UiPrefsStore(storePath()).setComposerDraft('../x', 'y')).toThrow('无效的草稿键')
  })

  it('ignores junk drafts already on disk', () => {
    const path = storePath()
    writeFileSync(
      path,
      JSON.stringify({
        theme: 'dark',
        composerDrafts: { 'new:agent': 'ok', 'bad key': 'x', 'sess-1': 3, 'sess-2': '' },
      }),
    )
    expect(new UiPrefsStore(path).get().composerDrafts).toEqual({ 'new:agent': 'ok' })
  })

  /**
   * 视图记忆：重启后回到上次在看的项目/会话。
   *
   * 存储层只做形状校验：项目是否被删、会话是否还在，要等渲染层拿到列表才知道，
   * 所以这里只拦住“把 ui.json 当任意键值库用”的脏数据。
   */
  it('round-trips the last view and keeps unrelated fields intact', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    const selection = { mode: 'agent', projectId: 'p1', sessionId: 's1' } as const
    expect(store.set({ theme: 'light', selection })).toEqual({ theme: 'light', selection })
    // 只改其他字段时记忆不能被重置。
    expect(store.set({ scale: 120 })).toEqual({ theme: 'light', scale: 120, selection })
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'light', scale: 120, selection })
  })

  it('stores the empty view (new conversation, chat mode) verbatim', () => {
    const store = new UiPrefsStore(storePath())
    const selection = { mode: 'chat', projectId: null, sessionId: null } as const
    expect(store.set({ selection }).selection).toEqual(selection)
  })

  it('clears the view when the patch passes null', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.set({ selection: { mode: 'agent', projectId: 'p1', sessionId: 's1' } })
    expect(store.set({ selection: null })).toEqual({ theme: 'dark' })
    expect(new UiPrefsStore(path).get().selection).toBeUndefined()
  })

  it('rejects invalid view shapes on set, and ignores them on read', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(() => store.set({ selection: { mode: 'agent' } as never })).toThrow('无效的视图记忆')
    expect(() =>
      store.set({ selection: { mode: 'both', projectId: null, sessionId: null } as never }),
    ).toThrow('无效的视图记忆')
    // 超长/带路径分隔符的 id 不是我们能生成的形状。
    expect(() =>
      store.set({ selection: { mode: 'agent', projectId: '../../etc', sessionId: null } }),
    ).toThrow('无效的视图记忆')

    writeFileSync(
      path,
      JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: 3 } }),
    )
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('round-trips the side panel tab and ignores unknown ones', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ sidePanelTab: 'git' })).toEqual({ theme: 'dark', sidePanelTab: 'git' })
    expect(new UiPrefsStore(path).get().sidePanelTab).toBe('git')
    expect(() => store.set({ sidePanelTab: 'preview' as never })).toThrow('无效的侧栏标签')
    writeFileSync(path, JSON.stringify({ theme: 'dark', sidePanelTab: 'preview' }))
    expect(new UiPrefsStore(path).get().sidePanelTab).toBeUndefined()
  })

  it('round-trips the window state and rejects unknown ones', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ windowState: 'maximized' }).windowState).toBe('maximized')
    expect(new UiPrefsStore(path).get().windowState).toBe('maximized')
    // 只是折叠/还原状态切换时，尺寸不能被重置。
    store.set({ windowBounds: { width: 1440, height: 900 } })
    expect(store.set({ windowState: 'normal' }).windowBounds).toEqual({ width: 1440, height: 900 })
    expect(() => store.set({ windowState: 'zoomed' as never })).toThrow('无效的窗口状态')
    writeFileSync(path, JSON.stringify({ theme: 'dark', windowState: 'zoomed' }))
    expect(new UiPrefsStore(path).get().windowState).toBeUndefined()
  })

  it('round-trips the collapsed state and the git change view', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ sidePanelCollapsed: true, gitChangeView: 'tree' })).toEqual({
      theme: 'dark',
      sidePanelCollapsed: true,
      gitChangeView: 'tree',
    })
    expect(new UiPrefsStore(path).get()).toEqual({
      theme: 'dark',
      sidePanelCollapsed: true,
      gitChangeView: 'tree',
    })
    expect(() => store.set({ gitChangeView: 'grid' as never })).toThrow('无效的改动视图')
    writeFileSync(path, JSON.stringify({ theme: 'dark', sidePanelCollapsed: 'yes', gitChangeView: 'grid' }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('round-trips the notification placement and drops bad values', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ notifyPlacement: 'bottom-left' })).toEqual({ theme: 'dark', notifyPlacement: 'bottom-left' })
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark', notifyPlacement: 'bottom-left' })
    expect(() => store.set({ notifyPlacement: 'center' as never })).toThrow('无效的通知位置')
    writeFileSync(path, JSON.stringify({ theme: 'dark', notifyPlacement: 'middle' }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('round-trips the notification duration and drops bad values', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ notifyDurationMs: 15000 })).toEqual({ theme: 'dark', notifyDurationMs: 15000 })
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark', notifyDurationMs: 15000 })
    expect(() => store.set({ notifyDurationMs: 2000 })).toThrow('无效的通知展示时长')
    writeFileSync(path, JSON.stringify({ theme: 'dark', notifyDurationMs: 'soon' }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })

  it('stores file preview tabs and rebuilds nothing it cannot trust', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    const tabs = [
      { kind: 'project' as const, projectId: 'p1', path: 'src/index.ts' },
      { kind: 'generated' as const, sessionId: 's1', path: 'shots/a.png' },
    ]
    expect(store.set({ previewTabs: tabs }).previewTabs).toEqual(tabs)
    expect(new UiPrefsStore(path).get().previewTabs).toEqual(tabs)

    // 附件/引用标签不在存盘形状里；重复项、绝对路径、越界路径一律丢掉。
    expect(
      store.set({
        previewTabs: [
          ...tabs,
          { kind: 'project', projectId: 'p1', path: 'src/index.ts' },
          { kind: 'attachment', sessionId: 's1', path: 'x.png' } as never,
          { kind: 'project', projectId: 'p1', path: '/etc/passwd' },
          { kind: 'project', projectId: 'p1', path: '../outside.txt' },
          { kind: 'project', projectId: 'p1', path: 'a//b.ts' },
          { kind: 'generated', path: 'orphan.png' },
        ],
      }).previewTabs,
    ).toEqual(tabs)

    expect(store.set({ previewTabs: null }).previewTabs).toBeUndefined()
  })

  it('stores one scroll position per session and drops junk rows', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.setScrollPosition('3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f', 1200.4)
    store.setScrollPosition('a1b2c3d4-0000-4000-8000-000000000001', 0)
    expect(new UiPrefsStore(path).get().scrollPositions).toEqual({
      '3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f': 1200,
      'a1b2c3d4-0000-4000-8000-000000000001': 0,
    })

    // 非法偏移直接忽略（滚动位置丢了只会从头读，不值得报错打断滚动）。
    store.setScrollPosition('3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f', Number.NaN)
    expect(store.get().scrollPositions?.['3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f']).toBe(1200)

    // null = 用户就停在底部：这条记录直接删掉，下次打开自然回到底部。
    store.setScrollPosition('3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f', null)
    expect(store.get().scrollPositions).toEqual({
      'a1b2c3d4-0000-4000-8000-000000000001': 0,
    })

    // 键必须是会话 id 形状：脏键不能把 ui.json 当成任意键值库。
    expect(() => store.setScrollPosition('../etc/passwd', 10)).toThrow('无效的会话 id')
    expect(() => store.setScrollPosition('new:agent', 10)).toThrow('无效的会话 id')
  })

  it('keeps at most MAX_SCROLL_BUCKETS sessions, dropping the oldest writes', () => {
    const store = new UiPrefsStore(storePath())
    for (let index = 0; index < MAX_SCROLL_BUCKETS + 5; index += 1) {
      store.setScrollPosition(`sess-${index}`, index)
    }
    const positions = store.get().scrollPositions ?? {}
    expect(Object.keys(positions)).toHaveLength(MAX_SCROLL_BUCKETS)
    // 最早写进去的那几个被挤掉了，最近写过的还在。
    expect(positions['sess-0']).toBeUndefined()
    expect(positions[`sess-${MAX_SCROLL_BUCKETS + 4}`]).toBe(MAX_SCROLL_BUCKETS + 4)
  })

  it('clears scroll positions with an explicit null', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    store.setScrollPosition('sess-1', 40)
    expect(store.set({ scrollPositions: null }).scrollPositions).toBeUndefined()
    expect(new UiPrefsStore(path).get().scrollPositions).toBeUndefined()
  })

  it('keeps the field when deleting a session that has no record', () => {
    const store = new UiPrefsStore(storePath())
    store.setScrollPosition('sess-1', 40)
    store.setScrollPosition('sess-2', null)
    expect(store.get().scrollPositions).toEqual({ 'sess-1': 40 })
  })

  it('round-trips the window position and rejects half a coordinate', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(
      store.set({ windowBounds: { width: 1440, height: 900, x: -1680, y: 40 } }).windowBounds,
    ).toEqual({ width: 1440, height: 900, x: -1680, y: 40 })
    expect(new UiPrefsStore(path).get().windowBounds).toEqual({
      width: 1440,
      height: 900,
      x: -1680,
      y: 40,
    })

    // 只给 x 不给 y：写入时视为非法（主进程只会两个一起存）。
    expect(() => store.set({ windowBounds: { width: 1200, height: 800, x: 10 } })).toThrow(
      '无效的窗口尺寸',
    )
    // 但读到半截坐标时保留尺寸、丢掉坐标：窗口位置丢了不值得连尺寸一起丢。
    writeFileSync(path, JSON.stringify({ theme: 'dark', windowBounds: { width: 1200, height: 800, x: 10 } }))
    expect(new UiPrefsStore(path).get().windowBounds).toEqual({ width: 1200, height: 800 })
    expect(() =>
      store.set({ windowBounds: { width: 1200, height: 800, x: Number.NaN, y: 0 } }),
    ).toThrow('无效的窗口尺寸')
    expect(() =>
      store.set({ windowBounds: { width: 1200, height: 800, x: 400_000, y: 0 } }),
    ).toThrow('无效的窗口尺寸')
  })
})

it('restores file identities with the draft and removes obsolete bindings', () => {
  const path = storePath()
  const store = new UiPrefsStore(path)
  const image = { token: '@「title.png」', attachmentId: 'a1' }
  const folder = { token: '@「src」', path: '/project/src', dir: true }
  store.setComposerDraft('s1', image.token + folder.token, [image, folder])
  expect(new UiPrefsStore(path).get().composerDraftFiles).toEqual({ s1: [image, folder] })
  store.setComposerDraft('s1', image.token)
  expect(store.get().composerDraftFiles).toEqual({ s1: [image] })
  store.setComposerDraft('s1', '')
  expect(store.get().composerDraftFiles).toBeUndefined()
})
