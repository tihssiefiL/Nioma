import { QUIT_CONFIRM_MS } from '@nioma/protocol'

type ModifierState = Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'key'>

/**
 * ⌘Q 退出确认的按键判定：必须恰好是 ⌘Q。
 *
 * 叠加 Ctrl/Alt/Shift 的组合不算——那些是别的系统/应用快捷键，不能被误判成
 * 退出确认，否则用户按 ⌘⇧Q 也会开始计时。
 */
export function isQuitExitKey(event: ModifierState): boolean {
  return (
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === 'q' || event.key === 'Q')
  )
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
