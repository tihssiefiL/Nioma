import { QUIT_CONFIRM_MS } from '@nioma/protocol'

type ModifierState = Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'key'>

/**
 * 退出键的主修饰键：macOS 是 ⌘，其它平台是 Ctrl。
 *
 * 退出项在菜单里不挂加速键（挂了按键就到不了渲染层，见 app-menu.ts），
 * 所以键位由这里自己判定，必须和平台上的习惯键一致。
 */
function quitModifierPressed(event: ModifierState, platform: string): boolean {
  if (platform === 'darwin') return event.metaKey && !event.ctrlKey
  return event.ctrlKey && !event.metaKey
}

/** 退出键的人读写法：macOS 用 ⌘Q，其余平台用 Ctrl+Q（与快捷键表同一套显示习惯）。 */
export function quitKeyLabel(platform: string): string {
  return platform === 'darwin' ? '⌘Q' : 'Ctrl+Q'
}

/** 退出提示文案：连按模式提示再按一次，长按模式提示继续按住。 */
export function quitPromptLabel(mode: 'confirm' | 'hold', quitKey: string): string {
  return mode === 'hold' ? `继续按住 ${quitKey} 退出` : `再按一次 ${quitKey} 退出`
}

/**
 * 退出确认的按键判定：必须恰好是 ⌘Q（macOS）/ Ctrl+Q（Windows、Linux）。
 *
 * 叠加 Alt/Shift 的组合不算——那些是别的系统/应用快捷键，不能被误判成
 * 退出确认，否则用户按 ⌘⇧Q 也会开始计时。
 */
export function isQuitExitKey(event: ModifierState, platform: string = 'darwin'): boolean {
  return (
    quitModifierPressed(event, platform) &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === 'q' || event.key === 'Q')
  )
}

/**
 * 是否松开了参与退出的键（主修饰键或 Q 本身）。
 *
 * 长按模式松手即取消；macOS 上还要认 Meta，Windows 上是 Control——
 * 只认 Q 的话“先松 ⌘ 再松 Q”会留在计时状态里。
 */
export function isQuitReleaseKey(event: Pick<KeyboardEvent, 'key'>, platform: string): boolean {
  if (event.key === 'q' || event.key === 'Q') return true
  return event.key === (platform === 'darwin' ? 'Meta' : 'Control')
}

/**
 * 长按进度 0..1：按住时间越接近 holdMs 越满。
 *
 * 夹在 [0, 1] 之间，负数和 NaN 当作 0：rAF 的时间差偶尔会因为系统休眠变得不可信，
 * 不能让进度条画到轨道外面。
 */
export function quitHoldProgress(elapsedMs: number, holdMs: number): number {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(holdMs) || holdMs <= 0) return 0
  if (elapsedMs <= 0) return 0
  return Math.min(1, elapsedMs / holdMs)
}

/**
 * 连按确认窗口的剩余比例 1..0，用于画倒计时条。
 *
 * 到 0 表示窗口已过期，调用方应当复位状态（下次重新从“第一次”算起）。
 */
export function quitConfirmProgress(remainingMs: number): number {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0
  return Math.min(1, remainingMs / QUIT_CONFIRM_MS)
}
