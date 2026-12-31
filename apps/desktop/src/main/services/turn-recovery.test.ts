import { describe, expect, it } from 'vitest'
import type { SessionTaskItem, TurnRecord } from '@nioma/protocol'
import {
  autoRecoveryCount,
  buildRecoveryPrompt,
  canAutoRecover,
  RECOVERY_PROMPT_CHAR_LIMIT,
  recoveryAvailability,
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
    expect(prompt).toContain('edit(src/form.ts)')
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

describe('当前分支恢复资格快照（主进程权威）', () => {
  it('最新中断轮次可继续，历史中断即使后续是正常对话也不可继续', () => {
    const t1 = turn({ id: 't1' })
    expect(recoveryAvailability([t1])).toMatchObject({ lastTurnId: 't1', eligibleTurnId: 't1' })
    const t2 = turn({ id: 't2', status: 'done', error: undefined, text: '后续正常对话' })
    const state = recoveryAvailability([t1, t2])
    expect(state.lastTurnId).toBe('t2')
    expect(state.eligibleTurnId).toBeNull()
    expect(state.unavailableReasons.t1).toContain('只能继续最近一个中断的轮次')
    expect(state.unavailableReasons.t2).toBeUndefined()
  })

  it('中断后再次中断：只允许继续最后一个中断轮次', () => {
    const first = turn({ id: 't1' })
    const second = turn({ id: 't2' })
    const state = recoveryAvailability([first, second])
    expect(state).toMatchObject({ lastTurnId: 't2', eligibleTurnId: 't2' })
    expect(state.unavailableReasons.t1).toBeTruthy()
    expect(state.unavailableReasons.t2).toBeUndefined()
  })

  it('旧版 RUN_FAILED repetition 文本仍兼容，普通 RUN_FAILED 不可继续', () => {
    const legacyLatest = turn({
      id: 'legacy-latest',
      error: undefined,
      text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
    })
    expect(recoveryAvailability([legacyLatest])).toMatchObject({
      eligibleTurnId: 'legacy-latest',
    })
    const generic = turn({
      id: 'generic',
      status: 'done',
      error: undefined,
      text: '普通完成',
    })
    const state = recoveryAvailability([legacyLatest, generic])
    expect(state.eligibleTurnId).toBeNull()
    expect(state.unavailableReasons['legacy-latest']).toBeTruthy()

    const genericFailed = turn({
      id: 'generic-failed',
      error: undefined,
      text: 'RUN_FAILED: 本轮运行失败（网关 502）',
    })
    expect(recoveryAvailability([genericFailed]).eligibleTurnId).toBeNull()
    expect(recoveryAvailability([genericFailed]).unavailableReasons['generic-failed']).toBeTruthy()
  })

  it('长历史分页：不依赖渲染列表最后一项，旧失败与最后一页都按完整分支判定', () => {
    const turns: TurnRecord[] = Array.from({ length: 160 }, (_, index) =>
      turn({
        id: `t-${index}`,
        status: 'done',
        error: undefined,
        text: `正常轮次 ${index}`,
      }),
    )
    turns[20] = turn({ id: 't-20' })
    turns[159] = turn({ id: 't-159' })
    const state = recoveryAvailability(turns)
    expect(state.lastTurnId).toBe('t-159')
    expect(state.eligibleTurnId).toBe('t-159')
    expect(state.unavailableReasons['t-20']).toContain('只能继续最近一个中断的轮次')
    expect(Object.keys(state.unavailableReasons)).toEqual(['t-20'])

    // 最后一页加载到正常对话后，旧中断仍在完整分支里判定为不可继续。
    turns.push(turn({ id: 't-160', status: 'done', error: undefined, text: '后续正常对话' }))
    const after = recoveryAvailability(turns)
    expect(after.eligibleTurnId).toBeNull()
    expect(after.unavailableReasons['t-159']).toBeTruthy()
  })

  it('继续成功后旧中断立即失活；再次中断只开放最新轮次；后续正常对话后终态关闭', () => {
    const t1 = turn({ id: 't1' })
    const recoveryRun: TurnRecord = {
      ...turn({ id: 't2', status: 'interrupted', error: undefined, text: '' }),
      error: {
        category: 'provider-repetition',
        code: 'PROVIDER_REPETITION',
        title: '模型生成中断',
        message: '模型检测到重复生成，本次运行已中断。',
        resumable: true,
      },
      recovery: { fromTurnId: 't1' },
    }
    const during = recoveryAvailability([t1, { ...recoveryRun, status: 'done', error: undefined, text: '' }])
    expect(during.eligibleTurnId).toBeNull()
    expect(during.unavailableReasons.t1).toBeTruthy()

    const again = recoveryAvailability([t1, recoveryRun])
    expect(again.eligibleTurnId).toBe('t2')
    expect(again.unavailableReasons.t2).toBeUndefined()

    const done = turn({ id: 't3', status: 'done', error: undefined, text: '已完成' })
    const final = recoveryAvailability([t1, recoveryRun, done])
    expect(final.eligibleTurnId).toBeNull()
    expect(final.unavailableReasons.t1).toBeTruthy()
    expect(final.unavailableReasons.t2).toBeTruthy()
  })

  it('重启后按持久化轮次重新计算资格一致', () => {
    const first = turn({ id: 'persisted-1' })
    const second = turn({ id: 'persisted-2', status: 'done', error: undefined, text: '重启后仍在' })
    const beforeRestart = recoveryAvailability([first, second])
    const afterRestart = recoveryAvailability(
      JSON.parse(JSON.stringify([first, second])) as TurnRecord[],
    )
    expect(afterRestart).toEqual(beforeRestart)
    expect(afterRestart.eligibleTurnId).toBeNull()
  })
})

describe('恢复上下文分区预算与敏感信息（第二十一轮收尾）', () => {
  function longTaskTurn(): TurnRecord {
    const paths = Array.from(
      { length: 12 },
      (_, index) => `apps/desktop/src/features/module-${index}/components/very-long-description-name-${index}/VeryLongComponentFileName-${index}.tsx`,
    )
    return turn({
      id: 'long-repro',
      input: '目标：' + '修复长任务中的导出逻辑并补齐验证。'.repeat(40),
      text: '重复生成的长篇助手输出'.repeat(2000),
      changes: paths.map((path) => ({ path, added: 3, removed: 1 })),
      steps: Array.from({ length: 15 }, (_, index) => ({
        id: `step-${index}`,
        name: 'edit',
        input: {
          path: paths[index % paths.length]!,
          oldText: '敏感文件内容 SECRET_FILE_BODY_' + 'x'.repeat(200),
          newText: '替换后的内容',
        },
        status: 'ok' as const,
        output: 'ok',
      })),
      outcome: {
        toolFailureCount: 1,
        unresolvedFailures: 1,
        unresolvedTools: ['bash'],
        unresolvedDetails: ['bash(bun test): 失败输出 ' + 'y'.repeat(200)],
        verification: 'not-run',
        verificationConfigured: true,
      },
    })
  }

  it('复现长文件列表+工具输入占满预算：安全规则、未知副作用与不可重放约束始终保留', () => {
    const t = longTaskTurn()
    const prompt = buildRecoveryPrompt({ turn: t, turns: [t], planSteps: plan() })
    expect(prompt.length).toBeLessThanOrEqual(RECOVERY_PROMPT_CHAR_LIMIT)
    expect(prompt).toContain('结果未知的副作用')
    expect(prompt).toContain('不要自动重放')
    expect(prompt).toContain('执行要求')
    expect(prompt).toContain('不要重复执行已经确认完成')
    expect(prompt).toContain('修改任何文件前，先重新读取该文件的最新状态')
    expect(prompt).toContain('不要沿用上一轮残缺或截断的参数')
    expect(prompt).toContain('禁止重放残缺参数')
    expect(prompt).toContain('修复长任务中的导出逻辑并补齐验证')
    expect(prompt).toContain('未解决的工具失败')
    expect(prompt).toContain('验收状态')
    // 省略数量明确，而不是把整段硬截断
    expect(prompt).toContain('共 12 个')
    expect(prompt).toContain('共 15 个')
    expect(prompt).toMatch(/另有 \d+ 个文件路径未列出/)
  })

  it('文件路径整条取舍，不会被截断成看似真实的路径', () => {
    const paths = Array.from(
      { length: 12 },
      (_, index) => `/very/long/workspace/path/segment-${index}/` + 'nested/'.repeat(12) + `file-${index}.ts`,
    )
    const t = turn({
      changes: paths.map((path) => ({ path, added: 1, removed: 0 })),
    })
    const prompt = buildRecoveryPrompt({ turn: t, turns: [t] })
    for (const path of paths) {
      if (prompt.includes(path)) continue
      expect(prompt.includes(path.slice(0, 40))).toBe(false)
    }
  })

  it('不包含工具原始输入、大段文件内容与凭据', () => {
    const secret = 'sk-live-abcdefghijklmnopqrstuvwxyz'
    const t = turn({
      steps: [
        {
          id: 's1',
          name: 'bash',
          input: { command: `export API_KEY=${secret} && curl -H "Authorization: Bearer ${secret}" run` },
          status: 'ok',
          output: 'done',
        },
        {
          id: 's2',
          name: 'write',
          input: { path: 'src/auth.ts', content: `const token = "${secret}"\n` + 'body'.repeat(500) },
          status: 'ok',
        },
        {
          id: 's3',
          name: 'bash',
          input: { command: 'bun test' },
          status: 'ok',
          execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
        },
      ],
    })
    const prompt = buildRecoveryPrompt({ turn: t, turns: [t] })
    expect(prompt).not.toContain(secret)
    expect(prompt).not.toContain('export API_KEY')
    expect(prompt).not.toContain('const token')
    expect(prompt).not.toContain('bodybodybody')
    expect(prompt).toContain('write(src/auth.ts)')
    expect(prompt).toContain('bash（退出码 0）')
  })

  it('超出预算时各个列表都写明省略数量，且最终长度仍有界', () => {
    const t = turn({
      changes: Array.from({ length: 30 }, (_, index) => ({ path: `src/${'deep/'.repeat(8)}f-${index}.ts`, added: 1, removed: 0 })),
      steps: Array.from({ length: 60 }, (_, index) => ({
        id: `s-${index}`,
        name: 'read',
        input: { path: `src/${'deep/'.repeat(8)}f-${index}.ts` },
        status: 'ok' as const,
      })),
      outcome: {
        toolFailureCount: 8,
        unresolvedFailures: 8,
        unresolvedTools: [],
        unresolvedDetails: Array.from({ length: 8 }, (_, index) => `fail-${index}: ${'详情'.repeat(60)}`),
        verification: 'not-run',
        verificationConfigured: true,
      },
    })
    const prompt = buildRecoveryPrompt({ turn: t, turns: [t] })
    expect(prompt.length).toBeLessThanOrEqual(RECOVERY_PROMPT_CHAR_LIMIT)
    expect(prompt).toMatch(/另有 \d+ 项未列出/)
    expect(prompt).toMatch(/另有 \d+ 个已完成步骤未列出/)
    expect(prompt).toContain('结果未知的副作用')
    expect(prompt).toContain('执行要求')
  })
})
