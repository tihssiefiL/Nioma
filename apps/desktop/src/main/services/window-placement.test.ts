import { describe, expect, it } from 'vitest'
import {
  MIN_VISIBLE_HEIGHT,
  MIN_VISIBLE_WIDTH,
  resolveWindowPosition,
  type WorkArea,
} from './window-placement'

/** 主屏：1280×800 的可用区域，菜单栏占掉顶部 25px。 */
const main: WorkArea = { x: 0, y: 25, width: 1440, height: 875 }
/** 副屏挂在主屏右边，坐标从 1440 开始。 */
const right: WorkArea = { x: 1440, y: 0, width: 1920, height: 1080 }
/** 副屏挂在主屏左边，因此是负坐标。 */
const left: WorkArea = { x: -1680, y: 0, width: 1680, height: 1050 }

function rect(x: number, y: number, width = 1200, height = 800) {
  return { x, y, width, height }
}

describe('resolveWindowPosition', () => {
  it('restores a position that is fully inside a display', () => {
    expect(resolveWindowPosition(rect(120, 80), [main])).toEqual({ x: 120, y: 80 })
  })

  it('accepts a display to the right and to the left (negative coordinates)', () => {
    expect(resolveWindowPosition(rect(1500, 60), [main, right])).toEqual({ x: 1500, y: 60 })
    expect(resolveWindowPosition(rect(-1600, 60), [main, left])).toEqual({ x: -1600, y: 60 })
  })

  it('accepts a window that sticks out but still shows enough of itself', () => {
    // 右边超出 600px，但左侧仍有 600px 可见。
    expect(resolveWindowPosition(rect(840, 80), [main])).toEqual({ x: 840, y: 80 })
  })

  it('drops a position whose display is gone', () => {
    // 曾经在副屏上，现在只剩主屏。
    expect(resolveWindowPosition(rect(1500, 60), [main])).toBeNull()
    expect(resolveWindowPosition(rect(-1600, 60), [main])).toBeNull()
  })

  it('drops a position that only leaves a sliver on screen', () => {
    expect(resolveWindowPosition(rect(1440 - (MIN_VISIBLE_WIDTH - 1), 80), [main])).toBeNull()
    // 只剩 50px 高：标题栏贴着屏幕底边，看着“在屏幕上”实际用不了。
    expect(resolveWindowPosition(rect(120, main.y + main.height - 50), [main])).toBeNull()
  })

  it('drops a position whose title bar sits above the display', () => {
    // y 比菜单栏还高：标题栏（含红绿灯）在屏幕外，拖不动。
    expect(resolveWindowPosition(rect(120, main.y - 1), [main])).toBeNull()
  })

  it('uses one of several displays when any of them still shows the window', () => {
    const areas = [main, right]
    expect(resolveWindowPosition(rect(1300, 40), areas)).toEqual({ x: 1300, y: 40 })
  })

  it('accepts the minimum visible size exactly', () => {
    expect(
      resolveWindowPosition(rect(main.x + main.width - MIN_VISIBLE_WIDTH, main.y, 800, 600), [main]),
    ).toEqual({ x: main.x + main.width - MIN_VISIBLE_WIDTH, y: main.y })
    expect(
      resolveWindowPosition(rect(120, main.y + main.height - MIN_VISIBLE_HEIGHT), [main]),
    ).toEqual({ x: 120, y: main.y + main.height - MIN_VISIBLE_HEIGHT })
  })

  it('gives up when there is no display at all', () => {
    expect(resolveWindowPosition(rect(0, 0), [])).toBeNull()
  })
})
