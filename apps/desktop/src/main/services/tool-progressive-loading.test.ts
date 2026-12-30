import { describe, expect, it } from 'vitest'
import { projectScopeToolPolicy } from './child-session-policy'
import {
  CORE_TOOL_NAMES,
  CORE_TOOL_SELECTION_RATIONALE,
  CATEGORY_TOOL_GROUPS,
  ToolProgressiveRegistry,
  buildProgressiveCatalog,
  measureToolSpecs,
  syntheticMcpSpecs,
  TOOL_SEARCH_META_NAME,
  type ProgressiveToolSpec,
} from './tool-progressive-loading'

function catalogWithMcp(mcpCount = 0): ProgressiveToolSpec[] {
  return buildProgressiveCatalog({ extraTools: syntheticMcpSpecs(mcpCount) })
}

describe('Round 24.2 工具渐进式加载原型', () => {
  it('核心工具选择依据明确且确实降低首次请求工具 Schema 至少 50%', () => {
    expect(Object.keys(CORE_TOOL_SELECTION_RATIONALE).sort()).toEqual([...CORE_TOOL_NAMES].sort())
    for (const rationale of Object.values(CORE_TOOL_SELECTION_RATIONALE)) {
      expect(rationale.trim().length).toBeGreaterThan(0)
    }
    const entries = catalogWithMcp(0)
    const full = new ToolProgressiveRegistry({ entries, mode: 'A' })
    const progressive = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'coding' })
    const fullMeasure = measureToolSpecs(full.getActiveTools())
    const bMeasure = measureToolSpecs(progressive.getActiveTools())
    const reduction = 1 - bMeasure.estimatedTokens / fullMeasure.estimatedTokens
    expect(fullMeasure.count).toBe(41)
    expect(progressive.getActiveToolNames()).not.toContain('page_open')
    expect(progressive.getActiveToolNames()).not.toContain('memory_list')
    expect(reduction).toBeGreaterThanOrEqual(0.5)
    // 核心工具任务（都在 core 中）首次请求包含全部所需核心工具。
    expect(progressive.getActiveToolNames()).toEqual(
      expect.arrayContaining(['read', 'write', 'edit', 'bash', 'grep', 'find', 'present', 'task_plan']),
    )
    expect(progressive.isActive(TOOL_SEARCH_META_NAME)).toBe(true)
  })

  it('B 模式支持搜索、发现、获取完整定义并正常调用，且重复发现不重复加载', async () => {
    const entries = catalogWithMcp(3)
    const registry = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'coding' })
    expect(registry.isActive('page_open')).toBe(false)
    const beforeCount = registry.getActiveTools().length

    const definition = registry.getToolDefinition('page_open')
    expect(definition.ok).toBe(true)
    if (definition.ok) {
      const parsed = JSON.parse(definition.tool.serializedJson) as { function: { name: string } }
      expect(parsed.function.name).toBe('page_open')
      expect(definition.tool.schemaJson).toContain('url')
      expect(definition.tool.schemaJson.length).toBeGreaterThan(0)
    }

    const search = registry.searchTools('page open browser', 4)
    expect(search.ok).toBe(true)
    expect(search.loaded).toContain('page_open')
    expect(registry.isActive('page_open')).toBe(true)
    expect(registry.getActiveTools().length).toBeGreaterThan(beforeCount)

    const called = await registry.execute('page_open', { url: 'http://localhost:3000' })
    expect(called.ok).toBe(true)

    const activeAfter = registry.getActiveToolNames()
    const loadedAfter = registry.getDiscoveredNames()
    const second = registry.searchTools('page open browser', 4)
    expect(second.ok).toBe(true)
    expect(second.loaded).toEqual([])
    expect(second.alreadyLoaded).toContain('page_open')
    expect(second.duplicate).toBe(true)
    expect(registry.getActiveToolNames()).toEqual(activeAfter)
    expect(registry.getDiscoveredNames()).toEqual(loadedAfter)
    expect(registry.getStats().duplicateDiscoveryCalls).toBe(1)
  })

  it('B 模式覆盖 MCP 工具并可发现后调用', async () => {
    const entries = catalogWithMcp(4)
    const registry = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'mcp' })
    expect(registry.isActive('mcp__server0__tool_0')).toBe(false)
    const search = registry.searchTools('mcp__server0__tool_0', 2)
    expect(search.ok).toBe(true)
    expect(search.loaded).toContain('mcp__server0__tool_0')
    const result = await registry.execute('mcp__server0__tool_0', { query: 'x' })
    expect(result.ok).toBe(true)
  })

  it('处理同名工具冲突：内置优先、MCP 冲突禁用且可诊断；同源重名全部排除', () => {
    const entries = catalogWithMcp(0)
    const builtin = entries.find((item) => item.name === 'read')!
    const conflictEntries: ProgressiveToolSpec[] = [
      ...entries,
      { ...builtin, source: 'mcp', group: 'mcp', mcpServer: 'srv', description: 'MCP shadow read' },
      {
        ...builtin,
        name: 'dup_tool',
        description: 'first dup',
      },
      {
        ...builtin,
        name: 'dup_tool',
        description: 'second dup',
      },
    ]
    const registry = new ToolProgressiveRegistry({ entries: conflictEntries, mode: 'B', category: 'coding' })
    const conflicts = registry.getConflicts()
    expect(conflicts.find((item) => item.name === 'read')?.reason).toBe('duplicate_name_mcp_blocked')
    expect(conflicts.find((item) => item.name === 'dup_tool')?.reason).toBe('duplicate_tool_name')
    expect(registry.isActive('read')).toBe(true)
    expect(registry.getToolDefinition('dup_tool')).toEqual({ ok: false, error: 'duplicate_tool_name' })
    const search = registry.searchTools('dup_tool', 4)
    expect(search.loaded).not.toContain('dup_tool')
  })

  it('处理工具不存在、被禁用、权限拒绝、MCP 离线与发现失败/次数上限', async () => {
    const entries = catalogWithMcp(3)
    const registry = new ToolProgressiveRegistry({
      entries,
      mode: 'B',
      category: 'coding',
      disabledTools: ['todo_add'],
      mcpOnline: { server0: true },
      permissionCheck: (name) => (name === 'memory_delete' ? { allowed: false, reason: 'denied' } : { allowed: true }),
      maxDiscoveryCalls: 2,
    })
    expect(registry.getToolDefinition('no_such_tool')).toEqual({ ok: false, error: 'tool_not_found' })
    expect(registry.getToolDefinition('todo_add')).toEqual({ ok: false, error: 'tool_disabled' })
    expect(registry.getToolDefinition('memory_delete')).toEqual({ ok: false, error: 'permission_denied' })
    const disabledSearch = registry.searchTools('todo_add', 4)
    expect(disabledSearch.loaded).not.toContain('todo_add')
    const deniedSearch = registry.searchTools('memory_delete', 4)
    expect(deniedSearch.loaded).not.toContain('memory_delete')
    expect(await registry.execute('memory_delete', { id: 'm1' })).toEqual({
      ok: false,
      error: 'permission_denied',
    })
    expect(await registry.execute('not_exists', {})).toEqual({ ok: false, error: 'tool_not_found' })

    // MCP 离线：不可搜索、不可获取定义、不可调用。
    registry.setMcpServerOnline('server0', false)
    expect(registry.getToolDefinition('mcp__server0__tool_0')).toEqual({ ok: false, error: 'mcp_offline' })
    const offlineSearch = registry.searchTools('mcp__server0__tool_0', 4)
    expect(offlineSearch.loaded).not.toContain('mcp__server0__tool_0')
    expect(await registry.execute('mcp__server0__tool_0', { query: 'x' })).toEqual({
      ok: false,
      error: 'mcp_offline',
    })

    // 发现失败不激活任何工具。
    const failing = new ToolProgressiveRegistry({
      entries,
      mode: 'B',
      category: 'coding',
      discoveryFailure: true,
    })
    const before = failing.getActiveToolNames()
    const failed = await failing.execute(TOOL_SEARCH_META_NAME, { query: 'page_open' })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error).toBe('discovery_failed')
    expect(failing.getActiveToolNames()).toEqual(before)

    // 发现次数上限后不再消耗模型往返且不激活新工具。
    const budgetRegistry = new ToolProgressiveRegistry({
      entries,
      mode: 'B',
      category: 'coding',
      maxDiscoveryCalls: 2,
    })
    expect(budgetRegistry.searchTools('todo', 4).ok).toBe(true)
    const afterFirst = budgetRegistry.getActiveToolNames()
    expect(budgetRegistry.searchTools('page', 4).ok).toBe(true)
    const beforeOver = budgetRegistry.getActiveToolNames()
    const over = budgetRegistry.searchTools('memory', 4)
    expect(over.ok).toBe(false)
    expect(over.error).toBe('discovery_budget_exhausted')
    expect(budgetRegistry.getStats().discoveryBudgetExhausted).toBe(1)
    expect(budgetRegistry.getActiveToolNames()).toEqual(beforeOver)
    expect(afterFirst).not.toContain('page_open')
  })

  it('C 模式按任务类别加载工具组', () => {
    const entries = catalogWithMcp(3)
    const coding = new ToolProgressiveRegistry({ entries, mode: 'C', category: 'coding' })
    expect(coding.isActive('page_open')).toBe(false)
    expect(coding.isActive('memory_list')).toBe(false)
    const browser = new ToolProgressiveRegistry({ entries, mode: 'C', category: 'browser' })
    expect(browser.isActive('page_open')).toBe(true)
    expect(browser.isActive('page_act')).toBe(true)
    expect(browser.isActive('web_search')).toBe(true)
    expect(browser.isActive('memory_list')).toBe(false)
    const memory = new ToolProgressiveRegistry({ entries, mode: 'C', category: 'memory' })
    expect(memory.isActive('memory_list')).toBe(true)
    expect(memory.isActive('todo_list')).toBe(true)
    expect(CATEGORY_TOOL_GROUPS.mcp).toContain('mcp')
    const mcp = new ToolProgressiveRegistry({ entries, mode: 'C', category: 'mcp' })
    expect(mcp.isActive('mcp__server0__tool_0')).toBe(true)
    // C 模式未知类别只给核心，缺失工具暴露后走全量回退。
    const unknown = new ToolProgressiveRegistry({ entries, mode: 'C', category: 'unknown' })
    expect(unknown.isActive('todo_toggle')).toBe(false)
  })

  it('全量回退可验证且不绕过权限/禁用/离线/冲突排除', async () => {
    const entries = catalogWithMcp(2)
    const registry = new ToolProgressiveRegistry({
      entries,
      mode: 'B',
      category: 'coding',
      disabledTools: ['page_screenshot'],
      mcpOnline: { server1: false },
      permissionCheck: (name) => (name === 'memory_delete' ? { allowed: false } : { allowed: true }),
    })
    const fallback = registry.fallbackToFull('discovery_failure')
    expect(fallback.ok).toBe(true)
    expect(registry.isFullFallbackActive()).toBe(true)
    expect(registry.isActive('page_open')).toBe(true)
    expect(registry.isActive('memory_delete')).toBe(false)
    expect(registry.isActive('page_screenshot')).toBe(false)
    expect(registry.isActive('mcp__server1__tool_1')).toBe(false)
    expect(registry.isActive(TOOL_SEARCH_META_NAME)).toBe(false)
    expect(registry.getStats().fallbackCount).toBe(1)
    expect(registry.getStats().fallbackReasons).toEqual(['discovery_failure'])
    expect(await registry.execute('memory_delete', { id: 'x' })).toEqual({
      ok: false,
      error: 'permission_denied',
    })
    expect(await registry.execute('page_screenshot', {})).toEqual({
      ok: false,
      error: 'tool_disabled',
    })
    expect(await registry.execute('page_open', { url: 'http://localhost' })).toEqual(
      expect.objectContaining({ ok: true }),
    )
  })

  it('Chat 零工具 / 只读 / 审批门禁边界不被渐进加载绕过', async () => {
    const chatEntries = buildProgressiveCatalog({ mode: 'chat', scope: 'project' })
    expect(chatEntries).toHaveLength(0)
    for (const mode of ['A', 'B', 'C'] as const) {
      const registry = new ToolProgressiveRegistry({ entries: chatEntries, mode, category: 'coding' })
      expect(registry.getActiveTools()).toHaveLength(0)
      expect(registry.searchTools('read')).toEqual(
        expect.objectContaining({ ok: false }),
      )
      expect(await registry.execute('read', { path: 'a' })).toEqual({ ok: false, error: 'tool_not_found' })
    }

    const readOnlyEntries = buildProgressiveCatalog({
      toolPolicy: projectScopeToolPolicy([{ source: 'project', mode: 'read' }]),
    })
    for (const mode of ['A', 'B', 'C'] as const) {
      const readonly = new ToolProgressiveRegistry({ entries: readOnlyEntries, mode, category: 'coding' })
      expect(readonly.getActiveToolNames()).not.toContain('write')
      expect(readonly.getActiveToolNames()).not.toContain('edit')
      expect(readonly.getActiveToolNames()).not.toContain('bash')
      expect(readonly.getActiveToolNames()).toContain('read')
      const forbiddenSearch = readonly.searchTools('write edit bash', 8).loaded
      expect(forbiddenSearch).not.toContain('write')
      expect(forbiddenSearch).not.toContain('edit')
      expect(forbiddenSearch).not.toContain('bash')
      readonly.fallbackToFull('test')
      expect(readonly.getActiveToolNames()).not.toContain('write')
      expect(readonly.getActiveToolNames()).not.toContain('bash')
    }

    // 计划审批开启时 propose_plan 进入核心常驻，不能靠发现绕过审批入口。
    const entries = catalogWithMcp(0)
    const withApproval = new ToolProgressiveRegistry({
      entries,
      mode: 'B',
      category: 'coding',
      planApproval: true,
    })
    expect(withApproval.isActive('propose_plan')).toBe(true)
    // 默认未开启审批时 propose_plan 不在核心，避免无关可见性。
    const withoutApproval = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'coding' })
    expect(withoutApproval.isActive('propose_plan')).toBe(false)
  })
})
