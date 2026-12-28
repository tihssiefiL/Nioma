/**
 * 运行进度与无响应诊断（第十六轮 P1）。
 *
 * 目标是把「看起来卡住」拆成可解释的阶段与时间戳，而不是用固定时长把长任务
 * 直接杀掉：
 * - 只被动消费已有运行时事件，不额外发模型请求、不轮询、不消耗 Token；
 * - 等待用户审批/提问不算模型卡死；
 * - 长时间构建/测试只要持续有工具/进度事件就不会被判为无进展；
 * - 诊断只产生可观测原因（stalledReason），不自动中止任务，恢复由用户控制。
 */

import type { RuntimeEvent } from '@nioma/protocol'

export type RunProgressPhase =
  | 'waiting-first-token'
  | 'model-reasoning'
  | 'model-streaming'
  | 'tool-running'
  | 'waiting-interaction'
  | 'waiting-subagent'
  | 'compacting'
  | 'verification'
  | 'network-retrying'
  | 'settling'
  | 'runtime-disconnected'

export interface RunProgressSnapshot {
  runId: string
  sessionId: string
  startedAt: number
  lastProgressAt: number
  lastModelEventAt?: number
  lastToolEventAt?: number
  currentPhase: RunProgressPhase
  currentTool?: string
  retryCount: number
  pendingInteraction?: string
  lastRuntimeHeartbeat?: number
  settledAt?: number
}

export interface RunStallDiagnosis {
  runId: string
  stalled: boolean
  stalledReason?: string
  phase: RunProgressPhase
}

export interface StallThresholds {
  /** 等待模型首字超过该时长才给出诊断（不自动中止）。 */
  firstTokenMs: number
  /** 流式/推理期间模型事件间隔超过该时长。 */
  modelGapMs: number
  /** 工具执行期间没有任何工具/进度事件超过该时长。 */
  toolGapMs: number
  /** 运行最久没有心跳（运行时失联判断）。 */
  heartbeatMs: number
  /** 终态结算长时间未完成。 */
  settlingMs: number
}

export const DEFAULT_STALL_THRESHOLDS: StallThresholds = {
  firstTokenMs: 90_000,
  modelGapMs: 120_000,
  toolGapMs: 600_000,
  heartbeatMs: 30_000,
  settlingMs: 30_000,
}

export class RunProgressTracker {
  private readonly runs = new Map<string, RunProgressSnapshot>()
  private heartbeatAt: number | undefined
  private readonly limit: number

  constructor(options: { limit?: number; now?: () => number } = {}) {
    this.limit = Math.max(16, options.limit ?? 512)
    this.heartbeatAt = (options.now ?? Date.now)()
  }

  /** 运行时进程仍存活的心跳（由事件/查询更新，不需要轮询定时器）。 */
  markRuntimeAlive(at: number = Date.now()): void {
    this.heartbeatAt = at
    for (const run of this.runs.values()) {
      if (run.currentPhase === 'runtime-disconnected') continue
      run.lastRuntimeHeartbeat = at
    }
  }

  markRuntimeLost(): void {
    this.heartbeatAt = undefined
    for (const run of this.runs.values()) {
      if (run.currentPhase === 'settling' || run.settledAt !== undefined) continue
      run.currentPhase = 'runtime-disconnected'
    }
  }

  observe(event: RuntimeEvent, now: number = Date.now()): void {
    if (event.type === 'run.started') {
      this.heartbeatAt = now
      this.runs.set(event.runId, {
        runId: event.runId,
        sessionId: event.sessionId,
        startedAt: event.startedAt ?? now,
        lastProgressAt: now,
        currentPhase: 'waiting-first-token',
        retryCount: 0,
        lastRuntimeHeartbeat: now,
      })
      this.trim()
      return
    }
    if (!('runId' in event) || typeof event.runId !== 'string' || !event.runId) return
    const run = this.runs.get(event.runId)
    if (!run) return
    // 已完整结算的运行不再被重复终态/后续事件污染。
    if (run.settledAt !== undefined) return
    run.lastProgressAt = now
    run.lastRuntimeHeartbeat = now
    this.heartbeatAt = now
    switch (event.type) {
      case 'run.delta':
        run.lastModelEventAt = now
        run.currentPhase = event.delta.type === 'thinking' ? 'model-reasoning' : 'model-streaming'
        break
      case 'run.tool': {
        run.lastToolEventAt = now
        run.currentTool = event.step.name
        if (event.step.status === 'running') {
          run.currentPhase = 'tool-running'
        } else if (event.step.status === 'ok' || event.step.status === 'error') {
          // 工具结束回到等待模型下一段输出；当前工具保留用于诊断最近一次工具。
          run.currentPhase = 'waiting-first-token'
        }
        break
      }
      case 'run.retry': {
        if (event.phase === 'start') {
          run.retryCount = Math.max(run.retryCount, event.attempt)
          run.currentPhase = 'network-retrying'
        } else if (run.currentPhase === 'network-retrying') {
          // 重试结束（成功继续输出或最终失败）：回到等待模型阶段，
          // 后续 delta/run.finished 会继续推进真实阶段。
          run.currentPhase = 'waiting-first-token'
        }
        break
      }
      case 'run.change':
      case 'run.usage':
      case 'run.snapshot':
        // 这些事件同样代表运行有进展；不改变当前阶段。
        break
      case 'interaction.requested':
        run.pendingInteraction = event.interaction.interactionId
        run.currentPhase = 'waiting-interaction'
        break
      case 'interaction.resolved':
        if (run.pendingInteraction === event.interactionId) run.pendingInteraction = undefined
        if (run.currentPhase === 'waiting-interaction') run.currentPhase = 'waiting-first-token'
        break
      case 'context.compacting':
        run.currentPhase = 'compacting'
        break
      case 'context.compacted':
        if (run.currentPhase === 'compacting') run.currentPhase = 'waiting-first-token'
        break
      case 'run.finished':
        run.currentPhase = 'settling'
        break
      default:
        break
    }
  }

  /** 显式标记进入终态结算/已结算（供主进程结算状态机调用）。 */
  markSettling(runId: string, now: number = Date.now()): void {
    const run = this.runs.get(runId)
    if (!run) return
    if (run.settledAt !== undefined) return
    run.currentPhase = 'settling'
    run.lastProgressAt = now
  }

  markSettled(runId: string, now: number = Date.now()): void {
    const run = this.runs.get(runId)
    if (!run) return
    // 幂等：重复终态/重复补偿不得改写首次结算完成时间，也不重新污染已结算状态。
    if (run.settledAt !== undefined) return
    run.currentPhase = 'settling'
    run.settledAt = now
    run.lastProgressAt = now
    // 已结算运行保留在诊断快照里（供最近一次崩溃/结算耗时核对），有界淘汰。
    this.trim(true)
  }

  markPhase(runId: string, phase: RunProgressPhase, now: number = Date.now()): void {
    const run = this.runs.get(runId)
    if (!run || run.settledAt !== undefined) return
    run.currentPhase = phase
    run.lastProgressAt = now
  }

  markRetrying(runId: string, attempt: number, now: number = Date.now()): void {
    const run = this.runs.get(runId)
    if (!run || run.settledAt !== undefined) return
    run.retryCount = Math.max(run.retryCount, attempt)
    run.currentPhase = 'network-retrying'
    run.lastProgressAt = now
  }

  get(runId: string): RunProgressSnapshot | undefined {
    const run = this.runs.get(runId)
    return run ? { ...run } : undefined
  }

  snapshots(activeOnly = true): RunProgressSnapshot[] {
    return [...this.runs.values()]
      .filter((run) => !activeOnly || run.settledAt === undefined)
      .map((run) => ({ ...run }))
  }

  diagnose(
    runId: string,
    now: number = Date.now(),
    thresholds: Partial<StallThresholds> = {},
  ): RunStallDiagnosis | undefined {
    const run = this.runs.get(runId)
    if (!run) return undefined
    return diagnoseRunProgress(run, now, thresholds, {
      runtimeHeartbeat: this.heartbeatAt,
    })
  }

  diagnoseAll(
    now: number = Date.now(),
    thresholds: Partial<StallThresholds> = {},
  ): RunStallDiagnosis[] {
    return this.snapshots(true)
      .map((run) => diagnoseRunProgress(run, now, thresholds, { runtimeHeartbeat: this.heartbeatAt }))
      .filter((item): item is RunStallDiagnosis => item !== undefined)
  }

  private trim(preferSettled = false): void {
    if (this.runs.size <= this.limit) return
    for (const [runId, run] of this.runs) {
      if (this.runs.size <= this.limit) break
      if (preferSettled && run.settledAt === undefined) continue
      this.runs.delete(runId)
    }
  }
}

export function diagnoseRunProgress(
  run: RunProgressSnapshot,
  now: number,
  thresholdsInput: Partial<StallThresholds> = {},
  context: { runtimeHeartbeat?: number } = {},
): RunStallDiagnosis {
  const thresholds = { ...DEFAULT_STALL_THRESHOLDS, ...thresholdsInput }
  const base = { runId: run.runId, phase: run.currentPhase }
  if (run.settledAt !== undefined) return { ...base, stalled: false }

  // 等待用户审批/提问不算模型卡死，也不因时长升级为异常。
  if (run.currentPhase === 'waiting-interaction' || run.pendingInteraction) {
    return { ...base, stalled: false }
  }
  // 压缩、自动验收、等待子 Agent 属于长耗时但明确在推进的阶段；只由各自超时管理。
  if (
    run.currentPhase === 'compacting' ||
    run.currentPhase === 'verification' ||
    run.currentPhase === 'waiting-subagent'
  ) {
    return { ...base, stalled: false }
  }
  if (run.currentPhase === 'runtime-disconnected') {
    return { ...base, stalled: true, stalledReason: 'runtime-unreachable' }
  }
  if (run.currentPhase === 'network-retrying') {
    // 自动重试等待期间不判定卡死；超过最大等待只给诊断原因。
    if (now - run.lastProgressAt > thresholds.modelGapMs) {
      return { ...base, stalled: true, stalledReason: 'retry-waiting-too-long' }
    }
    return { ...base, stalled: false }
  }
  if (run.currentPhase === 'settling') {
    if (now - run.lastProgressAt > thresholds.settlingMs) {
      return { ...base, stalled: true, stalledReason: 'settlement-pending' }
    }
    return { ...base, stalled: false }
  }
  if (run.currentPhase === 'tool-running') {
    if (now - run.lastProgressAt > thresholds.toolGapMs) {
      return { ...base, stalled: true, stalledReason: 'tool-no-output' }
    }
    return { ...base, stalled: false }
  }
  if (run.currentPhase === 'waiting-first-token') {
    const reference = run.lastModelEventAt ?? run.startedAt
    if (now - reference > thresholds.firstTokenMs) {
      return { ...base, stalled: true, stalledReason: 'waiting-first-token-timeout' }
    }
    return { ...base, stalled: false }
  }
  // model-reasoning / model-streaming
  const reference = run.lastModelEventAt ?? run.lastProgressAt
  if (now - reference > thresholds.modelGapMs) {
    return { ...base, stalled: true, stalledReason: 'model-stream-stalled' }
  }
  if (
    context.runtimeHeartbeat !== undefined &&
    context.runtimeHeartbeat !== null &&
    now - context.runtimeHeartbeat > thresholds.heartbeatMs &&
    now - run.lastProgressAt > Math.max(thresholds.heartbeatMs, thresholds.modelGapMs)
  ) {
    return { ...base, stalled: true, stalledReason: 'runtime-unreachable' }
  }
  return { ...base, stalled: false }
}
