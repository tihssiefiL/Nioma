import { describe, expect, it } from 'vitest'
import { normalizePickedElement, toSourceLocation } from './page-picker'

describe('toSourceLocation', () => {
  it('strips origin and query from a dev-server source frame', () => {
    // Vite dev 的栈帧长这样：源码路径 + 时间戳查询串。
    expect(
      toSourceLocation({ url: 'http://localhost:5199/src/App.tsx?t=1796864293974', line: 14, column: 29 }),
    ).toEqual({ path: '/src/App.tsx', line: 14, column: 29 })
  })

  it('keeps a file:// path', () => {
    expect(toSourceLocation({ url: 'file:///Users/me/app/src/Card.tsx', line: 3, column: 1 })).toEqual({
      path: '/Users/me/app/src/Card.tsx',
      line: 3,
      column: 1,
    })
  })

  it('refuses to call a bundled asset a source location', () => {
    // 生产构建里栈帧只可能指向打包产物，那不是源码，不能当成源码位置展示。
    expect(toSourceLocation({ url: 'http://localhost:5200/assets/index-B0NHdQpE.js', line: 1, column: 900 })).toBeNull()
    expect(toSourceLocation({ url: 'http://x/dist/app.js', line: 1, column: 1 })).toBeNull()
  })

  it('returns null when there is no frame', () => {
    expect(toSourceLocation(undefined)).toBeNull()
  })

  it('returns null for a non-web scheme', () => {
    expect(toSourceLocation({ url: 'chrome://flags', line: 1, column: 1 })).toBeNull()
  })
})

describe('normalizePickedElement', () => {
  const base = {
    selector: 'main > div.card:nth-of-type(2) > span.price',
    tag: 'span',
    id: null,
    classes: ['price'],
    role: null,
    ariaLabel: null,
    text: '¥NaN',
    box: { x: 320, y: 180, width: 240, height: 24 },
    componentChain: ['OrderCard', 'App'],
    sourceFrames: [{ url: 'http://localhost:5199/src/components/OrderCard.tsx?t=1', line: 5, column: 11 }],
    styleSources: [
      { selector: '.price', devId: '/Users/me/app/src/components/card.css', href: null, line: 7 },
    ],
    pageUrl: 'http://localhost:5199/',
    pageTitle: '订单确认',
  }

  it('keeps element facts, component chain, source and style source', () => {
    const picked = normalizePickedElement(base)
    expect(picked).not.toBeNull()
    expect(picked?.selector).toBe(base.selector)
    expect(picked?.componentChain).toEqual(['OrderCard', 'App'])
    expect(picked?.source).toEqual({ path: '/src/components/OrderCard.tsx', line: 5, column: 11 })
    expect(picked?.styleSource).toEqual({ path: '/Users/me/app/src/components/card.css', line: 7 })
  })

  it('degrades honestly when the page has no React info', () => {
    const picked = normalizePickedElement({
      ...base,
      componentChain: [],
      sourceFrames: [],
      styleSources: [],
    })
    expect(picked?.componentChain).toEqual([])
    expect(picked?.source).toBeNull()
    expect(picked?.styleSource).toBeNull()
    // 元素事实仍在：这才是「同名元素多」时真正解决问题的部分。
    expect(picked?.selector).toBe(base.selector)
    expect(picked?.text).toBe('¥NaN')
  })

  it('drops malformed frames instead of inventing a location', () => {
    const picked = normalizePickedElement({
      ...base,
      sourceFrames: [{ url: 'http://localhost:5199/src/A.tsx', line: 'nope' }, { junk: true }],
    })
    expect(picked?.source).toBeNull()
  })

  it('uses Vue __file as a file-level source when there are no React frames', () => {
    // Vue 只给文件不给行号：line 记 0，UI 据此显示「文件级」而不是 :0。
    const picked = normalizePickedElement({
      ...base,
      componentChain: ['OrderCard', 'App'],
      sourceFrames: [],
      vueFile: '/Users/me/app/src/components/OrderCard.vue',
    })
    expect(picked?.source).toEqual({ path: '/Users/me/app/src/components/OrderCard.vue', line: 0, column: 0 })
    expect(picked?.componentChain).toEqual(['OrderCard', 'App'])
  })

  it('prefers a React stack frame over a Vue file', () => {
    const picked = normalizePickedElement({
      ...base,
      vueFile: '/Users/me/app/src/components/Ignored.vue',
    })
    expect(picked?.source?.path).toBe('/src/components/OrderCard.tsx')
    expect(picked?.source?.line).toBe(5)
  })

  it('rejects payloads without a selector', () => {
    expect(normalizePickedElement(null)).toBeNull()
    expect(normalizePickedElement({})).toBeNull()
    expect(normalizePickedElement({ selector: '' })).toBeNull()
  })
})
