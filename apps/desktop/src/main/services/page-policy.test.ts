import { describe, expect, it } from 'vitest'
import {
  assertPageUrl,
  clampExtractChars,
  clampScrollDelta,
  isAllowedPageNavigation,
  normalizePageUrl,
  prioritizePageCandidates,
  readAxCandidate,
  resolveFindMaxResults,
  resolveObserveMaxElements,
  resolveViewport,
  resolveWaitTimeout,
} from './page-policy'

/** CDP 的 AX 节点形状：role/name 都是 `{ type, value }` 包装。 */
function axNode(input: {
  id?: number
  role?: string
  name?: string
  editable?: string | boolean
}): Record<string, unknown> {
  return {
    ...(input.id === undefined ? {} : { backendDOMNodeId: input.id }),
    ...(input.role === undefined ? {} : { role: { type: 'role', value: input.role } }),
    ...(input.name === undefined ? {} : { name: { type: 'computedString', value: input.name } }),
    ...(input.editable === undefined
      ? {}
      : { properties: [{ name: 'editable', value: { type: 'string', value: input.editable } }] }),
  }
}

describe('readAxCandidate', () => {
  it('reads role, name and backend node id', () => {
    const candidate = readAxCandidate(axNode({ id: 42, role: 'button', name: '发送' }))
    expect(candidate).toEqual({ backendNodeId: 42, role: 'button', name: '发送', editable: false })
  })

  it('keeps nameless interactive nodes so icon buttons stay findable', () => {
    expect(readAxCandidate(axNode({ id: 7, role: 'button' }))?.role).toBe('button')
    expect(readAxCandidate(axNode({ id: 8, role: 'textbox' }))?.role).toBe('textbox')
  })

  it('drops decorative nodes with neither name nor editability', () => {
    expect(readAxCandidate(axNode({ id: 9, role: 'generic' }))).toBeNull()
    expect(readAxCandidate(axNode({ id: 10, role: 'paragraph' }))).toBeNull()
  })

  it('rejects nodes without a usable backend id', () => {
    expect(readAxCandidate(axNode({ role: 'button', name: 'x' }))).toBeNull()
    expect(readAxCandidate(axNode({ id: 0, role: 'button', name: 'x' }))).toBeNull()
    expect(readAxCandidate(null)).toBeNull()
    expect(readAxCandidate('nope')).toBeNull()
  })

  it('treats the AX editable property as the write target signal', () => {
    const plaintext = readAxCandidate(axNode({ id: 11, role: 'textbox', editable: 'plaintext' }))
    expect(plaintext?.editable).toBe(true)

    const richtext = readAxCandidate(axNode({ id: 12, role: 'generic', name: '编辑器', editable: 'richtext' }))
    expect(richtext?.editable).toBe(true)

    const readonly = readAxCandidate(axNode({ id: 13, role: 'textbox', name: '只读', editable: 'false' }))
    expect(readonly?.editable).toBe(false)
  })

  it('truncates long names by role budget', () => {
    const longName = 'x'.repeat(400)
    expect(readAxCandidate(axNode({ id: 14, role: 'button', name: longName }))?.name).toHaveLength(160)
    expect(readAxCandidate(axNode({ id: 15, role: 'paragraph', name: longName }))?.name).toHaveLength(80)
  })
})

describe('prioritizePageCandidates', () => {
  const build = (interactive: number, context: number) => [
    ...Array.from({ length: interactive }, (_, index) => ({
      role: 'button',
      name: `btn-${index}`,
      editable: false,
    })),
    ...Array.from({ length: context }, (_, index) => ({
      role: 'paragraph',
      name: `p-${index}`,
      editable: false,
    })),
  ]

  it('spends about two thirds of the budget on interactive elements', () => {
    const { selected, counts } = prioritizePageCandidates(build(300, 300), 240)
    expect(counts.interactive).toBe(160)
    expect(counts.context).toBe(80)
    expect(selected).toHaveLength(240)
  })

  it('returns every candidate when the tree fits the budget', () => {
    const { selected, counts } = prioritizePageCandidates(build(10, 10), 240)
    expect(counts).toEqual({ candidates: 20, interactive: 10, context: 10 })
    expect(selected).toHaveLength(20)
  })

  it('fills leftover budget with context when there are few interactive nodes', () => {
    const { selected, counts } = prioritizePageCandidates(build(10, 300), 120)
    expect(counts.interactive).toBe(10)
    expect(counts.context).toBe(110)
    expect(selected).toHaveLength(120)
  })

  it('preserves document order instead of grouping by role', () => {
    const candidates = [
      { role: 'paragraph', name: 'a', editable: false },
      { role: 'button', name: 'b', editable: false },
      { role: 'paragraph', name: 'c', editable: false },
      { role: 'button', name: 'd', editable: false },
    ]
    const { selected } = prioritizePageCandidates(candidates, 20)
    expect(selected.map((item) => item.name)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('counts editable nodes as interactive even without an interactive role', () => {
    const candidates = [
      { role: 'generic', name: '富文本', editable: true },
      { role: 'paragraph', name: 'p', editable: false },
    ]
    const { counts } = prioritizePageCandidates(candidates, 20)
    expect(counts.interactive).toBe(1)
  })

  it('returns an empty selection for an empty tree', () => {
    const { selected, counts } = prioritizePageCandidates([], 240)
    expect(selected).toEqual([])
    expect(counts).toEqual({ candidates: 0, interactive: 0, context: 0 })
  })
})

describe('resolveObserveMaxElements', () => {
  it('defaults and clamps to the documented range', () => {
    expect(resolveObserveMaxElements()).toBe(240)
    expect(resolveObserveMaxElements(5)).toBe(20)
    expect(resolveObserveMaxElements(9999)).toBe(400)
    expect(resolveObserveMaxElements(120.9)).toBe(120)
  })

  it('rejects non-finite input', () => {
    expect(() => resolveObserveMaxElements(Number.NaN)).toThrow()
    expect(() => resolveObserveMaxElements(Number.POSITIVE_INFINITY)).toThrow()
  })
})

describe('normalizePageUrl', () => {
  it('opens bare domains over https', () => {
    expect(normalizePageUrl('example.com')).toBe('https://example.com')
    expect(normalizePageUrl('example.com/docs?a=1')).toBe('https://example.com/docs?a=1')
  })

  it('opens loopback over http so a local dev server works', () => {
    expect(normalizePageUrl('localhost:5173')).toBe('http://localhost:5173')
    expect(normalizePageUrl('127.0.0.1:3000/app')).toBe('http://127.0.0.1:3000/app')
    expect(normalizePageUrl('[::1]:8080')).toBe('http://[::1]:8080')
  })

  it('keeps an explicit scheme as written', () => {
    expect(normalizePageUrl('http://example.com')).toBe('http://example.com')
    expect(normalizePageUrl('https://example.com')).toBe('https://example.com')
  })

  it('treats port 443 on a bare host as https', () => {
    expect(normalizePageUrl('example.com:443')).toBe('https://example.com:443')
  })

  it('rejects an empty address', () => {
    expect(() => normalizePageUrl('   ')).toThrow(/PAGE_INVALID_URL/)
  })
})

describe('assertPageUrl', () => {
  it('accepts http and https', () => {
    expect(assertPageUrl('example.com')).toBe('https://example.com/')
  })

  it('rejects every non-web scheme', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'ftp://x/y']) {
      expect(() => assertPageUrl(url)).toThrow(/PAGE_INVALID_URL/)
    }
  })
})

describe('isAllowedPageNavigation', () => {
  it('allows web pages and the initial blank document only', () => {
    expect(isAllowedPageNavigation('https://example.com')).toBe(true)
    expect(isAllowedPageNavigation('http://localhost:5173')).toBe(true)
    expect(isAllowedPageNavigation('about:blank')).toBe(true)
    expect(isAllowedPageNavigation('file:///etc/passwd')).toBe(false)
    expect(isAllowedPageNavigation('javascript:alert(1)')).toBe(false)
    expect(isAllowedPageNavigation('not a url')).toBe(false)
  })
})

describe('parameter clamping', () => {
  it('bounds the viewport', () => {
    expect(resolveViewport()).toEqual({ width: 1280, height: 900 })
    expect(resolveViewport({ width: 100, height: 100 })).toEqual({ width: 320, height: 240 })
    expect(resolveViewport({ width: 9999, height: 9999 })).toEqual({ width: 2560, height: 1600 })
  })

  it('bounds extract chars, scroll delta, find results and wait timeout', () => {
    expect(clampExtractChars()).toBe(20_000)
    expect(clampExtractChars(10)).toBe(200)
    expect(clampExtractChars(999_999)).toBe(20_000)

    expect(clampScrollDelta(200_000)).toBe(50_000)
    expect(clampScrollDelta(-200_000)).toBe(-50_000)

    expect(resolveFindMaxResults()).toBe(20)
    expect(() => resolveFindMaxResults(0)).toThrow()
    expect(() => resolveFindMaxResults(51)).toThrow()

    expect(resolveWaitTimeout()).toBe(10_000)
    expect(resolveWaitTimeout(1)).toBe(250)
    expect(resolveWaitTimeout(60_000)).toBe(30_000)
  })
})
