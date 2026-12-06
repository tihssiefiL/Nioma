import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
    store.setComposerDraft('new:chat', 'x'.repeat(200_000))
    expect(store.get().composerDrafts?.['new:chat']?.length).toBe(64_000)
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
})
