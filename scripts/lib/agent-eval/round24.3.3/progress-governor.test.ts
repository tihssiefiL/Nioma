import { describe, expect, it } from 'vitest'
import {
  ProgressGovernor,
  canonicalArgsDigest,
  summarizeArgsRedacted,
  type WorkspaceStateSnapshot,
} from './progress-governor'

const empty: WorkspaceStateSnapshot = { fileVersions: {}, pageVersion: null, delegationStates: {} }

function snapshot(partial: Partial<WorkspaceStateSnapshot>): WorkspaceStateSnapshot {
  return { ...empty, ...partial }
}

describe('Round 24.3.3 重复调用与无进展治理', () => {
  it('同文件未变化时重复完整读取识别为 redundant_read，shadow 模式不产生提醒', () => {
    const governor = new ProgressGovernor({ mode: 'shadow' })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    const first = governor.observeTurn({
      calls: [{ name: 'read', args: { path: 'a.ts' }, ok: true, result: { content: 'same' } }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(first.classifications).toEqual(['none'])
    expect(first.progressMade).toBe(true)
    const second = governor.observeTurn({
      calls: [{ name: 'read', args: { path: 'a.ts' }, ok: true, result: { content: 'same' } }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(second.classifications).toEqual(['redundant_read'])
    expect(second.progressMade).toBe(false)
    expect(second.reminder).toBeNull()
    expect(governor.getStats().remindersIssued).toBe(0)
  })

  it('文件修改后允许重新读取，不被误判重复', () => {
    const governor = new ProgressGovernor({ mode: 'remind' })
    const before = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    governor.observeTurn({
      calls: [{ name: 'read', args: { path: 'a.ts' }, ok: true, result: { content: 'one' } }],
      stateBefore: before,
      stateAfter: before,
    })
    const after = snapshot({ fileVersions: { 'a.ts': 'v2' } })
    const verdict = governor.observeTurn({
      calls: [{ name: 'read', args: { path: 'a.ts' }, ok: true, result: { content: 'two' } }],
      stateBefore: after,
      stateAfter: after,
    })
    expect(verdict.classifications).toEqual(['none'])
    expect(verdict.progressMade).toBe(true)
  })

  it('同一参数重复搜索识别为 duplicate_search；参数修正后允许', () => {
    const governor = new ProgressGovernor({ mode: 'shadow' })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    governor.observeTurn({
      calls: [{ name: 'grep', args: { pattern: 'foo', path: '.' }, ok: true, result: {} }],
      stateBefore: state,
      stateAfter: state,
    })
    const dup = governor.observeTurn({
      calls: [{ name: 'grep', args: { pattern: 'foo', path: '.' }, ok: true, result: {} }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(dup.classifications).toEqual(['duplicate_search'])
    const fixed = governor.observeTurn({
      calls: [{ name: 'grep', args: { pattern: 'bar', path: '.' }, ok: true, result: {} }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(fixed.classifications).toEqual(['none'])
    expect(fixed.progressMade).toBe(true)
  })

  it('验证已通过且文件未变化时重复验证识别为 redundant_verification；修改后允许重跑', () => {
    const governor = new ProgressGovernor({ mode: 'shadow' })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    const run = { name: 'bash', args: { command: 'bun test' }, ok: true, result: { exitCode: 0 } }
    governor.observeTurn({ calls: [run], stateBefore: state, stateAfter: state })
    const dup = governor.observeTurn({ calls: [run], stateBefore: state, stateAfter: state })
    expect(dup.classifications).toEqual(['redundant_verification'])
    const modified = snapshot({ fileVersions: { 'a.ts': 'v2' } })
    const rerun = governor.observeTurn({ calls: [run], stateBefore: modified, stateAfter: modified })
    expect(rerun.classifications).toEqual(['none'])
  })

  it('相同参数重复失败识别为 no_progress_retry；修正参数后的重试必须允许', () => {
    const governor = new ProgressGovernor({ mode: 'shadow' })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    const failing = { name: 'read', args: { path: 'missing.ts' }, ok: false, error: 'file_not_found' }
    governor.observeTurn({ calls: [failing], stateBefore: state, stateAfter: state })
    const retrySame = governor.observeTurn({ calls: [failing], stateBefore: state, stateAfter: state })
    expect(retrySame.classifications).toEqual(['no_progress_retry'])
    const corrected = governor.observeTurn({
      calls: [{ name: 'read', args: { path: 'a.ts' }, ok: true, result: { content: 'ok' } }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(corrected.classifications).toEqual(['none'])
  })

  it('页面状态不变时重复观察识别为 duplicate_page_observe；状态变化后允许重新观察', () => {
    const governor = new ProgressGovernor({ mode: 'shadow' })
    const page = snapshot({ pageVersion: 'export:done#g3' })
    const observe = { name: 'page_extract', args: { mode: 'text' }, ok: true, result: { text: 'x' } }
    governor.observeTurn({ calls: [observe], stateBefore: page, stateAfter: page })
    const dup = governor.observeTurn({ calls: [observe], stateBefore: page, stateAfter: page })
    expect(dup.classifications).toEqual(['duplicate_page_observe'])
    const changed = snapshot({ pageVersion: 'export:done#g4' })
    const fresh = governor.observeTurn({ calls: [observe], stateBefore: changed, stateAfter: changed })
    expect(fresh.classifications).toEqual(['none'])
  })

  it('重复工具发现与重复派发被识别', () => {
    const governor = new ProgressGovernor({ mode: 'shadow' })
    const state = empty
    governor.observeTurn({
      calls: [{ name: 'tool_search', args: { query: 'page' }, ok: true, result: { loaded: ['page_open'] } }],
      stateBefore: state,
      stateAfter: state,
    })
    const dupSearch = governor.observeTurn({
      calls: [{ name: 'tool_search', args: { query: 'page' }, ok: true, result: { loaded: [] } }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(dupSearch.classifications).toEqual(['duplicate_discovery'])

    const tasks = { tasks: [{ task: '分析 A', title: 'A' }] }
    governor.observeTurn({
      calls: [{ name: 'delegate_agents', args: tasks, ok: true, result: { ok: true } }],
      stateBefore: state,
      stateAfter: state,
    })
    const dupDelegation = governor.observeTurn({
      calls: [{ name: 'delegate_agents', args: tasks, ok: true, result: { ok: true } }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(dupDelegation.classifications).toEqual(['completed_subtask_requery'])
  })

  it('合理轮询（job_output / page_wait 未变化）不被判为无进展', () => {
    const governor = new ProgressGovernor({ mode: 'remind' })
    const state = snapshot({ pageVersion: 'export:loading#g2' })
    const poll = { name: 'job_output', args: { jobId: 'job-1' }, ok: true, result: { running: true } }
    governor.observeTurn({ calls: [poll], stateBefore: state, stateAfter: state })
    const second = governor.observeTurn({ calls: [poll], stateBefore: state, stateAfter: state })
    expect(second.classifications).toEqual(['allowed_polling'])
    expect(second.reminder).toBeNull()
    expect(governor.getStats().noProgressTurns).toBe(0)
  })

  it('remind 模式对连续无进展给出有界提醒（最多 3 次），从不阻断工具', () => {
    const governor = new ProgressGovernor({
      mode: 'remind',
      reminderThreshold: 2,
      maxRemindersPerTask: 3,
    })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    const read = { name: 'read', args: { path: 'a.ts' }, ok: true, result: { content: 'same' } }
    governor.observeTurn({ calls: [read], stateBefore: state, stateAfter: state })
    const reminders: string[] = []
    for (let i = 0; i < 8; i += 1) {
      const verdict = governor.observeTurn({ calls: [read], stateBefore: state, stateAfter: state })
      expect(verdict.classifications).toEqual(['redundant_read'])
      if (verdict.reminder) reminders.push(verdict.reminder)
    }
    expect(reminders.length).toBe(3)
    expect(reminders[0]).toContain('无进展提示')
    expect(governor.getStats().remindersIssued).toBe(3)
    expect(governor.getStats().blockedCalls).toBe(0)
  })

  it('有副作用的调用即使重复也只做分类（不阻断、remind 仅提示）', () => {
    const governor = new ProgressGovernor({ mode: 'remind', reminderThreshold: 1 })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    const write = { name: 'write', args: { path: 'a.ts', content: 'x' }, ok: true, result: { ok: true } }
    governor.observeTurn({ calls: [write], stateBefore: state, stateAfter: state })
    const dup = governor.observeTurn({ calls: [write], stateBefore: state, stateAfter: state })
    expect(dup.classifications).toEqual(['identical_repeat'])
    // 工具调用结果本身没有被质疑/改写；分类仅用于诊断与提醒
    expect(dup.progressMade).toBe(false)
    expect(governor.getStats().blockedCalls).toBe(0)
  })

  it('不同参数不会被误判为重复；参数哈希规范化键顺序', () => {
    expect(canonicalArgsDigest({ a: 1, b: 2 })).toBe(canonicalArgsDigest({ b: 2, a: 1 }))
    expect(canonicalArgsDigest({ a: 1 })).not.toBe(canonicalArgsDigest({ a: 2 }))
    const summary = summarizeArgsRedacted({ path: 'secret-file.txt', content: '机密内容' })
    expect(summary.keys).toEqual(['content', 'path'])
    expect(JSON.stringify(summary)).not.toContain('secret-file.txt')
    expect(JSON.stringify(summary)).not.toContain('机密内容')
  })

  it('off 模式不记录任何统计', () => {
    const governor = new ProgressGovernor({ mode: 'off' })
    const state = snapshot({ fileVersions: { 'a.ts': 'v1' } })
    const verdict = governor.observeTurn({
      calls: [{ name: 'read', args: { path: 'a.ts' }, ok: true }],
      stateBefore: state,
      stateAfter: state,
    })
    expect(verdict.classifications).toEqual(['none'])
    expect(governor.getStats().turnsObserved).toBe(0)
  })
})
