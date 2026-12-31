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

import { tracePhase } from './hang-log'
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
  status: 'done' | 'failed' | 'blocked'
  attempts: number
  lastError?: string
  /** 被依赖步骤阻塞时记录的未完成依赖 stepId（不执行、不计尝试次数）。 */
  blockedBy?: string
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
  type: 'step-failed' | 'step-blocked' | 'conflict' | 'duplicate' | 'recovered' | 'evicted'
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
  /**
   * 依赖的结算步骤 id：只有依赖步骤成功（done）后本步骤才允许执行。
   * 依赖未完成时本步骤记为 blocked（不执行、不计尝试次数），等待补偿重试。
   * 用于表达真实先后关系（例如下一轮自动派发必须晚于会话历史持久化成功）。
   */
  dependsOn?: readonly string[]
}

export interface ExecuteStepsResult {
  status: 'settled' | 'pending-recovery'
  failedCritical: string[]
  failedOptional: string[]
  /** 因依赖未完成而被跳过的关键步骤（不执行，等待依赖补偿成功后重试）。 */
  blockedCritical?: string[]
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
  /** 待恢复/处理中记录的独立上限，避免长期失败记录无限占用内存。 */
  pendingLimit?: number
  now?: () => number
  onDiagnostic?: (entry: SettlementDiagnostic) => void
  /** 记录被有界淘汰时通知上层清理关联上下文（contexts/contextHints/pendingEvents 等）。 */
  onEvict?: (runId: string, status: SettlementState) => void
}

export class RunSettlementCoordinator {
  private readonly records = new Map<string, RunSettlementRecord>()
  /** 已淘汰记录的最小墓碑（指纹），防止重复终态把已淘汰运行当全新任务再结算一次。 */
  private readonly tombstones = new Map<string, { fingerprint: string; at: number }>()
  private readonly limit: number
  private readonly pendingLimit: number
  private readonly now: () => number
  private readonly onDiagnostic: ((entry: SettlementDiagnostic) => void) | undefined
  private readonly onEvict: ((runId: string, status: SettlementState) => void) | undefined

  constructor(options: RunSettlementCoordinatorOptions = {}) {
    this.limit = Math.max(16, options.limit ?? 2048)
    this.pendingLimit = Math.max(1, options.pendingLimit ?? Math.min(this.limit, 256))
    this.now = options.now ?? Date.now
    this.onDiagnostic = options.onDiagnostic
    this.onEvict = options.onEvict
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
    if (!existing) {
      const tombstone = this.tombstones.get(runId)
      if (tombstone) {
        if (tombstone.fingerprint !== fingerprint) {
          this.emit({
            type: 'conflict',
            runId,
            expected: tombstone.fingerprint,
            received: fingerprint,
            at: this.now(),
          })
          return { action: 'conflict' }
        }
        this.emit({ type: 'duplicate', runId, at: this.now() })
        return { action: 'duplicate-settled' }
      }
    }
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
    // 已淘汰记录的墓碑：绝不被当作全新任务重新执行结算步骤。
    if (runId && !record && this.tombstones.has(runId)) {
      return { status: 'settled', failedCritical: [], failedOptional: [] }
    }
    // 空 runId 不进入去重表，但仍按相同语义执行并收集失败。
    const stepOutcomes = new Map<string, SettlementStepOutcome>()
    const blockedCritical: string[] = []
    const outcomeOf = (id: string): SettlementStepOutcome | undefined =>
      stepOutcomes.get(id) ?? record?.steps.get(id)
    for (const step of steps) {
      const existing = outcomeOf(step.id)
      if (existing?.status === 'done') continue
      // 依赖的步骤尚未成功完成：本步骤不执行（不增加尝试次数、不产生副作用），
      // 记为 blocked 等待依赖补偿成功后再次处理。这比仅调整数组顺序更可靠：
      // 即使数组中前一步失败后仍继续遍历，后续步骤也不会越过依赖执行。
      const missingDependency = (step.dependsOn ?? []).find(
        (depId) => outcomeOf(depId)?.status !== 'done',
      )
      if (missingDependency !== undefined) {
        const blocked: SettlementStepOutcome = {
          id: step.id,
          critical: step.critical,
          status: 'blocked',
          attempts: existing?.attempts ?? 0,
          lastError: `等待依赖步骤完成: ${missingDependency}`,
          blockedBy: missingDependency,
        }
        if (record) record.steps.set(step.id, blocked)
        stepOutcomes.set(step.id, blocked)
        if (step.critical) blockedCritical.push(step.id)
        this.emit({
          type: 'step-blocked',
          runId,
          stepId: step.id,
          critical: step.critical,
          error: blocked.lastError,
          attempt: blocked.attempts,
          at: this.now(),
        })
        continue
      }
      const attempts = (existing?.attempts ?? 0) + 1
      const started = performance.now()
      const phase = 'step.' + step.id
      tracePhase(phase + '.begin', runId, { attempts })
      try {
        step.run()
        tracePhase(phase + '.end', runId, { ms: performance.now() - started })
        const outcome: SettlementStepOutcome = {
          id: step.id,
          critical: step.critical,
          status: 'done',
          attempts,
        }
        if (record) record.steps.set(step.id, outcome)
        stepOutcomes.set(step.id, outcome)
      } catch (error) {
        tracePhase(phase + '.failed', runId, { ms: performance.now() - started })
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
      const outcome = outcomeOf(step.id)
      if (!outcome || outcome.status !== 'failed') continue
      if (outcome.critical) failedCritical.push(step.id)
      else failedOptional.push(step.id)
    }
    const status: ExecuteStepsResult['status'] =
      failedCritical.length > 0 || blockedCritical.length > 0 ? 'pending-recovery' : 'settled'
    if (record) {
      if (status === 'settled') {
        // 重试成功时清理不属于本次步骤集合的历史失败占位（如上下文构建失败）。
        for (const [id, outcome] of [...record.steps.entries()]) {
          if (
            outcome.critical &&
            outcome.status !== 'done' &&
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
        : blockedCritical[0]
          ? record.steps.get(blockedCritical[0])?.lastError
          : undefined
      if (wasPending && status === 'settled') {
        this.emit({ type: 'recovered', runId, at: this.now() })
      }
    }
    return {
      status,
      failedCritical,
      failedOptional,
      ...(blockedCritical.length > 0 ? { blockedCritical } : {}),
    }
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

  private rememberTombstone(runId: string, fingerprint: string): void {
    this.tombstones.set(runId, { fingerprint, at: this.now() })
    const maxTombstones = Math.max(64, this.limit * 4)
    while (this.tombstones.size > maxTombstones) {
      const oldest = this.tombstones.keys().next().value
      if (typeof oldest !== 'string') break
      this.tombstones.delete(oldest)
    }
  }

  private evictIfNeeded(): void {
    // 先淘汰已完整结算的最旧记录；淘汰时保留最小墓碑，避免重复终态重新结算。
    while (this.records.size > this.limit) {
      let victim: string | undefined
      for (const [runId, record] of this.records) {
        if (record.status === 'settled') {
          victim = runId
          break
        }
      }
      if (!victim) break
      const record = this.records.get(victim)!
      this.records.delete(victim)
      this.rememberTombstone(victim, record.fingerprint)
      this.onEvict?.(victim, 'settled')
    }
    // 待恢复/处理中记录单独有界：只淘汰最早的待恢复记录（处理中的不淘汰），
    // 同样保留墓碑防止被当作全新任务重放；淘汰有诊断。
    for (;;) {
      let active = 0
      for (const record of this.records.values()) {
        if (record.status !== 'settled') active += 1
      }
      if (active <= this.pendingLimit) break
      let victim: string | undefined
      for (const [runId, record] of this.records) {
        if (record.status === 'pending-recovery') {
          victim = runId
          break
        }
      }
      if (!victim) break
      const record = this.records.get(victim)!
      this.records.delete(victim)
      this.rememberTombstone(victim, record.fingerprint)
      this.onEvict?.(victim, 'pending-recovery')
      this.emit({
        type: 'evicted',
        runId: victim,
        error: '待恢复结算记录超过容量上限，已保留墓碑防止重复结算',
        at: this.now(),
      })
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
    handleRunFinished(event: RunFinishedEvent): RunFinishedEvent['childStatus'] | void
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
        /** 本轮中断的结构化错误（第二十一轮）。 */
        error?: import('@nioma/protocol').RunErrorInfo
      },
    ): void
  }
  turnQueue?: {
    onRunFinished(
      sessionId: string,
      status: string,
      options?: { runId?: string; releaseToken?: number; receivedAt?: number },
    ): void
    /** 捕获用户取消/修改队列前的代次，用于阻止延迟补偿派发已取消的队列。 */
    captureReleaseToken?(sessionId: string): number
    /** 结算真正完成后释放队列（统一由 onSettled 驱动）。 */
    notifySettled?(sessionId: string): void
  }
  lastRemoteRuns: Map<string, string>
  resolveTaskResult: typeof import('@nioma/protocol').resolveTaskResult
  /**
   * 第十八轮：读取与本次运行绑定的任务计划（本轮建立/访问过的计划）。
   * 返回空数组表示本轮没有计划或只剩上一轮的旧计划，不参与交付判定。
   */
  resolveTaskPlan?: (
    sessionId: string,
    runId: string,
  ) => readonly import('@nioma/protocol').SessionTaskItem[]
  /** 终态真正进入 settled 时回调（首次/自动补偿/手动补偿/重复终态补偿统一入口）。 */
  onSettled?: (runId: string, sessionId?: string) => void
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
  /** 首次接收终态时的队列代次：用户中途暂停/取消/移除后，延迟补偿不得自动派发。 */
  queueReleaseToken?: number
  /** 终态首次接收时间：用于阻止旧运行的延迟补偿覆盖更新运行的队列状态（Q10）。 */
  receivedAt?: number
  event: RunFinishedEvent
}

export interface HandleRunFinishedResult {
  action: AcceptAction
  /** 首次接收时才向渲染层/事件队列投递终态，重试与重复不重复投递。 */
  notify: boolean
  status?: 'settled' | 'pending-recovery'
  failedCritical?: string[]
  failedOptional?: string[]
  blockedCritical?: string[]
}

export class RunFinishedSettlement {
  readonly coordinator: RunSettlementCoordinator
  private readonly contexts = new Map<string, RunFinishedContext>()
  private readonly contextHints = new Map<
    string,
    { sessionId?: string; usageMeta?: UsageMetaLike; queueReleaseToken?: number }
  >()
  private readonly pendingEvents = new Map<string, RunFinishedEvent>()
  /**
   * 正在同步执行结算步骤的 runId → sessionId：结算期间 runSessions 已移除，
   * 但队列调度资格判断必须看到「settling」，不能在结算步骤尚未完成时放行。
   */
  private readonly inFlightSessions = new Map<string, string>()
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private readonly autoRecoveryDelayMs: number
  private readonly maxAutoRecoveryRounds: number
  private readonly recoveryRounds = new Map<string, number>()
  private disposed = false
  private readonly pendingEventMaxChars: number

  constructor(
    private readonly deps: RunFinishedSettlementDeps,
    options: {
      coordinator?: RunSettlementCoordinator
      limit?: number
      pendingLimit?: number
      maxPendingEventChars?: number
      autoRecoveryDelayMs?: number
      maxAutoRecoveryRounds?: number
      now?: () => number
    } = {},
  ) {
    const onDiagnostic = (entry: SettlementDiagnostic): void => {
      deps.onDiagnostic?.(entry)
    }
    const onEvict = (runId: string, _status: SettlementState): void => {
      this.contexts.delete(runId)
      this.contextHints.delete(runId)
      this.pendingEvents.delete(runId)
      this.recoveryRounds.delete(runId)
      this.inFlightSessions.delete(runId)
    }
    this.coordinator =
      options.coordinator ??
      new RunSettlementCoordinator({
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.pendingLimit !== undefined ? { pendingLimit: options.pendingLimit } : {}),
        ...(options.now ? { now: options.now } : {}),
        onDiagnostic,
        onEvict,
      })
    this.autoRecoveryDelayMs = options.autoRecoveryDelayMs ?? 0
    this.maxAutoRecoveryRounds = Math.max(0, options.maxAutoRecoveryRounds ?? 2)
    this.pendingEventMaxChars = Math.max(1024, options.maxPendingEventChars ?? 256_000)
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
    if (event.runId) {
      const knownSession =
        this.deps.runSessions.get(event.runId) ??
        this.contextHints.get(event.runId)?.sessionId ??
        event.sessionId
      if (knownSession) this.inFlightSessions.set(event.runId, knownSession)
    }
    try {
    // 首次接收即取出会话/归因快照并清掉活跃登记（即使后续上下文构建失败，
    // 补偿重试仍能从 hints 还原会话与记账归因）。
    if (decision.action === 'process' && event.runId) {
      const sessionId = this.deps.runSessions.get(event.runId)
      const usageMeta = this.deps.runUsageMeta.get(event.runId)
      const queueReleaseToken = sessionId
        ? this.deps.turnQueue?.captureReleaseToken?.(sessionId)
        : undefined
      this.contextHints.set(event.runId, {
        ...(sessionId ? { sessionId } : {}),
        ...(usageMeta ? { usageMeta } : {}),
        ...(queueReleaseToken !== undefined ? { queueReleaseToken } : {}),
      })
      this.deps.runSessions.delete(event.runId)
      this.deps.runUsageMeta.delete(event.runId)
    }
    let context: RunFinishedContext
    try {
      context = this.contextFor(event)
    } catch (error) {
      // 上下文构建异常（例如读取会话/委派元数据抛错）也纳入待补偿，而不是让
      // 终态永久卡在 processing 或拖垮其余运行。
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
        this.rememberPendingEvent(event)
        this.scheduleRecovery()
      }
      return {
        action: decision.action,
        notify: decision.action === 'process',
        status: failed.status,
        failedCritical: failed.failedCritical,
        failedOptional: failed.failedOptional,
        ...(failed.blockedCritical ? { blockedCritical: failed.blockedCritical } : {}),
      }
    }
    const steps = this.buildSteps(event, context)
    const result = this.coordinator.runSteps(event.runId, steps)
    if (result.status === 'settled') {
      if (event.runId) {
        const settledSession = this.sessionOf(event.runId)
        this.contexts.delete(event.runId)
        this.contextHints.delete(event.runId)
        this.pendingEvents.delete(event.runId)
        this.recoveryRounds.delete(event.runId)
        // 先解除结算中标记，再通知队列释放：否则 notifySettled 仍看到 settling。
        this.inFlightSessions.delete(event.runId)
        this.deps.onSettled?.(event.runId, settledSession)
        // 结算真正完成后才释放被阻塞的队列（统一入口，首次/补偿/手动均覆盖）。
        if (settledSession) this.deps.turnQueue?.notifySettled?.(settledSession)
      }
    } else if (event.runId) {
      this.rememberPendingEvent(event)
      this.scheduleRecovery()
    }
    return {
      action: decision.action,
      notify: decision.action === 'process',
      status: result.status,
      failedCritical: result.failedCritical,
      failedOptional: result.failedOptional,
      ...(result.blockedCritical ? { blockedCritical: result.blockedCritical } : {}),
    }
    } finally {
      if (event.runId) this.inFlightSessions.delete(event.runId)
    }
  }

  /** 某会话当前的终态结算状态（队列调度资格判断使用）。 */
  sessionSettlementState(sessionId: string): 'idle' | 'settling' | 'pending-recovery' {
    for (const pending of this.pendingEvents.values()) {
      if (pending.sessionId === sessionId) return 'pending-recovery'
    }
    for (const session of this.inFlightSessions.values()) {
      if (session === sessionId) return 'settling'
    }
    return 'idle'
  }

  /** 由 runId 还原所属会话（结算回调/诊断用）。 */
  sessionOf(runId: string): string | undefined {
    return (
      this.contexts.get(runId)?.sessionId ??
      this.contextHints.get(runId)?.sessionId ??
      this.pendingEvents.get(runId)?.sessionId
    )
  }

  /** 待恢复队列诊断（有界内存检查/测试用）。 */
  pendingStats(): {
    count: number
    totalChars: number
    maxChars: number
    rounds: Record<string, number>
  } {
    let totalChars = 0
    for (const event of this.pendingEvents.values()) {
      totalChars += pendingEventChars(event)
    }
    return {
      count: this.pendingEvents.size,
      totalChars,
      maxChars: this.pendingEventMaxChars,
      rounds: Object.fromEntries(this.recoveryRounds),
    }
  }

  /** 补偿所有待恢复的运行（可由定时器或外部诊断手动触发）。 */
  retryPending(): Array<{ runId: string; status?: 'settled' | 'pending-recovery' }> {
    const outcomes: Array<{ runId: string; status?: 'settled' | 'pending-recovery' }> = []
    for (const [runId, event] of [...this.pendingEvents.entries()]) {
      if (this.disposed) break
      if (!this.coordinator.has(runId)) {
        this.pruneOrphan(runId)
        continue
      }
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

  private rememberPendingEvent(event: RunFinishedEvent): void {
    if (!event.runId) return
    if (this.disposed) return
    this.pendingEvents.set(event.runId, boundPendingEvent(event, this.pendingEventMaxChars))
  }

  private pruneOrphan(runId: string): void {
    this.contexts.delete(runId)
    this.contextHints.delete(runId)
    this.pendingEvents.delete(runId)
    this.recoveryRounds.delete(runId)
  }

  /** 存在仍可自动重试的待恢复运行时才安排下一次定时器。 */
  private hasRecoverablePending(): boolean {
    if (this.maxAutoRecoveryRounds <= 0) return false
    for (const runId of this.pendingEvents.keys()) {
      if (!this.coordinator.has(runId)) continue
      if ((this.recoveryRounds.get(runId) ?? 0) < this.maxAutoRecoveryRounds) return true
    }
    return false
  }

  private scheduleRecovery(): void {
    if (this.disposed || this.autoRecoveryDelayMs <= 0) return
    if (this.recoveryTimer) return
    if (!this.hasRecoverablePending()) return
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      if (this.disposed) return
      for (const runId of [...this.pendingEvents.keys()]) {
        if (this.disposed) break
        if (!this.coordinator.has(runId)) {
          this.pruneOrphan(runId)
          continue
        }
        if (!this.hasRecoverablePending()) break
        const rounds = this.recoveryRounds.get(runId) ?? 0
        if (rounds >= this.maxAutoRecoveryRounds) continue
        this.recoveryRounds.set(runId, rounds + 1)
        const event = this.pendingEvents.get(runId)
        if (!event) continue
        const result = this.handle(event)
        if (result.status === 'settled') this.recoveryRounds.delete(runId)
      }
      // 只有仍有未耗尽重试预算的记录时才继续调度；全部耗尽/已恢复/已取消后
      // 不再空转定时器（待恢复记录仍保留在 coordinator.pendingRecovery() 可诊断，
      // 手动 retryPending() 仍然可用）。
      if (!this.disposed && this.hasRecoverablePending()) this.scheduleRecovery()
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
    if (batchSummary) {
      const c = batchSummary.counts
      const undelivered =
        c.unverified + c.conflictOrPartial + c.failed + c.cancelled + c.timeout + c.blocked
      if (undelivered > 0) {
        // 回写事件 outcome，让渲染层与 SessionLog 看到同一份子任务未完成证据。
        event.outcome = { ...(event.outcome ?? {
          toolFailureCount: 0,
          unresolvedFailures: 0,
          unresolvedTools: [],
          unresolvedDetails: [],
          verification: 'not-run' as const,
        }), childUndelivered: undelivered }
      }
    }
    const lifecycleStatus: 'done' | 'stopped' | 'failed' =
      event.status === 'done' ? 'done' : event.status === 'stopped' ? 'stopped' : 'failed'
    const turnStatus = event.status === 'running' ? 'failed' : event.status
    const boundTasks =
      sessionId && event.runId && this.deps.resolveTaskPlan
        ? this.deps.resolveTaskPlan(sessionId, event.runId)
        : []
    const planGoal = boundTasks.find((item) => item.goal?.trim())?.goal
    const delivery = this.deps.resolveTaskResult({
      status: lifecycleStatus,
      ...(event.outcome ? { outcome: event.outcome } : {}),
      text: event.text ?? '',
      changes: event.changes ?? [],
      ...(event.deliverables ? { deliverables: event.deliverables } : {}),
      ...(boundTasks.length > 0
        ? {
            taskPlan: boundTasks.map((item) => ({
              id: item.id,
              text: item.text,
              status: item.status,
              ...(item.blockReason ? { blockReason: item.blockReason } : {}),
            })),
            ...(planGoal ? { taskPlanGoal: planGoal } : {}),
          }
        : {}),
      // 结构化错误（Provider 重复生成/输出截断/网络中断）优先于正文：失败原因
      // 不再依赖被清空的技术错误文本，也不把中断误判为任务成功。
      ...(event.error ? { error: event.error } : {}),
      // 异常失败保留可读原因（例如运行时崩溃 text / 中断原因），避免调度/Worker 只看到泛化文案。
      ...(lifecycleStatus === 'failed'
        ? {
            failureReason:
              event.error?.message ?? (event.text?.trim() || undefined),
          }
        : {}),
    })
    const record = event.runId ? this.coordinator.get(event.runId) : undefined
    const context: RunFinishedContext = {
      ...(sessionId ? { sessionId } : {}),
      ...(session ? { session } : {}),
      ...(usageMeta ? { usageMeta } : {}),
      ...(hint?.queueReleaseToken !== undefined ? { queueReleaseToken: hint.queueReleaseToken } : {}),
      ...(record?.receivedAt !== undefined ? { receivedAt: record.receivedAt } : {}),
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
        run: () => {
          const childStatus = this.deps.delegation.handleRunFinished(event)
          if (childStatus) event.childStatus = childStatus
        },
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
            ...(event.error ? { error: event.error } : {}),
            ...(context.batchSummary ? { delegation: context.batchSummary } : {}),
          })
        },
      },
      {
        id: SETTLEMENT_STEP_IDS.turnQueue,
        critical: true,
        // 关键依赖：会话历史（turn/end）必须先持久化成功，才能释放下一轮自动派发。
        // 仅调换数组顺序不能保证这一点：runSteps 在步骤失败后仍会继续遍历独立步骤，
        // 这里用显式依赖让未满足依赖的步骤被 blocked 而不是提前执行。
        dependsOn: [SETTLEMENT_STEP_IDS.sessionLog],
        run: () => {
          if (!context.sessionId) return
          this.deps.turnQueue?.onRunFinished(
            context.sessionId,
            event.status === 'done' && !context.delivery.succeeded
              ? context.delivery.kind
              : context.turnStatus,
            {
              runId: event.runId,
              ...(context.queueReleaseToken !== undefined
                ? { releaseToken: context.queueReleaseToken }
                : {}),
              ...(context.receivedAt !== undefined ? { receivedAt: context.receivedAt } : {}),
            },
          )
        },
      },
    ]
  }
}

const MAX_PENDING_STEPS = 200
const MAX_PENDING_STEP_OUTPUT_CHARS = 2000
const MAX_PENDING_TEXT_CHARS = 64_000
const MAX_PENDING_CHANGE_DIFF_CHARS = 8000
const TRUNCATED_MARK = '\n…[待恢复事件已截断]'

function pendingEventChars(event: RunFinishedEvent): number {
  try {
    return JSON.stringify(event).length
  } catch {
    return 0
  }
}

function truncateChars(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, Math.max(0, limit))}${TRUNCATED_MARK}` : value
}

/**
 * 有界保留待恢复终态事件：长期失败记录不保存无限增长的正文/步骤输出。
 * 只在超过上限时做保底裁剪（保留结算必需的 runId/sessionId/status/outcome 等），
 * 并通过逐级收紧确保最终序列化长度受 maxChars 约束。
 */
function boundPendingEvent(event: RunFinishedEvent, maxChars: number): RunFinishedEvent {
  if (pendingEventChars(event) <= maxChars) return event
  const build = (textLimit: number, stepOutputLimit: number, stepLimit: number, diffLimit: number): RunFinishedEvent => {
    const steps = Array.isArray(event.steps)
      ? event.steps.slice(-stepLimit).map((step) => {
          const next: typeof step = { ...step }
          if (typeof step.output === 'string' && step.output.length > stepOutputLimit) {
            next.output = truncateChars(step.output, stepOutputLimit)
          }
          try {
            const inputText = JSON.stringify(step.input)
            if (typeof inputText === 'string' && inputText.length > stepOutputLimit) {
              next.input = truncateChars(inputText, stepOutputLimit)
            }
          } catch {
            // 不可序列化的输入不参与裁剪判断。
          }
          return next
        })
      : event.steps
    const changes = Array.isArray(event.changes)
      ? event.changes.map((change) =>
          typeof change.diff === 'string' && change.diff.length > diffLimit
            ? { ...change, diff: truncateChars(change.diff, diffLimit) }
            : change,
        )
      : event.changes
    const boundedError = event.error
      ? {
          ...event.error,
          ...(event.error.raw && event.error.raw.length > Math.max(512, Math.floor(maxChars * 0.2))
            ? { raw: truncateChars(event.error.raw, Math.max(512, Math.floor(maxChars * 0.2))) }
            : {}),
        }
      : undefined
    const bounded: RunFinishedEvent = {
      ...event,
      ...(typeof event.text === 'string' && event.text.length > textLimit
        ? { text: truncateChars(event.text, textLimit) }
        : {}),
      ...(Array.isArray(changes) ? { changes } : {}),
      ...(Array.isArray(steps) ? { steps } : {}),
      ...(boundedError ? { error: boundedError } : {}),
    }
    delete (bounded as { thinking?: string }).thinking
    return bounded
  }
  // 逐级收缩直到满足上限；即使仍无法满足，最后一档只保留最小结算必需字段。
  const scales: Array<[number, number, number, number]> = [
    [MAX_PENDING_TEXT_CHARS, MAX_PENDING_STEP_OUTPUT_CHARS, MAX_PENDING_STEPS, MAX_PENDING_CHANGE_DIFF_CHARS],
    [Math.max(512, Math.floor(maxChars * 0.35)), 512, Math.min(60, MAX_PENDING_STEPS), 1024],
    [Math.max(256, Math.floor(maxChars * 0.15)), 128, 12, 256],
    [Math.max(128, Math.floor(maxChars * 0.05)), 32, 2, 64],
  ]
  let bounded = event
  for (const [textLimit, outputLimit, stepLimit, diffLimit] of scales) {
    bounded = build(textLimit, outputLimit, stepLimit, diffLimit)
    if (pendingEventChars(bounded) <= maxChars) return bounded
  }
  // 极端情况（超大 outcome/usage 之外的自定义字段）：抛弃步骤与改动明细，仅保留核心字段。
  return {
    kind: event.kind,
    type: event.type,
    runId: event.runId,
    sessionId: event.sessionId,
    status: event.status,
    ...(event.text ? { text: truncateChars(event.text, Math.max(64, Math.floor(maxChars * 0.2))) } : {}),
    ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
    ...(event.finishedAt !== undefined ? { finishedAt: event.finishedAt } : {}),
    ...(event.outcome ? { outcome: event.outcome } : {}),
    // 结构化错误是结算/恢复的必要依据：即使极端裁剪也保留（raw 会被去掉）。
    ...(event.error
      ? { error: { ...event.error, ...(event.error.raw ? { raw: truncateChars(event.error.raw, 256) } : {}) } }
      : {}),
  }
}
