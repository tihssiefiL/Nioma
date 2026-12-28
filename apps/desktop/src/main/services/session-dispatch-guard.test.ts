/**
 * 第十八轮 P0：会话调度资格统一判断与结算补偿期间的队列一致性（Q1–Q12）。
 *
 * 使用真实 RunFinishedSettlement + 真实 TurnQueueService，不 mock 内部方法；
 * 仅注入 send spy、sessionLog 故障与时钟。Q1/Q2 复现外部审查给出的反例：
 * 历史上一轮成功、当前轮历史落盘失败进入 pending-recovery 时追加消息，
 * 修复前 append() 直接 pump() 会绕过结算约束提前派发。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveTaskResult, type RuntimeEvent } from '@nioma/protocol'
import { RunFinishedSettlement, SETTLEMENT_STEP_IDS, type RunFinishedSettlementDeps } from './run-settlement'
import { TurnQueueService } from './turn-queue'
import { resolveSessionDispatch, sessionSendBlockReason } from './session-dispatch-guard'

type RunFinishedEvent = Extract<RuntimeEvent, { type: 'run.finished' }>
const tempDirs: string[] = []
const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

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
  sessionLogFails?: (turnId: string, attempt: number) => boolean
  autoRecoveryDelayMs?: number
  maxAutoRecoveryRounds?: number
  sessionIds?: string[]
  /** 复用外部目录（Q12 重启模拟）。 */
  dir?: string
  /** 预置上一轮成功状态（复现外部审查反例）。 */
  previousSuccess?: boolean
}

function createHarness(options: HarnessOptions = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'nioma-r18-guard-'))
  if (!options.dir) tempDirs.push(dir)
  const sessionIds = options.sessionIds ?? ['sess-1']
  const sent: Array<{ sessionId: string; text: string }> = []
  const active = new Set<string>()
  const runSessions = new Map<string, string>()
  const runUsageMeta = new Map<string, { source: 'user' }>()
  let settlement: RunFinishedSettlement | undefined
  const queue = new TurnQueueService({
    file: join(dir, 'turn-queues.json'),
    isRunning: (sessionId) => active.has(sessionId),
    sessionExists: (sessionId) => sessionIds.includes(sessionId),
    settlementState: (sessionId) => settlement?.sessionSettlementState(sessionId) ?? 'idle',
    send: async (sessionId, text) => {
      sent.push({ sessionId, text })
      active.add(sessionId)
      return { accepted: true }
    },
  })
  if (options.previousSuccess) queue.onRunFinished('sess-1', 'done')
  const sessionLog = { count: 0 }
  const failAttempts = new Map<string, number>()
  const deps: RunFinishedSettlementDeps = {
    runSessions,
    runUsageMeta,
    interactions: { cancelRun: () => undefined },
    sessionDirGrants: { cancelRun: () => undefined },
    memoryTurnScopes: { expireRun: () => undefined },
    delegation: {
      takeChildRunMeta: () => null,
      handleRunFinished: () => undefined,
      consumeBatch: () => null,
    },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: { settle: () => true },
    worker: { settleRun: () => undefined },
    recordUsage: () => true,
    projectStore: {
      getSession: (id) => ({ id, projectId: 'p1', mode: 'agent', channelId: 'c1', modelId: 'm1' }),
    },
    sessionLog: {
      appendTurnEnd: (sessionId, turn) => {
        const attempt = (failAttempts.get(turn.id) ?? 0) + 1
        failAttempts.set(turn.id, attempt)
        if (sessionId && options.sessionLogFails?.(turn.id, attempt)) {
          throw new Error('session log write failed')
        }
        sessionLog.count += 1
      },
    },
    turnQueue: {
      onRunFinished: (sessionId, status, opts) => queue.onRunFinished(sessionId, status, opts),
      captureReleaseToken: (sessionId) => queue.captureReleaseToken(sessionId),
      notifySettled: (sessionId) => queue.notifySettled(sessionId),
    },
    lastRemoteRuns: new Map(),
    resolveTaskResult,
    onDiagnostic: () => undefined,
  }
  settlement = new RunFinishedSettlement(deps, {
    autoRecoveryDelayMs: options.autoRecoveryDelayMs ?? 0,
    maxAutoRecoveryRounds: options.maxAutoRecoveryRounds ?? 2,
  })
  return { dir, queue, sent, active, runSessions, runUsageMeta, settlement, sessionLog }
}

function planPending(h: ReturnType<typeof createHarness>, runId = 'run-1', sessionId = 'sess-1') {
  h.runSessions.set(runId, sessionId)
  h.runUsageMeta?.set(runId, { source: 'user' })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('第十八轮 P0：Q1–Q12 结算补偿期间统一调度资格', () => {
  it('Q1/Q2：历史上一轮成功 + 当前轮历史落盘失败进入待补偿，桌面追加不提前派发', async () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    h.runSessions.set('run-1', 'sess-1')
    h.runUsageMeta.set('run-1', { source: 'user' })
    h.active.add('sess-1')
    h.queue.append('sess-1', 'second turn')
    expect(h.queue.snapshot('sess-1').items).toHaveLength(1)
    expect(h.sent).toHaveLength(0)

    h.active.delete('sess-1')
    const first = h.settlement.handle(event())
    expect(first.status).toBe('pending-recovery')
    expect(h.settlement.sessionSettlementState('sess-1')).toBe('pending-recovery')

    // 外部审查复现路径：补偿尚未完成时再次桌面追加。
    h.queue.append('sess-1', 'third turn')
    expect(h.sent).toHaveLength(0)
    const snap = h.queue.snapshot('sess-1')
    expect(snap.items.map((item) => item.text)).toEqual(['second turn', 'third turn'])
    expect(snap.dispatchState).toBe('pending-recovery')
    expect(snap.blockedReason).toBeTruthy()
    // 可以继续接收输入、未被误标成运行中；只是不派发。
    expect(snap.sending).toBe(false)

    // 补偿成功：按原始顺序只派发第一条一次。
    h.settlement.retryPending()
    await flush()
    expect(h.settlement.coordinator.get('run-1')?.status).toBe('settled')
    expect(h.sent).toEqual([{ sessionId: 'sess-1', text: 'second turn' }])
    expect(h.queue.snapshot('sess-1').items.map((item) => item.text)).toEqual(['third turn'])
  })

  it('Q3：待补偿期间 Remote 追加（enqueue）同样不派发，补偿成功后按顺序释放', async () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'desktop-1')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    const enqueued = h.queue.enqueue('sess-1', 'remote-1', 'req-remote-1')
    expect(enqueued.status).toBe('queued')
    expect(enqueued.position).toBe(2)
    expect(h.sent).toHaveLength(0)
    h.settlement.retryPending()
    await flush()
    expect(h.sent).toEqual([{ sessionId: 'sess-1', text: 'desktop-1' }])
    expect(h.queue.snapshot('sess-1').items.map((item) => item.text)).toEqual(['remote-1'])
  })

  it('Q4：待补偿期间用户主动继续队列（resume=true）也不越过结算约束，补偿后只派发一次', async () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'queued-1')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    h.queue.setPaused('sess-1', true)
    h.queue.setPaused('sess-1', false, true)
    expect(h.sent).toHaveLength(0)
    expect(h.queue.snapshot('sess-1').dispatchState).toBe('pending-recovery')
    h.settlement.retryPending()
    await flush()
    expect(h.sent).toEqual([{ sessionId: 'sess-1', text: 'queued-1' }])
    // 重复终态不再派发（当前已无队列项且 running）。
    h.settlement.handle(event())
    expect(h.sent).toHaveLength(1)
  })

  it('Q5：待补偿期间清空后重新追加，仍等待补偿完成后才派发新条目', async () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'old-1')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    h.queue.clear('sess-1')
    expect(h.sent).toHaveLength(0)
    h.queue.append('sess-1', 'new-1')
    expect(h.sent).toHaveLength(0)
    expect(h.queue.snapshot('sess-1').items.map((item) => item.text)).toEqual(['new-1'])
    h.settlement.retryPending()
    await flush()
    expect(h.sent).toEqual([{ sessionId: 'sess-1', text: 'new-1' }])
    expect(h.sent).toHaveLength(1)
  })

  it('Q6：待补偿期间直接发送新任务被统一资格判断拦截并给出明确原因', () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'queued-1')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    const state = h.settlement.sessionSettlementState('sess-1')
    expect(state).toBe('pending-recovery')
    const reason = sessionSendBlockReason(state)
    expect(reason).toContain('结算')
    // 模拟 SEND 入口在结算期间被拒绝：不应产生新一轮运行。
    let started = false
    const directSend = (sessionId: string) => {
      const blocked = sessionSendBlockReason(h.settlement.sessionSettlementState(sessionId))
      if (blocked) throw new Error(blocked)
      started = true
    }
    expect(() => directSend('sess-1')).toThrow(/结算/)
    expect(started).toBe(false)
    expect(h.sent).toHaveLength(0)
    h.settlement.retryPending()
    expect(sessionSendBlockReason(h.settlement.sessionSettlementState('sess-1'))).toBeUndefined()
  })

  it('Q7：补偿成功后按原始顺序只派发一次，重复终态不重复派发', async () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'first')
    h.queue.append('sess-1', 'second')
    h.queue.append('sess-1', 'third')
    h.active.delete('sess-1')
    const firstResult = h.settlement.handle(event())
    expect(firstResult.status).toBe('pending-recovery')
    expect(firstResult.blockedCritical).toContain(SETTLEMENT_STEP_IDS.turnQueue)
    h.settlement.retryPending()
    await flush()
    expect(h.sent.map((item) => item.text)).toEqual(['first'])
    // 重复终态与再次手动补偿：已 settled，不重复启动。
    h.settlement.handle(event())
    h.settlement.retryPending()
    expect(h.sent.map((item) => item.text)).toEqual(['first'])
    expect(h.queue.snapshot('sess-1').items.map((item) => item.text)).toEqual(['second', 'third'])
    // 第二轮结束（历史成功）后按顺序派发 second。
    h.active.delete('sess-1')
    h.runSessions.set('run-2', 'sess-1')
    expect(h.settlement.handle(event({ runId: 'run-2', finishedAt: 3000 })).status).toBe('settled')
    await flush()
    expect(h.sent.map((item) => item.text)).toEqual(['first', 'second'])
  })

  it('Q8：补偿持续失败时保持安全等待、阻塞原因可见、队列可取消', async () => {
    vi.useFakeTimers()
    const h = createHarness({
      previousSuccess: true,
      autoRecoveryDelayMs: 500,
      maxAutoRecoveryRounds: 2,
      sessionLogFails: () => true,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'waiting-1')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.sent).toHaveLength(0)
    expect(h.settlement.sessionSettlementState('sess-1')).toBe('pending-recovery')
    expect(h.queue.snapshot('sess-1').blockedReason).toContain('结算')
    expect(h.queue.snapshot('sess-1').items).toHaveLength(1)
    expect(h.queue.snapshot('sess-1').paused).toBe(false)
    // 补偿耗尽后手动重试仍不派发；用户可安全取消排队项。
    h.settlement.retryPending()
    expect(h.sent).toHaveLength(0)
    const item = h.queue.snapshot('sess-1').items[0]!
    h.queue.remove('sess-1', item.id)
    expect(h.queue.snapshot('sess-1').items).toHaveLength(0)
  })

  it('Q9：用户停止后补偿成功也不自动派发（取消代次优先）', () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'after-stop')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    h.queue.markUserStopped('sess-1')
    expect(h.queue.snapshot('sess-1').paused).toBe(true)
    h.settlement.retryPending()
    expect(h.settlement.coordinator.get('run-1')?.status).toBe('settled')
    expect(h.sent).toHaveLength(0)
    expect(h.queue.snapshot('sess-1').items.map((item) => item.text)).toEqual(['after-stop'])
    // 即使用户之后显式继续，也要自己点继续才派发（paused 保持）。
    expect(h.queue.snapshot('sess-1').paused).toBe(true)
  })

  it('Q10：旧运行延迟补偿成功不覆盖更新运行终态，也不在新运行进行中派发', () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    // run-1 失败进入待补偿（receivedAt = T1）
    planPending(h, 'run-1')
    h.active.add('sess-1')
    h.queue.append('sess-1', 'queued-after-run1')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event({ runId: 'run-1' })).status).toBe('pending-recovery')
    // 更新运行 run-2 完成但失败（历史成功），队列因 failed 暂停；receivedAt 更晚。
    h.runSessions.set('run-2', 'sess-1')
    const settled2 = h.settlement.handle(event({ runId: 'run-2', status: 'failed', finishedAt: 4000, startedAt: 3000 }))
    expect(settled2.status).toBe('settled')
    expect(h.queue.snapshot('sess-1').paused).toBe(true)
    expect(h.sent).toHaveLength(0)
    // 旧运行 run-1 补上历史成功（receivedAt 更早）：不得把状态改回 done 并派发。
    h.settlement.retryPending()
    expect(h.settlement.coordinator.get('run-1')?.status).toBe('settled')
    expect(h.sent).toHaveLength(0)
    expect(h.queue.snapshot('sess-1').paused).toBe(true)

    // 旧运行补偿完成但更新运行仍在进行：同样不派发。
    const h2 = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h2, 'run-1')
    h2.active.add('sess-1')
    h2.queue.append('sess-1', 'wait')
    h2.active.delete('sess-1')
    expect(h2.settlement.handle(event({ runId: 'run-1' })).status).toBe('pending-recovery')
    h2.runSessions.set('run-2', 'sess-1')
    h2.active.add('sess-1') // 更新运行进行中
    h2.settlement.retryPending()
    expect(h2.sent).toHaveLength(0)
    expect(h2.queue.snapshot('sess-1').dispatchState).toBe('running')
  })

  it('Q11：多个会话互不阻塞：单会话待补偿不影响其他会话派发', async () => {
    const h = createHarness({
      sessionIds: ['sess-1', 'sess-2'],
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h, 'run-1', 'sess-1')
    h.active.add('sess-1')
    h.queue.append('sess-1', 's1-wait')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event({ runId: 'run-1', sessionId: 'sess-1' })).status).toBe('pending-recovery')
    // sess-2 上一轮成功（独立 lastStatus），追加立即派发。
    h.queue.onRunFinished('sess-2', 'done')
    h.queue.append('sess-2', 's2-run')
    await flush()
    expect(h.sent).toEqual([{ sessionId: 'sess-2', text: 's2-run' }])
    expect(h.queue.snapshot('sess-1').items).toHaveLength(1)
    expect(h.settlement.sessionSettlementState('sess-2')).toBe('idle')
  })

  it('Q12：应用重启后遗留队列保持暂停，不自动重复执行', async () => {
    const h = createHarness({
      previousSuccess: true,
      sessionLogFails: (turnId, attempt) => turnId === 'run-1' && attempt === 1,
    })
    planPending(h)
    h.active.add('sess-1')
    h.queue.append('sess-1', 'leftover')
    h.active.delete('sess-1')
    expect(h.settlement.handle(event()).status).toBe('pending-recovery')
    // 同一持久化文件模拟重启：新队列实例读到条目但保持暂停、不派发。
    const restarted = createHarness({ dir: h.dir })
    expect(restarted.queue.snapshot('sess-1').paused).toBe(true)
    expect(restarted.queue.snapshot('sess-1').items.map((item) => item.text)).toEqual(['leftover'])
    expect(restarted.sent).toHaveLength(0)
    restarted.queue.notifySettled('sess-1')
    expect(restarted.sent).toHaveLength(0)
    // 旧进程补偿成功也不会触发新进程派发。
    h.settlement.retryPending()
    expect(restarted.sent).toHaveLength(0)
  })

  it('补充：统一调度资格分类覆盖 idle/running/settling/pending-recovery/paused/stopped/failed/ready-for-next-turn', () => {
    expect(resolveSessionDispatch({ running: false }).state).toBe('idle')
    expect(resolveSessionDispatch({ running: true }).state).toBe('running')
    expect(resolveSessionDispatch({ running: false, settlement: 'settling' }).state).toBe('settling')
    const pending = resolveSessionDispatch({ running: false, settlement: 'pending-recovery' })
    expect(pending.state).toBe('pending-recovery')
    expect(pending.canAutoDispatch).toBe(false)
    expect(pending.canStartNewRun).toBe(false)
    expect(resolveSessionDispatch({ running: false, queuePaused: true }).state).toBe('paused')
    expect(resolveSessionDispatch({ running: false, lastStatus: 'stopped' }).state).toBe('stopped')
    expect(resolveSessionDispatch({ running: false, lastStatus: 'failed' }).state).toBe('failed')
    const ready = resolveSessionDispatch({ running: false, lastStatus: 'done' })
    expect(ready.state).toBe('ready-for-next-turn')
    expect(ready.canAutoDispatch).toBe(true)
  })
})
