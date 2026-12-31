import { describe, expect, it } from 'vitest'
import {
  decideBrowserExecutionPolicy,
  estimatePolicyPromptCost,
  BROWSER_EXECUTION_POLICY_TEXT,
} from './browser-execution-policy'
import { createBrowserProgressTracker, detectBrowserRequirements, UNFINISHED_GOAL_LABELS } from './browser-progress'
import { summarizeBrowserTaskDiagnostics, classifyToolFailure } from './browser-diagnostics'

describe('Round 24.3.5 浏览器执行策略判定（通用意图，无场景硬编码）', () => {
  it('明确 URL 的页面操作任务 → 直接页面执行并注入原则', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '打开 http://localhost:3000/ 页面，点击“导出”按钮，等待完成后读取结果并截图。',
    })
    expect(d.browserTask).toBe(true)
    expect(d.guidanceMode).toBe('direct_page')
    expect(d.injectGuidance).toBe(true)
    expect(d.entry.kind).toBe('url')
  })

  it('本地 HTML 入口页任务 → 识别 path 入口', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '在本地站点（入口 site/index.html）的页面点击按钮并截图确认。',
    })
    expect(d.browserTask).toBe(true)
    expect(d.entry.kind).toBe('path')
    expect(d.injectGuidance).toBe(true)
  })

  it('非页面任务不注入', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '修复 src/discount.ts 的折扣计算缺陷并运行测试。',
    })
    expect(d.browserTask).toBe(false)
    expect(d.injectGuidance).toBe(false)
    expect(d.guidanceMode).toBe('not_browser_task')
  })

  it('用户明确要求修改源码后验证页面 → 混合任务（保留例外）', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '修复页面导出按钮的源码缺陷，然后打开 http://localhost:4000/export 点击导出按钮并截图验证。',
    })
    expect(d.browserTask).toBe(true)
    expect(d.guidanceMode).toBe('mixed_code_and_page')
  })

  it('未提供入口时属于例外（不强制执行页面优先原则）', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '帮我在网页上点击按钮并截图确认效果。',
    })
    expect(d.browserTask).toBe(true)
    expect(d.guidanceMode).toBe('exception_no_entry')
    expect(d.injectGuidance).toBe(false)
  })

  it('页面工具不可用属于例外', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '打开 http://localhost:3000/ 点击按钮并截图。',
      availableTools: ['read', 'bash'],
    })
    expect(d.guidanceMode).toBe('exception_tools_unavailable')
    expect(d.injectGuidance).toBe(false)
  })

  it('入口不可达属于例外（运行时可观察信号）', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '打开 http://localhost:3000/ 点击按钮并截图。',
      entryUnreachable: true,
    })
    expect(d.guidanceMode).toBe('exception_no_entry')
    expect(d.injectGuidance).toBe(false)
  })

  it('页面操作依赖本地文件内容属于例外/混合', () => {
    const d = decideBrowserExecutionPolicy({
      userInput: '基于本地数据文件 site/data/rows.json 打开 http://localhost:3000/ 页面点击按钮并截图对比。',
    })
    expect(d.guidanceMode).toBe('mixed_code_and_page')
  })

  it('不针对固定地址特判：任意 URL 一视同仁', () => {
    const a = decideBrowserExecutionPolicy({
      userInput: '打开 https://example.com/form 页面填写输入框并截图。',
    })
    const b = decideBrowserExecutionPolicy({
      userInput: '打开 http://192.168.1.5:8080/app 页面填写输入框并截图。',
    })
    expect(a.guidanceMode).toBe('direct_page')
    expect(b.guidanceMode).toBe('direct_page')
  })

  it('新增提示词成本受控（< 500 tokens 估算）与内容约束', () => {
    const cost = estimatePolicyPromptCost()
    expect(cost.characters).toBe(BROWSER_EXECUTION_POLICY_TEXT.length)
    expect(cost.estimatedTokens).toBeLessThan(500)
    expect(BROWSER_EXECUTION_POLICY_TEXT).not.toContain('browser_task')
    expect(BROWSER_EXECUTION_POLICY_TEXT).not.toContain('localhost:3000')
    expect(BROWSER_EXECUTION_POLICY_TEXT).not.toContain('rec-1')
  })
})

describe('Round 24.3.5 浏览器进展追踪', () => {
  const goal = '打开 http://localhost:3000/ 的导出管理页，点击“导出”按钮，等待完成后读取结果并截图确认。'

  it('从用户目标识别通用要求', () => {
    const req = detectBrowserRequirements(goal)
    expect(req).toMatchObject({
      pageOpen: true,
      pageAction: true,
      asyncWait: true,
      extraction: true,
      screenshot: true,
    })
    const viewOnly = detectBrowserRequirements('打开 http://localhost:3000/ 查看页面内容。')
    expect(viewOnly.screenshot).toBe(false)
  })

  it('页面打开成功不等于任务完成', () => {
    const tracker = createBrowserProgressTracker(goal)
    tracker.observe([{ name: 'page_open', ok: true, result: { ok: true } }])
    const snap = tracker.snapshot()
    expect(snap.pageOpened).toBe(true)
    expect(snap.unfinished).toContain('action_not_completed')
    expect(snap.unfinished).toContain('screenshot_not_taken')
    expect(snap.unfinished.length).toBeGreaterThan(0)
  })

  it('按钮点击成功不等于异步操作完成', () => {
    const tracker = createBrowserProgressTracker(goal)
    tracker.observe([
      { name: 'page_open', ok: true, result: { ok: true } },
      { name: 'page_observe', ok: true, result: { ok: true, elements: [] } },
      { name: 'page_act', args: { action: 'click' }, ok: true, result: { ok: true, state: 'export:loading' } },
    ])
    const snap = tracker.snapshot()
    expect(snap.pageActionObserved).toBe(true)
    expect(snap.unfinished).toContain('async_result_not_ready')
    expect(snap.unfinished).toContain('screenshot_not_taken')
  })

  it('完成全部可观察进展后未完成清单为空', () => {
    const tracker = createBrowserProgressTracker(goal)
    tracker.observe([
      { name: 'page_open', ok: true, result: { ok: true } },
      { name: 'page_act', args: { action: 'click' }, ok: true, result: { ok: true, state: 'export:loading' } },
      { name: 'page_wait', ok: true, result: { ok: true, matched: true } },
      { name: 'page_extract', ok: true, result: { ok: true, text: '导出完成：3 条记录' } },
      { name: 'page_screenshot', ok: true, result: { ok: true } },
    ])
    expect(tracker.snapshot().unfinished).toEqual([])
  })

  it('操作前截图不计入用户要求的截图完成', () => {
    const tracker = createBrowserProgressTracker(goal)
    tracker.observe([
      { name: 'page_open', ok: true, result: { ok: true } },
      { name: 'page_screenshot', ok: true, result: { ok: true } },
    ])
    const snap = tracker.snapshot()
    expect(snap.screenshotObserved).toBe(true)
    expect(snap.screenshotAfterActionResult).toBe(false)
    expect(snap.unfinished).toContain('screenshot_not_taken')
    expect(UNFINISHED_GOAL_LABELS.screenshot_not_taken.length).toBeGreaterThan(0)
  })
})

describe('Round 24.3.5 脱敏浏览器诊断统计', () => {
  it('统计首次页面工具轮次、打开前非页面调用与页面操作计数', () => {
    const diag = summarizeBrowserTaskDiagnostics([
      [{ name: 'find', ok: true }, { name: 'read', ok: false, error: 'file_not_found' }],
      [{ name: 'bash', ok: true }],
      [{ name: 'page_open', ok: true }],
      [{ name: 'page_observe', ok: true }],
      [{ name: 'page_act', ok: true }],
      [{ name: 'page_wait', ok: true }],
      [
        { name: 'page_extract', ok: true },
        { name: 'page_screenshot', ok: true },
      ],
    ])
    expect(diag.firstPageToolTurn).toBe(3)
    expect(diag.nonPageToolCallsBeforePageOpen).toBe(3)
    expect(diag.pageToolCalls).toBe(6)
    expect(diag.pageToolSuccessCount).toBe(6)
    expect(diag.pageActionCount).toBe(1)
    expect(diag.pageWaitCount).toBe(1)
    expect(diag.pageExtractCount).toBe(1)
    expect(diag.pageScreenshotCount).toBe(1)
    expect(diag.nonPageToolsUsed).toEqual(['bash', 'find', 'read'])
    expect(diag.toolFailureCategories).toEqual({ file_not_found: 1 })
  })

  it('工具失败分类覆盖页面契约、等待未命中与权限类', () => {
    expect(classifyToolFailure('wait_condition_not_met')).toBe('page_wait_unmet')
    expect(classifyToolFailure('ref_not_found')).toBe('page_contract')
    expect(classifyToolFailure('invalid_arguments')).toBe('invalid_arguments')
    expect(classifyToolFailure('permission_denied')).toBe('permission_or_workspace')
    expect(classifyToolFailure('tool_not_found')).toBe('discovery')
  })
})
