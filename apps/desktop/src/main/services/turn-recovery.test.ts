import { describe, expect, it } from 'vitest'
import type { SessionTaskItem, TurnRecord } from '@nioma/protocol'
import {
  autoRecoveryCount,
  buildRecoveryPrompt,
  canAutoRecover,
  RECOVERY_PROMPT_CHAR_LIMIT,
  recoveryEligibility,
  recoveryVisibleInput,
  rootTurnOf,
  summarizeRecoverySource,
} from './turn-recovery'

function turn(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: 'turn-1',
    input: '修复登录表单的校验与提交逻辑，并补齐单元测试',
    text: '',
    status: 'failed',
    changes: [],
    steps: [],
    startedAt: 1,
    finishedAt: 2,
    error: {
      category: 'provider-repetition',
      code: 'PROVIDER_REPETITION',
      title: '模型生成中断',
      message: '模型检测到重复生成，本次运行已中断。',
      raw: 'Provider finish_reason: repetition',
      rawCode: 'repetition',
      resumable: true,
      incompleteToolCalls: [{ name: 'write', reason: 'truncated-arguments' }],
      unknownSideEffects: ['bash'],
    },
    ...overrides,
  }
}

function plan(overrides: Partial<SessionTaskItem>[] = []): SessionTaskItem[] {
  return [
    {
      id: 'p1',
      sessionId: 's1',
      text: '修复表单校验逻辑',
      status: 'completed',
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      ...overrides[0],
    },
    {
      id: 'p2',
      sessionId: 's1',
      text: '补齐单元测试',
      status: 'pending',
      order: 1,
      createdAt: 1,
      updatedAt: 1,
      ...overrides[1],
    },
  ]
}

describe('全部继续任务资格', () => {
  it('最近一个可恢复中断轮次允许继续', () => {
    const t = turn()
    expect(recoveryEligibility({ turn: t, turns: [t] })).toMatchObject({ ok: true })
  })

  it('非最后轮次/不可恢复错误/正常轮次拒绝继续', () => {
    const first = turn()
    const later = turn({ id: 'turn-2', status: 'done', error: undefined, text: '已完成' })
    expect(recoveryEligibility({ turn: first, turns: [first, later] }).ok).toBe(false)
    const auth = turn({
      id: 'turn-auth',
      error: { ...turn().error!, code: 'PROVIDER_INTERRUPTED', category: 'provider-interrupted', resumable: false },
    })
    expect(recoveryEligibility({ turn: auth, turns: [auth] }).ok).toBe(false)
    expect(recoveryEligibility({ turn: later, turns: [later] }).ok).toBe(false)
  })

  it('旧版 RUN_FAILED repetition 文本也可继续，普通 RUN_FAILED 不可继续', () => {
    const legacy = turn({
      id: 'turn-legacy',
      error: undefined,
      text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
    })
    expect(recoveryEligibility({ turn: legacy, turns: [legacy] }).ok).toBe(true)
    const generic = turn({ id: 'turn-generic', error: undefined, text: 'RUN_FAILED: 本轮运行失败（网关 502）' })
    expect(recoveryEligibility({ turn: generic, turns: [generic] }).ok).toBe(false)
  })
})

describe('恢复上下文内容与边界', () => {
  const t = turn({
    changes: [
      { path: 'src/form.ts', added: 12, removed: 3 },
      { path: 'src/old.ts', added: 1, removed: 1, reverted: true },
    ],
    steps: [
      { id: 's1', name: 'read', input: { path: 'src/form.ts' }, status: 'ok', output: 'ok' },
      { id: 's2', name: 'edit', input: { path: 'src/form.ts' }, status: 'ok' },
      { id: 's3', name: 'edit', input: { path: 'src/form.ts' }, status: 'error', output: 'not found' },
      { id: 's4', name: 'bash', input: { command: 'bun test' }, status: 'running' },
    ],
    outcome: {
      toolFailureCount: 1,
      unresolvedFailures: 1,
      unresolvedTools: ['edit'],
      unresolvedDetails: ['edit(src/form.ts): 未找到要替换的原文'],
      verification: 'not-run',
      verificationConfigured: true,
    },
  })

  it('包含原目标、已完成步骤、文件改动、未完成计划、未解决失败、未执行/未知调用与验收状态', () => {
    const prompt = buildRecoveryPrompt({ turn: t, turns: [t], planSteps: plan() })
    expect(prompt).toContain('修复登录表单的校验与提交逻辑')
    expect(prompt).toContain('src/form.ts')
    expect(prompt).not.toContain('src/old.ts')
    expect(prompt).toContain('edit({')
    expect(prompt).toContain('补齐单元测试')
    expect(prompt).toContain('edit(src/form.ts): 未找到要替换的原文')
    expect(prompt).toContain('write（参数被截断）')
    expect(prompt).toContain('bash')
    expect(prompt).toContain('自动验收')
    expect(prompt).toContain('重新读取')
    expect(prompt).toContain('不要重复执行已经确认完成')
  })

  it('不重发原始用户消息、不注入长回答、不重放截断参数', () => {
    const longAnswer = '重复输出'.repeat(5000)
    const prompt = buildRecoveryPrompt({
      turn: { ...t, text: longAnswer },
      turns: [{ ...t, text: longAnswer }],
      planSteps: plan(),
    })
    expect(prompt.length).toBeLessThanOrEqual(RECOVERY_PROMPT_CHAR_LIMIT)
    expect(prompt).not.toContain(longAnswer.slice(0, 200))
    // 原始残缺参数没有进入恢复上下文
    expect(prompt).not.toContain('Received arguments')
    expect(recoveryVisibleInput({ turn: t, turns: [t] })).not.toBe(t.input)
    expect(recoveryVisibleInput({ turn: t, turns: [t] })).toContain('继续未完成的任务')
  })

  it('恢复链沿用最初目标，并统计自动恢复次数', () => {
    const root = turn({ id: 'root', input: '最初目标：实现导出功能' })
    const mid = turn({
      id: 'mid',
      input: '继续未完成的任务：实现导出功能',
      recovery: { fromTurnId: 'root', auto: true },
    })
    const last = turn({
      id: 'last',
      input: '继续未完成的任务：实现导出功能',
      recovery: { fromTurnId: 'mid' },
    })
    expect(rootTurnOf(last, [root, mid, last]).id).toBe('root')
    expect(autoRecoveryCount(last, [root, mid, last])).toBe(1)
    expect(buildRecoveryPrompt({ turn: last, turns: [root, mid, last] })).toContain('实现导出功能')
    expect(recoveryVisibleInput({ turn: last, turns: [root, mid, last] })).toContain('实现导出功能')
  })

  it('大量步骤/文件时摘要保持有界', () => {
    const many = turn({
      changes: Array.from({ length: 80 }, (_, i) => ({ path: `src/file-${i}.ts`, added: 1, removed: 0 })),
      steps: Array.from({ length: 200 }, (_, i) => ({
        id: `s-${i}`,
        name: 'read',
        input: { path: `src/file-${i}.ts` },
        status: 'ok' as const,
      })),
    })
    const summary = summarizeRecoverySource({ turn: many, turns: [many] })
    expect(summary.changedFiles.length).toBeLessThanOrEqual(12)
    expect(summary.completedSteps.length).toBeLessThanOrEqual(15)
    expect(buildRecoveryPrompt({ turn: many, turns: [many] }).length).toBeLessThanOrEqual(
      RECOVERY_PROMPT_CHAR_LIMIT,
    )
  })
})

describe('受控自动恢复资格', () => {
  const source = { turn: turn(), turns: [turn()] }
  const base = {
    source,
    autoRecoveryEnabled: true,
    isIsolatedTest: true,
  }

  it('默认关闭 / 非隔离测试不允许自动恢复', () => {
    expect(canAutoRecover({ ...base, autoRecoveryEnabled: false }).ok).toBe(false)
    expect(canAutoRecover({ ...base, isIsolatedTest: false }).ok).toBe(false)
  })

  it('用户停止/审批拒绝/安全限制/认证失败/超预算都不自动恢复', () => {
    expect(canAutoRecover({ ...base, userStopped: true }).ok).toBe(false)
    expect(canAutoRecover({ ...base, approvalDenied: true }).ok).toBe(false)
    expect(canAutoRecover({ ...base, securityBlocked: true }).ok).toBe(false)
    expect(canAutoRecover({ ...base, authFailed: true }).ok).toBe(false)
    expect(canAutoRecover({ ...base, overBudget: true }).ok).toBe(false)
  })

  it('存在结果未知副作用不自动恢复', () => {
    const risky = turn({ unknownSideEffects: ['bash'] } as never)
    expect(canAutoRecover({ ...base, source: { turn: risky, turns: [risky] } }).ok).toBe(false)
  })

  it('同一故障链最多自动恢复一次', () => {
    const safeError = { ...turn().error!, unknownSideEffects: undefined }
    const root = turn({ id: 'root', error: safeError })
    const mid = turn({
      id: 'mid',
      error: safeError,
      recovery: { fromTurnId: 'root', auto: true },
    })
    expect(canAutoRecover({ ...base, source: { turn: root, turns: [root] } }).ok).toBe(true)
    const again = canAutoRecover({
      ...base,
      source: { turn: mid, turns: [root, mid] },
    })
    expect(again.ok).toBe(false)
  })

  it('output-limit 同样允许一次受控恢复', () => {
    const limited = turn({
      id: 'limited',
      error: {
        category: 'provider-output-limit',
        code: 'PROVIDER_OUTPUT_LIMIT',
        title: '模型输出达到上限',
        message: '输出被截断',
        resumable: true,
      },
    })
    expect(canAutoRecover({ ...base, source: { turn: limited, turns: [limited] } }).ok).toBe(true)
  })
})
