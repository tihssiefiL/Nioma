/**
 * 第二十轮 P1：记忆注入字符预算回归（B1–B10）。
 *
 * 明确区分：
 * - 记忆正文预算（totalChars，正文码点）；
 * - 渲染后实际字符预算（renderedChars，含范围标签/列表标记/换行，按 Unicode 码点）；
 * - 标签及分隔符开销（labelOverheadChars / separatorChars）；
 * - Token 估算预算（ceil(renderedChars/4)，maxTokens 可选）。
 *
 * 任何情况下第一条记忆也不能突破预算；超长条目不截断（避免否定语义反转），
 * 跳过并写诊断。
 */
import { describe, expect, it } from 'vitest'
import type { MemoryItem } from '@nioma/protocol'
import {
  memoryCharLength,
  renderMemoryEntries,
  renderMemoryLine,
  selectMemoriesForInjection,
} from './memory-retrieval'

let seq = 0
function mem(overrides: Partial<MemoryItem>): MemoryItem {
  seq += 1
  return {
    id: `b${seq}`,
    text: '默认条目',
    source: 'user',
    confidence: 1,
    createdAt: 1000,
    updatedAt: 1000,
    version: 1,
    ...overrides,
  }
}

const viewer = { sessionId: 's1', projectId: 'p1' }

describe('P1 记忆字符预算 B1–B10', () => {
  it('B1 第一条记忆超过预算：不突破上限，跳过并给出诊断', () => {
    const long = mem({ id: 'long', text: '甲'.repeat(200) })
    const result = selectMemoriesForInjection([long], viewer, '', { maxChars: 32 })
    expect(result.items).toEqual([])
    expect(result.stats.selected).toBe(0)
    expect(result.stats.totalChars).toBe(0)
    expect(result.stats.renderedChars).toBe(0)
    expect(result.stats.budget.maxChars).toBe(32)
    expect(result.stats.budget.skippedOverChars).toBe(1)
    expect(result.stats.budget.diagnostics.join('\n')).toContain('跳过')
    expect(result.stats.budget.diagnostics.join('\n')).toContain('long')
  })

  it('外部复现场景：200 字符合成记忆 + maxChars 32 不再 selected=1 totalChars=200', () => {
    const synthetic = mem({ id: 'external-200', text: '乙'.repeat(200) })
    const result = selectMemoriesForInjection([synthetic], viewer, '', { maxChars: 32 })
    expect(result.items).toHaveLength(0)
    expect(result.stats.totalChars).toBe(0)
    expect(result.stats.budget.skippedOverChars).toBe(1)
  })

  it('B2 第一条超长、第二条满足预算：只注入满足预算的条目', () => {
    const long = mem({ id: 'long', text: '丙'.repeat(200), updatedAt: 9000 })
    const short = mem({ id: 'short', text: '用中文回复', updatedAt: 1000 })
    const result = selectMemoriesForInjection([long, short], viewer, '', { maxChars: 32 })
    expect(result.items.map((i) => i.id)).toEqual(['short'])
    expect(result.stats.renderedChars).toBeLessThanOrEqual(32)
    expect(result.stats.budget.skippedOverChars).toBe(1)
  })

  it('B3 多条记忆合计超过预算：按实际渲染字符截断（含标签与换行）', () => {
    const items = [
      mem({ id: 'a', text: '条目一'.repeat(10), updatedAt: 3000 }),
      mem({ id: 'b', text: '条目二'.repeat(10), updatedAt: 2000 }),
      mem({ id: 'c', text: '条目三'.repeat(10), updatedAt: 1000 }),
    ]
    const result = selectMemoriesForInjection(items, viewer, '', { maxChars: 80 })
    expect(result.items).toHaveLength(2)
    expect(result.stats.renderedChars).toBeLessThanOrEqual(80)
    expect(result.stats.renderedChars).toBe(memoryCharLength(renderMemoryEntries(result.items)))
    expect(result.stats.separatorChars).toBe(result.items.length - 1)
    expect(result.stats.labelOverheadChars).toBe(result.items.length * memoryCharLength('- [全局] '))
    expect(result.stats.totalChars).toBe(result.items.reduce((s, i) => s + memoryCharLength(i.text), 0))
    expect(result.stats.budget.skippedOverChars).toBe(1)
  })

  it('B4 maxChars 为 0：不注入任何记忆并明确诊断', () => {
    const result = selectMemoriesForInjection([mem({ id: 'x', text: '短' })], viewer, '', { maxChars: 0 })
    expect(result.items).toEqual([])
    expect(result.stats.budget.maxChars).toBe(0)
    expect(result.stats.budget.usedChars).toBe(0)
    expect(result.stats.budget.diagnostics.join('\n')).toContain('字符预算为 0')
    expect(result.stats.budget.skippedOverChars).toBe(1)
  })

  it('B5 极小字符预算：容不下最小条目时返回空集，不强行塞入第一条', () => {
    const result = selectMemoriesForInjection([mem({ id: 'x', text: '短' })], viewer, '', { maxChars: 5 })
    expect(result.items).toEqual([])
    expect(result.stats.budget.skippedOverChars).toBe(1)
    // 刚好等于渲染长度的边界：允许选择（预算 inclusive）
    const exact = memoryCharLength(renderMemoryLine(mem({ id: 'x2', text: '短' })))
    const boundary = selectMemoriesForInjection([mem({ id: 'x2', text: '短' })], viewer, '', { maxChars: exact })
    expect(boundary.items).toHaveLength(1)
    expect(boundary.stats.renderedChars).toBe(exact)
  })

  it('B6 中英文混合文本：按真实渲染码点精确控制预算', () => {
    const item = mem({ id: 'mix', text: '使用 Bun 和 Vitest 运行测试' })
    const cost = memoryCharLength(renderMemoryLine(item))
    const fits = selectMemoriesForInjection([item], viewer, '', { maxChars: cost })
    expect(fits.items.map((i) => i.id)).toEqual(['mix'])
    expect(fits.stats.renderedChars).toBe(cost)
    const tooSmall = selectMemoriesForInjection([item], viewer, '', { maxChars: cost - 1 })
    expect(tooSmall.items).toEqual([])
    expect(tooSmall.stats.budget.skippedOverChars).toBe(1)
  })

  it('B7 Emoji 与 Unicode：码点计数而非 UTF-16 长度，且不截断正文', () => {
    const text = '回答要简洁😀🚀'
    const item = mem({ id: 'emoji', text })
    expect(text.length).toBeGreaterThan(memoryCharLength(text))
    const cost = memoryCharLength(renderMemoryLine(item))
    const result = selectMemoriesForInjection([item], viewer, '', { maxChars: cost })
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.text).toBe(text)
    expect(result.stats.renderedChars).toBe(cost)
    expect(result.stats.budget.skippedOverChars).toBe(0)
  })

  it('B8 包含范围标签及换行的实际注入内容：统计与实际渲染块完全一致', () => {
    const items = [
      mem({ id: 'g', text: '全局规则' }),
      mem({ id: 'p', text: '项目规则', projectId: 'p1' }),
      mem({ id: 's', text: '会话规则', sessionId: 's1' }),
    ]
    const result = selectMemoriesForInjection(items, viewer, '规则', { maxChars: 6000 })
    expect(result.items.map((i) => i.id)).toEqual(['g', 'p', 's'])
    const rendered = renderMemoryEntries(result.items)
    expect(rendered).toBe(
      '- [全局] 全局规则\n- [本项目] 项目规则\n- [本会话] 会话规则',
    )
    expect(rendered.split('\n')).toHaveLength(3)
    expect(result.stats.renderedChars).toBe(memoryCharLength(rendered))
    expect(result.stats.labelOverheadChars).toBe(
      memoryCharLength('- [全局] ') + memoryCharLength('- [本项目] ') + memoryCharLength('- [本会话] '),
    )
    expect(result.stats.separatorChars).toBe(2)
    expect(result.stats.wrapperChars).toBeGreaterThan(0)
    // 预算恰好等于实际渲染块：三条都保留；少 1 个字符时最后一条被预算挡住
    const exact = selectMemoriesForInjection(items, viewer, '规则', { maxChars: memoryCharLength(rendered) })
    expect(exact.items).toHaveLength(3)
    const oneLess = selectMemoriesForInjection(items, viewer, '规则', { maxChars: memoryCharLength(rendered) - 1 })
    expect(oneLess.items).toHaveLength(2)
    expect(oneLess.stats.budget.skippedOverChars).toBe(1)
  })

  it('B9 单条超长用户偏好：整体跳过而非裁剪，不破坏否定语义', () => {
    const preference = mem({
      id: 'long-pref',
      text: `禁止执行 ${'危险操作说明'.repeat(60)} 且不得跳过审批`,
      confirmedAt: 1000,
    })
    const result = selectMemoriesForInjection([preference], viewer, '危险操作', { maxChars: 60 })
    expect(result.items).toEqual([])
    expect(result.stats.budget.skippedOverChars).toBe(1)
    // 原始条目未被改写（调用方持有的文本保持完整）
    expect(preference.text.startsWith('禁止执行')).toBe(true)
    expect(preference.text.endsWith('且不得跳过审批')).toBe(true)
    // 没有把被裁断的文本塞进结果
    expect(result.ranked).toEqual([])
  })

  it('B10 无可用预算（字符与 Token 估算均为 0）：返回空集并有完整诊断', () => {
    const byChars = selectMemoriesForInjection([mem({ id: 'x', text: '偏好' })], viewer, '', {
      maxChars: 0,
    })
    expect(byChars.items).toEqual([])
    expect(byChars.stats.budget.skippedOverChars).toBe(1)

    const byTokens = selectMemoriesForInjection([mem({ id: 'y', text: '偏好' })], viewer, '', {
      maxChars: 6000,
      maxTokens: 0,
    })
    expect(byTokens.items).toEqual([])
    expect(byTokens.stats.budget.skippedOverTokens).toBe(1)
    expect(byTokens.stats.budget.diagnostics.join('\n')).toContain('Token')
  })
})
