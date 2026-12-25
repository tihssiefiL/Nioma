import { describe, expect, it } from 'vitest'
import { isHttpLink, resolveLinkOpen } from './link-open'

describe('resolveLinkOpen', () => {
  it('defaults to the in-app browser and advertises the system browser on hover', () => {
    expect(resolveLinkOpen('https://example.com/a', 'in-app', true)).toEqual({
      defaultMethod: 'in-app',
      alternateMethod: 'system',
      alternateLabel: '通过系统默认浏览器打开',
    })
  })

  it('opens in the system browser when configured, offering the in-app browser as the alternate', () => {
    expect(resolveLinkOpen('http://localhost:3000', 'system', true)).toEqual({
      defaultMethod: 'system',
      alternateMethod: 'in-app',
      alternateLabel: '在 Nioma 浏览器中打开',
    })
  })

  it('falls back to the system browser when the in-app browser is unavailable', () => {
    expect(resolveLinkOpen('https://example.com', 'in-app', false)).toEqual({
      defaultMethod: 'system',
      alternateMethod: null,
      alternateLabel: null,
    })
  })

  it('never offers the in-app browser for mailto links', () => {
    expect(resolveLinkOpen('mailto:hi@example.com', 'in-app', true)).toEqual({
      defaultMethod: 'system',
      alternateMethod: null,
      alternateLabel: null,
    })
    expect(resolveLinkOpen('mailto:hi@example.com', 'system', true).alternateMethod).toBeNull()
  })

  it('only treats http(s) urls as pages the in-app browser can load', () => {
    expect(isHttpLink('https://example.com')).toBe(true)
    expect(isHttpLink('http://localhost:5173')).toBe(true)
    expect(isHttpLink('mailto:hi@example.com')).toBe(false)
    expect(isHttpLink('file:///etc/passwd')).toBe(false)
  })
})
