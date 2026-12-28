import { describe, expect, it } from 'vitest'
import { resolveTaskResult } from '@nioma/protocol'
import { buildRuntimeCrashEvents, dispatchRuntimeCrashEvents } from './runtime-crash'
import {
  RunFinishedSettlement,
  type RunFinishedSettlementDeps,
} from './run-settlement'

const RUNS = [
  { runId: 'run-user', sessionId: 'session-user', kind: 'user' },
  { runId: 'run-schedule', sessionId: 'session-schedule', kind: 'schedule' },
  { runId: 'run-worker', sessionId: 'session-worker', kind: 'worker' },
  { runId: 'run-parent', sessionId: 'session-parent', kind: 'parent' },
  { runId: 'run-child', sessionId: 'session-child', kind: 'child' },
  { runId: 'run-expert', sessionId: 'session-expert', kind: 'expert' },
] as const

type StepName =
  | 'interactions'
  | 'sessionDirGrants'
  | 'memoryTurnScopes'
  | 'delegation'
  | 'scheduler'
  | 'worker'
  | 'usage'
  | 'turnQueue'
  | 'sessionLog'

interface CrashHarnessOptions {
  /** 第一次命中某 run 的某步骤时抛错（一次性故障注入）。 */
  failOnce?: Partial<Record<StepName, string>>
  /** 持续失败（用于验证其他运行不受影响 + 待补偿可诊断）。 */
  failAlways?: Partial<Record<StepName, string>>
  /** 构造上下文时抛错（模拟会话读取异常导致 handle 抛错）。 */
  failContextSessionId?: string
}

function createCrashHarness(options: CrashHarnessOptions = {}) {
  const runSessions = new Map<string, string>(RUNS.map((r) => [r.runId, r.sessionId]))
  const runUsageMeta = new Map<
    string,
    { channelId?: string; provider?: string; modelId?: string; source: 'user' | 'worker' | 'child' }
  >(
    RUNS.map((r) => [
      r.runId,
      {
        source: r.kind === 'worker' ? 'worker' : r.kind === 'child' || r.kind === 'expert' ? 'child' : 'user',
      } as const,
    ]),
  )
  const notified: string[] = []
  const pendingInteractions = new Set<string>(RUNS.map((r) => r.runId))
  const activeDirGrants = new Set<string>(RUNS.map((r) => r.runId))
  const activeMemoryScopes = new Set<string>(RUNS.map((r) => r.runId))
  const childStatus = new Map<string, 'running' | 'done' | 'failed' | 'stopped'>(
    RUNS.filter((r) => r.kind === 'child' || r.kind === 'expert').map((r) => [r.runId, 'running']),
  )
  const parentStatus = new Map<string, 'running' | 'done'>([['run-parent', 'running']])
  const schedulerRuns = new Map<string, 'running' | 'done' | 'failed'>(
    [['run-schedule', 'running']],
  )
  const workerSlots = new Set<string>(['run-worker'])
  const awaitingApproval = new Set<string>(['run-worker'])
  const workerStatus = new Map<string, 'running' | 'failed' | 'cancelled'>([['run-worker', 'running']])
  const usageEntries = new Map<string, number>()
  const turnQueueCalls: Array<{ runId: string; status: string }> = []
  const sessionLogEntries = new Map<string, number>()
  const lastRemoteRuns = new Map<string, string>()
  const failedOnce = new Set<string>()
  let failContext = false

  const maybeFail = (step: StepName, runId: string): void => {
    const key = `${step}:${runId}`
    if (options.failOnce?.[step] === runId && !failedOnce.has(key)) {
      failedOnce.add(key)
      throw new Error(`injected ${step} failure for ${runId}`)
    }
    if (options.failAlways?.[step] === runId) {
      throw new Error(`persistent ${step} failure for ${runId}`)
    }
  }
  const runIdOfSession = (sessionId: string): string =>
    RUNS.find((r) => r.sessionId === sessionId)?.runId ?? sessionId

  const deps: RunFinishedSettlementDeps = {
    runSessions,
    runUsageMeta,
    interactions: {
      cancelRun: (runId) => {
        maybeFail('interactions', runId)
        pendingInteractions.delete(runId)
      },
    },
    sessionDirGrants: {
      cancelRun: (runId) => {
        maybeFail('sessionDirGrants', runId)
        activeDirGrants.delete(runId)
      },
    },
    memoryTurnScopes: {
      expireRun: (runId) => {
        maybeFail('memoryTurnScopes', runId)
        activeMemoryScopes.delete(runId)
      },
    },
    delegation: {
      takeChildRunMeta: (runId) =>
        childStatus.has(runId)
          ? {
              parentRunId: 'run-parent',
              batchId: 'batch-1',
              role: 'implement',
              childSessionId: `session-${runId}`,
            }
          : null,
      handleRunFinished: (event) => {
        maybeFail('delegation', event.runId)
        if (childStatus.has(event.runId)) childStatus.set(event.runId, 'failed')
        if (parentStatus.has(event.runId)) parentStatus.set(event.runId, 'done')
      },
      consumeBatch: () => null,
    },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: {
      settle: (runId) => {
        maybeFail('scheduler', runId)
        if (schedulerRuns.has(runId)) schedulerRuns.set(runId, 'failed')
        return true
      },
    },
    worker: {
      settleRun: (event) => {
        maybeFail('worker', event.runId)
        if (workerStatus.has(event.runId)) {
          workerStatus.set(event.runId, 'failed')
          workerSlots.delete(event.runId)
          awaitingApproval.delete(event.runId)
        }
        return true
      },
    },
    recordUsage: ({ event }) => {
      maybeFail('usage', event.runId)
      usageEntries.set(event.runId, (usageEntries.get(event.runId) ?? 0) + 1)
      return true
    },
    projectStore: {
      getSession: (sessionId) => {
        if (options.failContextSessionId === sessionId && !failContext) {
          failContext = true
          throw new Error('读取会话失败')
        }
        const run = RUNS.find((r) => r.sessionId === sessionId)
        if (!run) return undefined
        return {
          id: sessionId,
          projectId: 'p1',
          mode: 'agent',
          ...(run.kind === 'worker' ? { workerTaskId: 'wt-1' } : {}),
          ...(run.kind === 'child' || run.kind === 'expert' ? { origin: 'child' as const } : {}),
        }
      },
    },
    sessionLog: {
      appendTurnEnd: (sessionId) => {
        const runId = runIdOfSession(sessionId)
        maybeFail('sessionLog', runId)
        sessionLogEntries.set(runId, (sessionLogEntries.get(runId) ?? 0) + 1)
      },
    },
    turnQueue: {
      onRunFinished: (sessionId, status) => {
        const runId = runIdOfSession(sessionId)
        maybeFail('turnQueue', runId)
        turnQueueCalls.push({ runId, status })
      },
    },
    lastRemoteRuns,
    resolveTaskResult,
  }
  const settlement = new RunFinishedSettlement(deps, { limit: 64 })
  return {
    settlement,
    notified,
    pendingInteractions,
    activeDirGrants,
    activeMemoryScopes,
    childStatus,
    parentStatus,
    schedulerRuns,
    workerSlots,
    awaitingApproval,
    workerStatus,
    usageEntries,
    turnQueueCalls,
    sessionLogEntries,
    lastRemoteRuns,
    runSessions,
  }
}

function crashEvents(now = () => 5000) {
  return buildRuntimeCrashEvents(
    RUNS.map((r) => ({ runId: r.runId, sessionId: r.sessionId })),
    { now },
  ).map((event) => ({
    ...event,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
  }))
}

function dispatchAll(
  h: ReturnType<typeof createCrashHarness>,
  events: ReturnType<typeof crashEvents>,
) {
  return dispatchRuntimeCrashEvents(events, (event) => {
    const result = h.settlement.handle(event)
    if (result.notify) h.notified.push(event.runId)
  })
}

describe('多运行崩溃结算隔离（普通/定时/Worker/父子/专家并发）', () => {
  it('某个运行的结算步骤失败不影响其余运行收尾，且可补偿完成', () => {
    const h = createCrashHarness({ failOnce: { sessionLog: 'run-worker' } })
    const events = crashEvents()
    const dispatch = dispatchAll(h, events)
    expect(dispatch.processed).toBe(6)
    expect(dispatch.failed).toEqual([])
    expect(h.notified).toHaveLength(6)

    const workerRecord = h.settlement.coordinator.get('run-worker')
    expect(workerRecord?.status).toBe('pending-recovery')
    expect(workerRecord?.failedSteps).toEqual(['session-log'])
    // 同一次运行的其他步骤仍然执行：Worker 槽释放、审批清理、用量已记一次。
    expect(h.workerSlots.size).toBe(0)
    expect(h.awaitingApproval.size).toBe(0)
    expect(h.usageEntries.get('run-worker')).toBe(1)
    // 其余 5 个运行完整结算，各自业务状态收尾。
    for (const runId of ['run-user', 'run-schedule', 'run-parent', 'run-child', 'run-expert']) {
      expect(h.settlement.coordinator.get(runId)?.status).toBe('settled')
      expect(h.sessionLogEntries.get(runId)).toBe(1)
      expect(h.usageEntries.get(runId)).toBe(1)
    }
    expect(h.schedulerRuns.get('run-schedule')).toBe('failed')
    expect(h.parentStatus.get('run-parent')).toBe('done')
    expect(h.childStatus.get('run-child')).toBe('failed')
    expect(h.childStatus.get('run-expert')).toBe('failed')
    // 全部临时授权、审批交互、记忆作用域清理，无残留活跃运行。
    expect(h.pendingInteractions.size).toBe(0)
    expect(h.activeDirGrants.size).toBe(0)
    expect(h.activeMemoryScopes.size).toBe(0)
    expect(h.runSessions.size).toBe(0)
    // 队列不自动重放有副作用任务：run.finished 失败状态进 onRunFinished 后由队列暂停。
    expect(h.turnQueueCalls.every((call) => call.status === 'failed')).toBe(true)

    // 重复投递同一崩溃终态：对 pending-recovery 的 run-worker 触发补偿（只补失败
    // 步骤），其余已 settled 的运行不重复执行、不重复通知。
    const duplicate = dispatchAll(h, events)
    expect(duplicate.processed).toBe(6)
    expect(h.notified).toHaveLength(6)
    expect(h.turnQueueCalls).toHaveLength(6)
    expect(h.usageEntries.get('run-worker')).toBe(1)
    expect(h.sessionLogEntries.get('run-worker')).toBe(1)
    expect(h.sessionLogEntries.size).toBe(6)
    expect([...h.sessionLogEntries.values()].reduce((a, b) => a + b, 0)).toBe(6)
    expect(h.settlement.coordinator.get('run-worker')?.status).toBe('settled')
    expect(h.settlement.coordinator.snapshot()).toMatchObject({
      total: 6,
      settled: 6,
      pendingRecovery: 0,
      conflicts: 0,
    })

    // 完全结算后的再次重复投递不再执行任何步骤、不再通知。
    const settledDuplicate = dispatchAll(h, events)
    expect(settledDuplicate.processed).toBe(6)
    expect(h.notified).toHaveLength(6)
    expect(h.turnQueueCalls).toHaveLength(6)
    expect(h.usageEntries.get('run-worker')).toBe(1)
    expect(h.sessionLogEntries.get('run-worker')).toBe(1)
    expect(h.settlement.retryPending()).toEqual([])
  })

  it('某个运行持续结算失败：其他运行照常收尾，失败运行保留可诊断的待补偿状态', () => {
    const h = createCrashHarness({ failAlways: { delegation: 'run-expert' } })
    const events = crashEvents()
    const dispatch = dispatchAll(h, events)
    expect(dispatch.processed).toBe(6)
    expect(h.settlement.coordinator.get('run-expert')?.status).toBe('pending-recovery')
    expect(h.settlement.coordinator.get('run-expert')?.failedSteps).toEqual([
      'delegation-child-result',
    ])
    // 专家运行的后续步骤仍执行（清理、用量、会话日志都完成），只是待补偿。
    expect(h.sessionLogEntries.get('run-expert')).toBe(1)
    expect(h.pendingInteractions.size).toBe(0)
    expect(h.activeDirGrants.size).toBe(0)
    // 其余运行全部 settled。
    for (const runId of ['run-user', 'run-schedule', 'run-worker', 'run-parent', 'run-child']) {
      expect(h.settlement.coordinator.get(runId)?.status).toBe('settled')
    }
    const pending = h.settlement.coordinator.pendingRecovery()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      runId: 'run-expert',
      failedSteps: ['delegation-child-result'],
    })
    expect(pending[0]?.lastError).toContain('persistent delegation failure')
    // Worker 槽释放、调度器无残留 running。
    expect(h.workerSlots.size).toBe(0)
    expect([...h.schedulerRuns.values()].filter((status) => status === 'running')).toHaveLength(0)
  })

  it('上下文构建异常被隔离并进入待补偿，重试后可恢复', () => {
    const h = createCrashHarness({ failContextSessionId: 'session-expert' })
    const events = crashEvents()
    const dispatch = dispatchAll(h, events)
    expect(dispatch.processed).toBe(6)
    expect(h.settlement.coordinator.get('run-expert')?.status).toBe('pending-recovery')
    expect(h.settlement.coordinator.get('run-expert')?.failedSteps).toEqual(['settlement-context'])
    expect(h.settlement.coordinator.pendingRecovery().map((r) => r.runId)).toEqual(['run-expert'])
    for (const runId of ['run-user', 'run-schedule', 'run-worker', 'run-parent', 'run-child']) {
      expect(h.settlement.coordinator.get(runId)?.status).toBe('settled')
    }
    expect(h.sessionLogEntries.get('run-expert')).toBeUndefined()

    const retried = h.settlement.retryPending()
    expect(retried).toEqual([{ runId: 'run-expert', status: 'settled' }])
    expect(h.sessionLogEntries.get('run-expert')).toBe(1)
    expect(h.settlement.coordinator.pendingRecovery()).toEqual([])
  })

  it('事件处理器意外抛错时由 dispatchRuntimeCrashEvents 隔离，其余 run 仍被处理', () => {
    const processed: string[] = []
    const failed: string[] = []
    const events = crashEvents()
    const result = dispatchRuntimeCrashEvents(
      events,
      (event) => {
        if (event.runId === 'run-schedule') throw new Error('unexpected handler crash')
        processed.push(event.runId)
      },
      (event) => failed.push(event.runId),
    )
    expect(result.processed).toBe(5)
    expect(failed).toEqual(['run-schedule'])
    expect(processed).toHaveLength(5)
    expect(processed).not.toContain('run-schedule')
  })
})
