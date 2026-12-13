import { describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { DEFAULT_SHORTCUTS } from '@nioma/protocol'
import { resolveShortcuts } from '@nioma/protocol'
import { buildAppMenuTemplate } from './app-menu-template'
import type { MenuTemplateOptions } from './app-menu-template'

function actions(): MenuTemplateOptions {
  return {
    platform: 'win32',
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    zoomReset: vi.fn(),
    closeWindow: vi.fn(),
    quit: vi.fn(),
  }
}

/** 模板是嵌套的，断言基本都要“全表扫一遍”，先摊平。 */
function flatten(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  const out: MenuItemConstructorOptions[] = []
  for (const item of items) {
    out.push(item)
    if (Array.isArray(item.submenu)) out.push(...flatten(item.submenu as MenuItemConstructorOptions[]))
  }
  return out
}

function labelled(
  items: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions | undefined {
  return flatten(items).find((item) => item.label === label)
}

/** 菜单项的 click 是 (menuItem, browserWindow, event) => void，测试里只关心副作用。 */
function click(item: MenuItemConstructorOptions | undefined): void {
  expect(item?.click).toBeTypeOf('function')
  ;(item?.click as unknown as () => void)()
}

describe('buildAppMenuTemplate', () => {
  it('keeps Ctrl+W on the preview tab and moves window close to Ctrl+Shift+W', () => {
    const template = buildAppMenuTemplate(actions())
    expect(labelled(template, '关闭预览标签')?.accelerator).toBe('CmdOrCtrl+W')
    expect(labelled(template, '关闭窗口')?.accelerator).toBe('CmdOrCtrl+Shift+W')
  })

  it('never hands a close role to the menu on Windows', () => {
    // 默认菜单的 close 角色正是“Ctrl+W 关掉整个窗口/进程”的来源，一条都不能留。
    const template = buildAppMenuTemplate(actions())
    expect(flatten(template).filter((item) => item.role === 'close')).toEqual([])
  })

  it('leaves the quit item without an accelerator so the renderer guard can run', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const template = buildAppMenuTemplate({ ...actions(), platform })
      expect(labelled(template, '退出 Nioma')?.accelerator).toBeUndefined()
    }
  })

  it('registers every menu shortcut from the effective table', () => {
    const shortcuts = resolveShortcuts({ 'close-preview': 'CmdOrCtrl+Alt+W' })
    const template = buildAppMenuTemplate({ ...actions(), shortcuts })
    expect(labelled(template, '新建会话')?.accelerator).toBe(shortcuts['new-session'])
    expect(labelled(template, '关闭预览标签')?.accelerator).toBe('CmdOrCtrl+Alt+W')
    expect(labelled(template, '显示/隐藏右侧栏')?.accelerator).toBe(shortcuts['toggle-side-panel'])
    expect(labelled(template, '聚焦输入框')?.accelerator).toBe(shortcuts['focus-composer'])
  })

  it('drops every accelerator while the settings page is recording', () => {
    const template = buildAppMenuTemplate({ ...actions(), suspendAccelerators: true })
    const withAccelerator = flatten(template).filter((item) => item.accelerator !== undefined)
    expect(withAccelerator.map((item) => item.label)).toEqual([])
  })

  it('moves settings and quit into the file menu off macOS, and keeps them out of the app menu', () => {
    const windows = buildAppMenuTemplate(actions())
    expect(windows.map((item) => item.label)).toEqual(['文件', '编辑', '视图', '窗口'])
    const fileSubmenu = (windows[0]?.submenu ?? []) as MenuItemConstructorOptions[]
    expect(fileSubmenu.map((item) => item.label).filter(Boolean)).toEqual([
      '新建会话',
      '新建需求分析',
      '关闭预览标签',
      '设置…',
      '退出 Nioma',
    ])
    expect(labelled(windows, '设置…')?.accelerator).toBe(DEFAULT_SHORTCUTS['open-settings'])

    const mac = buildAppMenuTemplate({ ...actions(), platform: 'darwin' })
    expect(mac.map((item) => item.label)).toEqual(['Nioma', '文件', '编辑', '视图', '窗口'])
    const appSubmenu = (mac[0]?.submenu ?? []) as MenuItemConstructorOptions[]
    expect(appSubmenu.some((item) => item.label === '设置…')).toBe(true)
    expect(appSubmenu.some((item) => item.role === 'about')).toBe(true)
    // macOS 的“文件”里不再重复一份退出项，否则两个同名项挂同一组键。
    expect(labelled([mac[1] as MenuItemConstructorOptions], '退出 Nioma')).toBeUndefined()
  })

  it('routes commands, window close and quit to their owners', () => {
    const deps = { ...actions(), onCommand: vi.fn() }
    const template = buildAppMenuTemplate(deps)
    click(labelled(template, '新建会话'))
    expect(deps.onCommand).toHaveBeenCalledWith('new-session')
    click(labelled(template, '关闭预览标签'))
    expect(deps.onCommand).toHaveBeenCalledWith('close-preview')
    click(labelled(template, '关闭窗口'))
    expect(deps.closeWindow).toHaveBeenCalledTimes(1)
    click(labelled(template, '退出 Nioma'))
    expect(deps.quit).toHaveBeenCalledTimes(1)
    click(labelled(template, '放大'))
    expect(deps.zoomIn).toHaveBeenCalledTimes(1)
  })
})
