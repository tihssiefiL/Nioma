/**
 * Round 24.3 断点续跑与取消状态（v2：持久化完整累计预算、预留、未确认请求与停止原因）。
 *
 * 安全约束：
 * - 旧版 v1（缺少预算信息）或损坏 checkpoint 一律安全拒绝恢复；
 * - runId / Provider / 模型 / 价格 / 模式 / 场景 / 重复次数 / 预算配置指纹必须一致；
 * - 同一 runId 通过排他锁禁止多个进程同时消费同一预算；
 * - 发送请求前必须先原子写入 pending reservation；
 * - checkpoint 只保存进度与 usage/预算元数据，不保存提示词、响应正文或密钥。
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { BudgetGuard, type BudgetLimits, type PersistedBudgetState } from './budget'
import type { PriceConfig, ProviderKind } from './config'

export const CHECKPOINT_VERSION = 2 as const

export interface CheckpointTaskState {
  taskKey: string
  scenarioId: string
  mode: string
  repeatIndex: number
  status: 'completed' | 'failed' | 'cancelled' | 'budget_stopped'
  requests: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  goalAchieved: boolean | null
  failureReason: string | null
  updatedAt: string
}

export interface CheckpointMeta {
  runId: string
  provider: ProviderKind
  model: string
  configFingerprint: string
  budgetFingerprint: string
  budgetLimits: BudgetLimits
  price: PriceConfig | null
  modes: string[]
  scenarios: string[]
  repeat: number
}

export interface CheckpointState {
  version: typeof CHECKPOINT_VERSION
  runId: string
  provider: ProviderKind
  model: string
  configFingerprint: string
  budgetFingerprint: string
  modes: string[]
  scenarios: string[]
  repeat: number
  price: PriceConfig | null
  budgetLimits: BudgetLimits
  budget: PersistedBudgetState
  updatedAt: string
  tasks: Record<string, CheckpointTaskState>
}

export function emptyBudgetState(price: PriceConfig | null): PersistedBudgetState {
  return {
    version: 1,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usageUnavailableRequests: 0,
    costAmount: price === null ? null : 0,
    costIncomplete: false,
    costCurrency: price?.currency ?? null,
    exceededReason: null,
    stoppedReason: null,
    pendingReservations: [],
  }
}

export function createEmptyCheckpoint(meta: CheckpointMeta): CheckpointState {
  return {
    version: CHECKPOINT_VERSION,
    runId: meta.runId,
    provider: meta.provider,
    model: meta.model,
    configFingerprint: meta.configFingerprint,
    budgetFingerprint: meta.budgetFingerprint,
    modes: [...meta.modes],
    scenarios: [...meta.scenarios],
    repeat: meta.repeat,
    price: meta.price ? { ...meta.price } : null,
    budgetLimits: { ...meta.budgetLimits },
    budget: emptyBudgetState(meta.price),
    updatedAt: new Date().toISOString(),
    tasks: {},
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}

function validateTaskEntry(key: string, task: unknown): void {
  if (!task || typeof task !== 'object') {
    throw new Error(`checkpoint 任务状态损坏：${key}`)
  }
  const entry = task as Partial<CheckpointTaskState>
  if (entry.taskKey !== key || typeof entry.scenarioId !== 'string' || typeof entry.mode !== 'string') {
    throw new Error(`checkpoint 任务状态字段无效：${key}`)
  }
  if (!Number.isInteger(entry.repeatIndex) || (entry.repeatIndex ?? -1) < 0) {
    throw new Error(`checkpoint 任务 repeatIndex 无效：${key}`)
  }
  if (!['completed', 'failed', 'cancelled', 'budget_stopped'].includes(String(entry.status))) {
    throw new Error(`checkpoint 任务状态值无效：${key}`)
  }
}

export function validateCheckpointState(state: unknown, meta: CheckpointMeta): CheckpointState {
  if (!state || typeof state !== 'object') {
    throw new Error('checkpoint 内容无效')
  }
  const raw = state as Record<string, unknown>
  if (raw.version === 1) {
    throw new Error('检测到旧版 v1 checkpoint（缺少累计预算与未确认预留信息），拒绝恢复以避免预算重置')
  }
  if (raw.version !== CHECKPOINT_VERSION) {
    throw new Error(`checkpoint 版本不兼容：${String(raw.version)}，拒绝恢复`)
  }
  const parsed = raw as unknown as Partial<CheckpointState>
  if (parsed.runId !== meta.runId) {
    throw new Error(`checkpoint runId 不一致（期望 ${meta.runId}，实际 ${String(parsed.runId)}），拒绝混用进度`)
  }
  if (parsed.provider !== meta.provider) {
    throw new Error('checkpoint Provider 与当前配置不一致，拒绝恢复')
  }
  if (parsed.model !== meta.model) {
    throw new Error('checkpoint 模型与当前配置不一致，拒绝恢复')
  }
  if (parsed.configFingerprint !== meta.configFingerprint) {
    throw new Error('checkpoint 配置指纹不一致（模式/场景/价格/预算等），拒绝恢复')
  }
  if (parsed.budgetFingerprint !== meta.budgetFingerprint) {
    throw new Error('checkpoint 预算指纹不一致，拒绝恢复')
  }
  if (canonical(parsed.modes) !== canonical(meta.modes)) {
    throw new Error('checkpoint 模式列表与当前配置不一致，拒绝恢复')
  }
  if (canonical(parsed.scenarios) !== canonical(meta.scenarios)) {
    throw new Error('checkpoint 场景列表与当前配置不一致，拒绝恢复')
  }
  if (parsed.repeat !== meta.repeat) {
    throw new Error('checkpoint repeat 与当前配置不一致，拒绝恢复')
  }
  if (canonical(parsed.price) !== canonical(meta.price)) {
    throw new Error('checkpoint 价格配置与当前配置不一致，拒绝恢复')
  }
  if (canonical(parsed.budgetLimits) !== canonical(meta.budgetLimits)) {
    throw new Error('checkpoint 预算配置与当前配置不一致，拒绝恢复')
  }
  if (!parsed.budget || typeof parsed.budget !== 'object') {
    throw new Error('checkpoint 缺少预算状态（缺少累计消耗/预留/停止原因），拒绝恢复')
  }
  // 复用 BudgetGuard 校验预算字段与预留记录的有限性/非负/一致性。
  try {
    new BudgetGuard(meta.budgetLimits, parsed.budget)
  } catch (error) {
    throw new Error(
      `checkpoint 预算状态损坏或非法：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed.tasks || typeof parsed.tasks !== 'object' || Array.isArray(parsed.tasks)) {
    throw new Error('checkpoint tasks 字段损坏')
  }
  for (const [key, task] of Object.entries(parsed.tasks)) {
    validateTaskEntry(key, task)
  }
  return parsed as CheckpointState
}

export function taskKey(scenarioId: string, mode: string, repeatIndex: number): string {
  return `${scenarioId}:${mode}:${repeatIndex}`
}

export function loadCheckpoint(path: string, meta: CheckpointMeta): CheckpointState {
  if (!existsSync(path)) {
    return createEmptyCheckpoint(meta)
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(
      `checkpoint 无法读取：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('checkpoint JSON 损坏，拒绝恢复')
  }
  return validateCheckpointState(parsed, meta)
}

export function saveCheckpointAtomic(path: string, state: CheckpointState): void {
  if (state.version !== CHECKPOINT_VERSION) {
    throw new Error('拒绝写入非 v2 checkpoint')
  }
  if (!state.budget || typeof state.budget !== 'object') {
    throw new Error('拒绝写入缺少预算状态的 checkpoint')
  }
  mkdirSync(dirname(path), { recursive: true })
  const tempPath = `${path}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`
  state.updatedAt = new Date().toISOString()
  const payload = `${JSON.stringify(state, null, 2)}\n`
  let fd: number | null = null
  try {
    fd = openSync(tempPath, 'w', 0o600)
    writeSync(fd, payload, null, 'utf8')
    try {
      fsyncSync(fd)
    } catch {
      // 某些文件系统不支持 fsync；写入 + rename 仍保持原子替换。
    }
    closeSync(fd)
    fd = null
    renameSync(tempPath, path)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // ignore
    }
    throw error
  }
}

export function isTaskCompleted(state: CheckpointState, key: string): boolean {
  return state.tasks[key]?.status === 'completed'
}

export function recordTaskState(state: CheckpointState, entry: CheckpointTaskState): void {
  state.tasks[entry.taskKey] = entry
}

export interface CheckpointLock {
  path: string
  token: string
  runId: string
  pid: number
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

/**
 * 获取同一 runId 的排他执行锁。若发现死进程遗留锁自动回收；
 * 活跃进程持锁时立即拒绝（防止并发消费同一预算）。
 */
export function acquireCheckpointLock(checkpointPath: string, runId: string): CheckpointLock {
  mkdirSync(dirname(checkpointPath), { recursive: true })
  const lockPath = `${checkpointPath}.lock`
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const payload = JSON.stringify({
    pid: process.pid,
    runId,
    token,
    acquiredAt: new Date().toISOString(),
  })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      return { path: lockPath, token, runId, pid: process.pid }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      let existing: { pid?: number; token?: string; runId?: string } | null = null
      try {
        existing = JSON.parse(readFileSync(lockPath, 'utf8')) as {
          pid?: number
          token?: string
          runId?: string
        }
      } catch {
        existing = null
      }
      if (existing && typeof existing.pid === 'number' && isPidAlive(existing.pid)) {
        throw new Error(
          `同一 runId（${runId}）已有进程持锁（pid=${existing.pid}），禁止并发消费同一预算`,
        )
      }
      // 死进程/损坏锁：回收后重试。
      try {
        unlinkSync(lockPath)
      } catch {
        // 另一个进程可能已回收；继续重试 wx。
      }
    }
  }
  throw new Error(`无法获取 runId=${runId} 的 checkpoint 排他锁`)
}

export function releaseCheckpointLock(lock: CheckpointLock): void {
  try {
    if (!existsSync(lock.path)) return
    const raw = readFileSync(lock.path, 'utf8')
    const existing = JSON.parse(raw) as { token?: string }
    if (existing.token === lock.token) {
      unlinkSync(lock.path)
    }
  } catch {
    // 释放失败不覆盖原始任务结果；锁文件会在进程退出/pid 失效后被回收。
  }
}
