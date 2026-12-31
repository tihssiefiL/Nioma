import { describe, expect, it } from 'vitest'
import {
  BROWSER_ROUTING_EXPERIMENT_TAG,
  MINIMAL_INTERACTION_TOOL_NAMES,
  decideBrowserRoutingRecovery,
  decideBrowserToolRouting,
  inputNeedsProjectTools,
} from './browser-routing-policy'

const PAGE_TOOLS = [
  'page_open',
  'page_observe',
  'page_find',
  'page_act',
  'page_wait',
  'page_extract',
  'page_screenshot',
  'page_evaluate',
  'page_tabs',
  'page_close',
]

const ALL_TOOLS = [
  ...PAGE_TOOLS,
  ...MINIMAL_INTERACTION_TOOL_NAMES,
  'read',
  'write',
  'edit',
  'find',
  'grep',
  'bash',
  'bash_background',
  'shell_run',
  'job_output',
  'job_cancel',
  'web_search',
  'web_fetch',
  'todo_add',
  'memory_add',
]

describe('Round 24.3.7 页面任务工具路由优先级（隔离实验）', () => {
  it('实验开关关闭时不改变任何加载策略（A 基线不受影响）', () => {
    const decision = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: false,
    })
    expect(decision.applied).toBe(false)
    expect(decision.experimentTag).toBeNull()
    expect(decision.prioritizedTools).toEqual([])
    expect(decision.deferredTools).toEqual([])
    expect(decision.fallbackFullTools).toEqual(ALL_TOOLS)
  })

  it('明确入口的纯页面任务：优先页面工具 + 最小交互工具，延迟文件探索工具', () => {
    const decision = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮，等待完成并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: true,
    })
    expect(decision.applied).toBe(true)
    expect(decision.experimentTag).toBe(BROWSER_ROUTING_EXPERIMENT_TAG)
    expect(decision.guidanceMode).toBe('direct_page')
    for (const tool of PAGE_TOOLS) expect(decision.prioritizedTools).toContain(tool)
    for (const tool of MINIMAL_INTERACTION_TOOL_NAMES) expect(decision.prioritizedTools).toContain(tool)
    for (const tool of ['bash', 'read', 'find', 'grep', 'write', 'edit']) {
      expect(decision.deferredTools).toContain(tool)
      expect(decision.prioritizedTools).not.toContain(tool)
    }
    // 延迟发现不等于删除授权：完整工具列表仍然保留，可随时恢复。
    expect(decision.fallbackFullTools).toEqual(ALL_TOOLS)
  })

  it('从未授权/不可用的工具不会被加进优先集合', () => {
    const available = ['page_open', 'page_observe', 'page_act', 'page_extract', 'ask_user']
    const decision = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮并截图',
      availableTools: available,
      experimentEnabled: true,
    })
    expect(decision.applied).toBe(true)
    for (const tool of decision.prioritizedTools) expect(available).toContain(tool)
    expect(decision.deferredTools).toEqual([])
    expect(decision.fallbackFullTools).toEqual(available)
  })

  it('页面工具全部不可用时不路由', () => {
    const decision = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮并截图',
      availableTools: ['read', 'bash'],
      experimentEnabled: true,
    })
    expect(decision.applied).toBe(false)
  })

  it('无明确入口、源码修改、页面+源码混合任务都不限制文件工具', () => {
    for (const input of [
      '帮我看下导出页面有什么问题',
      '打开 http://localhost:4321/export 并修改源码里的导出按钮逻辑',
      '打开 http://localhost:4321/export 并读取 site/data/export-rows.json 对比结果',
    ]) {
      const decision = decideBrowserToolRouting({
        userInput: input,
        availableTools: ALL_TOOLS,
        experimentEnabled: true,
      })
      expect(decision.applied).toBe(false)
      expect(decision.experimentTag).toBeNull()
    }
  })

  it('入口不可达时不路由（允许诊断本地服务）', () => {
    const decision = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: true,
      entryUnreachable: true,
    })
    expect(decision.applied).toBe(false)
  })

  it('已恢复完整工具的会话保持完整（单调不回落）', () => {
    const decision = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: true,
      alreadyRestored: true,
    })
    expect(decision.applied).toBe(false)
    expect(decision.reasons).toContain('already_restored_to_full')
  })

  it('合理需求出现时恢复完整授权能力（延迟工具请求 / 页面失败 / 入口不可达 / 用户任务变化）', () => {
    const routed = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: true,
    })
    expect(routed.applied).toBe(true)
    // 1) 模型请求了被延迟的工具
    const viaTool = decideBrowserRoutingRecovery(routed, { requestedTools: ['read'] })
    expect(viaTool.restore).toBe(true)
    expect(viaTool.reason).toBe('deferred_tool_requested')
    expect(viaTool.fullTools).toEqual(ALL_TOOLS)
    // 2) 页面工具失败
    const viaFailure = decideBrowserRoutingRecovery(routed, {
      pageToolFailures: [{ name: 'page_open', errorCode: 'PAGE_LOAD_FAILED' }],
    })
    expect(viaFailure.restore).toBe(true)
    expect(viaFailure.reason).toBe('page_tool_failed')
    // 3) 入口不可达
    const viaUnreachable = decideBrowserRoutingRecovery(routed, { entryUnreachable: true })
    expect(viaUnreachable.restore).toBe(true)
    expect(viaUnreachable.reason).toBe('entry_unreachable')
    // 4) 用户任务变化
    const viaTaskChange = decideBrowserRoutingRecovery(routed, {
      userInputChanged: true,
      newInputNeedsProjectTools: inputNeedsProjectTools('顺便把 src/export.ts 里的导出逻辑修一下'),
    })
    expect(viaTaskChange.restore).toBe(true)
    expect(viaTaskChange.reason).toBe('user_task_changed')
    // 未出现合理需求时不恢复
    const noRestore = decideBrowserRoutingRecovery(routed, { requestedTools: ['page_act'] })
    expect(noRestore.restore).toBe(false)
  })

  it('路由决策不依赖固定场景 ID 或固定端口：同一意图换端口/文案结果一致', () => {
    const a = decideBrowserToolRouting({
      userInput: '打开 http://localhost:4321/export 点击导出按钮并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: true,
    })
    const b = decideBrowserToolRouting({
      userInput: '打开 http://127.0.0.1:9123/other 点击提交按钮并截图',
      availableTools: ALL_TOOLS,
      experimentEnabled: true,
    })
    expect(a.applied).toBe(b.applied)
    expect(a.prioritizedTools).toEqual(b.prioritizedTools)
    expect(a.deferredTools).toEqual(b.deferredTools)
  })
})
