/**
 * 窗口位置恢复的可见性判断。
 *
 * 记住的 (x, y) 只在“确实还能看到”时才值得用：拔掉外接屏、改了显示器排列、
 * 换了一块分辨率不同的屏幕之后，旧坐标可能落在任何显示器之外，直接用会让窗口
 * 出现在看不到的地方（用户只能靠调度中心猜）。所以这里要求旧位置与某块屏幕的
 * 可用区域有足够的重叠，否则当作没存过，交给系统居中。
 *
 * 纯函数：调用方传进 `screen.getAllDisplays()` 的 workArea，单测可以自由构造。
 */

/** 窗口在屏幕上至少露出的宽：再窄就点不到侧栏，也读不出标题。 */
export const MIN_VISIBLE_WIDTH = 200
/**
 * 至少露出的高：这个值大于标题栏高度（约 40px），确保标题栏连同红绿灯按钮
 * 都落在屏幕内——只看得到一条底边的窗口既拖不动也关不掉。
 */
export const MIN_VISIBLE_HEIGHT = 120

export interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

/** 显示器可用区域（已扣掉菜单栏与 Dock）。 */
export interface WorkArea {
  x: number
  y: number
  width: number
  height: number
}

/** 两块矩形在 x / y 方向的重叠长度；不相交时为 0。 */
function overlap(
  startA: number,
  sizeA: number,
  startB: number,
  sizeB: number,
): number {
  return Math.max(0, Math.min(startA + sizeA, startB + sizeB) - Math.max(startA, startB))
}

/**
 * 返回可以直接交给 BrowserWindow 的位置，或者 null（表示让系统决定）。
 *
 * 除了重叠面积，还要求窗口顶边不低于该屏幕的顶边：被菜单栏盖住一半的窗口
 * 拖不动，而 macOS 上菜单栏高度随屏幕变化，只能按每块屏幕的 workArea 判断。
 */
export function resolveWindowPosition(
  rect: WindowRect,
  workAreas: readonly WorkArea[],
): { x: number; y: number } | null {
  for (const area of workAreas) {
    if (rect.y < area.y) continue
    const width = overlap(rect.x, rect.width, area.x, area.width)
    const height = overlap(rect.y, rect.height, area.y, area.height)
    if (width < MIN_VISIBLE_WIDTH || height < MIN_VISIBLE_HEIGHT) continue
    return { x: rect.x, y: rect.y }
  }
  return null
}
