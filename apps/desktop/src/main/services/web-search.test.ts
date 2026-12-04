import { describe, expect, it } from 'vitest'
import { buildSearchUrl, normalizeResults } from './web-search'

describe('buildSearchUrl', () => {
  it('encodes the query', () => {
    expect(buildSearchUrl('electron utilityProcess')).toBe(
      'https://www.bing.com/search?q=electron%20utilityProcess&setlang=zh-hans',
    )
  })

  it('encodes special characters', () => {
    const url = buildSearchUrl('a&b=c?d')
    expect(url).toContain('q=a%26b%3Dc%3Fd')
  })
})

describe('normalizeResults', () => {
  const raw = [
    { title: ' T1 ', url: ' https://a.example/1 ', snippet: ' s1 ' },
    { title: 'T2', url: 'https://a.example/2', snippet: '' },
  ]

  it('trims fields and keeps valid entries', () => {
    expect(normalizeResults(raw, 8)).toEqual([
      { title: 'T1', url: 'https://a.example/1', snippet: 's1' },
      { title: 'T2', url: 'https://a.example/2', snippet: '' },
    ])
  })

  it('drops entries without title or url', () => {
    const input = [{ title: '', url: 'https://x.com' }, { title: 'X', url: '' }, null, 42]
    expect(normalizeResults(input, 8)).toEqual([])
  })

  it('drops non-http(s) urls', () => {
    const input = [
      { title: 'A', url: 'javascript:alert(1)' },
      { title: 'B', url: 'file:///etc/passwd' },
      { title: 'C', url: 'ftp://x.com/f' },
    ]
    expect(normalizeResults(input, 8)).toEqual([])
  })

  it('deduplicates by url and caps the count', () => {
    const input = [
      { title: 'A', url: 'https://x.com/1' },
      { title: 'A again', url: 'https://x.com/1' },
      { title: 'B', url: 'https://x.com/2' },
      { title: 'C', url: 'https://x.com/3' },
    ]
    const out = normalizeResults(input, 2)
    expect(out).toHaveLength(2)
    expect(out.map((item) => item.url)).toEqual(['https://x.com/1', 'https://x.com/2'])
  })

  it('returns empty for non-array input', () => {
    expect(normalizeResults(undefined, 8)).toEqual([])
    expect(normalizeResults('nope', 8)).toEqual([])
    expect(normalizeResults({}, 8)).toEqual([])
  })
})