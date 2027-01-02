/**
 * Round 24.4.1.1：Round 24.4.2 共享请求前守卫与 checkpoint 安全打开。
 *
 * 真实执行与 dry-run 验收使用同一守卫实现：
 * - dry-run / 未授权 / 零凭据 / 禁止真实网络 / 预算耗尽 / 未确认预留 / checkpoint 不兼容
 *   任一条件成立时，在调用 fetch 之前拒绝；
 * - 正向对照只允许访问 127.0.0.1 的本地 Mock 边界，且 fetch 实现可计数、永不访问真实网络。
 */
import { existsSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import {
  acquireRunLock,
  createEmptyCheckpoint,
  loadCheckpoint,
  releaseRunLock,
  saveCheckpointAtomic,
  type CheckpointLock,
  type CheckpointMeta,
  type CheckpointState,
  type RunStatePaths,
} from '../round24.3/checkpoint'
export interface Round2442RealRunAuthorization {
  /** 真实模型执行显式授权（必须 true）。 */
  authorized: boolean
  /** 真实凭据可用（零凭据/零授权时绝不发请求）。 */
  credentialsAvailable: boolean
  /** 允许发起真实网络请求；dryRun 必须为 false。 */
  allowRealNetwork: boolean
}

export type GuardRejectionCategory =
  | 'checkpoint_incompatible'
  | 'dry_run'
  | 'authorization_missing'
  | 'authorization_denied'
  | 'credentials_missing'
  | 'network_forbidden'
  | 'budget_exceeded'
  | 'pending_reservation'

export interface PreRequestGuardInput {
  dryRun: boolean
  authorization?: Round2442RealRunAuthorization | undefined
  /** 预算守卫报告已超限（BudgetGuard.hasExceeded() 或 assertCanStartRequest 抛错）。 */
  budgetExceeded?: { exceeded: boolean; reason?: string | null } | undefined
  /** 尚未确认的预算预留数量（>0 时严格拒绝开启新请求）。 */
  pendingReservations?: number | undefined
  /** checkpoint 校验失败原因（不兼容/损坏）。 */
  checkpointError?: string | null | undefined
}

export interface PreRequestGuardResult {
  allowed: boolean
  category?: GuardRejectionCategory
  reason?: string
}

export class GuardRejectedError extends Error {
  readonly category: GuardRejectionCategory
  constructor(category: GuardRejectionCategory, message: string) {
    super(message)
    this.name = 'GuardRejectedError'
    this.category = category
  }
}

/** 与真实执行共用的请求前守卫（纯函数，便于单测）。 */
export function evaluatePreRequestGuard(input: PreRequestGuardInput): PreRequestGuardResult {
  if (input.checkpointError) {
    return {
      allowed: false,
      category: 'checkpoint_incompatible',
      reason: `checkpoint 不兼容：${input.checkpointError}`,
    }
  }
  if (input.dryRun) {
    return { allowed: false, category: 'dry_run', reason: 'dry-run 模式禁止调用真实模型' }
  }
  if (!input.authorization) {
    return {
      allowed: false,
      category: 'authorization_missing',
      reason: '缺少真实模型执行授权：拒绝发起请求',
    }
  }
  if (!input.authorization.authorized) {
    return {
      allowed: false,
      category: 'authorization_denied',
      reason: '未获得真实模型执行授权（authorized=false）：拒绝发起请求',
    }
  }
  if (!input.authorization.credentialsAvailable) {
    return {
      allowed: false,
      category: 'credentials_missing',
      reason: '缺少真实凭据（零凭据）：拒绝发起请求',
    }
  }
  if (!input.authorization.allowRealNetwork) {
    return { allowed: false, category: 'network_forbidden', reason: '未允许真实网络访问：拒绝发起请求' }
  }
  if (input.budgetExceeded?.exceeded) {
    return {
      allowed: false,
      category: 'budget_exceeded',
      reason: `预算已超出：${input.budgetExceeded.reason ?? 'unknown'}`,
    }
  }
  if ((input.pendingReservations ?? 0) > 0) {
    return {
      allowed: false,
      category: 'pending_reservation',
      reason: `存在 ${input.pendingReservations} 条未确认预算预留：拒绝开启新请求`,
    }
  }
  return { allowed: true }
}

export function assertGuardAllows(input: PreRequestGuardInput): void {
  const result = evaluatePreRequestGuard(input)
  if (!result.allowed) {
    throw new GuardRejectedError(result.category!, result.reason ?? '请求被守卫拒绝')
  }
}

export function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
  } catch {
    return false
  }
}

export interface CountingFetchSpy {
  fetchImpl: typeof fetch
  calls: Array<{ url: string; method: string }>
  count(): number
  reset(): void
}

/**
 * 可计数、永不访问真实网络的 fetch 实现。
 * 用于守卫拒绝断言（fetch 计数必须为 0）与本地 Mock 正向对照。
 */
export function createCountingFetchSpy(options: {
  /** 正向对照模式下返回合成响应；默认拒绝并抛错。 */
  respond?: (url: string, init?: RequestInit) => Response | Promise<Response>
  /** 若为 true，非 localhost URL 直接抛错（防止误触真实网络）。 */
  localOnly?: boolean
} = {}): CountingFetchSpy {
  const calls: Array<{ url: string; method: string }> = []
  const fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? 'GET'
    if (options.localOnly && !isLocalhostUrl(url)) {
      throw new Error(`counting fetch spy 仅允许 localhost，拒绝：${url}`)
    }
    calls.push({ url, method })
    if (options.respond) return options.respond(url, init)
    throw new Error(`counting fetch spy: 不应访问网络（${url}）`)
  }) as typeof fetch
  return {
    fetchImpl,
    calls,
    count: () => calls.length,
    reset: () => {
      calls.length = 0
    },
  }
}

/**
 * 真实执行共用的请求边界：先过守卫，再调用注入的 fetch；任何拒绝都不会触发 fetch。
 */
export async function guardedRequestFetch(input: {
  guard: PreRequestGuardInput
  fetchImpl: typeof fetch
  url: string
  init?: RequestInit
  /** 正向对照：仅允许 localhost（本地 Mock / 本地计量代理）。 */
  localOnly?: boolean
}): Promise<Response> {
  assertGuardAllows(input.guard)
  if (input.localOnly && !isLocalhostUrl(input.url)) {
    throw new GuardRejectedError('network_forbidden', `仅允许本地 Mock/代理地址：${input.url}`)
  }
  return input.fetchImpl(input.url, input.init)
}

export type CheckpointOpenMode = 'created' | 'resume_validated_readonly' | 'resume_validated_writable'

export interface CheckpointOpenSummary {
  mode: CheckpointOpenMode
  existed: boolean
  state: CheckpointState
  lockAcquired: boolean
  /** holdLock=true 时由调用方负责 releaseRunLock。 */
  lock: CheckpointLock | null
  preserved: {
    requests: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    costAmount: number | null
    pendingReservations: number
    completedTasks: number
    failedTasks: number
    stoppedReason: string | null
    exceededReason: string | null
  }
}

function summarizeCheckpoint(state: CheckpointState): CheckpointOpenSummary['preserved'] {
  const tasks = Object.values(state.tasks)
  return {
    requests: state.budget.requests,
    inputTokens: state.budget.inputTokens,
    outputTokens: state.budget.outputTokens,
    cacheReadTokens: state.budget.cacheReadTokens,
    cacheWriteTokens: state.budget.cacheWriteTokens,
    costAmount: state.budget.costAmount,
    pendingReservations: state.budget.pendingReservations.length,
    completedTasks: tasks.filter((task) => task.status === 'completed').length,
    failedTasks: tasks.filter((task) => task.status === 'failed').length,
    stoppedReason: state.budget.stoppedReason,
    exceededReason: state.budget.exceededReason,
  }
}

function assertMetaCompatible(state: CheckpointState, meta: CheckpointMeta): void {
  if (JSON.stringify(state.budgetLimits) !== JSON.stringify(meta.budgetLimits)) {
    throw new Error('checkpoint 预算上限/价格配置与当前运行不一致，拒绝恢复')
  }
  if (JSON.stringify(state.price) !== JSON.stringify(meta.price)) {
    throw new Error('checkpoint 价格配置与当前运行不一致，拒绝恢复')
  }
  if (state.modes.join(',') !== meta.modes.join(',')) {
    throw new Error('checkpoint 执行模式顺序与当前运行不一致，拒绝恢复')
  }
  if (state.scenarios.join(',') !== meta.scenarios.join(',')) {
    throw new Error('checkpoint 场景执行顺序与当前运行不一致，拒绝恢复')
  }
  if (state.repeat !== meta.repeat) {
    throw new Error('checkpoint 重复次数与当前运行不一致，拒绝恢复')
  }
}

/**
 * 安全打开/创建 checkpoint：
 * - 已存在：默认拒绝覆盖；显式 resume 时只读校验（dry-run）或持有运行锁恢复（真实执行）；
 *   任何不兼容/损坏都在写入前拒绝，原文件保持不变；
 * - 不存在：获取运行锁后二次确认不存在再原子创建，防止并发同 runId 双写。
 */
export async function openOrCreateCheckpoint(options: {
  paths: RunStatePaths
  meta: CheckpointMeta
  resume: boolean
  /** dry-run 模式即使显式 resume 也只读校验，不写回。 */
  readonly: boolean
  /** 真实执行：持锁直至本次运行结束（由调用方 releaseRunLock）。 */
  holdLock?: boolean
}): Promise<CheckpointOpenSummary> {
  const { paths, meta, resume, readonly } = options
  const holdLock = options.holdLock === true
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 })
  if (existsSync(paths.checkpointPath)) {
    if (!resume) {
      throw new Error(
        `runId=${meta.runId} 已存在 checkpoint；默认拒绝覆盖/重置预算（如确需恢复请显式 resume=true）`,
      )
    }
    const state = loadCheckpoint(paths.checkpointPath, meta)
    assertMetaCompatible(state, meta)
    if (readonly) {
      return {
        mode: 'resume_validated_readonly',
        existed: true,
        state,
        lockAcquired: false,
        lock: null,
        preserved: summarizeCheckpoint(state),
      }
    }
    const lock = await acquireRunLock(paths)
    try {
      // 持锁后重新读取，避免校验后被其他进程改写。
      const reloaded = loadCheckpoint(paths.checkpointPath, meta)
      assertMetaCompatible(reloaded, meta)
      if (!holdLock) releaseRunLock(lock)
      return {
        mode: 'resume_validated_writable',
        existed: true,
        state: reloaded,
        lockAcquired: true,
        lock: holdLock ? lock : null,
        preserved: summarizeCheckpoint(reloaded),
      }
    } catch (error) {
      releaseRunLock(lock)
      throw error
    }
  }
  const lock = await acquireRunLock(paths)
  try {
    if (existsSync(paths.checkpointPath)) {
      throw new Error(`runId=${meta.runId} 在创建期间被其他进程写入；拒绝覆盖`)
    }
    const state = createEmptyCheckpoint(meta)
    saveCheckpointAtomic(paths.checkpointPath, state)
    if (!holdLock) releaseRunLock(lock)
    return {
      mode: 'created',
      existed: false,
      state,
      lockAcquired: true,
      lock: holdLock ? lock : null,
      preserved: summarizeCheckpoint(state),
    }
  } catch (error) {
    releaseRunLock(lock)
    throw error
  }
}

export type { CheckpointLock }
