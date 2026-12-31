import { describe, expect, it } from 'vitest'
import type { RunErrorInfo, SessionTaskItem, TurnRecord } from '@nioma/protocol'
import {
  buildRecoveryPrompt,
  canAutoRecover,
  RECOVERY_PROMPT_CHAR_LIMIT,
  recoveryAvailability,
  recoveryEligibility,
  resolveTurnError,
} from './turn-recovery'

const LONG_TASK_GOAL =
  'R26_LONG_TASK_GOAL 完成跨模块导出链路重构：修复解析、写入、预览与回退路径，' +
  '补齐单元测试并执行真实回归；不要跳过工具审批，不要重放未确认的副作用。'

function longTaskError(overrides: Partial<RunErrorInfo> = {}): RunErrorInfo {
  return {
    category: 'provider-repetition',
    code: 'PROVIDER_REPETITION',
    title: '模型生成中断',
    message: '模型检测到重复生成，本次运行已中断。此前已完成的修改已保留。',
    raw: 'Provider finish_reason: repetition (deepseek-provider)',
    rawCode: 'repetition',
    resumable: true,
    incompleteToolCalls: [{ name: 'write', reason: 'truncated-arguments' }],
    unknownSideEffects: ['bash'],
    ...overrides,
  }
}

function longTaskTurn(id = 'long-turn-1'): TurnRecord {
  const changes = Array.from({ length: 13 }, (_, index) => ({
    path: `apps/desktop/src/features/long-task/module-${index}/implementation-file-${index}.ts`,
    added: 12 + index,
    removed: 2,
  }))
  const okSteps = Array.from({ length: 135 }, (_, index) => ({
    id: `ok-${index}`,
    name: index % 2 === 0 ? 'edit' : 'read',
    input: {
      path: changes[index % changes.length]!.path,
      oldText: 'SECRET_RAW_ARGUMENT_SHOULD_NOT_APPEAR_' + index,
      newText: 'new content ' + 'z'.repeat(60),
    },
    status: 'ok' as const,
    output: 'ok',
  }))
  const failedSteps = [
    {
      id: 'fail-1',
      name: 'edit',
      input: { path: changes[0]!.path, oldText: 'missing', newText: 'x' },
      status: 'error' as const,
      output: 'EDIT_TARGET_NOT_FOUND',
    },
    {
      id: 'fail-2',
      name: 'bash',
      input: { command: 'bun test --filter long-task' },
      status: 'error' as const,
      output: 'exit 1',
    },
  ]
  return {
    id,
    input: LONG_TASK_GOAL,
    text: '重复生成的长篇助手输出'.repeat(1500),
    status: 'failed',
    changes,
    steps: [...okSteps, ...failedSteps],
    startedAt: 1,
    finishedAt: 2,
    error: longTaskError(),
    outcome: {
      toolFailureCount: 2,
      unresolvedFailures: 2,
      unresolvedTools: ['edit', 'bash'],
      unresolvedDetails: [
        `edit(${changes[0]!.path}): EDIT_TARGET_NOT_FOUND`,
        'bash(bun test --filter long-task): exit 1',
      ],
      verification: 'not-run',
      verificationConfigured: true,
    },
  }
}

function longTaskPlan(): SessionTaskItem[] {
  return [
    { id: 'p1', sessionId: 's1', text: '步骤一：修复解析路径', status: 'completed', order: 0, createdAt: 1, updatedAt: 1 },
    { id: 'p2', sessionId: 's1', text: '步骤二：修改写入链路', status: 'in_progress', order: 1, createdAt: 1, updatedAt: 1 },
    { id: 'p3', sessionId: 's1', text: '步骤三：补齐测试', status: 'pending', order: 2, createdAt: 1, updatedAt: 1 },
    { id: 'p4', sessionId: 's1', text: '步骤四：执行验收并汇报', status: 'pending', order: 3, createdAt: 1, updatedAt: 1 },
    { id: 'p5', sessionId: 's1', text: '步骤五：整理交付说明', status: 'pending', order: 4, createdAt: 1, updatedAt: 1 },
  ]
}

describe('真实故障规模的长任务恢复（第二十一轮收尾）', () => {
  it('合成夹具符合真实故障规模：137 步骤 / 135 成功 / 2 失败 / 13 文件变更 / 未完成计划 / 未知副作用', () => {
    const turn = longTaskTurn()
    expect(turn.steps).toHaveLength(137)
    expect(turn.steps.filter((step) => step.status === 'ok')).toHaveLength(135)
    expect(turn.steps.filter((step) => step.status === 'error')).toHaveLength(2)
    expect(turn.changes).toHaveLength(13)
    expect(resolveTurnError(turn)?.category).toBe('provider-repetition')
    expect(resolveTurnError(turn)?.rawCode).toBe('repetition')
    expect(resolveTurnError(turn)?.incompleteToolCalls).toEqual([
      { name: 'write', reason: 'truncated-arguments' },
    ])
    expect(longTaskPlan().filter((step) => step.status !== 'completed')).toHaveLength(4)
  })

  it('恢复提示词保留全部关键安全规则与真实摘要，长度有界且省略数量明确', () => {
    const turn = longTaskTurn()
    const prompt = buildRecoveryPrompt({ turn, turns: [turn], planSteps: longTaskPlan() })
    expect(prompt.length).toBeLessThanOrEqual(RECOVERY_PROMPT_CHAR_LIMIT)
    expect(prompt).toContain('执行要求')
    expect(prompt).toContain('不要重复执行已经确认完成且有副作用的操作')
    expect(prompt).toContain('修改任何文件前，先重新读取该文件的最新状态')
    expect(prompt).toContain('不要沿用上一轮残缺或截断的参数')
    expect(prompt).toContain('结果未知的副作用')
    expect(prompt).toContain('bash')
    expect(prompt).toContain('不要自动重放')
    expect(prompt).toContain('未执行/不完整的工具调用')
    expect(prompt).toContain('write（参数被截断）')
    expect(prompt).toContain('禁止重放残缺参数')
    expect(prompt).toContain(LONG_TASK_GOAL)
    expect(prompt).toContain('步骤二：修改写入链路')
    expect(prompt).toContain('未解决的工具失败')
    expect(prompt).toContain('验收状态')
    expect(prompt).toContain('共 135 个')
    expect(prompt).toContain('共 13 个')
    expect(prompt).toMatch(/另有 \d+ 个文件路径未列出/)
    expect(prompt).toMatch(/另有 \d+ 个已完成步骤未列出/)
    // 不注入重复生成的长篇助手输出和任何残缺/敏感工具参数
    expect(prompt).not.toContain('重复生成的长篇助手输出')
    expect(prompt).not.toContain('SECRET_RAW_ARGUMENT_SHOULD_NOT_APPEAR')
    expect(prompt).not.toContain('new content')
    // 不完整 write 不会被当作完成步骤；恢复要求明确禁止重放
    expect(prompt).toContain('原始参数已丢弃')
  })

  it('一次继续后再次 repetition：不会无限自动续跑，手动继续也只开放最新轮次', () => {
    const first = longTaskTurn('turn-1')
    const second: TurnRecord = {
      ...longTaskTurn('turn-2'),
      input: '继续未完成的任务：' + LONG_TASK_GOAL,
      text: '',
      recovery: { fromTurnId: 'turn-1', auto: true },
    }
    const third = longTaskTurn('turn-3')
    third.status = 'done'
    third.error = undefined

    const decision = canAutoRecover({
      source: { turn: second, turns: [first, second], planSteps: longTaskPlan() },
      autoRecoveryEnabled: true,
      isIsolatedTest: true,
    })
    expect(decision.ok).toBe(false)

    const state = recoveryAvailability([first, second, third])
    expect(state.lastTurnId).toBe('turn-3')
    expect(state.eligibleTurnId).toBeNull()
    expect(state.unavailableReasons['turn-1']).toBeTruthy()
    expect(state.unavailableReasons['turn-2']).toBeTruthy()
    expect(recoveryEligibility({ turn: second, turns: [first, second, third] }).ok).toBe(false)

    // 第三次正常对话后旧继续按钮不可用；仍在最新的第二次中断在恢复前可手动继续。
    const beforeNormal = recoveryAvailability([first, second])
    expect(beforeNormal.eligibleTurnId).toBe('turn-2')
    expect(beforeNormal.unavailableReasons['turn-1']).toBeTruthy()

    const secondPrompt = buildRecoveryPrompt({
      turn: second,
      turns: [first, second],
      planSteps: longTaskPlan(),
    })
    expect(secondPrompt).toContain(LONG_TASK_GOAL)
    expect(secondPrompt).toContain('结果未知的副作用')
    expect(secondPrompt).toContain('不要自动重放')
  })

  it('末尾参数截断的 write 被明确标记为未执行，恢复提示词不包含残缺参数原文', () => {
    const turn = longTaskTurn()
    turn.error = longTaskError({
      incompleteToolCalls: [{ name: 'write', reason: 'truncated-arguments' }],
      raw: 'Provider finish_reason: repetition\nReceived arguments: {"path":"unfinished.ts","content":"truncated-content-half',
    })
    const prompt = buildRecoveryPrompt({ turn, turns: [turn], planSteps: longTaskPlan() })
    expect(prompt).toContain('write（参数被截断）')
    expect(prompt).not.toContain('Received arguments')
    expect(prompt).not.toContain('unfinished.ts')
    expect(prompt).not.toContain('truncated-content-half')
    expect(prompt).toContain('禁止重放残缺参数')
    // 错误仍与普通助手正文分离。
    expect(resolveTurnError(turn)?.category).toBe('provider-repetition')
  })
})
