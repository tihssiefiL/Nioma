import { describe, expect, it } from 'vitest'
import { classifyTaskDiagnostics, summarizeOutcomes, type TaskDiagnosticsInput } from './diagnostics'

function base(overrides: Partial<TaskDiagnosticsInput> = {}): TaskDiagnosticsInput {
  return {
    executed: true,
    goalAchieved: false,
    validationStatus: 'failed',
    failedCheckIds: ['behavior_tests_pass'],
    taskError: null,
    taskCancelled: false,
    stopReason: 'completed',
    budgetStopped: false,
    toolCalls: [{ name: 'read', ok: true }, { name: 'edit', ok: false, error: 'oldText_not_found' }],
    repeatedCallBlocks: 0,
    loopGuardBlocks: 0,
    evidenceCheckIds: ['behavior_tests_pass'],
    ...overrides,
  }
}

describe('Round 24.3.1 诊断与结果分类', () => {
  it('成功/部分完成/失败/未执行分开判定，未执行不计失败', () => {
    expect(classifyTaskDiagnostics(base({ goalAchieved: true, validationStatus: 'passed', failedCheckIds: [] })).outcome).toBe(
      'success',
    )
    expect(
      classifyTaskDiagnostics(base({ validationStatus: 'partial', failedCheckIds: ['cached'] })).outcome,
    ).toBe('partial')
    const failed = classifyTaskDiagnostics(base())
    expect(failed.outcome).toBe('failed')
    expect(failed.failureCategory).toBe('tool')
    const notExecuted = classifyTaskDiagnostics(
      base({ executed: false, skipReason: 'insufficient_budget_for_complete_pair' }),
    )
    expect(notExecuted.outcome).toBe('not_executed')
    expect(notExecuted.failureCategory).toBeNull()
    expect(notExecuted.executed).toBe(false)
  })

  it('区分模型失败 / 工具失败 / 环境失败 / 评分器失败 / 预算停止', () => {
    // 工具失败：存在工具失败且失败项都是证据类评分项
    expect(classifyTaskDiagnostics(base()).failureCategory).toBe('tool')
    // 模型失败：工具都成功但结论错误
    expect(
      classifyTaskDiagnostics(
        base({
          toolCalls: [{ name: 'delegate_agents', ok: true }],
          failedCheckIds: ['response_covers_cache'],
          evidenceCheckIds: ['subtasks_traceable'],
        }),
      ).failureCategory,
    ).toBe('model')
    // 环境失败：provider 超时/网络
    expect(classifyTaskDiagnostics(base({ taskError: 'timeout' })).failureCategory).toBe('environment')
    expect(
      classifyTaskDiagnostics(base({ taskError: 'provider_http_500' })).failureCategory,
    ).toBe('environment')
    expect(classifyTaskDiagnostics(base({ taskCancelled: true, taskError: 'cancelled' })).failureCategory).toBe(
      'environment',
    )
    // 评分器失败
    expect(
      classifyTaskDiagnostics(base({ scorerError: 'unknown_scenario_for_validator:x' })).failureCategory,
    ).toBe('scorer')
    // 预算停止
    expect(
      classifyTaskDiagnostics(base({ taskError: 'budget_exceeded:requests' })).failureCategory,
    ).toBe('budget')
    expect(classifyTaskDiagnostics(base({ budgetStopped: true })).failureCategory).toBe('budget')
    // 循环无进展 → 模型失败
    expect(
      classifyTaskDiagnostics(base({ stopReason: 'max_requests', repeatedCallBlocks: 2 })).failureCategory,
    ).toBe('model')
    expect(classifyTaskDiagnostics(base({ stopReason: 'max_requests' })).failureCategory).toBe('budget')
    // 重复/空响应 → 模型失败
    expect(classifyTaskDiagnostics(base({ taskError: 'repetition' })).failureCategory).toBe('model')
    expect(classifyTaskDiagnostics(base({ taskError: 'empty_response' })).failureCategory).toBe('model')
  })

  it('汇总统计：未执行任务不计入失败率，部分完成与完全失败分开', () => {
    const summary = summarizeOutcomes([
      { executed: true, outcome: 'success', failureCategory: null },
      { executed: true, outcome: 'partial', failureCategory: 'model' },
      { executed: true, outcome: 'failed', failureCategory: 'tool' },
      { executed: false, outcome: 'not_executed', failureCategory: null },
      { executed: false, outcome: 'not_executed', failureCategory: null },
    ])
    expect(summary.executedTasks).toBe(3)
    expect(summary.notExecutedTasks).toBe(2)
    expect(summary.outcomeCounts).toEqual({ success: 1, partial: 1, failed: 1, not_executed: 2 })
    expect(summary.failureRateExecuted).toBeCloseTo(2 / 3, 4)
    expect(summary.strictFailureRateExecuted).toBeCloseTo(1 / 3, 4)
    expect(summary.partialRateExecuted).toBeCloseTo(1 / 3, 4)
    expect(summary.failureCategoryCounts).toEqual({
      model: 1,
      tool: 1,
      environment: 0,
      scorer: 0,
      budget: 0,
      none: 1,
    })
    const none = summarizeOutcomes([{ executed: false, outcome: 'not_executed', failureCategory: null }])
    expect(none.failureRateExecuted).toBeNull()
  })
})
