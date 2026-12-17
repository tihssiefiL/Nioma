import { app, BrowserWindow, Menu } from 'electron'
import { DEFAULT_SHORTCUTS } from '@nioma/protocol'
import type { ShortcutId } from '@nioma/protocol'
import { buildAppMenuTemplate } from './app-menu-template'
import type { MenuTemplateActions } from './app-menu-template'

/**
 * 菜单栏的缩放动作由主进程的偏好实现，而不是 Chromium 自带的 zoomIn/zoomOut
 * 角色：角色只改当前 webContents 的缩放，重启就丢，还会和设置页里的值不一致。
 */
export type AppMenuZoomActions = Pick<MenuTemplateActions, 'zoomIn' | 'zoomOut' | 'zoomReset'>

export interface AppMenuOptions extends AppMenuZoomActions {
  /**
   * 生效中的快捷键表（已按偏好解算）。菜单加速键以它为准，改绑后重建菜单即可，
   * 不需要重启，也不会出现菜单与实际触发键不一致。
   */
  shortcuts?: Record<ShortcutId, string>
  /**
   * 菜单项被点/被加速键触发时交给渲染层执行。主进程不认识这些动作的含义
   * （预览标签、侧栏、输入焦点都在渲染层状态里），只负责转发。
   * `close-window` 与 `quit` 不走这里：它们由主进程直接执行。
   */
  onCommand?: (id: ShortcutId) => void
  /**
   * 设置页正在录制快捷键：这一份菜单不带任何加速键。
   * 菜单加速键由系统先于网页内容分发，不摘掉的话录制时会误触发别的命令。
   */
  suspendAccelerators?: boolean
  /** 受协调的重载（先处理终端关闭）；缺省用 Electron 默认角色。 */
  reload?: () => void
  forceReload?: () => void
}

/**
 * 安装应用菜单——**所有平台都要装**。
 *
 * 早先这里只处理 macOS（其它平台直接 return），结果 Windows 沿用了 Electron 的
 * 默认菜单：默认「窗口」菜单里的 `role: 'close'` 占着 Ctrl+W，单窗口应用按一下
 * 窗口就关，`window-all-closed` 再 `app.quit()`，表现为“Ctrl+W 直接关掉整个进程”，
 * 同时应用自己的快捷键（Ctrl+N、Ctrl+B…）在 Windows 上一个都不生效。
 *
 * 可重复调用：偏好里的快捷键变了就整份重建。Electron 没有“只改一项加速键”的
 * API，重建是唯一可靠路径。
 */
export function installAppMenu(options: AppMenuOptions): void {
  // 关于面板只对 macOS 的应用菜单有意义；其它平台调用是空转，不影响菜单内容。
  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({
      applicationName: 'Nioma',
      applicationVersion: app.getVersion(),
      copyright: 'Copyright © 2026 Nioma',
    })
  }

  const template = buildAppMenuTemplate({
    platform: process.platform,
    shortcuts: options.shortcuts ?? DEFAULT_SHORTCUTS,
    ...(options.onCommand ? { onCommand: options.onCommand } : {}),
    suspendAccelerators: options.suspendAccelerators === true,
    zoomIn: options.zoomIn,
    zoomOut: options.zoomOut,
    zoomReset: options.zoomReset,
    ...(options.reload ? { reload: options.reload } : {}),
    ...(options.forceReload ? { forceReload: options.forceReload } : {}),
    closeWindow: () => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      if (win && !win.isDestroyed()) win.close()
    },
    quit: () => app.quit(),
  })

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
