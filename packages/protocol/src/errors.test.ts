import { describe, expect, it } from 'vitest'
import { ERROR_CODES, describeError } from './errors'

describe('error code dictionary', () => {
  it('gives every code a non-empty Chinese message', () => {
    for (const [code, message] of Object.entries(ERROR_CODES)) {
      expect(code).toMatch(/^[A-Z][A-Z_]+$/)
      expect(message.length).toBeGreaterThan(0)
      expect(message).toMatch(/[\u4e00-\u9fff]/)
    }
  })

  it('formats code + message', () => {
    expect(describeError('PATH_OUTSIDE_GRANT')).toBe(
      'PATH_OUTSIDE_GRANT: 路径超出授权目录，拒绝访问',
    )
  })

  it('appends detail in parentheses', () => {
    expect(describeError('SEARCH_FAILED', '-105 NAME_NOT_RESOLVED')).toBe(
      'SEARCH_FAILED: 搜索页加载失败（-105 NAME_NOT_RESOLVED）',
    )
  })
})