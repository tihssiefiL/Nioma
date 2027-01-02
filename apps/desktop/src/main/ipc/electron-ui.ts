import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron'
import {
  clampUiScale,
  DEFAULT_UI_SCALE,
  isComposerDraftKey,
  sanitizeScrollAnchors,
  UI_IPC,
} from '@nioma/protocol'
import type { UiBootstrap, UiPrefs, UiPrefsPatch } from '@nioma/protocol'
import type { UiPrefsStore } from '../services/ui-prefs-store'

/** Keep native dialogs (project import etc.) in sync with the chosen theme. */
export function applyNativeTheme(mode: UiPrefs['theme']): void {
  nativeTheme.themeSource = mode
}

export function resolveTheme(): 'dark' | 'light' {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

/** 存储里没有 scale 时按出厂缩放处理，读和写都走这一个入口。 */
export function currentUiScale(store: UiPrefsStore): number {
  return store.get().scale ?? DEFAULT_UI_SCALE
}

/**
 * 把缩放应用到每个窗口的 webContents。
 *
 * 用 Chromium 自己的页面缩放而不是 CSS：布局视口会跟着等比缩小，百分比宽度、
 * fixed 定位、鼠标坐标和滚动条都由引擎统一处理，不会出现内容溢出窗口。
 */
export function applyUiScale(scale: number): void {
  const factor = clampUiScale(scale) / 100
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.setZoomFactor(factor)
  }
}

/** 偏好变了就推给所有窗口，让设置页和菜单栏的调整永远显示同一个值。 */
export function broadcastUiPrefs(prefs: UiPrefs): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(UI_IPC.CHANGED, prefs)
  }
}

/** 落盘 + 应用 + 广播；设置页按钮和菜单栏共用这条路径。 */
export function setUiScale(store: UiPrefsStore, scale: number): UiPrefs {
  const next = store.set({ scale: clampUiScale(scale) })
  applyUiScale(currentUiScale(store))
  broadcastUiPrefs(next)
  return next
}

/** 菜单栏 ⌘+ / ⌘-：在当前值上加减一个步长，夹在合法范围内。 */
export function stepUiScale(store: UiPrefsStore, delta: number): UiPrefs {
  return setUiScale(store, currentUiScale(store) + delta)
}

/**
 * 快捷键改了就重建菜单栏加速键：菜单是唯一注册点，重建后立即生效，
 * 不需要重启，也不会出现“设置页显示 ⌘J、实际还是 ⌘N”的分叉。
 */
export interface UiIpcHooks {
  onShortcutsChanged?: () => void
  onRecordingChanged?: (recording: boolean) => void
  /**
   * 落盘前的最后一道闸：全局唤起这类键由系统注册，注册不上就不能存。
   * 抛错即拒绝保存，渲染层会把消息显示出来，旧设置原样保留。
   */
  beforeShortcutsChange?: (shortcuts: Record<string, string>) => void
}

export function registerUiIpc(store: UiPrefsStore, hooks: UiIpcHooks = {}): void {
  ipcMain.handle(UI_IPC.GET, (): UiPrefs => store.get())

  ipcMain.handle(UI_IPC.SET, (_event, patch: unknown): UiPrefs => {
    if (typeof patch !== 'object' || patch === null) throw new Error('无效的界面设置')
    const input = patch as UiPrefsPatch
    // 先校验再落盘：注册不上系统热键的配置不该进 ui.json。
    if (input.shortcuts !== undefined) hooks.beforeShortcutsChange?.(input.shortcuts)
    const next = store.set(input)
    applyNativeTheme(next.theme)
    // 缩放要落到窗口上；其余偏好只是数据，渲染层自己读。
    if (input.scale !== undefined) applyUiScale(next.scale ?? DEFAULT_UI_SCALE)
    if (input.shortcuts !== undefined) hooks.onShortcutsChanged?.()
    return next
  })

  // Synchronous bootstrap consumed by preload before first paint.
  ipcMain.on(UI_IPC.GET_SYNC, (event) => {
    const prefs = store.get()
    applyNativeTheme(prefs.theme)
    const boot: UiBootstrap = {
      theme: prefs.theme,
      resolved: resolveTheme(),
      ...(prefs.scale !== undefined ? { scale: prefs.scale } : {}),
      ...(prefs.sidebarWidth !== undefined ? { sidebarWidth: prefs.sidebarWidth } : {}),
      ...(prefs.sidePanelWidth !== undefined ? { sidePanelWidth: prefs.sidePanelWidth } : {}),
      ...(prefs.quitMode !== undefined ? { quitMode: prefs.quitMode } : {}),
      ...(prefs.quitHoldMs !== undefined ? { quitHoldMs: prefs.quitHoldMs } : {}),
      // 草稿一起带下去：重启后首帧就能画出未发送的内容，不用等一次异步读。
      ...(prefs.composerDraftFiles ? { composerDraftFiles: prefs.composerDraftFiles } : {}),
      ...(prefs.composerDrafts !== undefined ? { composerDrafts: prefs.composerDrafts } : {}),
      ...(prefs.shortcuts !== undefined ? { shortcuts: prefs.shortcuts } : {}),
      // 上次在看的模式/项目/会话一起带下去：首帧就能选中同一个视图，
      // 不用先选默认项再等异步读取跳一下。
      ...(prefs.selection !== undefined ? { selection: prefs.selection } : {}),
      // 右侧栏标签与各会话的阅读位置：不预先带下去会先画「文件」再跳。
      ...(prefs.sidePanelTab !== undefined ? { sidePanelTab: prefs.sidePanelTab } : {}),
      ...(prefs.sidePanelCollapsed !== undefined
        ? { sidePanelCollapsed: prefs.sidePanelCollapsed }
        : {}),
      ...(prefs.gitChangeView !== undefined ? { gitChangeView: prefs.gitChangeView } : {}),
      ...(prefs.previewTabs !== undefined ? { previewTabs: prefs.previewTabs } : {}),
      ...(prefs.scrollPositions !== undefined ? { scrollPositions: prefs.scrollPositions } : {}),
      ...(prefs.scrollAnchors !== undefined ? { scrollAnchors: prefs.scrollAnchors } : {}),
      ...(prefs.terminalHeight !== undefined ? { terminalHeight: prefs.terminalHeight } : {}),
      ...(prefs.terminalShell !== undefined ? { terminalShell: prefs.terminalShell } : {}),
      ...(prefs.notifyPlacement !== undefined ? { notifyPlacement: prefs.notifyPlacement } : {}),
      ...(prefs.notifyDurationMs !== undefined ? { notifyDurationMs: prefs.notifyDurationMs } : {}),
    }
    event.returnValue = boot
  })

  // 录制快捷键时临时停用菜单加速键：否则已注册的组合会先被菜单吃掉。
  ipcMain.handle(UI_IPC.RECORDING, (_event, active: unknown): void => {
    hooks.onRecordingChanged?.(active === true)
  })

  // ⇧⌘W（关闭窗口）由菜单直接触发；渲染层不再有这个回落。
  ipcMain.handle(UI_IPC.CLOSE_WINDOW, (event): void => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win && !win.isDestroyed()) win.close()
  })

  // ⌘Q 二次确认通过后渲染层发来一次 quit；真正的退出收尾（停 runtime 等）
  // 仍由 before-quit / will-quit 统一处理，这里不重复。
  ipcMain.handle(UI_IPC.QUIT, (): void => {
    app.quit()
  })

  // 草稿是边打字边写的：渲染层已经防抖，主进程只做校验和落盘。
  ipcMain.handle(UI_IPC.SET_DRAFT, (_event, key: unknown, text: unknown, files: unknown): void => {
    if (!isComposerDraftKey(key)) throw new Error('无效的草稿键')
    if (typeof text !== 'string') throw new Error('无效的草稿内容')
    store.setComposerDraft(key, text, files)
  })

  // 单个会话的阅读位置：滚动时高频触发，只回传一个数而不是整张表。
  // null 表示删除（用户就停在底部，不需要记住位置）。
  ipcMain.handle(UI_IPC.SET_SCROLL, (_event, sessionId: unknown, top: unknown): void => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('无效的会话 id')
    if (top !== null && typeof top !== 'number') throw new Error('无效的阅读位置')
    store.setScrollPosition(sessionId, top)
  })

  // 阅读锚点（消息 id + 视口偏移）：切会话/重新进入优先恢复锚点，旧像素位置作回退。
  ipcMain.handle(UI_IPC.SET_SCROLL_ANCHOR, (_event, sessionId: unknown, anchor: unknown): void => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('无效的会话 id')
    if (anchor === null) {
      store.setScrollAnchor(sessionId, null)
      return
    }
    const clean = sanitizeScrollAnchors({ [sessionId]: anchor })[sessionId]
    if (!clean) throw new Error('无效的阅读锚点')
    store.setScrollAnchor(sessionId, clean)
  })
}
