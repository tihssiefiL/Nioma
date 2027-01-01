/**
 * 第十七轮 P0/P1：终态结算顺序依赖、真实 TurnQueue 派发、自动补偿定时器有界性、
 * 补偿成功后进度状态一致性、待恢复记录有界内存与淘汰墓碑。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveTaskResult, type RuntimeEvent } from '@nioma/protocol'
import {
  RunFinishedSettlement,
  RunSettlementCoordinator,
  SETTLEMENT_STEP_IDS,
  type RunFinishedSettlementDeps,
} from './run-settlement'
import { RunProgressTracker } from './run-progress'
import { TurnQueueService } from './turn-queue'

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

interface HarnessOptions {
  /** 返回 true 表示本次 session log 写入失败。 */
  sessionLogFails?: (turnId: string) => boolean
  autoRecoveryDelayMs?: number
  maxAutoRecoveryRounds?: number
  limit?: number
  pendingLimit?: number
  maxPendingEventChars?: number
  onSettled?: (runId: string) => void
  sessionIds?: string[]
}

function createDeps(options: HarnessOptions = {}) {
  const completed: Record<string, number> = {}
  const startedCalls: string[] = []
  const settlements: string[] = []
  const tick = (name: string): void => {
    startedCalls.push(name)
    completed[name] = (completed[name] ?? 0) + 1
  }
  const sessionIds = options.sessionIds ?? ['sess-1']
  const runSessions = new Map<string, string>()
  const runUsageMeta = new Map<string, { source: 'user' }>()
  for (let i = 0; i < sessionIds.length; i += 1) {
    const sessionId = sessionIds[i]!
    const runId = sessionIds.length === 1 ? 'run-1' : `run-${i + 1}`
    runSessions.set(runId, sessionId)
    runUsageMeta.set(runId, { source: 'user' })
  }
  const deps: RunFinishedSettlementDeps = {
    runSessions,
    runUsageMeta,
    interactions: { cancelRun: () => tick('interactions') },
    sessionDirGrants: { cancelRun: () => tick('sessionDirGrants') },
    memoryTurnScopes: { expireRun: () => tick('memoryTurnScopes') },
    delegation: {
      takeChildRunMeta: () => null,
      handleRunFinished: () => tick('delegation'),
      consumeBatch: () => null,
    },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: {
      settle: () => {
        tick('scheduler')
        return true
      },
    },
    worker: {
      settleRun: () => {
        tick('worker')
        return true
      },
    },
    recordUsage: () => {
      tick('usage')
      return true
    },
    projectStore: {
      getSession: (id) => ({ id, projectId: 'p1', mode: 'agent', channelId: 'c1', modelId: 'm1' }),
    },
    sessionLog: {
      appendTurnEnd: (_sessionId, turn) => {
        if (options.sessionLogFails?.(turn.id)) throw new Error('session log write failed')
        tick('sessionLog')
      },
    },
    lastRemoteRuns: new Map(),
    resolveTaskResult,
    ...(options.onSettled ? { onSettled: options.onSettled } : {}),
    onDiagnostic: (entry) => {
      if (entry.type === 'recovered' || entry.type === 'evicted') settlements.push(entry.type)
    },
  }
  return { deps, completed, calls: startedCalls, settlements }
}

function makeTurnQueue(sessionIds: string[] = ['sess-1']) {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r17-queue-'))
  const tempDirs = [dir]
  const sent: Array<{ sessionId: string; text: string }> = []
  const active = new Set<string>()
  const runSessions = new Map<string, string>()
  const queue = new TurnQueueService({
    file: join(dir, 'turn-queues.json'),
    isRunning: (sessionId) => active.has(sessionId),
    sessionExists: (sessionId) => sessionIds.includes(sessionId),
    send: async (sessionId, text) => {
      sent.push({ sessionId, text })
      active.add(sessionId)
      return { accepted: true }
    },
  })
  return { queue, sent, active, runSessions, tempDirs }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('P0 结算依赖：历史持久化成功后才能释放后续自动派发（真实 TurnQueue）', () => {
  it('正常回复结束后自动发送下一条，即使任务未执行验收', async () => {
    const q = makeTurnQueue()
    try {
      const { deps } = createDeps()
      const settlement = new RunFinishedSettlement({ ...deps, turnQueue: q.queue })
      q.active.add('sess-1')
      q.queue.append('sess-1', '下一条')
      expect(q.sent).toHaveLength(0)
      q.active.delete('sess-1')
      const finished = event()
      finished.outcome = { ...finished.outcome!, verificationConfigured: true }
      expect(settlement.handle(finished).status).toBe('settled')
      await Promise.resolve()
      expect(q.sent).toEqual([{ sessionId: 'sess-1', text: '下一条' }])
    } finally {
      for (const dir of q.tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('首次 sessionLog 失败不派发排队项；补偿成功后下一轮只启动一次；重复终态不重复启动', async () => {
    vi.useFakeTimers()
    let firstFail = true
    const q = makeTurnQueue()
    try {
      const state = createDeps({
        autoRecoveryDelayMs: 1000,
        maxAutoRecoveryRounds: 2,
        sessionLogFails: (turnId) => {
          if (turnId === 'run-1' && firstFail) {
            firstFail = false
            return true
          }
          return false
        },
      })
      // 运行时活动 run 登记：第一轮运行中追加第二轮，pump 不会立即发送。
      state.deps.runSessions.set('run-1', 'sess-1')
      q.active.add('sess-1')
      q.queue.append('sess-1', 'second turn')
      expect(q.queue.snapshot('sess-1').items).toHaveLength(1)
      expect(q.sent).toHaveLength(0)
      const settlement = new RunFinishedSettlement(
        {
          ...state.deps,
          turnQueue: {
            onRunFinished: (sessionId, status, opts) => q.queue.onRunFinished(sessionId, status, opts),
            captureReleaseToken: (sessionId) => q.queue.captureReleaseToken(sessionId),
          },
        },
        { autoRecoveryDelayMs: 1000, maxAutoRecoveryRounds: 2 },
      )
      q.active.delete('sess-1') // run.finished 已到达运行时，当前轮不再运行
      const first = settlement.handle(event())
      expect(first.status).toBe('pending-recovery')
      expect(first.failedCritical).toContain(SETTLEMENT_STEP_IDS.sessionLog)
      expect(first.blockedCritical).toContain(SETTLEMENT_STEP_IDS.turnQueue)
      expect(state.completed.turnQueue ?? 0).toBe(0)
      expect(q.sent).toHaveLength(0)
      expect(q.queue.snapshot('sess-1').items).toHaveLength(1)

      // 自动补偿成功：历史写入成功后只释放一次下一轮。
      await vi.advanceTimersByTimeAsync(1000)
      expect(settlement.coordinator.get('run-1')?.status).toBe('settled')
      expect(state.completed.sessionLog).toBe(1)
      const turnQueueStep = settlement.coordinator
        .get('run-1')
        ?.steps.find((step) => step.id === SETTLEMENT_STEP_IDS.turnQueue)
      expect(turnQueueStep?.status).toBe('done')
      expect(turnQueueStep?.attempts).toBe(1)
      expect(q.sent).toHaveLength(1)
      expect(q.sent[0]).toEqual({ sessionId: 'sess-1', text: 'second turn' })

      // 重复收到第一轮终态：不重复启动下一轮。
      const duplicate = settlement.handle(event())
      expect(duplicate.action).toBe('duplicate-settled')
      expect(duplicate.notify).toBe(false)
      expect(q.sent).toHaveLength(1)
      expect(
        settlement.coordinator
          .get('run-1')
          ?.steps.find((step) => step.id === SETTLEMENT_STEP_IDS.turnQueue)?.attempts,
      ).toBe(1)
      settlement.dispose()
    } finally {
      for (const dir of q.tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('补偿持续失败：队列不派发且保持安全等待，待恢复仍可诊断；手动补偿后恢复', async () => {
    vi.useFakeTimers()
    const q = makeTurnQueue()
    try {
      let alwaysFail = true
      const state = createDeps({
        autoRecoveryDelayMs: 1000,
        maxAutoRecoveryRounds: 2,
        sessionLogFails: () => alwaysFail,
      })
      q.active.add('sess-1')
      q.queue.append('sess-1', 'second turn')
      const settlement = new RunFinishedSettlement(
        {
          ...state.deps,
          turnQueue: {
            onRunFinished: (sessionId, status, opts) => q.queue.onRunFinished(sessionId, status, opts),
            captureReleaseToken: (sessionId) => q.queue.captureReleaseToken(sessionId),
          },
        },
        { autoRecoveryDelayMs: 1000, maxAutoRecoveryRounds: 2 },
      )
      q.active.delete('sess-1')
      expect(settlement.handle(event()).status).toBe('pending-recovery')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(q.sent).toHaveLength(0)
      const snapshot = q.queue.snapshot('sess-1')
      expect(snapshot.items).toHaveLength(1)
      expect(snapshot.sending).toBe(false)
      expect(settlement.coordinator.pendingRecovery()).toHaveLength(1)
      expect(settlement.coordinator.pendingRecovery()[0]?.failedSteps).toContain(
        SETTLEMENT_STEP_IDS.sessionLog,
      )
      // 手动补偿仍可用。
      alwaysFail = false
      const manual = settlement.retryPending()
      expect(manual).toEqual([{ runId: 'run-1', status: 'settled' }])
      expect(q.sent).toHaveLength(1)
      settlement.dispose()
    } finally {
      for (const dir of q.tempDirs) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('补偿期间用户暂停/取消/移除队列：补偿随后成功也不得自动派发已取消任务', async () => {
    vi.useFakeTimers()
    for (const action of ['pause', 'clear', 'remove'] as const) {
      const q = makeTurnQueue()
      try {
        let failOnce = true
        const state = createDeps({
          sessionLogFails: () => {
            if (failOnce) {
              failOnce = false
              return true
            }
            return false
          },
        })
        q.active.add('sess-1')
        q.queue.append('sess-1', 'second turn')
        const settlement = new RunFinishedSettlement(
          {
            ...state.deps,
            turnQueue: {
              onRunFinished: (sessionId, status, opts) => q.queue.onRunFinished(sessionId, status, opts),
              captureReleaseToken: (sessionId) => q.queue.captureReleaseToken(sessionId),
            },
          },
          { autoRecoveryDelayMs: 1000, maxAutoRecoveryRounds: 2 },
        )
        q.active.delete('sess-1')
        expect(settlement.handle(event()).status).toBe('pending-recovery')
        const itemId = q.queue.snapshot('sess-1').items[0]!.id
        if (action === 'pause') q.queue.setPaused('sess-1', true)
        else if (action === 'clear') q.queue.clear('sess-1')
        else q.queue.remove('sess-1', itemId)
        const manual = settlement.retryPending()
        expect(manual).toEqual([{ runId: 'run-1', status: 'settled' }])
        expect(q.sent).toHaveLength(0)
        const snapshot = q.queue.snapshot('sess-1')
        if (action === 'pause') {
          expect(snapshot.paused).toBe(true)
          expect(snapshot.items).toHaveLength(1)
        } else {
          expect(snapshot.items).toHaveLength(0)
        }
        settlement.dispose()
      } finally {
        for (const dir of q.tempDirs) rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})

describe('P1 自动补偿定时器与待恢复记录有界性', () => {
  it('重试次数耗尽后不再产生无效定时器；待恢复可诊断；手动补偿可用；新任务可触发自动补偿', async () => {
    vi.useFakeTimers()
    const state = createDeps()
    // run-2 首次失败、补偿成功：用计数控制。
    let run2Attempts = 0
    const deps: RunFinishedSettlementDeps = {
      ...state.deps,
      runSessions: new Map([
        ['run-1', 'sess-a'],
        ['run-2', 'sess-b'],
      ]),
      runUsageMeta: new Map(),
      sessionLog: {
        appendTurnEnd: (_sessionId, turn) => {
          if (turn.id === 'run-1') throw new Error('always failing')
          if (turn.id === 'run-2') {
            run2Attempts += 1
            if (run2Attempts === 1) throw new Error('first failure')
          }
          state.completed.sessionLog = (state.completed.sessionLog ?? 0) + 1
        },
      },
    }
    const settlement = new RunFinishedSettlement(deps, {
      autoRecoveryDelayMs: 1000,
      maxAutoRecoveryRounds: 2,
    })
    const first = settlement.handle(event({ runId: 'run-1', sessionId: 'sess-a' }))
    expect(first.status).toBe('pending-recovery')
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    // 自动补偿第 1 轮失败
    expect(settlement.coordinator.pendingRecovery()).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    // 自动补偿第 2 轮失败，重试预算耗尽 → 不再安排定时器
    expect(vi.getTimerCount()).toBe(0)
    const attemptsAfterExhaust = settlement.coordinator
      .pendingRecovery()[0]!
      .steps.find((step) => step.id === SETTLEMENT_STEP_IDS.sessionLog)?.attempts
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.getTimerCount()).toBe(0)
    const attemptsAfterIdle = settlement.coordinator
      .pendingRecovery()[0]!
      .steps.find((step) => step.id === SETTLEMENT_STEP_IDS.sessionLog)?.attempts
    expect(attemptsAfterIdle).toBe(attemptsAfterExhaust)
    // 待恢复记录仍然可诊断
    expect(settlement.coordinator.pendingRecovery()[0]?.failedSteps).toContain(
      SETTLEMENT_STEP_IDS.sessionLog,
    )

    // 新的待恢复任务可以正常触发自动补偿
    const second = settlement.handle(event({ runId: 'run-2', sessionId: 'sess-b' }))
    expect(second.status).toBe('pending-recovery')
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(settlement.coordinator.get('run-2')?.status).toBe('settled')
    expect(settlement.coordinator.get('run-1')?.status).toBe('pending-recovery')
    expect(vi.getTimerCount()).toBe(0)

    // 手动补偿仍然可用
    let fixed = false
    const manualDeps: RunFinishedSettlementDeps = {
      ...deps,
      sessionLog: {
        appendTurnEnd: (_sessionId, turn) => {
          if (turn.id === 'run-1' && !fixed) throw new Error('still failing')
          state.completed.sessionLog = (state.completed.sessionLog ?? 0) + 1
        },
      },
    }
    // 同一个 settlement 的手动补偿沿用原 deps（持续失败时仍返回 pending-recovery）
    const manual = settlement.retryPending()
    expect(manual[0]).toEqual({ runId: 'run-1', status: 'pending-recovery' })
    void manualDeps
    settlement.dispose()
  })

  it('多个任务拥有不同重试次数；dispose 后不再产生定时器', async () => {
    vi.useFakeTimers()
    let failA = true
    let failB = true
    const state = createDeps({
      sessionLogFails: (turnId) => (turnId === 'run-1' ? failA : failB),
    })
    const deps: RunFinishedSettlementDeps = {
      ...state.deps,
      runSessions: new Map([
        ['run-1', 'sess-a'],
        ['run-2', 'sess-b'],
      ]),
      runUsageMeta: new Map(),
    }
    const settlement = new RunFinishedSettlement(deps, {
      autoRecoveryDelayMs: 1000,
      maxAutoRecoveryRounds: 2,
    })
    settlement.handle(event({ runId: 'run-1', sessionId: 'sess-a', finishedAt: 2000 }))
    await vi.advanceTimersByTimeAsync(1000) // run-1 第 1 轮
    settlement.handle(event({ runId: 'run-2', sessionId: 'sess-b', finishedAt: 3000 }))
    expect(settlement.pendingStats().rounds['run-1']).toBe(1)
    expect(settlement.pendingStats().rounds['run-2'] ?? 0).toBe(0)
    failA = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(settlement.coordinator.get('run-1')?.status).toBe('settled')
    expect(settlement.coordinator.get('run-2')?.status).toBe('pending-recovery')
    // run-2 仍有预算继续自动补偿，直到耗尽
    await vi.advanceTimersByTimeAsync(1000)
    expect(vi.getTimerCount()).toBe(0)
    failB = false
    const before = state.completed.sessionLog ?? 0
    settlement.dispose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(state.completed.sessionLog ?? 0).toBe(before)
  })

  it('等待补偿期间调用 dispose 后不再触发定时器', async () => {
    vi.useFakeTimers()
    const state = createDeps({ sessionLogFails: () => true })
    const settlement = new RunFinishedSettlement(state.deps, {
      autoRecoveryDelayMs: 1000,
      maxAutoRecoveryRounds: 2,
    })
    expect(settlement.handle(event()).status).toBe('pending-recovery')
    expect(vi.getTimerCount()).toBe(1)
    settlement.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(settlement.coordinator.pendingRecovery()).toHaveLength(1)
  })

  it('待恢复记录数量有界、事件正文有界；已淘汰运行不会被当作全新任务重复结算', async () => {
    const state = createDeps({
      sessionLogFails: () => true,
      sessionIds: ['s1', 's2', 's3', 's4', 's5'],
    })
    const settlement = new RunFinishedSettlement(state.deps, {
      limit: 16,
      pendingLimit: 2,
      maxPendingEventChars: 4000,
      maxAutoRecoveryRounds: 0,
    })
    const bigSteps = Array.from({ length: 40 }, (_, i) => ({
      id: `t${i}`,
      name: 'bash',
      input: { command: 'x'.repeat(1000) },
      status: 'ok' as const,
      output: 'y'.repeat(10_000),
    }))
    for (let i = 0; i < 5; i += 1) {
      const sessionId = `s${i + 1}`
      const result = settlement.handle(
        event({
          runId: `run-${i + 1}`,
          sessionId,
          text: 'z'.repeat(30_000),
          steps: bigSteps,
          changes: [
            {
              path: 'a.ts',
              added: 1,
              removed: 0,
              diff: 'd'.repeat(50_000),
              isNew: false,
              backupPath: null,
              beforeHash: 'a',
              afterHash: 'b',
              afterBackupPath: null,
            },
          ],
        }),
      )
      expect(result.status).toBe('pending-recovery')
    }
    expect(settlement.coordinator.pendingRecovery().length).toBeLessThanOrEqual(2)
    const stats = settlement.pendingStats()
    expect(stats.count).toBeLessThanOrEqual(2)
    expect(stats.totalChars).toBeLessThanOrEqual(4000 * 2 + 1024)
    // 最早被淘汰的运行（run-1）再次收到相同终态：不会重新执行任何步骤。
    const beforeCalls = state.calls.length
    const duplicate = settlement.handle(
      event({
        runId: 'run-1',
        sessionId: 's1',
        text: 'z'.repeat(30_000),
        steps: bigSteps,
        changes: [],
      }),
    )
    expect(duplicate.action).toBe('duplicate-settled')
    expect(duplicate.notify).toBe(false)
    expect(state.calls.length).toBe(beforeCalls)
    // 淘汰后清理关联上下文：retryPending 只处理仍保留的待恢复记录且每步只尝试一次。
    const retry = settlement.retryPending()
    expect(retry.map((item) => item.runId)).toEqual(['run-4', 'run-5'].slice(-retry.length))
    expect(retry.every((item) => item.status === 'pending-recovery')).toBe(true)
  })

  it('coordinator 淘汰已结算记录后，重复终态不会重新结算', () => {
    const coordinator = new RunSettlementCoordinator({ limit: 16 })
    let runs = 0
    coordinator.accept('r0', 'fp')
    coordinator.runSteps('r0', [{ id: 'a', critical: true, run: () => undefined }])
    for (let i = 1; i < 30; i += 1) {
      coordinator.accept(`r${i}`, 'fp')
      coordinator.runSteps(`r${i}`, [{ id: 'a', critical: true, run: () => undefined }])
    }
    expect(coordinator.has('r0')).toBe(false)
    const duplicate = coordinator.accept('r0', 'fp')
    expect(duplicate.action).toBe('duplicate-settled')
    coordinator.runSteps('r0', [
      {
        id: 'a',
        critical: true,
        run: () => {
          runs += 1
        },
      },
    ])
    expect(runs).toBe(0)
  })
})

describe('P1 补偿成功后的进度状态一致性', () => {
  function startProgress(): RunProgressTracker {
    const tracker = new RunProgressTracker()
    tracker.observe(
      { kind: 'event', type: 'run.started', runId: 'run-1', sessionId: 'sess-1', startedAt: 1000 },
      1000,
    )
    return tracker
  }

  it('自动补偿成功后进度同步为已结算，超过 settlingMs 不被误判卡死；重复终态不污染', async () => {
    vi.useFakeTimers()
    const tracker = startProgress()
    tracker.markSettling('run-1', 2000)
    let failOnce = true
    const state = createDeps({
      sessionLogFails: () => {
        if (failOnce) {
          failOnce = false
          return true
        }
        return false
      },
      onSettled: (runId) => tracker.markSettled(runId, 3000),
    })
    const settlement = new RunFinishedSettlement(state.deps, {
      autoRecoveryDelayMs: 1000,
      maxAutoRecoveryRounds: 2,
    })
    expect(settlement.handle(event()).status).toBe('pending-recovery')
    expect(tracker.get('run-1')?.settledAt).toBeUndefined()
    expect(tracker.diagnose('run-1', 60_000)?.stalledReason).toBe('settlement-pending')

    await vi.advanceTimersByTimeAsync(1000)
    expect(settlement.coordinator.get('run-1')?.status).toBe('settled')
    expect(tracker.get('run-1')?.settledAt).toBe(3000)
    expect(tracker.diagnose('run-1', 3000 + 120_000)?.stalled).toBe(false)

    // 重复终态不得重新污染已完成的进度状态
    tracker.observe(event(), 5000)
    tracker.markSettling('run-1', 6000)
    expect(tracker.get('run-1')?.settledAt).toBe(3000)
    expect(tracker.diagnose('run-1', 120_000)?.stalled).toBe(false)
    settlement.dispose()
  })

  it('手动补偿与重复终态补偿同样同步进度，且通知只触发一次', () => {
    const tracker = startProgress()
    tracker.markSettling('run-1', 2000)
    let failOnce = true
    const settledEvents: string[] = []
    const state = createDeps({
      sessionLogFails: () => {
        if (failOnce) {
          failOnce = false
          return true
        }
        return false
      },
      onSettled: (runId) => {
        settledEvents.push(runId)
        tracker.markSettled(runId, 4000)
      },
    })
    const settlement = new RunFinishedSettlement(state.deps)
    expect(settlement.handle(event()).status).toBe('pending-recovery')
    expect(tracker.get('run-1')?.settledAt).toBeUndefined()
    // 重复终态补偿路径
    const retry = settlement.handle(event())
    expect(retry.action).toBe('retry')
    expect(retry.status).toBe('settled')
    expect(settledEvents).toEqual(['run-1'])
    expect(tracker.get('run-1')?.settledAt).toBe(4000)
    // 再次重复不再触发通知
    expect(settlement.handle(event()).action).toBe('duplicate-settled')
    expect(settledEvents).toEqual(['run-1'])

    // 手动 retryPending 路径
    let failAgain = true
    const tracker2 = new RunProgressTracker()
    tracker2.observe(
      { kind: 'event', type: 'run.started', runId: 'run-1', sessionId: 'sess-1', startedAt: 1000 },
      1000,
    )
    tracker2.markSettling('run-1', 2000)
    const manualSettled: string[] = []
    const state2 = createDeps({
      sessionLogFails: () => {
        if (failAgain) {
          failAgain = false
          return true
        }
        return false
      },
      onSettled: (runId) => {
        manualSettled.push(runId)
        tracker2.markSettled(runId, 5000)
      },
    })
    const settlement2 = new RunFinishedSettlement(state2.deps)
    expect(settlement2.handle(event()).status).toBe('pending-recovery')
    expect(settlement2.retryPending()).toEqual([{ runId: 'run-1', status: 'settled' }])
    expect(manualSettled).toEqual(['run-1'])
    expect(tracker2.get('run-1')?.settledAt).toBe(5000)
    expect(tracker2.diagnose('run-1', 5000 + 120_000)?.stalled).toBe(false)
  })
})
