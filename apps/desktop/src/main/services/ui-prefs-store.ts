import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  isComposerDraftKey,
  isGitChangeView,
  isNotificationPlacement,
  isNotifyDurationMs,
  isLayoutWidth,
  isQuitHoldMs,
  isQuitMode,
  isScrollTop,
  isSelectionRestore,
  isSidePanelTab,
  isTerminalHeight,
  isTerminalTabLimits,
  isThemeMode,
  isUiScale,
  isWindowBounds,
  isWindowSize,
  isWindowState,
  MAX_DRAFT_CHARS,
  MAX_SCROLL_BUCKETS,
  sanitizeComposerDrafts,
  sanitizePreviewTabs,
  sanitizeScrollAnchors,
  sanitizeScrollPositions,
  type ScrollAnchorRecord,
  sanitizeShortcuts,
  sanitizeTerminalShellPrefs,
  type DraftFileRef,
  type UiPrefs,
  type UiPrefsPatch,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import type { ProtectedFileStorage } from '../storage/protected-file-storage'
import { writeJsonFileAtomic } from '../storage/safe-file'

// 只保留正文仍在使用的标识。路径在恢复时还要对照会话的只读引用重新核对。
function draftFiles(drafts: Record<string, string>, raw: unknown): Record<string, DraftFileRef[]> | undefined {
  if (!raw || typeof raw !== 'object') return
  const result: Record<string, DraftFileRef[]> = {}
  for (const [key, text] of Object.entries(drafts)) {
    const entries = (raw as Record<string, unknown>)[key]
    if (!Array.isArray(entries) || !text.includes('@「')) continue
    const refs: DraftFileRef[] = []
    for (const entry of entries.slice(0, 256)) {
      if (!entry || typeof entry.token !== 'string' || !/^@「[^「」\r\n]{1,512}」$/.test(entry.token)) continue
      const { token, attachmentId, path, dir } = entry
      if (!text.includes(token)) continue
      if (typeof attachmentId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(attachmentId)) {
        refs.push({ token, attachmentId })
      } else if (typeof path === 'string' && path.length <= 4096 && typeof dir === 'boolean') {
        refs.push({ token, path, dir })
      }
    }
    result[key] = refs
  }
  return Object.keys(result).length ? result : undefined
}

const DEFAULT_PREFS: UiPrefs = { theme: 'dark' }

/**
 * Local UI preferences: theme, whole-page zoom, the two draggable column widths,
 * the composer drafts and the last view (mode + project + session).
 *
 * 列宽和草稿都放在这里而不是 renderer 的 localStorage：主进程写入是同步落盘的
 * JSON，且 GET_SYNC 能在首帧之前把值交给渲染层，重启后不会先画一帧默认宽度或
 * 空输入框。缩放同理：主进程按它给 webContents 设 zoomFactor，首帧就是用户要的
 * 大小。视图记忆第 1 帧就要用（否则会先选中默认项目/会话再跳一次），走同一条路。
 * Pure file storage, no electron imports, so it is unit-testable and usable
 * before app.whenReady.
 */
export class UiPrefsStore {
  private readonly storePath: string
  private readonly storage: ProtectedFileStorage | undefined
  private loadError: Error | null = null

  constructor(
    storePath: string = join(getConfigDir(), 'ui.json'),
    storage?: ProtectedFileStorage,
  ) {
    this.storePath = storePath
    this.storage = storage
  }

  /**
   * 加密模式下读取失败（密钥不可用/损坏/blocked）记录错误并返回空，
   * 后续 set 显式拒绝，绝不把默认值覆盖回原密文。
   * 隔离实验首次启动若只有旧明文 ui.json，仅在密钥可用时导入为密文并清理明文文件。
   */
  private readRaw(): unknown {
    if (this.storage) {
      try {
        let parsed = this.storage.readJsonOrNull<unknown>('ui.json')
        if (parsed === null && this.storage.mode === 'encrypted' && existsSync(this.storePath)) {
          const legacy = JSON.parse(readFileSync(this.storePath, 'utf8')) as unknown
          this.storage.writeJson('ui.json', legacy)
          try {
            unlinkSync(this.storePath)
          } catch {
            /* 明文旧文件删除失败不改变已写入的密文权威 */
          }
          parsed = legacy
        }
        this.loadError = null
        return parsed
      } catch (error) {
        this.loadError = error instanceof Error ? error : new Error(String(error))
        return null
      }
    }
    if (!existsSync(this.storePath)) return null
    try {
      return JSON.parse(readFileSync(this.storePath, 'utf8')) as unknown
    } catch {
      return null
    }
  }

  get(): UiPrefs {
    const parsed = this.readRaw()
    if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_PREFS }
    try {
      const stored = parsed as Partial<UiPrefs>
      const prefs: UiPrefs = {
        theme: isThemeMode(stored.theme) ? stored.theme : DEFAULT_PREFS.theme,
      }
      // 越界或脏数据当作“没有设置”，让渲染层回落到自己的默认值。
      if (isTerminalTabLimits(stored.terminalTabLimits)) prefs.terminalTabLimits = stored.terminalTabLimits
      if (isUiScale(stored.scale)) prefs.scale = stored.scale
      if (isLayoutWidth(stored.sidebarWidth)) prefs.sidebarWidth = stored.sidebarWidth
      if (isLayoutWidth(stored.sidePanelWidth)) prefs.sidePanelWidth = stored.sidePanelWidth
      // 窗口尺寸/位置：坐标坏了就只留尺寸（`unknown` 局部变量，避免类型守卫
      // 在否定分支里把值收窄成 never）。
      const storedBounds: unknown = stored.windowBounds
      if (isWindowBounds(storedBounds)) prefs.windowBounds = storedBounds
      else if (isWindowSize(storedBounds)) {
        prefs.windowBounds = { width: storedBounds.width, height: storedBounds.height }
      }
      if (isQuitMode(stored.quitMode)) prefs.quitMode = stored.quitMode
      if (isWindowState(stored.windowState)) prefs.windowState = stored.windowState
      if (isQuitHoldMs(stored.quitHoldMs)) prefs.quitHoldMs = stored.quitHoldMs
      // 草稿是整表读出来的：脏键、空文本、超长内容在读取时就被丢掉，
      // 渲染层不需要再防一遍。
      const drafts = sanitizeComposerDrafts(stored.composerDrafts)
      if (Object.keys(drafts).length > 0) prefs.composerDrafts = drafts
      const files = draftFiles(drafts, stored.composerDraftFiles)
      if (files) prefs.composerDraftFiles = files
      // 快捷键覆盖同样在读取时清洗：非法 id、无法规范的串、互撞的绑定会被丢掉，
      // 菜单和设置页看到的永远是同一份可用配置。
      const shortcuts = sanitizeShortcuts(stored.shortcuts)
      if (Object.keys(shortcuts).length > 0) prefs.shortcuts = shortcuts
      // 视图记忆只做形状校验：项目/会话是否还存在得等渲染层拿到列表才知道，
      // 这里拦的是“把 ui.json 当任意键值库用”的脏数据。
      if (isSelectionRestore(stored.selection)) prefs.selection = stored.selection
      if (isSidePanelTab(stored.sidePanelTab)) prefs.sidePanelTab = stored.sidePanelTab
      if (typeof stored.sidePanelCollapsed === 'boolean') {
        prefs.sidePanelCollapsed = stored.sidePanelCollapsed
      }
      if (isGitChangeView(stored.gitChangeView)) prefs.gitChangeView = stored.gitChangeView
      if (isNotificationPlacement(stored.notifyPlacement)) prefs.notifyPlacement = stored.notifyPlacement
      if (isNotifyDurationMs(stored.notifyDurationMs)) prefs.notifyDurationMs = stored.notifyDurationMs
      const previewTabs = sanitizePreviewTabs(stored.previewTabs)
      if (previewTabs.length > 0) prefs.previewTabs = previewTabs
      const scrollPositions = sanitizeScrollPositions(stored.scrollPositions)
      if (Object.keys(scrollPositions).length > 0) prefs.scrollPositions = scrollPositions
      const scrollAnchors = sanitizeScrollAnchors(stored.scrollAnchors)
      if (Object.keys(scrollAnchors).length > 0) prefs.scrollAnchors = scrollAnchors
      if (isTerminalHeight(stored.terminalHeight)) prefs.terminalHeight = stored.terminalHeight
      const terminalShell = sanitizeTerminalShellPrefs(stored.terminalShell)
      if (Object.keys(terminalShell).length > 0) prefs.terminalShell = terminalShell
      return prefs
    } catch {
      return { ...DEFAULT_PREFS }
    }
  }

  /** 局部更新：只覆盖显式传入且合法的字段。 */
  set(patch: UiPrefsPatch): UiPrefs {
    const current = this.get()
    const next: UiPrefs = { ...current }

    if (patch.terminalTabLimits !== undefined) {
      if (!isTerminalTabLimits(patch.terminalTabLimits)) throw new Error('终端上限必须是正整数，单个项目的上限不能超过整个窗口')
      const { perProject, perWindow } = patch.terminalTabLimits
      next.terminalTabLimits = { perProject, perWindow }
    }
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
      // 校验已保证坐标要么都在要么都不在。
      next.windowBounds = {
        width: Math.round(patch.windowBounds.width),
        height: Math.round(patch.windowBounds.height),
        ...(patch.windowBounds.x !== undefined && patch.windowBounds.y !== undefined
          ? { x: Math.round(patch.windowBounds.x), y: Math.round(patch.windowBounds.y) }
          : {}),
      }
    }
    if (patch.quitMode !== undefined) {
      if (!isQuitMode(patch.quitMode)) throw new Error('无效的退出方式')
      next.quitMode = patch.quitMode
    }
    if (patch.windowState !== undefined) {
      if (!isWindowState(patch.windowState)) throw new Error('无效的窗口状态')
      next.windowState = patch.windowState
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
      const files = draftFiles(drafts, patch.composerDraftFiles ?? current.composerDraftFiles)
      if (files) next.composerDraftFiles = files
      else delete next.composerDraftFiles
    }
    if (patch.selection !== undefined) {
      if (patch.selection === null) delete next.selection
      else if (!isSelectionRestore(patch.selection)) throw new Error('无效的视图记忆')
      else next.selection = patch.selection
    }
    if (patch.sidePanelTab !== undefined) {
      if (!isSidePanelTab(patch.sidePanelTab)) throw new Error('无效的侧栏标签')
      next.sidePanelTab = patch.sidePanelTab
    }
    if (patch.sidePanelCollapsed !== undefined) {
      if (typeof patch.sidePanelCollapsed !== 'boolean') throw new Error('无效的侧栏折叠状态')
      next.sidePanelCollapsed = patch.sidePanelCollapsed
    }
    if (patch.gitChangeView !== undefined) {
      if (!isGitChangeView(patch.gitChangeView)) throw new Error('无效的改动视图')
      next.gitChangeView = patch.gitChangeView
    }
    if (patch.notifyPlacement !== undefined) {
      if (!isNotificationPlacement(patch.notifyPlacement)) throw new Error('无效的通知位置')
      next.notifyPlacement = patch.notifyPlacement
    }
    if (patch.notifyDurationMs !== undefined) {
      if (!isNotifyDurationMs(patch.notifyDurationMs)) throw new Error('无效的通知展示时长')
      next.notifyDurationMs = patch.notifyDurationMs
    }
    if (patch.previewTabs !== undefined) {
      if (patch.previewTabs === null) delete next.previewTabs
      else {
        const previewTabs = sanitizePreviewTabs(patch.previewTabs)
        // 一个标签都不剩时删字段，别在 ui.json 里留空数组。
        if (previewTabs.length > 0) next.previewTabs = previewTabs
        else delete next.previewTabs
      }
    }
    if (patch.scrollPositions !== undefined) {
      if (patch.scrollPositions === null) delete next.scrollPositions
      else {
        const positions = sanitizeScrollPositions(patch.scrollPositions)
        if (Object.keys(positions).length > 0) next.scrollPositions = positions
        else delete next.scrollPositions
      }
    }
    if (patch.scrollAnchors !== undefined) {
      if (patch.scrollAnchors === null) delete next.scrollAnchors
      else {
        const anchors = sanitizeScrollAnchors(patch.scrollAnchors)
        if (Object.keys(anchors).length > 0) next.scrollAnchors = anchors
        else delete next.scrollAnchors
      }
    }
    if (patch.terminalHeight !== undefined) {
      if (!isTerminalHeight(patch.terminalHeight)) throw new Error('无效的终端面板高度')
      next.terminalHeight = patch.terminalHeight
    }
    if (patch.terminalShell !== undefined) {
      if (patch.terminalShell === null) delete next.terminalShell
      else {
        const shell = sanitizeTerminalShellPrefs(patch.terminalShell)
        if (Object.keys(shell).length > 0) next.terminalShell = shell
        else delete next.terminalShell
      }
    }

    if (this.storage) {
      if (this.loadError) {
        throw new Error(`无法保存界面设置：${this.loadError.message}`)
      }
      this.storage.writeJson('ui.json', next)
    } else {
      writeJsonFileAtomic(this.storePath, next)
    }
    return next
  }

  /**
   * 单个草稿桶的写入；空文本等于删除这个桶（发送后、会话移除后都走这里）。
   * 读-改-写都在主进程完成，渲染层不需要知道其他桶的内容。
   */
  setComposerDraft(key: string, text: string, files?: unknown): void {
    if (!isComposerDraftKey(key)) throw new Error('无效的草稿键')
    const prefs = this.get()
    const drafts = { ...prefs.composerDrafts }
    if (text) drafts[key] = text.slice(0, MAX_DRAFT_CHARS)
    else delete drafts[key]
    const bindings = { ...prefs.composerDraftFiles, ...(files === undefined ? {} : { [key]: files }) }
    this.set({ composerDrafts: drafts, composerDraftFiles: draftFiles(drafts, bindings) ?? {} })
  }

  /**
   * 单个会话的阅读位置；`null` 表示删除这条记录（用户就停在底部）。
   *
   * 先删后插，让“最近写过的会话”排在最后：桶数超出上限时丢的是最早那批，
   * 也就是再也不打开的老会话。非法偏移直接忽略而不是报错——滚动位置丢了
   * 只会让下次从顶部开始读，不值得打断用户。
   */
  /**
   * 单个会话的阅读锚点（消息 id + 视口偏移）；`null` 删除。容量与像素位置共用
   * MAX_SCROLL_BUCKETS，超出时丢最早写入的会话，写入成功的重新排到末尾。
   */
  setScrollAnchor(sessionId: string, anchor: ScrollAnchorRecord | null): void {
    if (!isComposerDraftKey(sessionId) || sessionId.startsWith('new:')) {
      throw new Error('无效的会话 id')
    }
    const anchors = { ...(this.get().scrollAnchors ?? {}) }
    if (anchor === null) {
      if (!(sessionId in anchors)) return
      delete anchors[sessionId]
    } else {
      const sanitized = sanitizeScrollAnchors({ [sessionId]: anchor })
      const clean = sanitized[sessionId]
      if (!clean) return
      delete anchors[sessionId]
      anchors[sessionId] = clean
      const ids = Object.keys(anchors)
      for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_SCROLL_BUCKETS))) {
        delete anchors[stale]
      }
    }
    this.set({ scrollAnchors: anchors })
  }

  setScrollPosition(sessionId: string, top: number | null): void {
    if (!isComposerDraftKey(sessionId) || sessionId.startsWith('new:')) {
      throw new Error('无效的会话 id')
    }

    const positions = { ...(this.get().scrollPositions ?? {}) }
    if (top === null) {
      if (!(sessionId in positions)) return
      delete positions[sessionId]
    } else {
      if (!isScrollTop(top)) return
      delete positions[sessionId]
      positions[sessionId] = Math.round(top)
      const ids = Object.keys(positions)
      for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_SCROLL_BUCKETS))) {
        delete positions[stale]
      }
    }
    this.set({ scrollPositions: positions })
  }
}
