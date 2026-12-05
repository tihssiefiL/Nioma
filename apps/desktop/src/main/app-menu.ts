import { app, Menu } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'

/**
 * An explicit application menu pins the menu-bar app name to Nioma in both
 * environments: the packaged bundle (CFBundleName) and the raw debug binary.
 * Without it Electron falls back to its default menu, whose identity comes
 * from the host bundle — "Electron" when running via `electron-vite dev`.
 *
 * Labels are written in Chinese on purpose: role-based menus localize via
 * app.getLocale(), which resolves to English on this build, so we do not
 * gamble on the locale pipeline and spell every label out ourselves.
 */
export function installAppMenu(): void {
  if (process.platform !== 'darwin') return

  app.setAboutPanelOptions({
    applicationName: 'Nioma',
    applicationVersion: app.getVersion(),
    copyright: 'Copyright © 2026 Nioma',
  })

  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Nioma',
      submenu: [
        { label: '关于 Nioma', role: 'about' },
        { type: 'separator' },
        { label: '服务', role: 'services' },
        { type: 'separator' },
        { label: '隐藏 Nioma', role: 'hide' },
        { label: '隐藏其他', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        { label: '退出 Nioma', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '进入全屏幕', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        { label: '关闭', role: 'close' },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
