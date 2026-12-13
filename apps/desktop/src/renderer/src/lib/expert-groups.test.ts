import { describe, expect, it } from 'vitest'
import type { ExpertCategory, ExpertProfile } from '@nioma/protocol'
import { categoryRank, groupExpertsByCategory } from './expert-groups'

function expert(id: string, category: ExpertCategory): ExpertProfile {
  return {
    id,
    name: id,
    description: '',
    category,
    systemPrompt: '',
    capabilities: [],
    limitations: [],
    allowedTools: ['read'],
    writeScope: 'readonly',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

describe('groupExpertsByCategory', () => {
  it('groups in the fixed category order regardless of input order', () => {
    const groups = groupExpertsByCategory([
      expert('custom', 'general'),
      expert('linux', 'infrastructure'),
      expert('frontend', 'engineering'),
      expert('product', 'product'),
    ])

    expect(groups.map((group) => group.category)).toEqual([
      'product',
      'engineering',
      'infrastructure',
      'general',
    ])
    expect(groups.map((group) => group.label)).toEqual([
      '产品与需求',
      '研发与工程',
      '基础设施与运维',
      '通用',
    ])
    expect(groups[2]?.experts.map((item) => item.id)).toEqual(['linux'])
  })

  it('drops categories with no members instead of rendering empty headings', () => {
    const groups = groupExpertsByCategory([expert('linux', 'infrastructure')])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.category).toBe('infrastructure')
  })

  it('puts an unrecognised category into general instead of losing the expert', () => {
    const groups = groupExpertsByCategory([expert('weird', 'unknown' as ExpertCategory)])
    expect(groups.map((group) => group.category)).toEqual(['general'])
    expect(groups[0]?.experts.map((item) => item.id)).toEqual(['weird'])
  })
})

describe('categoryRank', () => {
  it('ranks known categories in display order and unknown ones last', () => {
    expect(categoryRank('product')).toBeLessThan(categoryRank('engineering'))
    expect(categoryRank('infrastructure')).toBeLessThan(categoryRank('general'))
    expect(categoryRank('unknown' as ExpertCategory)).toBeGreaterThan(categoryRank('general'))
    expect(categoryRank(undefined)).toBeGreaterThan(categoryRank('general'))
  })
})
