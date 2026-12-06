import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isComposerDraftKey,
  isLayoutWidth,
  isQuitHoldMs,
  isQuitMode,
  isThemeMode,
  isUiScale,
  isWindowBounds,
  MAX_DRAFT_CHARS,
  sanitizeComposerDrafts,
  sanitizeShortcuts,
  type UiPrefs,
  type UiPrefsPatch,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

const DEFAULT_PREFS: UiPrefs = { theme: 'dark' }

/**
 * Local UI preferences: theme, whole-page zoom, the two draggable column widths
 * and the composer drafts.
 *
 * 列宽和草稿都放在这里而不是 renderer 的 localStorage：主进程写入是同步落盘的
 * JSON，且 GET_SYNC 能在首帧之前把值交给渲染层，重启后不会先画一帧默认宽度或
 * 空输入框。缩放同理：主进程按它给 webContents 设 zoomFactor，首帧就是用户要的
 * 大小。
 * Pure file storage, no electron imports, so it is unit-testable and usable
 * before app.whenReady.
 */
export class UiPrefsStore {
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'ui.json')) {
    this.storePath = storePath
  }

  get(): UiPrefs {
    if (!existsSync(this.storePath)) return { ...DEFAULT_PREFS }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_PREFS }
      const stored = parsed as Partial<UiPrefs>
      const prefs: UiPrefs = {
        theme: isThemeMode(stored.theme) ? stored.theme : DEFAULT_PREFS.theme,
      }
      // 越界或脏数据当作“没有设置”，让渲染层回落到自己的默认值。
      if (isUiScale(stored.scale)) prefs.scale = stored.scale
      if (isLayoutWidth(stored.sidebarWidth)) prefs.sidebarWidth = stored.sidebarWidth
      if (isLayoutWidth(stored.sidePanelWidth)) prefs.sidePanelWidth = stored.sidePanelWidth
      if (isWindowBounds(stored.windowBounds)) prefs.windowBounds = stored.windowBounds
      if (isQuitMode(stored.quitMode)) prefs.quitMode = stored.quitMode
      if (isQuitHoldMs(stored.quitHoldMs)) prefs.quitHoldMs = stored.quitHoldMs
      // 草稿是整表读出来的：脏键、空文本、超长内容在读取时就被丢掉，
      // 渲染层不需要再防一遍。
      const drafts = sanitizeComposerDrafts(stored.composerDrafts)
      if (Object.keys(drafts).length > 0) prefs.composerDrafts = drafts
      // 快捷键覆盖同样在读取时清洗：非法 id、无法规范的串、互撞的绑定会被丢掉，
      // 菜单和设置页看到的永远是同一份可用配置。
      const shortcuts = sanitizeShortcuts(stored.shortcuts)
      if (Object.keys(shortcuts).length > 0) prefs.shortcuts = shortcuts
      return prefs
    } catch {
      return { ...DEFAULT_PREFS }
    }
  }

  /** 局部更新：只覆盖显式传入且合法的字段。 */
  set(patch: UiPrefsPatch): UiPrefs {
    const current = this.get()
    const next: UiPrefs = { ...current }

    if (patch.theme !== undefined) {
      if (!isThemeMode(patch.theme)) throw new Error('无效的主题模式')
      next.theme = patch.theme
    }
    if (patch.scale !== undefined) {
      if (!isUiScale(patch.scale)) throw new Error('无效的界面缩放')
      next.scale = patch.scale
    }
    if (patch.sidebarWidth !== undefined) {
      if (!isLayoutWidth(patch.sidebarWidth)) throw new Error('无效的会话列表宽度')
      next.sidebarWidth = Math.round(patch.sidebarWidth)
    }
    if (patch.sidePanelWidth !== undefined) {
      if (!isLayoutWidth(patch.sidePanelWidth)) throw new Error('无效的侧栏宽度')
      next.sidePanelWidth = Math.round(patch.sidePanelWidth)
    }
    if (patch.windowBounds !== undefined) {
      if (!isWindowBounds(patch.windowBounds)) throw new Error('无效的窗口尺寸')
      next.windowBounds = {
        width: Math.round(patch.windowBounds.width),
        height: Math.round(patch.windowBounds.height),
      }
    }
    if (patch.quitMode !== undefined) {
      if (!isQuitMode(patch.quitMode)) throw new Error('无效的退出方式')
      next.quitMode = patch.quitMode
    }
    if (patch.quitHoldMs !== undefined) {
      if (!isQuitHoldMs(patch.quitHoldMs)) throw new Error('无效的长按时长')
      next.quitHoldMs = patch.quitHoldMs
    }
    if (patch.shortcuts !== undefined) {
      const shortcuts = sanitizeShortcuts(patch.shortcuts)
      if (Object.keys(shortcuts).length > 0) next.shortcuts = shortcuts
      else delete next.shortcuts
    }
    if (patch.composerDrafts !== undefined) {
      const drafts = sanitizeComposerDrafts(patch.composerDrafts)
      // 一条草稿都不剩时把字段删掉，别在 ui.json 里留一个空对象。
      if (Object.keys(drafts).length > 0) next.composerDrafts = drafts
      else delete next.composerDrafts
    }

    writeJsonFileAtomic(this.storePath, next)
    return next
  }

  /**
   * 单个草稿桶的写入；空文本等于删除这个桶（发送后、会话移除后都走这里）。
   * 读-改-写都在主进程完成，渲染层不需要知道其他桶的内容。
   */
  setComposerDraft(key: string, text: string): void {
    if (!isComposerDraftKey(key)) throw new Error('无效的草稿键')
    const drafts = { ...(this.get().composerDrafts ?? {}) }
    if (text) drafts[key] = text.slice(0, MAX_DRAFT_CHARS)
    else delete drafts[key]
    this.set({ composerDrafts: drafts })
  }
}
