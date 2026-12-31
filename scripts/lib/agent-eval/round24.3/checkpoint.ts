/**
 * Round 24.3 断点续跑与取消状态（v2：持久化完整累计预算、预留、未确认请求与停止原因）。
 *
 * 安全约束：
 * - 旧版 v1（缺少预算信息）或损坏 checkpoint 一律安全拒绝恢复；
 * - runId / Provider / 模型 / 价格 / 模式 / 场景 / 重复次数 / 预算配置指纹必须一致；
 * - 同一 runId 在评测状态目录内唯一对应一个规范化预算状态（checkpoint）与排他锁，
 *   自定义 checkpoint 路径不得绕过已有 run 预算；
 * - 发送请求前必须先原子写入 pending reservation；
 * - checkpoint 只保存进度与 usage/预算元数据，不保存提示词、响应正文或密钥。
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  runId: string
  token: string
  pid: number
  host: string
  stateDir: string
  runDir: string
  reclaimGuardPath: string
  acquiredAt: string
}

export const EVAL_STATE_DIR_ENV = 'NIOMA_EVAL_STATE_DIR'
export const RUN_ID_MAX_LENGTH = 64
export const RUN_LOCK_VERSION = 1 as const

const RUN_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** runId 合法字符/长度/路径安全校验：禁止路径分隔符、..、控制字符与保留名，防止路径穿越。 */
export function validateRunId(runId: unknown): string {
  if (typeof runId !== 'string' || runId.length === 0) {
    throw new Error('runId 不能为空，且必须是字符串')
  }
  if (runId.length > RUN_ID_MAX_LENGTH) {
    throw new Error(`runId 过长（最大 ${RUN_ID_MAX_LENGTH} 字符，实际 ${runId.length}）`)
  }
  if (runId.includes('..') || runId === '.' || runId.endsWith('.')) {
    throw new Error(`runId 含路径穿越或非法结尾：${runId}`)
  }
  if (!RUN_ID_REGEX.test(runId)) {
    throw new Error(`runId 含非法字符（仅允许字母/数字/._-，且必须以字母或数字开头）：${runId}`)
  }
  if (WINDOWS_RESERVED_NAME.test(runId)) {
    throw new Error(`runId 使用了系统保留名称：${runId}`)
  }
  return runId
}

/** 仓库根目录：以模块位置锚定，不依赖进程工作目录（防止不同 CWD 启动同一 runId 重新获得预算）。 */
export function evalRepoRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
}

/** 解析路径别名、相对段、符号链接（取最近已存在祖先做 realpath 后拼回剩余段）。 */
export function normalizeRealPath(target: string): string {
  if (typeof target !== 'string' || target.length === 0) {
    throw new Error('路径不能为空')
  }
  if (target.includes('\0')) {
    throw new Error('路径包含非法字符（NUL）')
  }
  const absolute = resolve(target)
  const segments: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync(current)
      return segments.length === 0 ? real : join(real, ...segments.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ELOOP') {
        throw new Error(`路径存在符号链接循环，拒绝使用：${target}`)
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) return absolute
      segments.push(basename(current))
      current = parent
    }
  }
}

/** 默认评测状态目录：仓库旁的 Nioma-doc 研究目录（模块锚定，与 CWD 无关）。 */
export function defaultEvalStateDir(): string {
  return normalizeRealPath(resolve(evalRepoRoot(), '../Nioma-doc/research/agent-eval/round24.3'))
}

/**
 * 解析评测状态目录。相对路径按仓库根目录锚定（不按 CWD），
 * 这样不同工作目录启动同一 runId 仍命中同一预算状态与排他锁。
 */
export function resolveEvalStateDir(
  configured?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = configured ?? env[EVAL_STATE_DIR_ENV]
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (typeof raw === 'string' && raw.length > 0 && trimmed.length === 0) {
    throw new Error('评测状态目录不能为空白')
  }
  if (trimmed.length > 0) {
    if (trimmed.includes('\0')) throw new Error('评测状态目录含非法字符')
    const anchored = isAbsolute(trimmed) ? trimmed : resolve(evalRepoRoot(), trimmed)
    return normalizeRealPath(anchored)
  }
  return defaultEvalStateDir()
}

export interface RunStatePaths {
  stateDir: string
  runsRoot: string
  runDir: string
  runId: string
  checkpointPath: string
  reportPath: string
  lockPath: string
  reclaimGuardPath: string
  bindingPath: string
}

/** runId 在评测状态目录内的规范化路径：checkpoint/report/lock 全部由 (stateDir, runId) 唯一决定。 */
export function resolveRunStatePaths(stateDir: string, runId: string): RunStatePaths {
  const id = validateRunId(runId)
  const canonicalStateDir = normalizeRealPath(stateDir)
  const runsRoot = join(canonicalStateDir, 'runs')
  const runDir = join(runsRoot, id)
  return {
    stateDir: canonicalStateDir,
    runsRoot,
    runDir,
    runId: id,
    checkpointPath: join(runDir, 'checkpoint.json'),
    reportPath: join(runDir, 'report.json'),
    lockPath: join(runDir, 'lock.json'),
    reclaimGuardPath: join(runDir, 'lock-reclaim'),
    bindingPath: join(runDir, 'run.json'),
  }
}

/**
 * 拒绝 run 状态目录/文件被符号链接替换或解析到其他位置，
 * 也拒绝 checkpoint/report/lock 指向目录。
 */
function lstatIfExists(target: string): import('node:fs').Stats | null {
  try {
    return lstatSync(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function assertRunPathsSafe(paths: RunStatePaths): void {
  const dirs: Array<[string, string]> = [
    ['runs 根目录', paths.runsRoot],
    ['run 状态目录', paths.runDir],
  ]
  for (const [label, target] of dirs) {
    // 使用 lstat：悬空符号链接也必须能被识别（existsSync 会跟随链接而漏判）。
    const stat = lstatIfExists(target)
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝：${label} 是符号链接（${target}），可能绕过 runId 与预算绑定`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`拒绝：${label} 不是目录（${target}）`)
    }
    const real = realpathSync(target)
    if (real !== target) {
      throw new Error(`拒绝：${label} 实际解析为 ${real}，与规范化路径 ${target} 不一致`)
    }
  }
  const files: Array<[string, string]> = [
    ['checkpoint', paths.checkpointPath],
    ['report', paths.reportPath],
    ['lock', paths.lockPath],
    ['run 绑定文件', paths.bindingPath],
  ]
  for (const [label, target] of files) {
    const stat = lstatIfExists(target)
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝：${label} 是符号链接（${target}），可能绕过 runId 与预算绑定`)
    }
    if (stat.isDirectory()) {
      throw new Error(`拒绝：${label} 指向目录（${target}）`)
    }
  }
  const guardStat = lstatIfExists(paths.reclaimGuardPath)
  if (guardStat) {
    if (guardStat.isSymbolicLink() || !guardStat.isDirectory()) {
      throw new Error(`拒绝：锁回收互斥路径不是目录或为符号链接（${paths.reclaimGuardPath}）`)
    }
  }
}

/** checkpoint / report / lock / 绑定文件路径两两不得相互覆盖。 */
export function assertRunPathsDistinct(paths: RunStatePaths): void {
  const entries: Array<[string, string]> = [
    ['checkpoint', paths.checkpointPath],
    ['report', paths.reportPath],
    ['lock', paths.lockPath],
    ['锁回收互斥目录', paths.reclaimGuardPath],
    ['run 绑定文件', paths.bindingPath],
  ]
  const seen = new Map<string, string>()
  for (const [label, target] of entries) {
    const normalized = normalizeRealPath(target)
    const existing = seen.get(normalized)
    if (existing) {
      throw new Error(`${label} 路径与 ${existing} 重叠（${normalized}），拒绝执行以避免相互覆盖`)
    }
    seen.set(normalized, label)
  }
}

/**
 * 校验调用方传入的 checkpoint 路径必须等于 runId 的规范化 checkpoint。
 * 防止同一 runId 通过更换 checkpoint 路径获得新的空预算状态。
 */
export function assertCheckpointBinding(paths: RunStatePaths, requestedCheckpointPath: string): void {
  const normalized = normalizeRealPath(requestedCheckpointPath)
  if (normalized !== normalizeRealPath(paths.checkpointPath)) {
    throw new Error(
      `checkpoint 路径与 runId 绑定不一致：runId=${paths.runId} 的规范化 checkpoint 只能是 ` +
        `${paths.checkpointPath}（收到 ${requestedCheckpointPath} → ${normalized}）。` +
        '同一 runId 不允许通过更换 checkpoint 路径重新获取预算；如需新预算请使用新的 runId。',
    )
  }
}

/** report 路径不得覆盖 checkpoint/lock/绑定文件，也不得指向其他 run 的状态目录。 */
export function assertReportPathBinding(paths: RunStatePaths, requestedReportPath: string): void {
  const normalized = normalizeRealPath(requestedReportPath)
  const reserved = new Map<string, string>([
    [normalizeRealPath(paths.checkpointPath), 'checkpoint'],
    [normalizeRealPath(paths.lockPath), 'lock'],
    [normalizeRealPath(paths.reclaimGuardPath), '锁回收互斥目录'],
    [normalizeRealPath(paths.bindingPath), 'run 绑定文件'],
  ])
  const collision = reserved.get(normalized)
  if (collision) {
    throw new Error(`report 路径 ${normalized} 与 ${collision} 重叠，拒绝执行以避免相互覆盖`)
  }
  if (
    normalized === normalizeRealPath(paths.runDir) ||
    normalized === normalizeRealPath(paths.runsRoot) ||
    normalized === normalizeRealPath(paths.stateDir)
  ) {
    throw new Error(`report 路径不得是目录：${normalized}`)
  }
  const runsPrefix = `${normalizeRealPath(paths.runsRoot)}${sep}`
  const runPrefix = `${normalizeRealPath(paths.runDir)}${sep}`
  if (normalized.startsWith(runsPrefix) && !normalized.startsWith(runPrefix)) {
    throw new Error(`report 路径不得指向其他 run 的状态目录：${normalized}`)
  }
}

function ensureRunBinding(paths: RunStatePaths): void {
  const record = {
    version: 1,
    runId: paths.runId,
    stateDir: paths.stateDir,
    checkpointFile: basename(paths.checkpointPath),
    createdAt: new Date().toISOString(),
  }
  const payload = JSON.stringify(record, null, 2)
  // 原子创建绑定文件（临时文件 + link），避免并发进程读到半写入内容误判为损坏。
  const tempPath = join(
    paths.runDir,
    `.run-binding-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  )
  let created = false
  let exists = false
  try {
    writeFileSync(tempPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    created = true
    try {
      linkSync(tempPath, paths.bindingPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        exists = true
      } else if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
        // 文件系统不支持硬链接：退化为 O_EXCL 直写。
        try {
          writeFileSync(paths.bindingPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
          return
        } catch (fallbackError) {
          if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') {
            exists = true
          } else {
            throw fallbackError
          }
        }
      } else {
        throw error
      }
    }
  } finally {
    if (created) {
      try {
        unlinkSync(tempPath)
      } catch {
        // ignore
      }
    }
  }
  if (!exists) return
  let existing: unknown
  try {
    existing = JSON.parse(readFileSync(paths.bindingPath, 'utf8'))
  } catch {
    throw new Error(
      `run 绑定文件损坏（${paths.bindingPath}）：拒绝继续，避免绕过 runId 与预算绑定。` +
        manualLockRecoveryInstructions(paths),
    )
  }
  const binding = existing as Partial<typeof record>
  if (!binding || binding.runId !== paths.runId) {
    throw new Error(
      `run 绑定文件 runId 不一致（期望 ${paths.runId}，实际 ${String(binding?.runId)}）：${paths.bindingPath}`,
    )
  }
  if (
    typeof binding.stateDir !== 'string' ||
    normalizeRealPath(binding.stateDir) !== paths.stateDir
  ) {
    throw new Error(
      `runId=${paths.runId} 已绑定到其他评测状态目录（${String(binding?.stateDir)}），` +
        `当前状态目录 ${paths.stateDir}：拒绝重新获取预算，请使用原状态目录或新的 runId`,
    )
  }
  if (binding.checkpointFile !== basename(paths.checkpointPath)) {
    throw new Error(
      `runId=${paths.runId} 的绑定 checkpoint 文件名不一致（期望 ${basename(paths.checkpointPath)}，实际 ${String(binding.checkpointFile)}）`,
    )
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

interface RunLockPayload {
  version: number
  runId: string
  token: string
  pid: number
  host: string
  stateDir: string
  acquiredAt: string
}

export type LockInspection =
  | { state: 'absent' }
  | { state: 'held'; pid: number; token: string }
  | { state: 'stale'; pid: number; token: string; ino: number; dev: number }
  | { state: 'unverifiable'; reason: string }

/** 只读检查锁状态：无法确认失效（损坏/空文件/其他主机/未知格式）一律返回 unverifiable，不删除。 */
export function inspectRunLock(paths: RunStatePaths): LockInspection {
  let stat
  try {
    stat = lstatSync(paths.lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' }
    return { state: 'unverifiable', reason: `无法读取锁文件状态：${messageOf(error)}` }
  }
  if (stat.isSymbolicLink()) return { state: 'unverifiable', reason: '锁路径是符号链接' }
  if (!stat.isFile()) return { state: 'unverifiable', reason: '锁路径不是普通文件' }
  if (stat.size === 0) {
    return { state: 'unverifiable', reason: '锁文件为空（0 字节），无法确认持锁进程与创建时机' }
  }
  let raw: string
  try {
    raw = readFileSync(paths.lockPath, 'utf8')
  } catch (error) {
    return { state: 'unverifiable', reason: `锁文件无法读取：${messageOf(error)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { state: 'unverifiable', reason: '锁文件内容不是合法 JSON（损坏或被外部写入）' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { state: 'unverifiable', reason: '锁文件结构非法' }
  }
  const payload = parsed as Partial<RunLockPayload>
  if (payload.version !== RUN_LOCK_VERSION) {
    return { state: 'unverifiable', reason: `未知锁格式版本：${String(payload.version)}` }
  }
  if (typeof payload.runId !== 'string' || payload.runId !== paths.runId) {
    return {
      state: 'unverifiable',
      reason: `锁文件 runId 与当前 run 不一致（期望 ${paths.runId}，实际 ${String(payload.runId)}）`,
    }
  }
  if (typeof payload.token !== 'string' || payload.token.length === 0) {
    return { state: 'unverifiable', reason: '锁文件缺少持有者 token' }
  }
  if (typeof payload.pid !== 'number' || !Number.isInteger(payload.pid) || payload.pid <= 0) {
    return { state: 'unverifiable', reason: `锁文件 pid 非法：${String(payload.pid)}` }
  }
  if (typeof payload.host !== 'string' || payload.host.length === 0) {
    return { state: 'unverifiable', reason: '锁文件缺少主机标识，无法确认持锁进程存活' }
  }
  if (payload.host !== hostname()) {
    return {
      state: 'unverifiable',
      reason: `锁由其他主机持有（${payload.host}），无法确认其存活状态`,
    }
  }
  const pid = payload.pid
  const token = payload.token
  if (pid === process.pid || isPidAlive(pid)) {
    return { state: 'held', pid, token }
  }
  return { state: 'stale', pid, token, ino: stat.ino, dev: stat.dev }
}

/** 无法安全自动回收时的人工恢复说明（不引导盲删存活锁）。 */
export function manualLockRecoveryInstructions(paths: RunStatePaths): string {
  return [
    `人工恢复步骤（runId=${paths.runId}）：`,
    '1) 确认没有该 runId 的评测进程仍在运行（ps -axo pid,command | grep round24.3）；',
    `2) 确认无进程后删除锁文件：rm -f '${paths.lockPath}'；`,
    `3) 若存在回收互斥目录，确认无进程后删除：rm -rf '${paths.reclaimGuardPath}'；`,
    `4) 不要删除 checkpoint（${paths.checkpointPath}）：续跑会把未确认预留按上界保守入账，不会重新获得预算；`,
    `5) 若绑定文件损坏，请核对 ${paths.bindingPath} 的 runId/stateDir 或改用新的 runId。`,
  ].join(' ')
}

function createLockFileAtomically(paths: RunStatePaths, payload: RunLockPayload): boolean {
  const tempPath = join(
    paths.runDir,
    `.lock-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  )
  let created = false
  try {
    writeFileSync(tempPath, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    created = true
    try {
      // 硬链接原子出现且内容完整：不存在“半写入锁”的观察窗口。
      linkSync(tempPath, paths.lockPath)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return false
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
        // 文件系统不支持硬链接：退化为 O_EXCL（原子占位；内容若半写入会被判为 unverifiable 并安全拒绝）。
        try {
          writeFileSync(paths.lockPath, JSON.stringify(payload), {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
          })
          return true
        } catch (fallbackError) {
          if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return false
          throw fallbackError
        }
      }
      throw error
    }
  } finally {
    if (created) {
      try {
        unlinkSync(tempPath)
      } catch {
        // ignore
      }
    }
  }
}

type ReclaimResult =
  | { status: 'reclaimed' }
  | { status: 'retry' }
  | { status: 'failed'; reason: string }

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

const ACQUIRE_MAX_ATTEMPTS = 12
const RECLAIM_GUARD_WAIT_ATTEMPTS = 12

/**
 * 回收已确认失效（同主机、可解析、PID 不存活）的遗留锁。
 * 通过 mkdir 回收互斥目录串行化回收者；进入互斥后重新检查锁的 token/inode/dev，
 * 避免检查后删除之间的竞争（不采用“等待固定时间后无条件删除”）。
 */
async function reclaimStaleLock(
  paths: RunStatePaths,
  observed: Extract<LockInspection, { state: 'stale' }>,
  sleep: (ms: number) => Promise<void>,
  waitAttempts: number,
): Promise<ReclaimResult> {
  let guardHeld = false
  for (let attempt = 0; attempt < waitAttempts; attempt += 1) {
    try {
      mkdirSync(paths.reclaimGuardPath, { mode: 0o700 })
      guardHeld = true
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') {
        return { status: 'failed', reason: `无法创建回收互斥目录：${messageOf(error)}` }
      }
      // 仅等待“正在回收的其他进程”完成，不做超时强删。
      await sleep(20 + attempt * 10)
    }
  }
  if (!guardHeld) {
    return {
      status: 'failed',
      reason: `回收互斥目录持续存在（${paths.reclaimGuardPath}），可能有其他进程正在回收或上次回收异常退出`,
    }
  }
  try {
    const current = inspectRunLock(paths)
    if (current.state === 'absent') return { status: 'retry' }
    if (current.state !== 'stale') return { status: 'retry' }
    if (
      current.token !== observed.token ||
      current.ino !== observed.ino ||
      current.dev !== observed.dev
    ) {
      return { status: 'retry' }
    }
    if (isPidAlive(current.pid)) {
      return { status: 'failed', reason: `持锁进程（pid=${current.pid}）在回收前恢复存活` }
    }
    unlinkSync(paths.lockPath)
    return { status: 'reclaimed' }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'retry' }
    return { status: 'failed', reason: `回收遗留锁失败：${messageOf(error)}` }
  } finally {
    try {
      rmdirSync(paths.reclaimGuardPath)
    } catch {
      // ignore
    }
  }
}

export interface AcquireRunLockOptions {
  sleep?: (ms: number) => Promise<void>
  maxAttempts?: number
  reclaimWaitAttempts?: number
}

/**
 * 获取同一 runId 的排他执行锁（按 stateDir + runId 规范化，不随 checkpoint 路径变化）。
 * - 锁文件原子创建（临时文件 + link，内容完整可见）；
 * - 活跃进程持锁：立即拒绝；
 * - 损坏/空文件/未知格式/其他主机：无法确认失效，安全拒绝并给人工恢复说明；
 * - 同主机且 PID 已退出的遗留锁：经回收互斥目录串行化、二次校验后回收。
 */
export async function acquireRunLock(
  paths: RunStatePaths,
  options: AcquireRunLockOptions = {},
): Promise<CheckpointLock> {
  const sleep = options.sleep ?? defaultSleep
  const maxAttempts = options.maxAttempts ?? ACQUIRE_MAX_ATTEMPTS
  const waitAttempts = options.reclaimWaitAttempts ?? RECLAIM_GUARD_WAIT_ATTEMPTS
  assertRunPathsSafe(paths)
  assertRunPathsDistinct(paths)
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 })
  assertRunPathsSafe(paths)
  ensureRunBinding(paths)
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const payload: RunLockPayload = {
    version: RUN_LOCK_VERSION,
    runId: paths.runId,
    token,
    pid: process.pid,
    host: hostname(),
    stateDir: paths.stateDir,
    acquiredAt: new Date().toISOString(),
  }
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (createLockFileAtomically(paths, payload)) {
      return {
        path: paths.lockPath,
        runId: paths.runId,
        token,
        pid: process.pid,
        host: payload.host,
        stateDir: paths.stateDir,
        runDir: paths.runDir,
        reclaimGuardPath: paths.reclaimGuardPath,
        acquiredAt: payload.acquiredAt,
      }
    }
    const inspection = inspectRunLock(paths)
    if (inspection.state === 'absent') continue
    if (inspection.state === 'held') {
      throw new Error(
        `同一 runId（${paths.runId}）已有进程持锁（pid=${inspection.pid}），禁止并发消费同一预算；` +
          '请等待该进程结束，不要手动删除存活进程的锁文件',
      )
    }
    if (inspection.state === 'unverifiable') {
      throw new Error(
        `无法确认 runId=${paths.runId} 的排他锁是否已失效，安全拒绝运行：${inspection.reason}。` +
          manualLockRecoveryInstructions(paths),
      )
    }
    const reclaimed = await reclaimStaleLock(paths, inspection, sleep, waitAttempts)
    if (reclaimed.status === 'failed') {
      throw new Error(
        `无法安全回收 runId=${paths.runId} 的遗留锁：${reclaimed.reason}。` +
          manualLockRecoveryInstructions(paths),
      )
    }
    // reclaimed / retry 都继续下一轮尝试（下一轮会重新检查锁状态）。
  }
  throw new Error(
    `无法获取 runId=${paths.runId} 的 checkpoint 排他锁（多次重试后仍被占用）。` +
      manualLockRecoveryInstructions(paths),
  )
}

/**
 * 释放锁：必须验证持有者身份（token + runId + pid + host）且 inode/dev 未被替换，才删除锁文件。
 * 非持有者调用为 no-op（不会删除他人的锁）。
 */
export function releaseRunLock(lock: CheckpointLock): void {
  try {
    let stat
    try {
      stat = lstatSync(lock.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (!stat.isFile()) return
    let parsed: Partial<RunLockPayload>
    try {
      parsed = JSON.parse(readFileSync(lock.path, 'utf8')) as Partial<RunLockPayload>
    } catch {
      return
    }
    if (
      parsed.version !== RUN_LOCK_VERSION ||
      parsed.token !== lock.token ||
      parsed.runId !== lock.runId ||
      parsed.pid !== lock.pid ||
      parsed.host !== lock.host
    ) {
      return
    }
    const after = lstatSync(lock.path)
    if (after.ino !== stat.ino || after.dev !== stat.dev) return
    unlinkSync(lock.path)
  } catch {
    // 释放失败不覆盖原始任务结果；遗留锁按 inspectRunLock/人工恢复步骤处理。
  }
}
