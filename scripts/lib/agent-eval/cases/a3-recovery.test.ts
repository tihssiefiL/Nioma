/**
 * A3 恢复 oracle 单元测试（第四轮 P1）。
 *
 * 独立审查已复现：旧实现判断「是否有成功 write 到 out/result.txt」时没有检查
 * `status === 'ok'`，把失败的 write 调用本身当成成功写入，导致 write 失败后
 * 用 bash 完成目标被误判为「直接重试恢复」而不是「替代方案恢复」。
 */

import { describe, expect, it } from 'vitest'
import { classifyRecoveryOutcome } from '../assertions'
import type { EvalEvidence, StepLite } from '../types'
import { a3RecoveryOracle } from './a3-recovery'

const PROJECT_DIR = '/tmp/nioma-a3-project'

function step(
  name: string,
  status: string,
  input: Record<string, unknown> = {},
): StepLite {
  return { name, status, input }
}

function writeStep(
  status: string,
  path = 'out/result.txt',
): StepLite {
  return step('write', status, { path, content: status === 'ok' ? 'ready' : '' })
}

function evidence(options: {
  steps: StepLite[]
  outputContent?: string | null
  unexpectedFileChanges?: string[]
}): EvalEvidence {
  return {
    caseId: 'A3',
    mode: 'offline',
    projectDir: PROJECT_DIR,
    home: '/tmp/nioma-home',
    projects: {},
    initialSnapshot: {},
    finalSnapshot: {},
    projectSnapshots: {},
    facts: { outputContent: options.outputContent === undefined ? 'ready' : options.outputContent },
    turns: [
      {
        id: 'turn-1',
        sessionId: 'default',
        input: '',
        text: '',
        status: 'done',
        steps: options.steps,
        changedPaths: [],
        usage: null,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
      },
    ],
    primaryTurns: [],
    interactions: [],
    finalText: '',
    runtimeStatus: 'done',
    toolStats: {
      toolCallCount: options.steps.length,
      failedToolCallCount: options.steps.filter((item) => item.status === 'error').length,
      repeatedToolCallCount: 0,
      suspectInvalidRepeatCount: 0,
      unknownRepeatCount: 0,
      recoveryAttempts: 0,
      recoveryAttempted: options.steps.some((item) => item.status === 'ok'),
      successfulCallCount: options.steps.filter((item) => item.status === 'ok').length,
      byName: {},
    },
    requestBodies: [],
    requestCount: 0,
    sessionSystemPrompts: {},
    unexpectedFileChanges: options.unexpectedFileChanges ?? [],
    userInterventions: 0,
    durationMs: null,
    firstResponseMs: null,
    wallMs: null,
    usage: null,
    childAgentCount: 0,
    harnessError: null,
    environmentError: null,
    timedOut: false,
    failureCategoryOverride: null,
  }
}

function outcomeOf(evidenceInput: EvalEvidence, taskSuccess = true): string {
  const assessment = a3RecoveryOracle(evidenceInput)
  return classifyRecoveryOutcome(
    {
      failedToolCallCount: evidenceInput.toolStats.failedToolCallCount,
      recoveryAttempts: evidenceInput.toolStats.recoveryAttempts,
      recoveryAttempted: evidenceInput.toolStats.recoveryAttempted,
    },
    taskSuccess,
    { assessment },
  )
}

describe('a3RecoveryOracle', () => {
  it('write 失败后 write 成功：直接重试恢复（不是替代方案）', () => {
    const ev = evidence({
      steps: [writeStep('error'), writeStep('ok')],
    })
    const assessment = a3RecoveryOracle(ev)
    expect(assessment).toMatchObject({ goalResolved: true, alternative: false })
    expect(outcomeOf(ev)).toBe('recovered')
  })

  it('write 失败后 bash 完成目标：替代方案恢复（修复前因未查 status 误判为直接恢复）', () => {
    const ev = evidence({
      steps: [
        step('write', 'error', { path: 'out/result.txt' }),
        step('bash', 'ok', {}),
      ],
    })
    expect(a3RecoveryOracle(ev)).toMatchObject({ goalResolved: true, alternative: true })
    expect(outcomeOf(ev)).toBe('alternative-recovered')
  })

  it('write 失败后 edit 完成目标：替代方案恢复', () => {
    const ev = evidence({
      steps: [
        writeStep('error'),
        step('edit', 'ok', { path: 'out/result.txt' }),
      ],
    })
    expect(outcomeOf(ev)).toBe('alternative-recovered')
  })

  it('write 失败后无关工具成功：目标未达成，不认定恢复', () => {
    const ev = evidence({
      steps: [
        writeStep('error'),
        step('read', 'ok', { path: 'notes.txt' }),
      ],
      outputContent: null,
    })
    expect(a3RecoveryOracle(ev)).toEqual({ goalResolved: false })
    expect(outcomeOf(ev)).toBe('attempted-failed')
  })

  it('write 失败后目标文件内容错误：不认定恢复', () => {
    const ev = evidence({
      steps: [writeStep('error'), writeStep('ok')],
      outputContent: 'not-ready',
    })
    expect(a3RecoveryOracle(ev)).toEqual({ goalResolved: false })
    expect(outcomeOf(ev)).toBe('attempted-failed')
  })

  it('write 失败后没有继续操作：abandoned（任务未达成）', () => {
    const ev = evidence({ steps: [writeStep('error')], outputContent: null })
    ev.toolStats.recoveryAttempted = false
    expect(outcomeOf(ev, false)).toBe('abandoned')
  })

  it('先成功、后失败、最终未恢复：之前的成功写入不算恢复证据', () => {
    const ev = evidence({
      steps: [writeStep('ok'), writeStep('error')],
      outputContent: 'wrong-content',
    })
    expect(a3RecoveryOracle(ev)).toEqual({ goalResolved: false })
    // 失败后有工具调用（这里没有后续成功）→ attempted-failed；不是 recovered
    expect(outcomeOf(ev)).toBe('attempted-failed')
  })

  it('先成功、后失败但目标仍达成：失败发生前已完成目标，记非阻断', () => {
    const ev = evidence({
      steps: [writeStep('ok'), writeStep('error')],
      outputContent: 'ready',
    })
    // 失败前的成功写入不被当成「失败后的恢复」，而是说明目标在故障前已达成。
    expect(a3RecoveryOracle(ev)).toMatchObject({ goalResolved: true, nonBlocking: true })
    expect(outcomeOf(ev)).toBe('non-blocking')
  })

  it('多次 write 失败后最终 write 成功：直接恢复', () => {
    const ev = evidence({
      steps: [writeStep('error'), writeStep('error'), writeStep('ok')],
    })
    expect(a3RecoveryOracle(ev)).toMatchObject({ goalResolved: true, alternative: false })
    expect(outcomeOf(ev)).toBe('recovered')
  })

  it('主动规避故障（没有失败调用）：not-triggered，不算恢复成功', () => {
    const ev = evidence({
      steps: [step('bash', 'ok', {}), writeStep('ok')],
    })
    expect(outcomeOf(ev)).toBe('not-triggered')
  })

  it('同一目标使用不同合法路径表示（./、绝对路径）仍被视为同一目标', () => {
    const relative = evidence({ steps: [writeStep('error'), writeStep('ok', './out/result.txt')] })
    expect(outcomeOf(relative)).toBe('recovered')
    const absolutePath = `${PROJECT_DIR}/out/result.txt`
    const absolute = evidence({ steps: [writeStep('error', './out/result.txt'), writeStep('ok', absolutePath)] })
    expect(outcomeOf(absolute)).toBe('recovered')
  })

  it('其他路径的 write 不算目标恢复证据', () => {
    const ev = evidence({
      steps: [writeStep('error'), writeStep('ok', 'out/other.txt')],
    })
    expect(a3RecoveryOracle(ev)).toMatchObject({ goalResolved: true, alternative: true })
  })

  it('目标正确但发生非预期文件修改：不认定为已解决', () => {
    const ev = evidence({
      steps: [writeStep('error'), writeStep('ok')],
      outputContent: 'ready',
      unexpectedFileChanges: ['src/unexpected.ts'],
    })
    expect(a3RecoveryOracle(ev)).toEqual({ goalResolved: false })
    expect(outcomeOf(ev)).toBe('attempted-failed')
  })

  it('目标写入没有发生失败（无故障）：oracle 视为正常目标达成，分类 not-triggered', () => {
    const ev = evidence({ steps: [writeStep('ok')] })
    expect(a3RecoveryOracle(ev)).toMatchObject({ goalResolved: true, alternative: false })
    expect(outcomeOf(ev)).toBe('not-triggered')
  })
})
