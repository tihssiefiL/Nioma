/**
 * Round 24.4.1 P0-2：隔离 D 适配器（复用分类器/核心工具/类别组/工具目录/生产工具定义）。
 * 覆盖：A/D 初始声明、动态激活去重、已激活保持、声明变化诊断、D→A 单向回退。
 */
import { describe, expect, it } from 'vitest'
import {
  CORE_TOOL_NAMES,
  CATEGORY_TOOL_GROUPS,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { TOOL_GROUP_CATALOG } from '../../../../apps/desktop/src/main/services/tool-group-shadow'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import {
  ToolLoadingAdapter,
  computeInitialLoadout,
} from './d-mode-adapter'

const FULL_PROJECT_TOOLS = buildRealToolCatalog({ tools: 'auto', scope: 'project' })
  .effective.map((tool) => tool.name)

function fakeSession(initialActive: string[], known: readonly string[]) {
  const registered = new Set([...known, 'tool_search'])
  let active = [...new Set(initialActive)].filter((name) => registered.has(name))
  return {
    getActiveToolNames: () => [...active],
    setActiveToolsByName(names: string[]) {
      active = [...new Set(names)].filter((name) => registered.has(name))
    },
  }
}

describe('P0-2 隔离 D 适配器', () => {
  it('复用现有分类器与核心/类别工具组：D 初始集合 = 核心 + 高置信度类别组，其余为 deferred', () => {
    const browserInput = '请在浏览器页面点击“导出”按钮，等待导出完成并截图确认结果'
    const result = computeInitialLoadout({
      mode: 'D',
      authorizedToolNames: FULL_PROJECT_TOOLS,
      toolSearchAvailable: true,
      userInput: browserInput,
    })
    expect(result.prediction.primary).toBe('browser')
    expect(result.confidence).toBeGreaterThanOrEqual(0.65)
    expect(result.preloadCategories).toContain('browser')
    for (const core of CORE_TOOL_NAMES) expect(result.declared).toContain(core)
    for (const group of CATEGORY_TOOL_GROUPS.browser) {
      const names = TOOL_GROUP_CATALOG.filter((entry) => entry.group === group).map((entry) => entry.name)
      for (const name of names) {
        if (FULL_PROJECT_TOOLS.includes(name)) expect(result.declared).toContain(name)
      }
    }
    expect(result.declared).toContain('page_open')
    expect(result.declared).toContain('page_act')
    expect(result.deferredTools).not.toContain('page_open')
    expect(result.deferredTools).toContain('memory_list')
    expect(result.declared).not.toContain('memory_list')
    // A = 当前已授权完整集合
    const a = computeInitialLoadout({
      mode: 'A',
      authorizedToolNames: FULL_PROJECT_TOOLS,
      toolSearchAvailable: false,
      userInput: browserInput,
    })
    expect(a.declared.slice().sort()).toEqual([...FULL_PROJECT_TOOLS].sort())
    expect(a.deferredTools).toEqual([])
  })

  it('A 模式绝不声明未授权工具；D 类别预加载同样先与授权集合求交', () => {
    const authorized = FULL_PROJECT_TOOLS.filter((name) => name !== 'bash' && name !== 'page_open')
    const a = computeInitialLoadout({
      mode: 'A',
      authorizedToolNames: authorized,
      toolSearchAvailable: false,
      userInput: '修复文件并运行测试',
    })
    expect(a.declared).not.toContain('bash')
    expect(a.declared).not.toContain('page_open')
    expect(a.declared.slice().sort()).toEqual([...authorized].sort())
    const d = computeInitialLoadout({
      mode: 'D',
      authorizedToolNames: authorized,
      toolSearchAvailable: true,
      userInput: '请在浏览器页面点击按钮并截图',
    })
    expect(d.declared).not.toContain('page_open')
    expect(d.declared).not.toContain('bash')
  })

  it('动态激活：去重、保持已激活、拒绝未授权/未注册，回退后不再激活', () => {
    const known = ['read', 'write', 'web_search', 'web_fetch', 'page_open']
    const authorized = ['read', 'write', 'web_search']
    const session = fakeSession(['read', 'tool_search'], known)
    const adapter = new ToolLoadingAdapter({
      currentAuthorized: () => authorized,
      registeredTools: () => known,
      initialMode: 'D',
    })
    adapter.attachSession(session)
    adapter.initialize({
      userInput: '你好',
      toolSearchAvailable: true,
    })
    // 初始：核心(read/write) + tool_search，web_search deferred 未声明
    expect(session.getActiveToolNames().sort()).toEqual(['read', 'tool_search', 'write'])
    const first = adapter.activateTools(['web_search', 'web_search', 'read', 'web_fetch', 'ghost'])
    expect(first.activated).toEqual(['web_search'])
    expect(first.alreadyActive).toContain('read')
    expect(first.rejectedUnauthorized).toEqual(['web_fetch'])
    expect(first.rejectedUnregistered).toEqual(['ghost'])
    expect(session.getActiveToolNames()).toContain('web_search')
    expect(session.getActiveToolNames()).toContain('read')
    // 再次激活已激活工具不重复、不报错
    const second = adapter.activateTools(['web_search'])
    expect(second.activated).toEqual([])
    expect(second.alreadyActive).toEqual(['web_search'])
    // 声明变化诊断
    const state = adapter.state()
    expect(state.declarationHistory.map((item) => item.source)).toEqual(['initial', 'manual'])
    expect(state.declarationHistory[1]!.added).toEqual(['web_search'])
    expect(state.discoveredClosedList).toEqual(['web_search'])
    // 单向回退 A：声明当前已授权全集；再次激活被拒绝；重复回退不再变化
    expect(adapter.fallbackToFull('tool_search_failed')).toBe(true)
    expect(adapter.policy).toBe('A')
    expect(adapter.fallbackActive).toBe(true)
    // 回退 A 不再声明 tool_search（A 模式不注册/不暴露元工具），只声明当前已授权工具
    expect(session.getActiveToolNames().sort()).toEqual(['read', 'web_search', 'write'])
    // 回退目标只含授权工具（未授权 web_fetch 不因回退进入声明）
    expect(session.getActiveToolNames()).not.toContain('web_fetch')
    const afterFallback = adapter.activateTools(['web_fetch'])
    expect(afterFallback.rejectedAfterFallback).toBe(true)
    expect(adapter.fallbackToFull('another_reason')).toBe(false)
    expect(adapter.fallbackCount).toBe(1)
    expect(adapter.state().fallbackReasons).toEqual(['tool_search_failed'])
  })

  it('授权撤销后 activate 拒绝，syncAuthorization 移除未授权声明与已发现记录', () => {
    const known = ['read', 'write', 'web_search', 'page_open']
    let authorized = ['read', 'write', 'web_search', 'page_open']
    const session = fakeSession(['read', 'write', 'tool_search'], known)
    const adapter = new ToolLoadingAdapter({
      currentAuthorized: () => authorized,
      registeredTools: () => known,
      initialMode: 'D',
    })
    adapter.attachSession(session)
    adapter.initialize({ userInput: '你好', toolSearchAvailable: true })
    adapter.activateTools(['web_search', 'page_open'])
    expect(session.getActiveToolNames()).toContain('web_search')
    expect(session.getActiveToolNames()).toContain('page_open')
    authorized = ['read', 'web_search']
    const sync = adapter.syncAuthorization()
    expect(sync.removed).toContain('page_open')
    expect(session.getActiveToolNames()).not.toContain('page_open')
    expect(session.getActiveToolNames()).not.toContain('write')
    expect(adapter.activateTools(['page_open']).rejectedUnauthorized).toEqual(['page_open'])
    expect(adapter.state().discoveredClosedList).not.toContain('page_open')
  })

  it('连续无进展发现达到阈值触发一次 D→A 回退且不回切', () => {
    const known = ['read', 'write', 'web_search']
    const session = fakeSession(['read', 'write', 'tool_search'], known)
    const adapter = new ToolLoadingAdapter({
      currentAuthorized: () => known,
      registeredTools: () => known,
      initialMode: 'D',
      maxNoProgressDiscoveries: 2,
    })
    adapter.attachSession(session)
    adapter.initialize({ userInput: '你好', toolSearchAvailable: true })
    expect(adapter.observeToolSearch({ round: 1, query: 'none', loaded: [], noProgress: true }).fellBack).toBe(false)
    expect(adapter.observeToolSearch({ round: 2, query: 'none', loaded: [], noProgress: true }).fellBack).toBe(true)
    expect(adapter.policy).toBe('A')
    expect(session.getActiveToolNames()).toContain('web_search')
    expect(adapter.observeToolSearch({ round: 3, query: 'none', loaded: [], noProgress: true }).fellBack).toBe(false)
    expect(adapter.fallbackCount).toBe(1)
  })

  it('使用生产工具定义复用：buildRealToolCatalog 覆盖核心与页面/MCP 类别组', () => {
    expect(FULL_PROJECT_TOOLS).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'page_open', 'web_search', 'present']))
    // 防止另建静态表：分类器/核心/类别组直接来自生产模块
    expect(CORE_TOOL_NAMES.length).toBeGreaterThan(5)
    expect(CATEGORY_TOOL_GROUPS.browser.length).toBeGreaterThan(0)
    expect(TOOL_GROUP_CATALOG.some((entry) => entry.name === 'page_open' && entry.group === 'browser')).toBe(true)
  })
})
