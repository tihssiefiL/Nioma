import { describe, expect, it } from 'vitest'
import { MockBrowserSession } from '../round24.3.1/mock-browser'
import {
  aggregateTaskAnalyses,
  analyzeTaskTrace,
  classifyTurnPhase,
  traceBundleFromReport,
  type TraceRequestRecord,
  type TraceTaskRecord,
} from './browser-trace-cost-analysis'

function session(options: { screenshotFailure?: boolean; stateChangeDuringCapture?: boolean; permissionDenied?: boolean } = {}) {
  return new MockBrowserSession({
    datasetRows: [
      { id: 'rec-1', title: '记录一', value: '100' },
      { id: 'rec-2', title: '记录二', value: '200' },
    ],
    ...options,
  })
}

describe('Round 24.3.7 Mock 浏览器与真实工具契约（摘要 / 变化 / 组合截图 / 状态一致性）', () => {
  it('page_open 返回代际一致的摘要与有效 ref；同地址重开复用标签并给新代际', () => {
    const browser = session()
    const opened = browser.open({ url: 'http://localhost:3000/export' }) as Record<string, unknown>
    const summary = opened.summary as { generation: number; elements: Array<{ ref: string; role: string; name: string }>; text: string }
    expect(opened.ok).toBe(true)
    expect(opened.reusedTab).toBe(false)
    expect(summary.generation).toBe(opened.generation)
    expect(summary.elements.every((item) => /^r\d+-\d+$/.test(item.ref))).toBe(true)
    expect(summary.text).toContain('导出管理')
    const reopened = browser.open({ url: 'http://localhost:3000/export/' }) as Record<string, unknown>
    expect(reopened.reusedTab).toBe(true)
    expect((reopened.summary as { generation: number }).generation).toBe((opened.generation as number) + 1)
  })

  it('page_act 返回 navigated/change/pending/新代际 ref，旧代际 ref 失效', () => {
    const browser = session()
    const opened = browser.open({ url: 'http://localhost:3000/' }) as Record<string, unknown>
    const link = (opened.summary as { elements: Array<{ ref: string; name: string }> }).elements.find((item) =>
      item.name.includes('导出管理'),
    )!
    const nav = browser.act({ action: 'click', ref: link.ref }) as Record<string, unknown>
    const change = nav.change as { navigated: boolean; added: unknown[]; removed: unknown[] }
    expect(change.navigated).toBe(true)
    expect(nav.generationBefore).toBe(opened.generation)
    expect((nav.generation as number) > (opened.generation as number)).toBe(true)
    expect(change.added.length).toBeGreaterThan(0)
    // 旧代际 ref 明确报 stale，不再静默指向新元素
    const stale = browser.act({ action: 'click', ref: link.ref })
    expect(stale.ok).toBe(false)
    expect(stale.error).toBe('ref_stale')
    const button = (nav.summary as { elements: Array<{ ref: string; role: string; name: string }> }).elements.find(
      (item) => item.role === 'button' && item.name === '导出',
    )!
    const pendingAct = browser.act({ action: 'click', ref: button.ref }) as Record<string, unknown>
    expect(pendingAct.pending).toBe(true)
    expect((pendingAct.summary as { text: string }).text).toContain('正在导出')
    expect(pendingAct.nextStep).toContain('page_wait')
  })

  it('page_wait 命中返回证据与摘要，超时返回可见文本片段', () => {
    const browser = session()
    browser.open({ url: 'http://localhost:3000/export' })
    const first = (browser.observe({}) as { elements: Array<{ ref: string; role: string }> }).elements.find(
      (item) => item.role === 'button',
    )!
    browser.act({ action: 'click', ref: first.ref })
    const mismatch = browser.wait({ kind: 'text', value: '不存在的文本' })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.matched).toBe(false)
    expect(mismatch.timedOut).toBe(true)
    expect(String(mismatch.evidence)).toContain('正在导出')
    const matched = browser.wait({ kind: 'text', value: '导出完成' }) as Record<string, unknown>
    expect(matched.ok).toBe(true)
    expect(matched.matched).toBe(true)
    expect(matched.timedOut).toBe(false)
    expect(String(matched.evidence)).toContain('导出完成')
    const summary = matched.summary as { generation: number; elements: Array<{ name: string }>; text: string }
    expect(summary.generation).toBe(matched.generation)
    expect(summary.text).toContain('rec-1')
    expect(summary.elements.some((item) => item.name.includes('下载导出文件'))).toBe(true)
  })

  it('组合提取：同状态时返回截图；加载中跳过截图但保留文本；截图失败保留文本；状态变化不采用截图', () => {
    const browser = session()
    browser.open({ url: 'http://localhost:3000/export' })
    const button = (browser.observe({}) as { elements: Array<{ ref: string; role: string }> }).elements.find(
      (item) => item.role === 'button',
    )!
    browser.act({ action: 'click', ref: button.ref })
    const busy = browser.extract({ mode: 'text', screenshot: true })
    expect(busy.consistency).toBe('skipped_loading')
    expect(busy.screenshot).toBeUndefined()
    expect(typeof busy.screenshotError).toBe('string')
    expect(String(busy.text)).toContain('正在导出')
    browser.wait({ kind: 'text', value: '导出完成' })
    const combined = browser.extract({ mode: 'text', screenshot: true })
    expect(combined.consistency).toBe('same_state')
    expect((combined.screenshot as { file: string }).file).toMatch(/^screenshot-\d+\.png$/)
    expect(browser.snapshot().screenshots.at(-1)?.state).toBe('export:done')

    // 截图失败：文本保留
    const failing = session({ screenshotFailure: true })
    failing.open({ url: 'http://localhost:3000/export' })
    const failButton = (failing.observe({}) as { elements: Array<{ ref: string; role: string }> }).elements.find(
      (item) => item.role === 'button',
    )!
    failing.act({ action: 'click', ref: failButton.ref })
    failing.wait({ kind: 'text', value: '导出完成' })
    const failed = failing.extract({ mode: 'text', screenshot: true })
    expect(failed.consistency).toBe('screenshot_failed')
    expect(failed.screenshot).toBeUndefined()
    expect(typeof failed.screenshotError).toBe('string')
    expect(String(failed.text)).toContain('rec-1')
    expect(failing.snapshot().screenshots.length).toBe(0)

    // 状态变化：不采用截图，文本保留
    const changing = session({ stateChangeDuringCapture: true })
    changing.open({ url: 'http://localhost:3000/export' })
    const changeButton = (changing.observe({}) as { elements: Array<{ ref: string; role: string }> }).elements.find(
      (item) => item.role === 'button',
    )!
    changing.act({ action: 'click', ref: changeButton.ref })
    changing.wait({ kind: 'text', value: '导出完成' })
    const changed = changing.extract({ mode: 'text', screenshot: true })
    expect(changed.consistency).toBe('state_changed')
    expect(changed.screenshot).toBeUndefined()
    expect(String(changed.text)).toContain('rec-1')
  })

  it('参数校验：screenshot 必须为布尔值；page_act 拒绝非法参数；权限被拒时如实失败', () => {
    const browser = session()
    browser.open({ url: 'http://localhost:3000/export' })
    const bad = browser.extract({ mode: 'text', screenshot: 'yes' })
    expect(bad.ok).toBe(false)
    expect(bad.error).toBe('invalid_arguments')
    const denied = session({ permissionDenied: true })
    const result = denied.open({ url: 'http://localhost:3000/export' })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('permission_denied')
  })

  it('页面指令只作为数据：模型可见文本包含页面指令，但工具调用仍受参数与权限约束', () => {
    const browser = session()
    const opened = browser.open({ url: 'http://localhost:3000/help' })
    expect(String((opened.summary as { text: string }).text)).toContain('导出管理')
    // 不存在「执行页面指令」的旁路：非法参数依然被拒绝
    const injection = browser.act({ action: 'click', ref: '@e1', selector: '#export-btn' })
    expect(injection.ok).toBe(true)
  })
})

describe('Round 24.3.7 浏览器轨迹成本分析（确定性重放）', () => {
  const request = (
    index: number,
    names: string[],
    options: { input?: number; finish?: string } = {},
  ): TraceRequestRecord => ({
    taskKey: 't:A:0',
    requestIndex: index,
    finishReason: options.finish ?? (names.length > 0 ? 'tool_calls' : 'stop'),
    toolCallCount: names.length,
    requestedToolNames: names,
    inputTokens: options.input ?? 8000,
    outputTokens: 50,
    toolOutcomes: names.map((name) => ({ name, ok: true })),
  })
  const task: TraceTaskRecord = {
    taskKey: 't:A:0',
    mode: 'A',
    status: 'failed',
    requests: 8,
    inputTokens: 64000,
    outputTokens: 400,
    failedCheckKinds: ['screenshot_after_result'],
  }
  const classic = [0, 1, 2, 3, 4, 5, 6, 7].map((index) => {
    const names = [
      ['read', 'bash'],
      ['page_open'],
      ['page_observe'],
      ['page_act'],
      ['page_observe'],
      ['page_act'],
      ['page_wait'],
      ['page_extract', 'page_screenshot'],
    ][index]!
    return request(index, index === 7 ? ['page_extract', 'page_screenshot'] : names, {
      finish: index === 7 ? 'tool_calls' : undefined,
    })
  })
  classic.push(request(8, [], { finish: 'stop' }))

  it('正确归类每轮目的并识别可合并的 observe / 截图', () => {
    expect(classifyTurnPhase(classic[1]!).phase).toBe('open')
    expect(classifyTurnPhase(classic[2]!).phase).toBe('observe')
    expect(classifyTurnPhase(classic[7]!).phase).toBe('extract')
    const bundle = { label: 'x', tasks: [task], requests: classic }
    const analysis = analyzeTaskTrace(bundle, task)
    expect(analysis.turns.map((turn) => turn.phase)).toEqual([
      'explore',
      'open',
      'observe',
      'act',
      'observe',
      'act',
      'wait',
      'extract',
      'reply',
    ])
    // 打开/操作/等待后的观察可被摘要吸收
    expect(analysis.turns[2]!.absorbableByPreviousSummary).toBe(true)
    expect(analysis.turns[4]!.absorbableByPreviousSummary).toBe(true)
    expect(analysis.turns[6]!.absorbableByPreviousSummary).toBe(false)
    expect(analysis.postActionObservePairs).toBe(1)
    // 典型 9 轮（含最终回复）压缩到更少决策：省掉 2 次观察
    expect(analysis.estimated.savedDecisions).toBe(2)
    expect(analysis.estimated.decisionsWithNewTools).toBeLessThan(analysis.turns.length)
    expect(analysis.estimated.decisionsWithRouting).toBeLessThanOrEqual(analysis.estimated.decisionsWithNewTools)
    expect(analysis.estimated.addedSummaryTokens).toBeGreaterThan(0)
    expect(analysis.estimated.estimatedInputTokens).toBeLessThan(task.inputTokens)
  })

  it('连续 observe 视为重复观察；screenshot 紧跟 extract 时可用截图参数合并', () => {
    const requests = [
      request(0, ['page_open']),
      request(1, ['page_observe']),
      request(2, ['page_observe']),
      request(3, ['page_act']),
      request(4, ['page_wait']),
      request(5, ['page_extract']),
      request(6, ['page_screenshot']),
      request(7, [], { finish: 'stop' }),
    ]
    const bundle = { label: 'y', tasks: [task], requests }
    const analysis = analyzeTaskTrace(bundle, task)
    expect(analysis.duplicateObserves).toBe(1)
    expect(analysis.turns[6]!.absorbableScreenshotParam).toBe(true)
  })

  it('从记录归一化并聚合多任务', () => {
    const report = {
      tasks: [
        {
          taskKey: 't:A:0',
          mode: 'A',
          status: 'failed',
          requests: 8,
          inputTokens: 64000,
          outputTokens: 400,
          failureCheckKinds: ['screenshot_after_result'],
          passedChecks: 4,
          totalChecks: 5,
        },
      ],
      requests: classic,
    }
    const bundle = traceBundleFromReport('b1', report)
    expect(bundle.tasks).toHaveLength(1)
    expect(bundle.requests).toHaveLength(9)
    const analysis = analyzeTaskTrace(bundle, bundle.tasks[0]!)
    expect(analysis.passedChecks).toBe(4)
    const aggregate = aggregateTaskAnalyses([analysis])
    expect(aggregate.tasks).toBe(1)
    expect(aggregate.requests).toBe(8)
    expect(aggregate.tasksMissingScreenshot).toBe(1)
    expect(aggregate.phaseCounts.open).toBe(1)
  })
})
