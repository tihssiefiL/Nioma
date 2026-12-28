import { describe, expect, it } from 'vitest'
import { resolveTaskResult, type RuntimeEvent } from '@nioma/protocol'
import {
  RunFinishedSettlement,
  RunSettlementCoordinator,
  SETTLEMENT_STEP_IDS,
  terminalFingerprint,
  type RunFinishedSettlementDeps,
  type SettlementStep,
} from './run-settlement'

type RunFinishedEvent = Extract<RuntimeEvent, { type: 'run.finished' }>

function event(overrides: Partial<RunFinishedEvent> = {}): RunFinishedEvent {
  return {
    kind: 'event',
    type: 'run.finished',
    runId: 'run-1',
    sessionId: 'sess-1',
    status: 'done',
    text: '完成',
    startedAt: 1000,
    finishedAt: 2000,
    outcome: {
      toolFailureCount: 0,
      unresolvedFailures: 0,
      unresolvedTools: [],
      unresolvedDetails: [],
      verification: 'not-run',
    },
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
    changes: [],
    steps: [],
    ...overrides,
  }
}

type Fault = 'throw' | 'false'

interface HarnessOptions {
  faults?: Partial<Record<
    | 'sessionLog'
    | 'usage'
    | 'scheduler'
    | 'worker'
    | 'delegation'
    | 'turnQueue'
    | 'interactions'
    | 'sessionDirGrants'
    | 'memoryTurnScopes',
    Fault | (() => void)
  >>
  noSession?: boolean
}

function createHarness(options: HarnessOptions = {}) {
  const calls: string[] = []
  const completed: Record<string, number> = {}
  const started = new Set<string>()
  const attempts: Record<string, number> = {}
  const mark = (name: string): void => {
    calls.push(name)
    started.add(name)
    completed[name] = (completed[name] ?? 0) + 1
  }
  const before = (name: string): (() => void) => {
    attempts[name] = (attempts[name] ?? 0) + 1
    return () => {
      const fault = options.faults?.[name as keyof NonNullable<HarnessOptions['faults']>]
      if (typeof fault === 'function') fault()
      else if (fault === 'throw') throw new Error(`${name} failed`)
    }
  }
  const runSessions = new Map<string, string>([['run-1', 'sess-1']])
  const runUsageMeta = new Map<string, { source: 'user' }>([['run-1', { source: 'user' }]])
  const lastRemoteRuns = new Map<string, string>()
  const deps: RunFinishedSettlementDeps = {
    runSessions,
    runUsageMeta,
    interactions: {
      cancelRun: () => {
        before('interactions')()
        mark('interactions')
      },
    },
    sessionDirGrants: {
      cancelRun: () => {
        before('sessionDirGrants')()
        mark('sessionDirGrants')
      },
    },
    memoryTurnScopes: {
      expireRun: () => {
        before('memoryTurnScopes')()
        mark('memoryTurnScopes')
      },
    },
    delegation: {
      takeChildRunMeta: () => null,
      handleRunFinished: () => {
        before('delegation')()
        mark('delegation')
      },
      consumeBatch: () => null,
    },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: {
      settle: () => {
        before('scheduler')()
        mark('scheduler')
        return true
      },
    },
    worker: {
      settleRun: () => {
        before('worker')()
        mark('worker')
        return true
      },
    },
    recordUsage: () => {
      before('usage')()
      mark('usage')
      return true
    },
    projectStore: {
      getSession: (id) =>
        options.noSession || id !== 'sess-1'
          ? undefined
          : { id, projectId: 'p1', mode: 'agent', channelId: 'c1', modelId: 'm1' },
    },
    sessionLog: {
      appendTurnEnd: () => {
        before('sessionLog')()
        mark('sessionLog')
      },
    },
    turnQueue: {
      onRunFinished: () => {
        before('turnQueue')()
        mark('turnQueue')
      },
    },
    lastRemoteRuns,
    resolveTaskResult,
  }
  const settlement = new RunFinishedSettlement(deps)
  return {
    settlement,
    calls,
    completed,
    attempts,
    runSessions,
    runUsageMeta,
    lastRemoteRuns,
  }
}

describe('RunSettlementCoordinator 状态机', () => {
  it('区分终态已接收/处理中/完整结算/待恢复，并记录步骤', () => {
    const guard = new RunSettlementCoordinator({ now: () => 100 })
    expect(guard.accept('r1', 'fp1').action).toBe('process')
    expect(guard.get('r1')?.status).toBe('processing')
    expect(guard.accept('r1', 'fp1').action).toBe('duplicate-processing')
    const first = guard.runSteps('r1', [
      { id: 'a', critical: true, run: () => undefined },
      { id: 'b', critical: true, run: () => { throw new Error('boom') } },
    ])
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toEqual(['b'])
    expect(guard.get('r1')?.status).toBe('pending-recovery')
    const retry = guard.accept('r1', 'fp1')
    expect(retry.action).toBe('retry')
    expect(retry.pendingSteps).toEqual(['b'])
    const second = guard.runSteps('r1', [
      { id: 'a', critical: true, run: () => { throw new Error('不应重跑已完成步骤') } },
      { id: 'b', critical: true, run: () => undefined },
    ])
    expect(second.status).toBe('settled')
    expect(guard.accept('r1', 'fp1').action).toBe('duplicate-settled')
  })

  it('冲突终态被忽略并记录诊断，不二次改写', () => {
    const guard = new RunSettlementCoordinator()
    guard.accept('r1', 'fp-done')
    guard.runSteps('r1', [{ id: 's', critical: true, run: () => undefined }])
    const conflict = guard.accept('r1', 'fp-failed')
    expect(conflict.action).toBe('conflict')
    expect(guard.snapshot().conflicts).toBe(1)
    expect(guard.get('r1')?.status).toBe('settled')
  })

  it('有界淘汰优先淘汰已结算，不淘汰待恢复记录', () => {
    const guard = new RunSettlementCoordinator({ limit: 16 })
    guard.accept('pending', 'fp')
    guard.runSteps('pending', [{ id: 's', critical: true, run: () => { throw new Error('x') } }])
    for (let i = 0; i < 40; i += 1) {
      const runId = `r${i}`
      guard.accept(runId, 'fp')
      guard.runSteps(runId, [{ id: 's', critical: true, run: () => undefined }])
    }
    expect(guard.has('pending')).toBe(true)
    expect(guard.size).toBeLessThanOrEqual(16)
  })
})

describe('F1–F10 终态结算故障注入', () => {
  it('F1 sessionLog.appendTurnEnd 写入失败 → 待恢复，重投补偿只补失败步骤且不重复其他结算', () => {
    let failOnce = true
    const h = createHarness({
      faults: {
        sessionLog: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('disk full')
          }
        },
      },
    })
    const first = h.settlement.handle(event())
    expect(first.action).toBe('process')
    expect(first.notify).toBe(true)
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.sessionLog)
    // 历史未持久化前不得释放后续自动派发（turnQueue 被依赖阻塞，不能执行）。
    expect(h.completed.turnQueue ?? 0).toBe(0)
    expect(h.attempts.turnQueue ?? 0).toBe(0)
    expect(h.completed.scheduler).toBe(1)
    expect(h.completed.usage).toBe(1)
    expect(h.completed.worker).toBe(1)

    const second = h.settlement.handle(event())
    expect(second.action).toBe('retry')
    expect(second.notify).toBe(false)
    expect(second.status).toBe('settled')
    expect(h.completed.sessionLog).toBe(1)
    expect(h.completed.scheduler).toBe(1)
    expect(h.completed.usage).toBe(1)
    expect(h.completed.worker).toBe(1)
    expect(h.completed.turnQueue).toBe(1)
  })

  it('F2 usageService.record 写入失败 → 待恢复、不重复记账', () => {
    let failOnce = true
    const h = createHarness({
      faults: {
        usage: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('usage ledger write failed')
          }
        },
      },
    })
    const first = h.settlement.handle(event())
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.usageRecord)
    expect(h.completed.sessionLog).toBe(1)
    const retry = h.settlement.handle(event())
    expect(retry.status).toBe('settled')
    expect(h.attempts.usage).toBe(2)
    expect(h.completed.usage).toBe(1)
    expect(h.completed.sessionLog).toBe(1)
  })

  it('F3 scheduler.settle 异常 → 待恢复，补偿后调度记录只结算一次', () => {
    let failOnce = true
    const h = createHarness({
      faults: {
        scheduler: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('schedule store unavailable')
          }
        },
      },
    })
    const first = h.settlement.handle(event())
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.schedulerSettle)
    expect(h.completed.sessionLog).toBe(1)
    const retry = h.settlement.handle(event())
    expect(retry.status).toBe('settled')
    expect(h.completed.scheduler).toBe(1)
    expect(h.completed.sessionLog).toBe(1)
  })

  it('F4 workerService.settleRun 异常 → 待恢复，补偿后不重复完成 Worker 任务', () => {
    let failOnce = true
    const h = createHarness({
      faults: {
        worker: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('worker store write failed')
          }
        },
      },
    })
    const first = h.settlement.handle(event())
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.workerSettle)
    const retry = h.settlement.handle(event())
    expect(retry.status).toBe('settled')
    expect(h.attempts.worker).toBe(2)
    expect(h.completed.worker).toBe(1)
    expect(h.completed.sessionLog).toBe(1)
  })

  it('F5 delegation.handleRunFinished 异常 → 待恢复，补偿后子结果只交回一次', () => {
    let failOnce = true
    const h = createHarness({
      faults: {
        delegation: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('delegation settle failed')
          }
        },
      },
    })
    const first = h.settlement.handle(event({ sessionId: 'sess-1' }))
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.delegationChildResult)
    // 后续独立步骤仍被尝试（不因单步失败跳过其他结算）
    expect(h.completed.scheduler).toBe(1)
    expect(h.completed.sessionLog).toBe(1)
    const retry = h.settlement.handle(event())
    expect(retry.status).toBe('settled')
    expect(h.completed.delegation).toBe(1)
    expect(h.completed.sessionLog).toBe(1)
  })

  it('F6 turnQueue.onRunFinished 异常 → 待恢复，补偿时不重复启动下一项任务', () => {
    let failOnce = true
    const h = createHarness({
      faults: {
        turnQueue: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('queue pump failed')
          }
        },
      },
    })
    const first = h.settlement.handle(event())
    expect(first.status).toBe('pending-recovery')
    expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.turnQueue)
    const retry = h.settlement.handle(event())
    expect(retry.status).toBe('settled')
    expect(h.attempts.turnQueue).toBe(2)
    expect(h.completed.turnQueue).toBe(1)
    expect(h.completed.scheduler).toBe(1)
  })

  it('F7 非关键展示/通知失败不阻止核心状态结算', () => {
    const coordinator = new RunSettlementCoordinator()
    coordinator.accept('r1', 'fp')
    const steps: SettlementStep[] = [
      { id: 'notify-renderer', critical: false, run: () => { throw new Error('Object has been destroyed') } },
      { id: 'cleanup', critical: false, run: () => { throw new Error('window gone') } },
      { id: 'session-log', critical: true, run: () => undefined },
    ]
    const result = coordinator.runSteps('r1', steps)
    expect(result.status).toBe('settled')
    expect(result.failedOptional).toEqual(['notify-renderer', 'cleanup'])
    expect(coordinator.get('r1')?.failedOptionalSteps).toEqual(['notify-renderer', 'cleanup'])
  })

  it('F8 结算过程中重复收到同一终态：不重入、不重复结算', () => {
    const calls: string[] = []
    let inner: ReturnType<RunFinishedSettlement['handle']> | undefined
    let settlement!: RunFinishedSettlement
    const deps: RunFinishedSettlementDeps = {
      runSessions: new Map([['run-1', 'sess-1']]),
      runUsageMeta: new Map(),
      interactions: { cancelRun: () => undefined },
      sessionDirGrants: { cancelRun: () => undefined },
      memoryTurnScopes: { expireRun: () => undefined },
      delegation: {
        takeChildRunMeta: () => null,
        handleRunFinished: () => {
          calls.push('delegation')
        },
        consumeBatch: () => null,
      },
      buildBatchSummary: () => undefined,
      summarizeUsage: () => ({ available: false, incomplete: true }),
      scheduler: {
        settle: () => {
          calls.push('scheduler')
          // 模拟结算中重入收到相同终态
          inner = settlement.handle(event())
          return true
        },
      },
      worker: {
        settleRun: () => {
          calls.push('worker')
        },
      },
      recordUsage: () => {
        calls.push('usage')
        return true
      },
      projectStore: {
        getSession: (id) => ({ id, projectId: 'p1', mode: 'agent' }),
      },
      sessionLog: {
        appendTurnEnd: () => {
          calls.push('sessionLog')
        },
      },
      lastRemoteRuns: new Map(),
      resolveTaskResult,
    }
    settlement = new RunFinishedSettlement(deps)
    const outer = settlement.handle(event())
    expect(outer.notify).toBe(true)
    expect(outer.status).toBe('settled')
    expect(inner).toEqual({ action: 'duplicate-processing', notify: false })
    expect(calls.filter((name) => name === 'scheduler')).toHaveLength(1)
    expect(calls.filter((name) => name === 'sessionLog')).toHaveLength(1)
    expect(calls.filter((name) => name === 'usage')).toHaveLength(1)
    expect(settlement.coordinator.snapshot().settled).toBe(1)
  })

  it('F9 第一次结算失败后重新收到终态 → 补偿成功且不重复副作用', () => {
    let fail = true
    const h = createHarness({
      faults: {
        sessionLog: () => {
          if (fail) throw new Error('io error')
        },
      },
    })
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    fail = false
    const retry = h.settlement.handle(event())
    expect(retry.action).toBe('retry')
    expect(retry.notify).toBe(false)
    expect(retry.status).toBe('settled')
    // 再次重复投递不再执行任何步骤
    const before = h.calls.length
    const duplicate = h.settlement.handle(event())
    expect(duplicate.action).toBe('duplicate-settled')
    expect(duplicate.notify).toBe(false)
    expect(h.calls.length).toBe(before)
  })

  it('F10 相同 runId 收到互相冲突的终态 → 先到者生效，冲突被诊断且忽略', () => {
    const h = createHarness()
    const done = event({ status: 'done' })
    const failed = event({ status: 'failed', finishedAt: 3000 })
    expect(h.settlement.handle(done).status).toBe('settled')
    const before = h.calls.length
    const conflict = h.settlement.handle(failed)
    expect(conflict.action).toBe('conflict')
    expect(conflict.notify).toBe(false)
    expect(h.calls.length).toBe(before)
    expect(h.settlement.coordinator.snapshot().conflicts).toBe(1)
    // 待恢复期间的冲突终态同样不覆盖原终态
    let failOnce = true
    const h2 = createHarness({
      faults: {
        sessionLog: () => {
          if (failOnce) {
            failOnce = false
            throw new Error('write error')
          }
        },
      },
    })
    expect(h2.settlement.handle(event()).status).toBe('pending-recovery')
    expect(h2.settlement.handle(event({ status: 'done', finishedAt: 9999 })).action).toBe('conflict')
    expect(h2.settlement.handle(event()).status).toBe('settled')
  })

  it('终态指纹区分状态/结果差异，相同终态指纹一致', () => {
    expect(terminalFingerprint(event())).toBe(terminalFingerprint(event()))
    expect(terminalFingerprint(event())).not.toBe(terminalFingerprint(event({ status: 'failed' })))
  })
})
