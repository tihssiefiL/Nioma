import { describe, expect, it } from 'vitest'
import {
  ToolProgressiveRegistry,
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  TOOL_SEARCH_META_NAME,
  type ProgressiveToolSpec,
} from './tool-progressive-loading'

function catalog(mcp = 0): ProgressiveToolSpec[] {
  return buildProgressiveCatalog({ extraTools: syntheticMcpSpecs(mcp) })
}

describe('Round 24.2.1 工具发现匹配与 D 混合模式', () => {
  it('搜索支持名称、描述、关键词与类别匹配，且中英文查询能命中工具', () => {
    const entries = catalog(6)
    const reg = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'unknown', maxDiscoveryCalls: 20 })
    expect(reg.searchTools('读取这个文件的内容', 5).matched).toContain('read')
    expect(reg.searchTools('take a screenshot of the current browser tab', 5).matched).toContain(
      'page_screenshot',
    )
    expect(reg.searchTools('把网页画面截下来', 5).matched).toContain('page_screenshot')
    expect(reg.searchTools('mcp', 5).loaded.some((name) => name.startsWith('mcp__'))).toBe(true)
    const byName = reg.searchTools('todo_toggle', 5)
    expect(byName.loaded).toContain('todo_toggle')
    const byCategory = reg.searchTools('browser', 8)
    expect(byCategory.matched).toContain('page_open')
    expect(reg.rankTools(''.trim())).toEqual([])
  })

  it('无匹配返回 tool_not_found，不激活任何工具', () => {
    const entries = catalog(0)
    const reg = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'coding' })
    const before = reg.getActiveToolNames()
    const result = reg.searchTools('帮我订一张去上海的机票', 5)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('tool_not_found')
    expect(result.matched).toEqual([])
    expect(reg.getActiveToolNames()).toEqual(before)
    expect(reg.getStats().discoveryFailures).toBe(1)
  })

  it('D 高置信度类别预加载类别组且仍保留 tool_search；低置信度只保留核心 + tool_search', () => {
    const entries = catalog(3)
    const high = new ToolProgressiveRegistry({
      entries,
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.9,
    })
    expect(high.isActive('page_open')).toBe(true)
    expect(high.isActive('page_act')).toBe(true)
    expect(high.isActive('web_search')).toBe(true)
    expect(high.isActive('memory_list')).toBe(false)
    expect(high.isActive(TOOL_SEARCH_META_NAME)).toBe(true)
    const searched = high.searchTools('记住这个偏好', 3)
    expect(searched.loaded).toContain('memory_add')
    expect(high.isActive('memory_add')).toBe(true)

    const low = new ToolProgressiveRegistry({
      entries,
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.3,
    })
    expect(low.isActive('page_open')).toBe(false)
    expect(low.isActive(TOOL_SEARCH_META_NAME)).toBe(true)
    expect(low.searchTools('打开网页并点击按钮', 3).loaded).toContain('page_open')
  })

  it('D 支持中途类别切换、已发现工具复用，并限制连续搜索与无进展循环', async () => {
    const entries = catalog(4)
    const reg = new ToolProgressiveRegistry({
      entries,
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.9,
      maxDiscoveryCalls: 10,
    })
    // 发现一个非当前类别工具，随后切换类别，发现结果应复用。
    expect(reg.searchTools('记住这个偏好', 3).loaded).toContain('memory_add')
    const switched = reg.applyCategory('git', 0.8)
    expect(switched.ok).toBe(true)
    expect(reg.isActive('memory_add')).toBe(true)
    expect(reg.isActive('page_act')).toBe(false)
    expect(reg.getCategoryState().categorySwitchCount).toBe(1)
    expect(reg.getStats().categorySwitchCount).toBe(1)

    // 严格防护：重复查询直接拒绝并计为阻断。
    const first = reg.searchTools('查询测试记录', 3)
    expect(first.ok).toBe(true)
    const duplicate = reg.searchTools('查询测试记录', 3)
    expect(duplicate.ok).toBe(false)
    expect(duplicate.error).toBe('duplicate_search')
    expect(reg.getStats().loopGuardBlocks).toBeGreaterThanOrEqual(1)

    // 连续搜索上限：两次发现未穿插普通工具调用后，第三次被阻断。
    const reg2 = new ToolProgressiveRegistry({
      entries,
      mode: 'D',
      category: 'unknown',
      categoryConfidence: 0,
      maxConsecutiveDiscoveryCalls: 2,
      maxDiscoveryCalls: 10,
    })
    expect(reg2.searchTools('读取文件', 2).ok).toBe(true)
    expect(reg2.searchTools('打开网页', 2).ok).toBe(true)
    const third = reg2.searchTools('记住偏好', 2)
    expect(third.ok).toBe(false)
    expect(third.error).toBe('discovery_loop_limit')
    // 普通工具调用后连续计数重置（core read 已激活）。
    expect((await reg2.execute('read', { path: 'a' })).ok).toBe(true)
  })

  it('连续无进展搜索达到上限后被阻断，且 D 回退不突破权限/禁用/离线边界与 Chat 零工具', async () => {
    const entries = catalog(2)
    const reg = new ToolProgressiveRegistry({
      entries,
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.9,
      maxDiscoveryCalls: 10,
      disabledTools: ['page_screenshot'],
      mcpOnline: { server1: false },
      permissionCheck: (name) => (name === 'memory_delete' ? { allowed: false } : { allowed: true }),
    })
    // 第一次搜索命中已激活工具（无新加载）→ 无进展计数 1。
    const noProgress1 = reg.searchTools('打开网页', 2)
    expect(noProgress1.ok).toBe(true)
    expect(noProgress1.loaded).toEqual([])
    // 第二次无进展查询（不同 query，命中已激活 browser 工具）→ 计数 2。
    const noProgress2 = reg.searchTools('点击按钮', 2)
    expect(noProgress2.ok).toBe(true)
    expect(noProgress2.loaded).toEqual([])
    const blocked = reg.searchTools('查看页面快照', 2)
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toBe('discovery_no_progress')

    const fallback = reg.fallbackToFull('discovery_failed')
    expect(fallback.ok).toBe(true)
    expect(reg.isActive('memory_add')).toBe(true)
    expect(reg.isActive('memory_delete')).toBe(false)
    expect(reg.isActive('page_screenshot')).toBe(false)
    expect(reg.isActive('mcp__server1__tool_1')).toBe(false)
    expect(await reg.execute('memory_delete', { id: 'x' })).toEqual({
      ok: false,
      error: 'permission_denied',
    })

    const chatEntries = buildProgressiveCatalog({ mode: 'chat', scope: 'project' })
    const chat = new ToolProgressiveRegistry({
      entries: chatEntries,
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.99,
    })
    expect(chat.getActiveTools()).toHaveLength(0)
    expect(chat.searchTools('read').ok).toBe(false)
    expect(await chat.execute('read', { path: 'a' })).toEqual({ ok: false, error: 'tool_not_found' })
  })
})
