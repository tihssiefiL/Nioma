import type { WindowState } from '@nioma/protocol'

/**
 * 把记住的窗口状态应用到新建的窗口上。
 *
 * 只认“用户确实把窗口放大过”的两种状态：普通窗口什么都不做，让尺寸与位置自己
 * 说话。全屏优先于最大化——native fullscreen 时 `isMaximized()` 本来也可能是
 * false，但两者的还原动作完全不同，先判全屏才不会把全屏还原成 Zoom。
 *
 * 目标是结构化的最小接口而不是 BrowserWindow 类型：单测可以直接传一个假对象，
 * 不用起 Electron。
 */
export interface WindowStateTarget {
  maximize(): void
  setFullScreen(flag: boolean): void
}

export function applyWindowState(
  target: WindowStateTarget,
  state: WindowState | undefined,
): void {
  if (state === 'maximized') {
    target.maximize()
    return
  }
  if (state === 'fullscreen') target.setFullScreen(true)
}

/** 读取当前窗口状态；全屏优先，其余按是否最大化。 */
export interface WindowStateSource {
  isMaximized(): boolean
  isFullScreen(): boolean
}

export function readWindowState(source: WindowStateSource): WindowState {
  if (source.isFullScreen()) return 'fullscreen'
  if (source.isMaximized()) return 'maximized'
  return 'normal'
}
