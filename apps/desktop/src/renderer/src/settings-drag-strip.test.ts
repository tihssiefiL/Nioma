import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 设置页顶部拖拽带的不变量：`.settings-content::before` 的高度必须等于
 * `.settings-content` 的顶部内边距。
 *
 * 为什么值得单独立一条：`-webkit-app-region: drag` 的区域会吞掉鼠标事件，
 * 不会把事件交给下面的元素。这条带子一旦比 padding 高，就会盖住第一个内容
 * 元素（典型是子页的「← 返回」按钮），表现为「按钮只有最下面几个像素能点」。
 * 这个故障在类型检查、单元测试和真实点击的自动化里都看不出来：CDP 注入的
 * 鼠标事件不走浏览器 UI 层的拖拽区域判定，Playwright 点得动，人手点不动。
 *
 * 两个断点各有一对数字（默认 28/28，窄窗口 24/24），只改一边就会重新踩坑，
 * 所以直接对源码做配对断言。
 */
const CSS_PATH = fileURLToPath(new URL('./index.css', import.meta.url))

/** 去掉注释，避免把说明文字里的数字算进来。 */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** 取某个选择器所有规则块里指定属性的值（按出现顺序）。 */
function declaredValues(css: string, selector: string, property: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const blockStart = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{`, 'g')
  const values: string[] = []
  for (const match of css.matchAll(blockStart)) {
    const start = (match.index ?? 0) + match[0].length
    const end = css.indexOf('}', start)
    if (end < 0) continue
    const body = css.slice(start, end)
    const declaration = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'm').exec(body)
    if (!declaration?.[1]) continue
    // padding 简写取第一个值（top）；padding-top 直接可用。
    values.push(declaration[1].trim().split(/\s+/)[0] ?? '')
  }
  return values
}

describe('settings drag strip', () => {
  const css = stripComments(readFileSync(CSS_PATH, 'utf8'))

  it('keeps the drag strip exactly as tall as the content top padding', () => {
    // 简写 padding 的第一个值就是 padding-top；只有 padding-top 时也命中同一个取值。
    const padTops = [
      ...declaredValues(css, '.settings-content', 'padding'),
      ...declaredValues(css, '.settings-content', 'padding-top'),
    ]
    const stripHeights = declaredValues(css, '.settings-content::before', 'height')

    expect(stripHeights.length).toBeGreaterThan(0)
    // 每个断点都要配对：数量不一致说明有人只加了一边。
    expect(stripHeights).toEqual(padTops)
  })

  it('still marks the strip as a window drag region', () => {
    // 高度对了但忘了 drag 会悄悄少一块可拖拽区域，同样属于回归。
    expect(css).toMatch(/\.settings-content::before\s*\{[^}]*-webkit-app-region:\s*drag/)
  })
})
