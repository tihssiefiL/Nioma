/** 第十九轮 P1：长期记忆确定性检索与有界注入。 */
import { describe, expect, it } from 'vitest'
import type { MemoryItem } from '@nioma/protocol'
import {
  memoryTokens,
  selectMemoriesForInjection,
  contextMemories,
} from './memory-retrieval'

let seq = 0
function mem(overrides: Partial<MemoryItem>): MemoryItem {
  seq += 1
  return {
    id: `m${seq}`,
    text: '条目',
    source: 'user',
    confidence: 1,
    createdAt: 1000,
    updatedAt: 1000,
    version: 1,
    ...overrides,
  }
}

describe('记忆检索相关性', () => {
  it('中英文混合分词同时覆盖中文二元组与英文词', () => {
    const tokens = memoryTokens('项目使用 Bun 和 Vitest 运行测试')
    expect(tokens).toEqual(expect.arrayContaining(['bun', 'vitest', '项目', '运行', '测试']))
    expect(tokens.length).toBeGreaterThan(5)
  })

  it('相关条目排在无关填充条目前面，且保留否定语义关键词', () => {
    const relevant = mem({ id: 'no-npm', text: '不要使用 npm 安装依赖', projectId: 'p1' })
    const filler = Array.from({ length: 40 }, (_, i) =>
      mem({ id: `f${i}`, text: `窗口样式填充条目 ${i}`, projectId: 'p1', updatedAt: 5000 + i }),
    )
    const result = selectMemoriesForInjection([...filler, relevant], { sessionId: 's', projectId: 'p1' }, '可以用 npm 安装依赖吗？', { maxItems: 5 })
    expect(result.ranked[0]?.id).toBe('no-npm')
    expect(result.items.some((item) => item.id === 'no-npm')).toBe(true)
    expect(result.items.length).toBeLessThanOrEqual(5)
  })

  it('作用域过滤先于相关性：其他项目/会话的同关键词条目不召回', () => {
    const mine = mem({ id: 'mine', text: '项目使用 Bun', projectId: 'p1' })
    const otherProject = mem({ id: 'other-p', text: '项目使用 Bun，项目 B 专属', projectId: 'p2' })
    const otherSession = mem({ id: 'other-s', text: '会话私有：项目使用 Bun', sessionId: 'other' })
    const result = selectMemoriesForInjection([mine, otherProject, otherSession], { sessionId: 's1', projectId: 'p1' }, '项目使用 Bun')
    expect(result.items.map((i) => i.id)).toEqual(['mine'])
  })

  it('去重、失效、停用、待确认与旧版待确认条目不注入', () => {
    const active = mem({ id: 'a', text: '项目使用 Bun', projectId: 'p1' })
    const dup = mem({ id: 'dup', text: '项目使用 bun', projectId: 'p1', updatedAt: 4000, confirmedAt: 4000 })
    const stale = mem({ id: 'stale', text: '项目使用 npm', projectId: 'p1', invalidatedAt: 1, supersededBy: 'a' })
    const disabled = mem({ id: 'disabled', text: '项目使用 pnpm', projectId: 'p1', disabled: true })
    const pending = mem({ id: 'pending', text: '项目使用 Rollup', projectId: 'p1', needsConfirmation: true })
    const legacy = mem({ id: 'legacy', text: '旧版推断项目使用 Bun', legacyInferred: true })
    const result = selectMemoriesForInjection([active, dup, stale, disabled, pending, legacy], { sessionId: 's', projectId: 'p1' }, '项目使用 Bun')
    expect(result.items.map((i) => i.id)).toEqual(['dup']) // 保留更新/确认更晚的一条
    expect(result.stats.eligible).toBe(2)
    expect(result.stats.afterDedupe).toBe(1)
  })

  it('有界 Top-K 与字符预算；小规模集合不因阈值误丢全局规则', () => {
    const many = Array.from({ length: 100 }, (_, i) =>
      mem({ id: `x${i}`, text: `通用偏好条目 ${i} ${'细节'.repeat(i % 10)}`, updatedAt: 1000 + i }),
    )
    const bounded = selectMemoriesForInjection(many, { sessionId: 's' }, '完全无关的查询', { maxItems: 8, maxChars: 120 })
    expect(bounded.items.length).toBeLessThanOrEqual(8)
    expect(bounded.items.reduce((sum, i) => sum + i.text.length, 0)).toBeLessThanOrEqual(120)
    expect(bounded.stats.dropped).toBeGreaterThan(80)

    const small = selectMemoriesForInjection(
      [mem({ id: 'g', text: '始终使用中文回复' })],
      { sessionId: 's' },
      '帮我改一个文件',
    )
    expect(small.items).toHaveLength(1)
  })

  it('禁用记忆时不注入；注入顺序稳定为 全局 → 项目 → 会话', () => {
    const items = [
      mem({ id: 's', text: '会话规则', sessionId: 's1' }),
      mem({ id: 'g', text: '全局规则' }),
      mem({ id: 'p', text: '项目规则', projectId: 'p1' }),
    ]
    const result = selectMemoriesForInjection(items, { sessionId: 's1', projectId: 'p1' }, '规则')
    expect(result.items.map((i) => i.id)).toEqual(['g', 'p', 's'])
    const store = {
      isEnabled: () => false,
      all: () => items,
    }
    expect(contextMemories(store, { sessionId: 's1', projectId: 'p1' }, '规则').items).toEqual([])
  })

  it('R20 小集合保留作用域内记忆；大集合才启用相关性闸门', () => {
    const small = [
      mem({ id: 'session', text: '会话私有临时要求', sessionId: 's1' }),
      mem({ id: 'project', text: '项目约定 A', projectId: 'p1' }),
    ]
    const kept = selectMemoriesForInjection(small, { sessionId: 's1', projectId: 'p1' }, '完全无关的问题')
    expect(kept.items.map((i) => i.id)).toEqual(expect.arrayContaining(['session', 'project']))
    expect(kept.stats.budget.filteredByRelevance).toBe(0)

    const large = [
      mem({ id: 'target', text: '项目使用 Bun', projectId: 'p1' }),
      ...Array.from({ length: 12 }, (_, i) =>
        mem({ id: `filler-${i}`, text: `窗口标题样式填充条目 ${i}`, projectId: 'p1' }),
      ),
    ]
    const gated = selectMemoriesForInjection(large, { sessionId: 's1', projectId: 'p1' }, '今天天气怎么样')
    expect(gated.items).toEqual([])
    expect(gated.stats.budget.filteredByRelevance).toBeGreaterThan(8)
  })

  it('R20 子 Agent 继承：scopeOnly 跳过相关性但保留作用域/预算隔离', () => {
    const items = [
      mem({ id: 'global', text: '所有项目都回复中文', source: 'user', confirmedAt: 1 }),
      mem({ id: 'project', text: '本项目使用 Bun', projectId: 'p1' }),
      mem({ id: 'other', text: '其他项目使用 pnpm', projectId: 'p2' }),
      mem({ id: 'private', text: '父会话临时要求', sessionId: 'parent' }),
      mem({ id: 'legacy', text: '旧版推断条目', legacyInferred: true }),
      ...Array.from({ length: 10 }, (_, i) =>
        mem({ id: `noise-${i}`, text: `窗口样式填充条目 ${i}`, projectId: 'p1' }),
      ),
    ]
    // 大集合默认行为：标题无关时不能把无关项目偏好填充进上下文
    const normal = selectMemoriesForInjection(items, { sessionId: 'child', projectId: 'p1' }, '文件统计')
    expect(normal.items.map((i) => i.id)).not.toContain('project')
    // 子会话继承：按作用域/预算完整选取
    const inherited = selectMemoriesForInjection(items, { sessionId: 'child', projectId: 'p1' }, '文件统计', {
      scopeOnly: true,
    })
    expect(inherited.items.map((i) => i.id)).toContain('global')
    expect(inherited.items.map((i) => i.id)).toContain('project')
    expect(inherited.items.map((i) => i.id)).not.toContain('other')
    expect(inherited.items.map((i) => i.id)).not.toContain('private')
    expect(inherited.items.map((i) => i.id)).not.toContain('legacy')
    // 预算仍然生效
    const bounded = selectMemoriesForInjection(items, { sessionId: 'child', projectId: 'p1' }, '文件统计', {
      scopeOnly: true,
      maxChars: 8,
    })
    expect(bounded.items).toEqual([])
    expect(bounded.stats.budget.skippedOverChars).toBeGreaterThan(0)
  })
})
