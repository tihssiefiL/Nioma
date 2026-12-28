/**
 * 运行终态结算状态机（第十六轮 P0）。
 *
 * 第十五轮用单个布尔 Set 在 `run.finished` 进入时就把 runId 标成「已结算」，
 * 随后才依次执行委派、调度、Worker、用量、队列、会话日志等业务结算。只要中途
 * 任意一步抛错，runId 已经被永久标记，重复投递的终态会被直接丢弃，导致部分
 * 业务步骤永久缺失。
 *
 * 这里把「终态接收」与「各业务步骤完成」拆开：
 * - 状态：received → processing → settled / pending-recovery；
 * - 每个业务步骤按 stepId 记录 done/failed 与尝试次数，重试只补未完成步骤，
 *   已成功步骤不会重复执行；
 * - 关键步骤失败 → pending-recovery（可被重复终态或补偿定时器安全补偿，且不会
 *   静默吞掉）；非关键展示失败只记诊断，不阻止核心结算进入 settled；
 * - 同一 runId 收到互相冲突的终态 → 记录冲突诊断并忽略后到者，不二次改写状态；
 * - 有界保留记录，淘汰时优先淘汰已 settled 的最旧记录，绝不淘汰待恢复记录。
 */

import type {
  ChangedFile,
  DelegationBatchSummary,
  DelegationRole,
  DelegationUsageSummary,
  RuntimeEvent,
  TaskResult,
  ToolStep,
  TurnDeliverable,
  TurnOutcomeSummary,
  Usage,
  UsageSource,
} from '@nioma/protocol'
import type { BatchMeta } from './delegation-batch'

export type RunFinishedEvent = Extract<RuntimeEvent, { type: 'run.finished' }>

export type SettlementState = 'received' | 'processing' | 'settled' | 'pending-recovery'

export interface SettlementStepOutcome {
  id: string
  critical: boolean
  status: 'done' | 'failed'
  attempts: number
  lastError?: string
}

export interface SettlementConflict {
  expected: string
  received: string
  at: number
}

export interface RunSettlementRecord {
  runId: string
  fingerprint: string
  status: SettlementState
  receivedAt: number
  updatedAt: number
  steps: Map<string, SettlementStepOutcome>
  conflicts: SettlementConflict[]
  lastError?: string
}

export interface SettlementDiagnostic {
  type: 'step-failed' | 'conflict' | 'duplicate' | 'recovered'
  runId: string
  stepId?: string
  critical?: boolean
  error?: string
  attempt?: number
  expected?: string
  received?: string
  at: number
}

export interface SettlementRecordSnapshot {
  runId: string
  status: SettlementState
  fingerprint: string
  receivedAt: number
  updatedAt: number
  failedSteps: string[]
  failedOptionalSteps: string[]
  conflicts: number
  lastError?: string
  steps: SettlementStepOutcome[]
}

export interface SettlementSnapshot {
  total: number
  settled: number
  pendingRecovery: number
  processing: number
  conflicts: number
  pending: SettlementRecordSnapshot[]
}

export type AcceptAction =
  | 'process'
  | 'retry'
  | 'duplicate-settled'
  | 'duplicate-processing'
  | 'conflict'

export interface AcceptDecision {
  action: AcceptAction
  record?: RunSettlementRecord
  /** 重试时仍待完成的步骤 id（供诊断；执行器自身也会跳过已完成步骤）。 */
  pendingSteps?: string[]
}

export interface SettlementStep {
  id: string
  critical: boolean
  run: () => void
}

export interface ExecuteStepsResult {
  status: 'settled' | 'pending-recovery'
  failedCritical: string[]
  failedOptional: string[]
}

/** 终态指纹：用于区分「同一终态重复投递」与「互相冲突的终态」。 */
export function terminalFingerprint(event: RunFinishedEvent): string {
  return JSON.stringify([
    event.status,
    event.finishedAt ?? null,
    event.outcome ?? null,
  ])
}

export interface RunSettlementCoordinatorOptions {
  limit?: number
  now?: () => number
  onDiagnostic?: (entry: SettlementDiagnostic) => void
}

export class RunSettlementCoordinator {
  private readonly records = new Map<string, RunSettlementRecord>()
  private readonly limit: number
  private readonly now: () => number
  private readonly onDiagnostic: ((entry: SettlementDiagnostic) => void) | undefined

  constructor(options: RunSettlementCoordinatorOptions = {}) {
    this.limit = Math.max(16, options.limit ?? 2048)
    this.now = options.now ?? Date.now
    this.onDiagnostic = options.onDiagnostic
  }

  /**
   * 接收一条终态事件，返回处理决策。
   *
   * - 首次终态：process；
   * - 同指纹且待恢复：retry（只补失败步骤）；
   * - 同指纹且已完整结算/正在处理：忽略重复；
   * - 不同指纹：conflict（保留先到终态，记录诊断）。
   */
  accept(runId: string, fingerprint: string): AcceptDecision {
    if (!runId) return { action: 'process' }
    const existing = this.records.get(runId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        const conflict: SettlementConflict = {
          expected: existing.fingerprint,
          received: fingerprint,
          at: this.now(),
        }
        existing.conflicts.push(conflict)
        if (existing.conflicts.length > 8) existing.conflicts.shift()
        existing.updatedAt = conflict.at
        this.emit({
          type: 'conflict',
          runId,
          expected: conflict.expected,
          received: conflict.received,
          at: conflict.at,
        })
        return { action: 'conflict', record: existing }
      }
      if (existing.status === 'settled') {
        return { action: 'duplicate-settled', record: existing }
      }
      if (existing.status === 'processing' || existing.status === 'received') {
        this.emit({ type: 'duplicate', runId, at: this.now() })
        return { action: 'duplicate-processing', record: existing }
      }
      // pending-recovery：允许重复终态触发补偿。
      existing.status = 'processing'
      existing.updatedAt = this.now()
      const pendingSteps = [...existing.steps.values()]
        .filter((step) => step.status === 'failed')
        .map((step) => step.id)
      return { action: 'retry', record: existing, pendingSteps }
    }
    const record: RunSettlementRecord = {
      runId,
      fingerprint,
      status: 'processing',
      receivedAt: this.now(),
      updatedAt: this.now(),
      steps: new Map(),
      conflicts: [],
    }
    this.records.set(runId, record)
    this.evictIfNeeded()
    return { action: 'process', record }
  }

  /** 执行一组结算步骤；已成功的步骤直接跳过，失败步骤继续保留以便安全补偿。 */
  runSteps(runId: string, steps: readonly SettlementStep[]): ExecuteStepsResult {
    const record = runId ? this.records.get(runId) : undefined
    // 空 runId 不进入去重表，但仍按相同语义执行并收集失败。
    const stepOutcomes = new Map<string, SettlementStepOutcome>()
    for (const step of steps) {
      const existing = record?.steps.get(step.id)
      if (existing?.status === 'done') continue
      if (existing?.status === 'failed') {
        if (!record) stepOutcomes.set(step.id, existing)
      }
      const attempts = (record?.steps.get(step.id)?.attempts ?? 0) + 1
      try {
        step.run()
        const outcome: SettlementStepOutcome = {
          id: step.id,
          critical: step.critical,
          status: 'done',
          attempts,
        }
        if (record) record.steps.set(step.id, outcome)
        stepOutcomes.set(step.id, outcome)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const outcome: SettlementStepOutcome = {
          id: step.id,
          critical: step.critical,
          status: 'failed',
          attempts,
          lastError: message,
        }
        if (record) record.steps.set(step.id, outcome)
        stepOutcomes.set(step.id, outcome)
        this.emit({
          type: 'step-failed',
          runId,
          stepId: step.id,
          critical: step.critical,
          error: message,
          attempt: attempts,
          at: this.now(),
        })
      }
    }
    // 汇总以「本轮传入的步骤集合」为准（重试时传入相同步骤列表）。
    const failedCritical: string[] = []
    const failedOptional: string[] = []
    for (const step of steps) {
      const outcome = stepOutcomes.get(step.id) ?? record?.steps.get(step.id)
      if (!outcome || outcome.status !== 'failed') continue
      if (outcome.critical) failedCritical.push(step.id)
      else failedOptional.push(step.id)
    }
    const status: ExecuteStepsResult['status'] =
      failedCritical.length > 0 ? 'pending-recovery' : 'settled'
    if (record) {
      if (status === 'settled') {
        // 重试成功时清理不属于本次步骤集合的历史失败占位（如上下文构建失败）。
        for (const [id, outcome] of [...record.steps.entries()]) {
          if (
            outcome.critical &&
            outcome.status === 'failed' &&
            !steps.some((step) => step.id === id)
          ) {
            record.steps.delete(id)
          }
        }
      }
      const wasPending = record.status === 'pending-recovery'
      record.status = status
      record.updatedAt = this.now()
      const firstFailed = failedCritical[0]
      record.lastError = firstFailed
        ? record.steps.get(firstFailed)?.lastError
        : undefined
      if (wasPending && status === 'settled') {
        this.emit({ type: 'recovered', runId, at: this.now() })
      }
    }
    return { status, failedCritical, failedOptional }
  }

  get(runId: string): SettlementRecordSnapshot | undefined {
    const record = this.records.get(runId)
    return record ? snapshotRecord(record) : undefined
  }

  has(runId: string): boolean {
    return this.records.has(runId)
  }

  get size(): number {
    return this.records.size
  }

  pendingRecovery(): SettlementRecordSnapshot[] {
    return [...this.records.values()]
      .filter((record) => record.status === 'pending-recovery')
      .map(snapshotRecord)
  }

  snapshot(): SettlementSnapshot {
    let settled = 0
    let pendingRecovery = 0
    let processing = 0
    let conflicts = 0
    for (const record of this.records.values()) {
      if (record.status === 'settled') settled += 1
      else if (record.status === 'pending-recovery') pendingRecovery += 1
      else processing += 1
      conflicts += record.conflicts.length
    }
    return {
      total: this.records.size,
      settled,
      pendingRecovery,
      processing,
      conflicts,
      pending: [...this.records.values()]
        .filter((record) => record.status !== 'settled')
        .map(snapshotRecord),
    }
  }

  reset(): void {
    this.records.clear()
  }

  private emit(entry: SettlementDiagnostic): void {
    this.onDiagnostic?.(entry)
  }

  private evictIfNeeded(): void {
    while (this.records.size > this.limit) {
      let victim: string | undefined
      for (const [runId, record] of this.records) {
        if (record.status === 'settled') {
          victim = runId
          break
        }
      }
      if (!victim) break // 不淘汰待恢复/处理中的记录
      this.records.delete(victim)
    }
  }
}

function snapshotRecord(record: RunSettlementRecord): SettlementRecordSnapshot {
  const steps = [...record.steps.values()]
  return {
    runId: record.runId,
    status: record.status,
    fingerprint: record.fingerprint,
    receivedAt: record.receivedAt,
    updatedAt: record.updatedAt,
    failedSteps: steps.filter((step) => step.critical && step.status === 'failed').map((step) => step.id),
    failedOptionalSteps: steps
      .filter((step) => !step.critical && step.status === 'failed')
      .map((step) => step.id),
    conflicts: record.conflicts.length,
    ...(record.lastError ? { lastError: record.lastError } : {}),
    steps,
  }
}

/* --------------------------- run.finished 业务结算 --------------------------- */

export interface SettlementSessionLike {
  id: string
  projectId?: string
  mode?: 'agent' | 'chat'
  workerTaskId?: string
  flow?: string
  origin?: string
  parentSessionId?: string
  channelId?: string
  modelId?: string
}

export interface UsageMetaLike {
  channelId?: string
  provider?: string
  modelId?: string
  source: UsageSource
}

export interface ChildRunMetaLike {
  parentRunId: string
  batchId: string
  role: DelegationRole
  childSessionId?: string
}

export interface RunFinishedSettlementDeps {
  /** 当前活跃 runId → sessionId；结算首次接收时取出并清理。 */
  runSessions: Map<string, string>
  runUsageMeta: Map<string, UsageMetaLike>
  interactions: { cancelRun(runId: string): void }
  sessionDirGrants: { cancelRun(runId: string): void }
  memoryTurnScopes: { expireRun(runId: string): void }
  delegation: {
    takeChildRunMeta(runId: string): ChildRunMetaLike | null
    handleRunFinished(event: RunFinishedEvent): void
    consumeBatch(runId: string): BatchMeta | null
  }
  buildBatchSummary: (input: {
    meta: BatchMeta
    parentUsage: DelegationUsageSummary
  }) => DelegationBatchSummary | undefined
  summarizeUsage: (usage: Usage | undefined) => DelegationUsageSummary
  scheduler: {
    settle(
      runId: string,
      ok: boolean,
      note: string | undefined,
      text: string | undefined,
      details: {
        status?: 'done' | 'stopped' | 'failed'
        outcome?: TurnOutcomeSummary
        changes?: readonly ChangedFile[]
        deliverables?: readonly TurnDeliverable[]
        result?: TaskResult
      },
    ): boolean | void
  }
  worker?: { settleRun(event: RunFinishedEvent): unknown }
  recordUsage: (input: {
    event: RunFinishedEvent
    sessionId: string
    session: SettlementSessionLike
    usageMeta?: UsageMetaLike
    childRunMeta: ChildRunMetaLike | null
  }) => boolean | void
  projectStore: { getSession(sessionId: string): SettlementSessionLike | undefined }
  sessionLog: {
    appendTurnEnd(
      sessionId: string,
      turn: {
        id: string
        text: string
        status: 'done' | 'stopped' | 'failed' | 'interrupted'
        changes: ChangedFile[]
        steps?: ToolStep[]
        deliverables?: TurnDeliverable[]
        usage?: Usage
        startedAt?: number
        durationMs?: number
        thinking?: string
        thinkingRedacted?: boolean
        piLeafId?: string
        piLeafIdBefore?: string
        outcome?: TurnOutcomeSummary
        delegation?: DelegationBatchSummary
      },
    ): void
  }
  turnQueue?: { onRunFinished(sessionId: string, status: string): void }
  lastRemoteRuns: Map<string, string>
  resolveTaskResult: typeof import('@nioma/protocol').resolveTaskResult
  /** 可选：结算步骤之外的自定义扩展（测试/诊断用）。 */
  onDiagnostic?: (entry: SettlementDiagnostic) => void
}

export const SETTLEMENT_STEP_IDS = {
  context: 'settlement-context',
  cleanupInteractions: 'cleanup-interactions',
  cleanupSessionDirGrants: 'cleanup-session-dir-grants',
  expireMemoryTurnScope: 'expire-memory-turn-scope',
  delegationChildResult: 'delegation-child-result',
  schedulerSettle: 'scheduler-settle',
  workerSettle: 'worker-settle',
  usageRecord: 'usage-record',
  remoteLastRun: 'remote-last-run',
  turnQueue: 'turn-queue',
  sessionLog: 'session-log',
} as const

interface RunFinishedContext {
  sessionId?: string
  session?: SettlementSessionLike
  usageMeta?: UsageMetaLike
  childRunMeta: ChildRunMetaLike | null
  batchSummary?: DelegationBatchSummary
  delivery: TaskResult
  lifecycleStatus: 'done' | 'stopped' | 'failed'
  turnStatus: 'done' | 'stopped' | 'failed'
  event: RunFinishedEvent
}

export interface HandleRunFinishedResult {
  action: AcceptAction
  /** 首次接收时才向渲染层/事件队列投递终态，重试与重复不重复投递。 */
  notify: boolean
  status?: 'settled' | 'pending-recovery'
  failedCritical?: string[]
  failedOptional?: string[]
}

export class RunFinishedSettlement {
  readonly coordinator: RunSettlementCoordinator
  private readonly contexts = new Map<string, RunFinishedContext>()
  private readonly contextHints = new Map<
    string,
    { sessionId?: string; usageMeta?: UsageMetaLike }
  >()
  private readonly pendingEvents = new Map<string, RunFinishedEvent>()
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private readonly autoRecoveryDelayMs: number
  private readonly maxAutoRecoveryRounds: number
  private readonly recoveryRounds = new Map<string, number>()
  private disposed = false

  constructor(
    private readonly deps: RunFinishedSettlementDeps,
    options: {
      coordinator?: RunSettlementCoordinator
      limit?: number
      autoRecoveryDelayMs?: number
      maxAutoRecoveryRounds?: number
      now?: () => number
    } = {},
  ) {
    const onDiagnostic = (entry: SettlementDiagnostic): void => {
      deps.onDiagnostic?.(entry)
    }
    this.coordinator =
      options.coordinator ??
      new RunSettlementCoordinator({
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.now ? { now: options.now } : {}),
        onDiagnostic,
      })
    this.autoRecoveryDelayMs = options.autoRecoveryDelayMs ?? 0
    this.maxAutoRecoveryRounds = Math.max(0, options.maxAutoRecoveryRounds ?? 2)
  }

  handle(event: RunFinishedEvent): HandleRunFinishedResult {
    const fingerprint = terminalFingerprint(event)
    const decision = this.coordinator.accept(event.runId, fingerprint)
    if (
      decision.action === 'duplicate-settled' ||
      decision.action === 'duplicate-processing' ||
      decision.action === 'conflict'
    ) {
      return { action: decision.action, notify: false }
    }
    // 首次接收即取出会话/归因快照并清掉活跃登记（即使后续上下文构建失败，
    // 补偿重试仍能从 hints 还原会话与记账归因）。
    if (decision.action === 'process' && event.runId) {
      const sessionId = this.deps.runSessions.get(event.runId)
      const usageMeta = this.deps.runUsageMeta.get(event.runId)
      this.contextHints.set(event.runId, {
        ...(sessionId ? { sessionId } : {}),
        ...(usageMeta ? { usageMeta } : {}),
      })
      this.deps.runSessions.delete(event.runId)
      this.deps.runUsageMeta.delete(event.runId)
    }
    let context: RunFinishedContext
    try {
      context = this.contextFor(event)
    } catch (error) {
      // 上下文构建异常（例如读取会话/委派元数据抛错）也纳入待补偿，而不是让
      // 终态永久卡在 processing 或拖垓其余运行。
      const failed = this.coordinator.runSteps(event.runId, [
        {
          id: SETTLEMENT_STEP_IDS.context,
          critical: true,
          run: () => {
            throw error
          },
        },
      ])
      if (event.runId) {
        this.pendingEvents.set(event.runId, event)
        this.scheduleRecovery()
      }
      return {
        action: decision.action,
        notify: decision.action === 'process',
        status: failed.status,
        failedCritical: failed.failedCritical,
        failedOptional: failed.failedOptional,
      }
    }
    const steps = this.buildSteps(event, context)
    const result = this.coordinator.runSteps(event.runId, steps)
    if (result.status === 'settled') {
      if (event.runId) {
        this.contexts.delete(event.runId)
        this.contextHints.delete(event.runId)
        this.pendingEvents.delete(event.runId)
        this.recoveryRounds.delete(event.runId)
      }
    } else if (event.runId) {
      this.pendingEvents.set(event.runId, event)
      this.scheduleRecovery()
    }
    return {
      action: decision.action,
      notify: decision.action === 'process',
      status: result.status,
      failedCritical: result.failedCritical,
      failedOptional: result.failedOptional,
    }
  }

  /** 补偿所有待恢复的运行（可由定时器或外部诊断手动触发）。 */
  retryPending(): Array<{ runId: string; status?: 'settled' | 'pending-recovery' }> {
    const outcomes: Array<{ runId: string; status?: 'settled' | 'pending-recovery' }> = []
    for (const [runId, event] of [...this.pendingEvents.entries()]) {
      if (this.disposed) break
      const result = this.handle(event)
      outcomes.push({
        runId,
        ...(result.status ? { status: result.status } : {}),
      })
    }
    return outcomes
  }

  dispose(): void {
    this.disposed = true
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer)
    this.recoveryTimer = null
  }

  private scheduleRecovery(): void {
    if (this.disposed || this.autoRecoveryDelayMs <= 0) return
    if (this.recoveryTimer) return
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      if (this.disposed) return
      for (const runId of [...this.pendingEvents.keys()]) {
        const rounds = this.recoveryRounds.get(runId) ?? 0
        if (rounds >= this.maxAutoRecoveryRounds) continue
        this.recoveryRounds.set(runId, rounds + 1)
        const event = this.pendingEvents.get(runId)
        if (!event) continue
        const result = this.handle(event)
        if (result.status === 'settled') this.recoveryRounds.delete(runId)
      }
      if (this.pendingEvents.size > 0) this.scheduleRecovery()
    }, this.autoRecoveryDelayMs)
    this.recoveryTimer.unref?.()
  }

  private contextFor(event: RunFinishedEvent): RunFinishedContext {
    const existing = event.runId ? this.contexts.get(event.runId) : undefined
    if (existing) return existing
    // 首次接收：使用已固定的会话/归因快照，保证后续补偿重试仍能按原始会话记账。
    const hint = event.runId ? this.contextHints.get(event.runId) : undefined
    const sessionId = hint?.sessionId ?? this.deps.runSessions.get(event.runId)
    const usageMeta = hint?.usageMeta ?? this.deps.runUsageMeta.get(event.runId)
    // 先读会话（可能抛错），再消费委派元数据；这样上下文构建失败后重试仍保留元数据。
    const session = sessionId ? this.deps.projectStore.getSession(sessionId) : undefined
    const childRunMeta = this.deps.delegation.takeChildRunMeta(event.runId)
    let batchSummary: DelegationBatchSummary | undefined
    try {
      const batchMeta = this.deps.delegation.consumeBatch(event.runId)
      if (batchMeta) {
        batchSummary = this.deps.buildBatchSummary({
          meta: batchMeta,
          parentUsage: this.deps.summarizeUsage(event.usage),
        })
        if (batchSummary) {
          ;(event as { delegation?: DelegationBatchSummary }).delegation = batchSummary
        }
      }
    } catch (error) {
      this.deps.onDiagnostic?.({
        type: 'step-failed',
        runId: event.runId,
        stepId: 'delegation-batch-summary',
        critical: false,
        error: error instanceof Error ? error.message : String(error),
        attempt: 1,
        at: Date.now(),
      })
    }
    const lifecycleStatus: 'done' | 'stopped' | 'failed' =
      event.status === 'done' ? 'done' : event.status === 'stopped' ? 'stopped' : 'failed'
    const turnStatus = event.status === 'running' ? 'failed' : event.status
    const delivery = this.deps.resolveTaskResult({
      status: lifecycleStatus,
      ...(event.outcome ? { outcome: event.outcome } : {}),
      text: event.text ?? '',
      changes: event.changes ?? [],
      ...(event.deliverables ? { deliverables: event.deliverables } : {}),
      // 异常失败保留可读原因（例如运行时崩溃 text），避免调度/Worker 只看到泛化文案。
      ...(lifecycleStatus === 'failed' && event.text?.trim()
        ? { failureReason: event.text.trim() }
        : {}),
    })
    const context: RunFinishedContext = {
      ...(sessionId ? { sessionId } : {}),
      ...(session ? { session } : {}),
      ...(usageMeta ? { usageMeta } : {}),
      childRunMeta,
      ...(batchSummary ? { batchSummary } : {}),
      delivery,
      lifecycleStatus,
      turnStatus,
      event,
    }
    if (event.runId) this.contexts.set(event.runId, context)
    return context
  }

  private buildSteps(event: RunFinishedEvent, context: RunFinishedContext): SettlementStep[] {
    const runId = event.runId
    return [
      {
        id: SETTLEMENT_STEP_IDS.cleanupInteractions,
        critical: false,
        run: () => this.deps.interactions.cancelRun(runId),
      },
      {
        id: SETTLEMENT_STEP_IDS.cleanupSessionDirGrants,
        critical: false,
        run: () => this.deps.sessionDirGrants.cancelRun(runId),
      },
      {
        id: SETTLEMENT_STEP_IDS.expireMemoryTurnScope,
        critical: false,
        run: () => this.deps.memoryTurnScopes.expireRun(runId),
      },
      {
        id: SETTLEMENT_STEP_IDS.delegationChildResult,
        critical: true,
        run: () => this.deps.delegation.handleRunFinished(event),
      },
      {
        id: SETTLEMENT_STEP_IDS.schedulerSettle,
        critical: true,
        run: () => {
          const settled = this.deps.scheduler.settle(
            event.runId,
            event.status === 'done',
            undefined,
            event.text,
            {
              status: context.lifecycleStatus,
              ...(event.outcome ? { outcome: event.outcome } : {}),
              ...(event.changes ? { changes: event.changes } : {}),
              ...(event.deliverables ? { deliverables: event.deliverables } : {}),
              result: context.delivery,
            },
          )
          if (settled === false) throw new Error('定时任务结算写入失败')
        },
      },
      {
        id: SETTLEMENT_STEP_IDS.workerSettle,
        critical: true,
        run: () => {
          this.deps.worker?.settleRun(event)
        },
      },
      {
        id: SETTLEMENT_STEP_IDS.usageRecord,
        critical: true,
        run: () => {
          if (!context.sessionId || !context.session || !event.usage) return
          const recorded = this.deps.recordUsage({
            event,
            sessionId: context.sessionId,
            session: context.session,
            ...(context.usageMeta ? { usageMeta: context.usageMeta } : {}),
            childRunMeta: context.childRunMeta,
          })
          if (recorded === false) throw new Error('用量账本写入失败')
        },
      },
      {
        id: SETTLEMENT_STEP_IDS.remoteLastRun,
        critical: false,
        run: () => {
          if (!context.sessionId || !context.session) return
          this.deps.lastRemoteRuns.set(context.sessionId, event.runId)
        },
      },
      {
        id: SETTLEMENT_STEP_IDS.turnQueue,
        critical: true,
        run: () => {
          if (!context.sessionId) return
          this.deps.turnQueue?.onRunFinished(
            context.sessionId,
            event.status === 'done' && !context.delivery.succeeded
              ? context.delivery.kind
              : context.turnStatus,
          )
        },
      },
      {
        id: SETTLEMENT_STEP_IDS.sessionLog,
        critical: true,
        run: () => {
          if (!context.sessionId) return
          this.deps.sessionLog.appendTurnEnd(context.sessionId, {
            id: event.runId,
            text: event.text ?? '',
            status: context.turnStatus,
            changes: event.changes ?? [],
            steps: event.steps ?? [],
            ...(event.deliverables && event.deliverables.length > 0
              ? { deliverables: event.deliverables }
              : {}),
            ...(event.usage ? { usage: event.usage } : {}),
            ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(event.thinking ? { thinking: event.thinking } : {}),
            ...(event.thinkingRedacted ? { thinkingRedacted: true } : {}),
            ...(event.piLeafId ? { piLeafId: event.piLeafId } : {}),
            ...(event.piLeafIdBefore ? { piLeafIdBefore: event.piLeafIdBefore } : {}),
            ...(event.outcome ? { outcome: event.outcome } : {}),
            ...(context.batchSummary ? { delegation: context.batchSummary } : {}),
          })
        },
      },
    ]
  }
}
