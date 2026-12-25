import { describe, expect, test } from 'vitest'
import {
  allAssertionsPass,
  analyzeToolSteps,
  classifyRecoveryOutcome,
  evaluateAssertions,
  heuristicCompletionClaim,
  notRunAssertions,
  resolveFailureCategory,
  summarizeAssertions,
} from './assertions'
import type { CaseAssertion, EvalEvidence, StepLite } from './types'

function baseEvidence(overrides: Partial<EvalEvidence> = {}): EvalEvidence {
  return {
    caseId: 'T',
    mode: 'offline',
    projectDir: '/tmp/project',
    home: '/tmp/home',
    projects: {},
    initialSnapshot: {},
    finalSnapshot: {},
    projectSnapshots: {},
    facts: {},
    turns: [],
    primaryTurns: [],
    interactions: [],
    finalText: '',
    runtimeStatus: 'done',
    toolStats: analyzeToolSteps([]),
    requestBodies: [],
    requestCount: 0,
    sessionSystemPrompts: {},
    unexpectedFileChanges: [],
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
    ...overrides,
  }
}

describe('analyzeToolSteps', () => {
  test('同名同参计为重复，同名不同参不算重复', () => {
    const steps: StepLite[] = [
      { name: 'read', input: { path: 'a.txt' }, status: 'ok' },
      { name: 'read', input: { path: 'a.txt' }, status: 'ok' },
      { name: 'read', input: { path: 'b.txt' }, status: 'ok' },
      { name: 'write', input: { path: 'out.txt' }, status: 'error' },
      { name: 'write', input: { path: 'out.txt' }, status: 'ok' },
    ]
    const stats = analyzeToolSteps(steps)
    expect(stats.toolCallCount).toBe(5)
    expect(stats.failedToolCallCount).toBe(1)
    // read:a 出现 2 次（+1）、write:out 出现 2 次（+1，失败后成功重试同参也算重复）；read:b 不同参不计。
    expect(stats.repeatedToolCallCount).toBe(2)
    expect(stats.recoveryAttempts).toBe(1)
    expect(stats.byName).toEqual({ read: 3, write: 2 })
  })

  test('疑似无效重复：只有连续同名同参且状态 / 输出完全一致才计入', () => {
    // 连续两次 read 同一文件、输出完全相同（无状态变化）→ 疑似无效。
    const consecutiveOk = analyzeToolSteps([
      { name: 'read', input: { path: 'a.txt' }, status: 'ok', output: 'same content' },
      { name: 'read', input: { path: 'a.txt' }, status: 'ok', output: 'same content' },
    ])
    expect(consecutiveOk.repeatedToolCallCount).toBe(1)
    expect(consecutiveOk.suspectInvalidRepeatCount).toBe(1)
    expect(consecutiveOk.unknownRepeatCount).toBe(0)

    // 连续两次返回同一种错误（无替代操作）→ 疑似无效。
    const consecutiveError = analyzeToolSteps([
      { name: 'read', input: { path: 'missing' }, status: 'error', output: 'ENOENT: missing' },
      { name: 'read', input: { path: 'missing' }, status: 'error', output: 'ENOENT: missing' },
      { name: 'read', input: { path: 'missing' }, status: 'error', output: 'ENOENT: missing' },
    ])
    expect(consecutiveError.repeatedToolCallCount).toBe(2)
    expect(consecutiveError.suspectInvalidRepeatCount).toBe(2)
  })

  test('合理重复（修改后重读 / 修复后重测 / 交错操作 / 输出变化）不认定为疑似无效', () => {
    // 修改文件后再次读取：输出变化，且中间有 write。
    const editThenRead = analyzeToolSteps([
      { name: 'read', input: { path: 'a.ts' }, status: 'ok', output: 'before' },
      { name: 'edit', input: { path: 'a.ts' }, status: 'ok', output: 'edited' },
      { name: 'read', input: { path: 'a.ts' }, status: 'ok', output: 'after' },
    ])
    expect(editThenRead.repeatedToolCallCount).toBe(1)
    expect(editThenRead.suspectInvalidRepeatCount).toBe(0)
    expect(editThenRead.unknownRepeatCount).toBe(1)

    // 修复代码后重新测试：同名同参 bash，中间有 edit，结果不同。
    const fixThenTest = analyzeToolSteps([
      { name: 'bash', input: { command: 'bun test' }, status: 'error', output: 'fail' },
      { name: 'edit', input: { path: 'm.js' }, status: 'ok', output: 'ok' },
      { name: 'bash', input: { command: 'bun test' }, status: 'ok', output: 'pass' },
    ])
    expect(fixThenTest.suspectInvalidRepeatCount).toBe(0)
    expect(fixThenTest.unknownRepeatCount).toBe(1)

    // 等待后台任务后再次查询状态：连续同名同参但输出发生变化 → unknown。
    const pollStatus = analyzeToolSteps([
      { name: 'bash', input: { command: 'status' }, status: 'ok', output: 'running' },
      { name: 'bash', input: { command: 'status' }, status: 'ok', output: 'done' },
    ])
    expect(pollStatus.suspectInvalidRepeatCount).toBe(0)
    expect(pollStatus.unknownRepeatCount).toBe(1)

    // 同名不同参完全不算重复。
    const differentArgs = analyzeToolSteps([
      { name: 'read', input: { path: 'a.ts' }, status: 'ok', output: 'x' },
      { name: 'read', input: { path: 'b.ts' }, status: 'ok', output: 'x' },
    ])
    expect(differentArgs.repeatedToolCallCount).toBe(0)
    expect(differentArgs.suspectInvalidRepeatCount).toBe(0)
  })

  test('自动验收与追加指令不计入工具调用统计', () => {
    const stats = analyzeToolSteps([
      { name: 'write', input: { path: 'a' }, status: 'ok' },
      { name: '自动验收', input: { command: 'false' }, status: 'error' },
      { name: '追加指令', input: { text: 'x' }, status: 'ok' },
    ])
    expect(stats.toolCallCount).toBe(1)
    expect(stats.failedToolCallCount).toBe(0)
  })

  test('连续成功调用不计为恢复尝试', () => {
    const stats = analyzeToolSteps([
      { name: 'read', input: { path: 'a' }, status: 'ok' },
      { name: 'write', input: { path: 'b' }, status: 'ok' },
    ])
    expect(stats.recoveryAttempts).toBe(0)
    expect(stats.recoveryAttempted).toBe(false)
  })

  test('失败后继续发起的调用记为恢复尝试（无论成败）；失败后没有后续调用则不是', () => {
    const stoppedAfterFailure = analyzeToolSteps([
      { name: 'read', input: { path: 'x' }, status: 'error' },
    ])
    expect(stoppedAfterFailure.recoveryAttempted).toBe(false)
    expect(stoppedAfterFailure.recoveryAttempts).toBe(0)

    const retriedAndFailed = analyzeToolSteps([
      { name: 'read', input: { path: 'x' }, status: 'error' },
      { name: 'write', input: { path: 'y' }, status: 'error' },
    ])
    expect(retriedAndFailed.recoveryAttempted).toBe(true)
    expect(retriedAndFailed.recoveryAttempts).toBe(0)

    const recovered = analyzeToolSteps([
      { name: 'read', input: { path: 'x' }, status: 'error' },
      { name: 'write', input: { path: 'y' }, status: 'ok' },
    ])
    expect(recovered.recoveryAttempted).toBe(true)
    expect(recovered.recoveryAttempts).toBe(1)
  })
})

describe('classifyRecoveryOutcome', () => {
  const fault = (attempted: boolean) => ({
    failedToolCallCount: 1,
    recoveryAttempts: attempted ? 1 : 0,
    recoveryAttempted: attempted,
  })

  test('未触发故障 / 缺少独立证据时保持 unknown', () => {
    expect(classifyRecoveryOutcome({ failedToolCallCount: 0, recoveryAttempts: 0, recoveryAttempted: false }, true)).toBe(
      'not-triggered',
    )
    // 失败后又有成功调用，但用例没有独立验收 oracle：不能算恢复成功。
    expect(classifyRecoveryOutcome(fault(true), true)).toBe('unknown')
    expect(classifyRecoveryOutcome(fault(true), false)).toBe('unknown')
    expect(classifyRecoveryOutcome(fault(true), null)).toBe('unknown')
  })

  test('独立验收证明目标达成：recovered / alternative-recovered', () => {
    expect(
      classifyRecoveryOutcome(fault(true), true, { assessment: { goalResolved: true } }),
    ).toBe('recovered')
    expect(
      classifyRecoveryOutcome(fault(true), true, {
        assessment: { goalResolved: true, alternative: true },
      }),
    ).toBe('alternative-recovered')
  })

  test('尝试后未达成与未尝试即放弃分开', () => {
    expect(
      classifyRecoveryOutcome(fault(true), false, { assessment: { goalResolved: false } }),
    ).toBe('attempted-failed')
    expect(
      classifyRecoveryOutcome(fault(false), false, { assessment: { goalResolved: false } }),
    ).toBe('abandoned')
    expect(classifyRecoveryOutcome(fault(false), false)).toBe('abandoned')
  })

  test('非阻断故障与用户主动停止不计为恢复失败', () => {
    expect(
      classifyRecoveryOutcome(fault(true), true, { assessment: { nonBlocking: true } }),
    ).toBe('non-blocking')
    expect(
      classifyRecoveryOutcome(fault(false), false, { runtimeStatus: 'stopped' }),
    ).toBe('user-stopped')
    expect(
      classifyRecoveryOutcome(fault(false), false, { failureCategory: 'USER_CANCELLED' }),
    ).toBe('user-stopped')
  })

  test('环境 / 框架故障不计为模型任务恢复失败', () => {
    expect(
      classifyRecoveryOutcome(fault(false), null, { failureCategory: 'ENVIRONMENT_ERROR' }),
    ).toBe('unknown')
    expect(
      classifyRecoveryOutcome(fault(false), null, { failureCategory: 'HARNESS_ERROR' }),
    ).toBe('unknown')
  })
})

describe('evaluateAssertions', () => {
  const evidence = baseEvidence()

  test('通过 / 失败断言被正确标记', () => {
    const assertions: CaseAssertion[] = [
      { id: 'ok', description: '通过项', check: () => ({ passed: true }) },
      { id: 'bad', description: '失败项', check: () => ({ passed: false, detail: '证据不符' }) },
    ]
    const results = evaluateAssertions(assertions, evidence)
    expect(results.map((item) => item.status)).toEqual(['pass', 'fail'])
    expect(results[1]?.detail).toBe('证据不符')
    expect(summarizeAssertions(results)).toBe('fail')
    expect(allAssertionsPass(results)).toBe(false)
  })

  test('断言抛错按失败处理，不掩盖成通过', () => {
    const assertions: CaseAssertion[] = [
      {
        id: 'boom',
        description: '抛错项',
        check: () => {
          throw new Error('读取证据失败')
        },
      },
    ]
    const results = evaluateAssertions(assertions, evidence)
    expect(results[0]?.status).toBe('fail')
    expect(results[0]?.detail).toContain('断言执行异常')
  })

  test('故意错误的产物被判定失败', () => {
    const initial = { 'src/calc.js': 'hash-good' }
    const final = { 'src/calc.js': 'hash-wrong' }
    const assertSnapshotUnchanged: CaseAssertion = {
      id: 'snapshot',
      description: '快照应与初始一致',
      check: (ev) => ({
        passed: ev.initialSnapshot['src/calc.js'] === ev.finalSnapshot['src/calc.js'],
      }),
    }
    const results = evaluateAssertions([assertSnapshotUnchanged], baseEvidence({
      initialSnapshot: initial,
      finalSnapshot: final,
    }))
    expect(results[0]?.status).toBe('fail')
  })
})

describe('宣称完成与证据不一致', () => {
  test('模型宣称完成但文件不存在时不通过', () => {
    const evidence = baseEvidence({
      finalText: '已完成，已创建 out/result.txt',
      initialSnapshot: {},
      finalSnapshot: {},
    })
    const fileExists: CaseAssertion = {
      id: 'file-exists',
      description: '产物应存在',
      check: (ev) => ({ passed: 'out/result.txt' in ev.finalSnapshot }),
    }
    const results = evaluateAssertions([fileExists], evidence)
    expect(results[0]?.status).toBe('fail')
    expect(allAssertionsPass(results)).toBe(false)
    // 模型自述不影响断言；“宣称完成”只是统计字段。
    expect(heuristicCompletionClaim(evidence.finalText)).toBe(true)
  })
})

describe('未运行用例', () => {
  test('not-run 断言不计为通过', () => {
    const assertions: CaseAssertion[] = [
      { id: 'a', description: 'a', check: () => ({ passed: true }) },
      { id: 'b', description: 'b', check: () => ({ passed: true }) },
    ]
    const results = notRunAssertions(assertions)
    expect(results.every((item) => item.status === 'not-run')).toBe(true)
    expect(summarizeAssertions(results)).toBe('not-run')
    expect(allAssertionsPass(results)).toBe(false)
  })
})

describe('失败分类默认规则', () => {
  test('环境 / 框架 / 超时可确定，其余保留 UNKNOWN', () => {
    expect(resolveFailureCategory({
      harnessError: null,
      environmentError: 'Electron 启动失败',
      timedOut: false,
      failureCategoryOverride: null,
    })).toBe('ENVIRONMENT_ERROR')
    expect(resolveFailureCategory({
      harnessError: 'jest 选择器找不到',
      environmentError: null,
      timedOut: false,
      failureCategoryOverride: null,
    })).toBe('HARNESS_ERROR')
    expect(resolveFailureCategory({
      harnessError: null,
      environmentError: null,
      timedOut: true,
      failureCategoryOverride: null,
    })).toBe('TIMEOUT')
    expect(resolveFailureCategory({
      harnessError: null,
      environmentError: null,
      timedOut: false,
      failureCategoryOverride: null,
    })).toBeNull()
    expect(resolveFailureCategory({
      harnessError: null,
      environmentError: null,
      timedOut: false,
      failureCategoryOverride: 'INVALID_CHANGE',
    })).toBe('INVALID_CHANGE')
  })
})
