import type { MenuItemConstructorOptions } from 'electron'
import { DEFAULT_SHORTCUTS } from '@nioma/protocol'
import type { ShortcutId } from '@nioma/protocol'

/**
 * 菜单模板（纯数据），不碰 Electron 运行时。
 *
 * 单独一层是为了能被单测直接检查：`app-menu.ts` 需要 `app`/`Menu`/`BrowserWindow`，
 * 在 vitest 里起不来，而“哪一项挂了哪个加速键”恰恰是这里最容易回退的地方——
 * 一旦某个平台漏装菜单，系统的默认菜单就会把 Ctrl+W 抢去关窗口（见
 * `buildAppMenuTemplate` 的说明），这种错误必须由测试兜住。
 */
export interface MenuTemplateActions {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  /** 关窗口。刻意不用 `role: 'close'`：那个角色自带 ⌘W / Ctrl+W。 */
  closeWindow: () => void
  /** 退出程序。菜单项本身不挂加速键，加速键交给渲染层的退出守卫。 */
  quit: () => void
  /** 受协调的重载：先确认并结束终端，再刷新页面；缺省退回 Electron 角色。 */
  reload?: () => void
  forceReload?: () => void
}

export interface MenuTemplateOptions extends MenuTemplateActions {
  /** 目标平台，决定应用菜单（关于/服务/隐藏/设置）与窗口菜单的差异。 */
  platform: NodeJS.Platform
  /**
   * 生效中的快捷键表（已按偏好解算）。菜单加速键以它为准，改绑后重建即可，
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
}

/**
 * 组装菜单模板。
 *
 * 两个平台的共同点才是关键：都**不能**让系统的默认菜单接管窗口。Electron 默认
 * 「窗口」菜单里挂着 `role: 'close'`，它的加速键是 Ctrl+W；单窗口应用里按一下
 * 窗口就被关掉，接着 `window-all-closed` 直接 `app.quit()`，用户看到的就是
 * “按 Ctrl+W 把整个进程关掉了”。所以 Windows/Linux 也必须装这份菜单：
 * Ctrl+W 归「关闭预览标签」，关窗口退到 Ctrl+Shift+W。
 *
 * 标签一律手写中文，不用 role 自带的文案：role 的标签会走 app.getLocale()
 * 本地化，这个构建里解析成英文，不值得赌本地化管道。
 */
export function buildAppMenuTemplate(options: MenuTemplateOptions): MenuItemConstructorOptions[] {
  const shortcuts = options.shortcuts ?? DEFAULT_SHORTCUTS
  const command = (id: ShortcutId) => (): void => options.onCommand?.(id)
  /** 录制期间不挂加速键，其余时候照常。 */
  const acceleratorOf = (id: ShortcutId): { accelerator?: string } =>
    options.suspendAccelerators ? {} : { accelerator: shortcuts[id] }
  /**
   * 不可改绑的固定加速键（缩放）。录制时同样要摘掉：用户可能正想把
   * Ctrl+0 录给别的动作，留着的话会被菜单先吃掉。
   */
  const fixedAccelerator = (accelerator: string): { accelerator?: string } =>
    options.suspendAccelerators ? {} : { accelerator }
  const isMac = options.platform === 'darwin'

  /**
   * 退出的加速键必须留空。
   *
   * macOS 会把菜单加速键交给 NSMenu 先行处理，且 `registerAccelerator` 在 darwin
   * 上不生效（类型标注 @platform linux,win32），挂了 ⌘Q 按键根本到不了渲染层；
   * Windows/Linux 同理，只是键换成 Ctrl+Q。不挂之后它作为普通 keydown 进入渲染层，
   * 由 QuitExitGuard 按偏好做连按确认或长按。
   */
  const quitItem: MenuItemConstructorOptions = {
    label: '退出 Nioma',
    ...(isMac ? { sublabel: '连按 ⌘Q' } : {}),
    click: () => options.quit(),
  }

  /** macOS 的设置项在应用菜单里；其它平台没有应用菜单，放进“文件”。 */
  const settingsItem: MenuItemConstructorOptions = {
    label: '设置…',
    ...acceleratorOf('open-settings'),
    click: command('open-settings'),
  }

  const fileMenu: MenuItemConstructorOptions = {
    label: '文件',
    submenu: [
      { label: '新建会话', ...acceleratorOf('new-session'), click: command('new-session') },
      { label: '新建需求分析', ...acceleratorOf('new-analysis'), click: command('new-analysis') },
      { type: 'separator' },
      {
        // ⌘W / Ctrl+W 只关“正在看的预览”；没预览可关时什么都不做（不再关窗口）。
        label: '关闭预览标签',
        ...acceleratorOf('close-preview'),
        click: command('close-preview'),
      },
      ...(isMac ? [] : [{ type: 'separator' as const }, settingsItem, { type: 'separator' as const }, quitItem]),
    ],
  }

  const editMenu: MenuItemConstructorOptions = {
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
  }

  const viewMenu: MenuItemConstructorOptions = {
    label: '视图',
    submenu: [
      options.reload
        ? { label: '重新加载', click: () => options.reload?.() }
        : { label: '重新加载', role: 'reload' as const },
      options.forceReload
        ? { label: '强制重新加载', click: () => options.forceReload?.() }
        : { label: '强制重新加载', role: 'forceReload' as const },
      { label: '开发者工具', role: 'toggleDevTools' },
      { type: 'separator' },
      {
        label: '显示/隐藏右侧栏',
        ...acceleratorOf('toggle-side-panel'),
        click: command('toggle-side-panel'),
      },
      { type: 'separator' },
      // 缩放走主进程偏好而不是 Chromium 的 zoom 角色：角色只改当前 webContents，
      // 重启就丢，还会和设置页里的值不一致。
      { label: '恢复默认缩放', ...fixedAccelerator('CmdOrCtrl+0'), click: () => options.zoomReset() },
      { label: '放大', ...fixedAccelerator('CmdOrCtrl+Plus'), click: () => options.zoomIn() },
      { label: '缩小', ...fixedAccelerator('CmdOrCtrl+-'), click: () => options.zoomOut() },
      { type: 'separator' },
      { label: '进入全屏幕', role: 'togglefullscreen' },
    ],
  }

  const windowMenu: MenuItemConstructorOptions = {
    label: '窗口',
    submenu: [
      { label: '最小化', role: 'minimize' },
      // role: 'zoom' 只在 macOS 有意义（放大/还原窗口），其它平台不出现。
      ...(isMac ? [{ label: '缩放', role: 'zoom' as const }] : []),
      { type: 'separator' },
      {
        // 关窗口显式占 ⇧⌘W / Ctrl+Shift+W：⌘W 已经被预览标签用掉，这条是它的
        // 显式替代。不用 role: 'close'：角色会自带 ⌘W，录制快捷键期间摘掉加速键
        // 后它又会冒出来，按 ⌘W 直接把窗口关掉。
        label: '关闭窗口',
        ...acceleratorOf('close-window'),
        click: () => options.closeWindow(),
      },
    ],
  }

  if (!isMac) {
    // Windows/Linux：没有应用菜单（关于/服务/隐藏都是 macOS 概念），
    // 设置与退出并入“文件”，其余与 macOS 一致。
    return [fileMenu, editMenu, viewMenu, windowMenu]
  }

  return [
    {
      // 显式应用菜单把菜单栏里的应用名钉在 Nioma 上：打包后的 bundle
      // （CFBundleName）与 debug 二进制都一致。不给的话 Electron 用宿主 bundle
      // 的身份——`electron-vite dev` 下会显示成 "Electron"。
      label: 'Nioma',
      submenu: [
        { label: '关于 Nioma', role: 'about' },
        { type: 'separator' },
        settingsItem,
        { type: 'separator' },
        { label: '服务', role: 'services' },
        { type: 'separator' },
        { label: '隐藏 Nioma', role: 'hide' },
        { label: '隐藏其他', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        quitItem,
      ],
    },
    fileMenu,
    editMenu,
    viewMenu,
    windowMenu,
  ]
}
