import { describe, expect, it } from 'vitest'
import { resolveTaskOwnerId } from './analysis'

const experts = [
  { id: 'e-product', name: '产品与需求澄清专家' },
  { id: 'e-frontend', name: '前端与交互专家' },
  { id: 'e-backend', name: '服务端与接口专家' },
]

describe('resolveTaskOwnerId', () => {
  it('matches the exact expert name', () => {
    expect(resolveTaskOwnerId('前端与交互专家', experts)).toBe('e-frontend')
  })

  it('matches a shortened name the coordinator wrote', () => {
    // 协调者常把「前端与交互专家」写成「前端专家」：去掉角色后缀后能对上。
    expect(resolveTaskOwnerId('前端专家', experts)).toBe('e-frontend')
    expect(resolveTaskOwnerId('服务端专家', experts)).toBe('e-backend')
  })

  it('ignores whitespace and case', () => {
    expect(resolveTaskOwnerId('  前端与交互专家 ', experts)).toBe('e-frontend')
  })

  it('returns undefined for an unknown owner instead of guessing', () => {
    expect(resolveTaskOwnerId('运维专家', experts)).toBeUndefined()
    expect(resolveTaskOwnerId('', experts)).toBeUndefined()
  })

  it('refuses to bind when the fuzzy match is ambiguous', () => {
    const ambiguous = [
      { id: 'e-1', name: '前端与交互专家' },
      { id: 'e-2', name: '前端性能专家' },
    ]
    // 「前端」同时模糊命中两位：宁可不绑定，也不要挂到错误角色上。
    expect(resolveTaskOwnerId('前端专家', ambiguous)).toBeUndefined()
  })
})
