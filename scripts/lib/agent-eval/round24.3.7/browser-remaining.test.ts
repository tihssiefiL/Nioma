import { describe, expect, it } from 'vitest'
import { createBrowserProgressTracker } from '../round24.3.5/browser-progress'
import { buildBrowserRemainingReminder } from './browser-remaining'

function snapshotAfter(calls: Array<{ name: string; ok: boolean; args?: Record<string, unknown>; result?: unknown }>, goal: string) {
  const tracker = createBrowserProgressTracker(goal)
  tracker.observe(calls)
  return tracker.snapshot()
}

const GOAL = '打开 http://localhost:3000/export 点击导出，等待完成后读取结果并截图'

describe('Round 24.3.7 页面进展与剩余预算提醒', () => {
  it('页面已打开但目标操作未完成时给出可解释提醒', () => {
    const snapshot = snapshotAfter(
      [
        {
          name: 'page_open',
          ok: true,
          args: { url: 'http://localhost:3000/export' },
          result: { ok: true, summary: { generation: 1, elements: [{ ref: 'r1-1', role: 'button', name: '导出' }], text: '导出管理', loading: false } },
        },
      ],
      GOAL,
    )
    const reminder = buildBrowserRemainingReminder({ snapshot, remainingRequests: 6 })
    expect(reminder.emit).toBe(true)
    expect(reminder.urgency).toBe('normal')
    expect(reminder.items.length).toBeGreaterThan(0)
    expect(reminder.text).toContain('尚未')
    expect(reminder.text).toContain('当前代际')
    // 不含答案/固定场景专用文案
    expect(reminder.text).not.toContain('rec-1')
  })

  it('状态未变化且预算不紧张时不重复提醒', () => {
    const snapshot = snapshotAfter(
      [{ name: 'page_open', ok: true, args: { url: 'http://localhost:3000/export' }, result: { ok: true, summary: { elements: [], text: '' } } }],
      GOAL,
    )
    const first = buildBrowserRemainingReminder({ snapshot, remainingRequests: 6 })
    expect(first.emit).toBe(true)
    const second = buildBrowserRemainingReminder({
      snapshot,
      remainingRequests: 6,
      previousSignature: first.signature,
    })
    expect(second.emit).toBe(false)
    const tight = buildBrowserRemainingReminder({
      snapshot,
      remainingRequests: 2,
      previousSignature: first.signature,
    })
    expect(tight.emit).toBe(true)
    expect(tight.urgency).toBe('tight')
    expect(tight.text).toContain('预算紧张')
  })

  it('页面还没打开且没有失败时不提前打扰', () => {
    const tracker = createBrowserProgressTracker(GOAL)
    const snapshot = tracker.snapshot()
    const reminder = buildBrowserRemainingReminder({ snapshot, remainingRequests: 7 })
    expect(reminder.emit).toBe(false)
    expect(snapshot.unfinished).toContain('page_not_opened')
  })

  it('组合提取的截图计入进展，异步等待中给出等待提示', () => {
    const opened = snapshotAfter(
      [
        {
          name: 'page_open',
          ok: true,
          args: { url: 'http://localhost:3000/export' },
          result: { ok: true, summary: { elements: [{ ref: 'r1-1', role: 'button', name: '导出' }], text: '导出管理' } },
        },
        {
          name: 'page_act',
          ok: true,
          args: { action: 'click', ref: 'r1-1' },
          result: { ok: true, state: 'export:loading', pending: true, summary: { elements: [], text: '正在导出…' } },
        },
      ],
      GOAL,
    )
    expect(opened.unfinished).toContain('async_result_not_ready')
    const mid = buildBrowserRemainingReminder({ snapshot: opened, remainingRequests: 5 })
    expect(mid.emit).toBe(true)
    expect(mid.text).toContain('page_wait')

    const done = snapshotAfter(
      [
        {
          name: 'page_open',
          ok: true,
          args: { url: 'http://localhost:3000/export' },
          result: { ok: true, summary: { elements: [{ ref: 'r1-1', role: 'button', name: '导出' }], text: '导出管理' } },
        },
        {
          name: 'page_act',
          ok: true,
          args: { action: 'click', ref: 'r1-1' },
          result: { ok: true, pending: true, summary: { elements: [], text: '正在导出…' } },
        },
        {
          name: 'page_wait',
          ok: true,
          args: { kind: 'text', value: '导出完成' },
          result: { ok: true, matched: true, summary: { elements: [{ ref: 'r2-1', role: 'link', name: '下载导出文件' }], text: '导出完成：2 条记录' } },
        },
        {
          name: 'page_extract',
          ok: true,
          args: { mode: 'text', screenshot: true },
          result: { ok: true, text: '导出完成：2 条记录', consistency: 'same_state', screenshot: { bytes: 1024 } },
        },
      ],
      GOAL,
    )
    expect(done.unfinished).toEqual([])
    const final = buildBrowserRemainingReminder({ snapshot: done, remainingRequests: 3 })
    expect(final.emit).toBe(false)
    expect(done.screenshotAfterActionResult).toBe(true)
  })

  it('截图失败（组合提取未取得截图）仍算未完成截图要求', () => {
    const snapshot = snapshotAfter(
      [
        {
          name: 'page_open',
          ok: true,
          args: { url: 'http://localhost:3000/export' },
          result: { ok: true, summary: { elements: [{ ref: 'r1-1', role: 'button', name: '导出' }], text: '导出管理' } },
        },
        {
          name: 'page_act',
          ok: true,
          args: { action: 'click', ref: 'r1-1' },
          result: { ok: true, pending: false, summary: { elements: [], text: '导出完成' } },
        },
        {
          name: 'page_extract',
          ok: true,
          args: { mode: 'text', screenshot: true },
          result: { ok: true, text: '导出完成', consistency: 'skipped_loading', screenshotError: '页面仍在处理中' },
        },
      ],
      GOAL,
    )
    expect(snapshot.screenshotObserved).toBe(false)
    expect(snapshot.unfinished).toContain('screenshot_not_taken')
  })
})
