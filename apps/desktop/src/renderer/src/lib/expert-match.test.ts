import { describe, expect, it } from 'vitest'
import type { ExpertProfile } from '@nioma/protocol'
import { recommendExpertIds, scoreExpert } from './expert-match'

function expert(id: string, capabilities: string[]): ExpertProfile {
  return {
    id,
    name: id,
    description: '',
    systemPrompt: '',
    capabilities,
    limitations: [],
    allowedTools: ['read'],
    writeScope: 'readonly',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

const frontend = expert('frontend', ['frontend', 'ui', 'accessibility'])
const backend = expert('backend', ['backend', 'api', 'auth'])
const data = expert('data', ['database', 'migration'])
const architect = expert('architect', ['architecture', 'trade-off'])
const product = expert('product', ['product', 'requirements'])
const roster = [product, frontend, backend, data, architect]

describe('scoreExpert', () => {
  it('scores the expert whose capabilities match the requirement topic', () => {
    expect(scoreExpert('给页面加一个筛选面板，调整按钮样式', frontend)).toBeGreaterThan(0)
    expect(scoreExpert('给页面加一个筛选面板，调整按钮样式', backend)).toBe(0)
  })

  it('returns zero for an empty requirement instead of matching everything', () => {
    expect(scoreExpert('   ', frontend)).toBe(0)
  })
})

describe('recommendExpertIds', () => {
  it('preselects the frontend expert for a UI request', () => {
    expect(recommendExpertIds('给首页加一个筛选面板，点按钮展开', roster)[0]).toBe('frontend')
  })

  it('preselects the backend expert for an API request', () => {
    expect(recommendExpertIds('给上传接口加鉴权与超时重试', roster)[0]).toBe('backend')
  })

  it('falls back to clarification roles when no topic matches', () => {
    const picked = recommendExpertIds('把这件事做得更好一点', roster)
    expect(picked).toContain('product')
    expect(picked).not.toContain('data')
  })

  it('returns nothing before a requirement is written', () => {
    expect(recommendExpertIds('', roster)).toEqual([])
  })

  it('respects the limit and keeps the order stable for ties', () => {
    const picked = recommendExpertIds('界面和接口都要改', roster, 2)
    expect(picked).toHaveLength(2)
    expect(picked[0]).toBe('frontend')
    expect(picked[1]).toBe('backend')
  })
})
