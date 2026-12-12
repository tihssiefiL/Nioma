import { app, BrowserWindow, Menu } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { DEFAULT_SHORTCUTS } from '@nioma/protocol'
import type { ShortcutId } from '@nioma/protocol'

/**
 * 菜单栏的缩放动作由主进程的偏好实现，而不是 Chromium 自带的 zoomIn/zoomOut
 * 角色：角色只改当前 webContents 的缩放，重启就丢，还会和设置页里的值不一致。
 */
export interface AppMenuZoomActions {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
}

export interface AppMenuOptions extends AppMenuZoomActions {
  /**
   * 生效中的快捷键表（已按偏好解算）。菜单加速键以它为准，改绑后重建菜单即可，
   * 不需要重启，也不会出现菜单与实际触发键不一致。
   */
  shortcuts?: Record<ShortcutId, string>
  /**
   * 菜单项被点/被加速键触发时交给渲染层执行。主进程不认识这些动作的含义
   * （预览标签、侧栏、输入焦点都在渲染层状态里），只负责转发。
   * `close-window` 不走这里：它由主进程直接关窗。
   */
  onCommand?: (id: ShortcutId) => void
  /**
   * 设置页正在录制快捷键：这一份菜单不带任何加速键。
   * 菜单加速键由系统先于网页内容分发，不摘掉的话录制时会误触发别的命令。
   */
  suspendAccelerators?: boolean
}

/**
 * An explicit application menu pins the menu-bar app name to Nioma in both
 * environments: the packaged bundle (CFBundleName) and the raw debug binary.
 * Without it Electron falls back to its default menu, whose identity comes
 * from the host bundle — "Electron" when running via `electron-vite dev`.
 *
 * Labels are written in Chinese on purpose: role-based menus localize via
 * app.getLocale(), which resolves to English on this build, so we do not
 * gamble on the locale pipeline and spell every label out ourselves.
 *
 * 可重复调用：偏好里的快捷键变了就整份重建。Electron 没有“只改一项加速键”的
 * API，重建是唯一可靠路径。
 */
export function installAppMenu(options: AppMenuOptions): void {
  if (process.platform !== 'darwin') return

  const shortcuts = options.shortcuts ?? DEFAULT_SHORTCUTS
  const command = (id: ShortcutId) => (): void => options.onCommand?.(id)
  /** 录制期间不挂加速键，其余时候照常。 */
  const acceleratorOf = (id: ShortcutId): { accelerator?: string } =>
    options.suspendAccelerators ? {} : { accelerator: shortcuts[id] }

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
        { label: '设置…', ...acceleratorOf('open-settings'), click: command('open-settings') },
        { type: 'separator' },
        { label: '服务', role: 'services' },
        { type: 'separator' },
        { label: '隐藏 Nioma', role: 'hide' },
        { label: '隐藏其他', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        {
          // 这里不能挂 accelerator：macOS 会把菜单加速键交给 NSMenu 先行处理，
          // 而且 registerAccelerator 在 darwin 上不生效（类型标注 @platform linux,win32），
          // 于是 ⌘Q 会被系统直接吃掉、渲染层收不到 keydown。不挂 accelerator 后，
          // ⌘Q 落到渲染层的退出守卫（QuitExitGuard）：按设置里的方式做连按确认或长按。
          label: '退出 Nioma',
          sublabel: '连按 ⌘Q',
          click: () => app.quit(),
        },
      ],
    },
    {
      label: '文件',
      submenu: [
        { label: '新建会话', ...acceleratorOf('new-session'), click: command('new-session') },
        { label: '新建需求分析', ...acceleratorOf('new-analysis'), click: command('new-analysis') },
        { type: 'separator' },
        {
          // ⌘W 只关“正在看的预览”；没预览可关时什么都不做（不再关窗口）。
          label: '关闭预览标签',
          ...acceleratorOf('close-preview'),
          click: command('close-preview'),
        },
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
        { type: 'separator' },
        { label: '搜索对话…', ...acceleratorOf('search-sessions'), click: command('search-sessions') },
        { label: '聚焦输入框', ...acceleratorOf('focus-composer'), click: command('focus-composer') },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        {
          label: '显示/隐藏右侧栏',
          ...acceleratorOf('toggle-side-panel'),
          click: command('toggle-side-panel'),
        },
        { type: 'separator' },
        { label: '恢复默认缩放', accelerator: 'CmdOrCtrl+0', click: () => options.zoomReset() },
        { label: '放大', accelerator: 'CmdOrCtrl+Plus', click: () => options.zoomIn() },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: () => options.zoomOut() },
        { type: 'separator' },
        { label: '进入全屏幕', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        { type: 'separator' },
        {
          // 关窗口显式占 ⇧⌘W：⌘W 已经被预览标签用掉，这条是它的显式替代。
          // 不用 role: 'close'：角色会自带 ⌘W，录制快捷键期间摘掉加速键后它又会
          // 冒出来，按 ⌘W 直接把窗口关掉。
          label: '关闭窗口',
          ...acceleratorOf('close-window'),
          click: () => {
            const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
            if (win && !win.isDestroyed()) win.close()
          },
        },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
