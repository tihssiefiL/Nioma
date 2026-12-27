import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EncryptedStore } from './encrypted-store'
import { KeyError, type FileKeyProvider } from './key-provider'
import {
  assertGenerationName,
  assertSafeRelativePath,
  pathKind,
  sha256Hex,
  writeJsonAtomicDurable,
  writeFileAtomicDurable,
} from './durable-fs'
import {
  readFilesRecursive,
  summarizeFileMap,
  type LegacyFileMap,
  type StorageSummary,
} from './synthetic'

/**
 * 旧数据迁移原型（M9 第二轮：可靠性、异常恢复与状态机治理）。
 *
 * 仅用于隔离临时目录与合成数据，不接入生产默认路径。
 *
 * 状态与约束：
 * - 权威来源只有 legacy（原始明文目录）与 encrypted（已校验的加密代目录）二者之一；
 *   无法判断时为 unknown，绝不自动创建新的权威空数据。
 * - 迁移只读源目录，写入独立代目录 `gen-<id>`；代目录带 generation.json 清单，
 *   包含迁移编号、实例、格式版本、文件哈希与语义摘要。
 * - `verifiedAt` 仅作为历史记录，任何 completed/switching 重入都必须重新验证
 *   代目录实际存在、清单一致、密文/明文字节与业务语义一致、密钥可用。
 * - 状态丢失或损坏时只做只读诊断与显式恢复（adoptGeneration），不创建空代目录，
 *   不覆盖损坏状态文件。
 * - 明文备份清理仅针对确定属于该次迁移的原始快照，逐文件校验内容/类型/身份；
 *   内容变化、新增文件、软链接、目录替换或并发写入时拒绝删除并保留进度。
 * - 迁移/清理由独占锁串行化；崩溃后的残留锁按 PID 存活与时间判定，可自动回收。
 */

export type MigrationState =
  | 'not-started'
  | 'preparing'
  | 'copying'
  | 'verifying'
  | 'switching'
  | 'completed'
  | 'interrupted'
  | 'rollback-required'
  | 'failed'
  | 'recovery-required'
  | 'data-incomplete'
  | 'key-unavailable'

export type LifecycleStatus =
  | 'fresh-install'
  | 'legacy-active'
  | 'migration-preparing'
  | 'migration-copying'
  | 'migration-verifying'
  | 'migration-switching'
  | 'encrypted-active'
  | 'interrupted'
  | 'key-unavailable'
  | 'recovery-required'
  | 'rollback-required'
  | 'unsupported-version'
  | 'data-incomplete'
  | 'backup-cleanup-pending'

export const MIGRATION_STATE_VERSION = 1
const STATE_FILE = 'migration-state.json'
const GENERATION_MANIFEST = 'generation.json'
const LOCK_FILE = '.migration.lock'
const SUPPORTED_FORMAT_VERSION = 1

export type MigrationErrorCode =
  | 'FORMAT_UNSUPPORTED'
  | 'DISK_FULL'
  | 'USER_CANCELLED'
  | 'SOURCE_CHANGED'
  | 'SOURCE_UNAVAILABLE'
  | 'VERIFY_FAILED'
  | 'KEY_UNAVAILABLE'
  | 'KEY_DENIED'
  | 'KEY_MISSING'
  | 'UNREGISTERED_ENCRYPTED_DATA'
  | 'ROLLBACK_UNAVAILABLE'
  | 'INTERRUPTED'
  | 'STATE_CORRUPT'
  | 'STATE_EXISTS'
  | 'RECOVERY_REQUIRED'
  | 'GENERATION_MISSING'
  | 'GENERATION_MISMATCH'
  | 'DATA_INCOMPLETE'
  | 'LOCKED'
  | 'CLEANUP_CONFLICT'
  | 'CLEANUP_INTERRUPTED'

export class StorageMigrationError extends Error {
  readonly code: MigrationErrorCode
  constructor(code: MigrationErrorCode, message: string) {
    super(message)
    this.name = 'StorageMigrationError'
    this.code = code
  }
}

export interface MigrationFileProgress {
  relPath: string
  bytes: number
  plaintextSha256: string
  ciphertextSha256: string
  status: 'copied' | 'verified'
}

export interface PlaintextBackupState {
  retained: boolean
  cleanedAt?: number
  status?: 'retained' | 'cleaning' | 'cleaned' | 'partial'
  cleanedFiles?: string[]
  error?: string
}

export interface MigrationStateFile {
  version: number
  state: MigrationState
  migrationId: string
  formatVersion: number
  instanceId: string
  generation: string
  active: 'legacy' | 'encrypted' | 'unknown'
  startedAt: number
  updatedAt: number
  totalBytes: number
  copiedBytes: number
  semanticHash?: string
  verifiedAt?: number
  files: Record<string, MigrationFileProgress>
  damagedFiles: string[]
  error?: { code: string; message: string }
  plaintextBackup: PlaintextBackupState
}

export interface GenerationManifest {
  version: 1
  migrationId: string
  generation: string
  instanceId: string
  formatVersion: number
  status: 'copying' | 'complete'
  createdAt: number
  completedAt?: number
  semanticHash: string
  files: Record<
    string,
    { bytes: number; plaintextSha256: string; ciphertextSha256: string }
  >
}

export interface MigrationHooks {
  /** 关键检查点回调（仅测试用；真实进程崩溃夹具据此退出子进程）。 */
  onCheckpoint?: (point: string, detail?: number) => void
  /** 清理前/删除后钩子（仅测试用于注入竞态与中断）。 */
  beforeCleanupDelete?: (rel: string) => void
  afterCleanupDelete?: (rel: string) => void
}

export interface MigrationOptions {
  sourceDir: string
  encryptedRoot: string
  provider: FileKeyProvider
  now?: () => number
  availableDiskBytes?: number
  failAfterCopiedFiles?: number
  crashAfterCopiedFiles?: number
  crashAtState?: MigrationState
  signal?: { aborted: boolean }
  hooks?: MigrationHooks
  /** 残留锁判定为过期的时间（毫秒，默认 60s；测试可设 0）。 */
  lockStaleMs?: number
}

export interface MigrationResult {
  state: MigrationState
  active: 'legacy' | 'encrypted' | 'unknown'
  migrationId: string
  generation: string
  summary?: StorageSummary
  error?: { code: string; message: string }
  lifecycle?: LifecycleStatus
  detectedGenerations?: string[]
  detectedGenerationsComplete?: string[]
  requiresConfirmation?: boolean
  autoRecoverable?: boolean
  authoritative?: 'legacy' | 'encrypted' | 'unknown'
}

class SimulatedCrashError extends Error {}

function sha256(data: Buffer | string): string {
  return sha256Hex(data)
}

function hashSummary(summary: StorageSummary): string {
  return sha256(JSON.stringify(summary))
}

const VALID_STATES: ReadonlySet<string> = new Set([
  'not-started',
  'preparing',
  'copying',
  'verifying',
  'switching',
  'completed',
  'interrupted',
  'rollback-required',
  'failed',
  'recovery-required',
  'data-incomplete',
  'key-unavailable',
])

function validateStateShape(value: unknown): MigrationStateFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态文件结构无效')
  }
  const state = value as Partial<MigrationStateFile>
  if (typeof state.state !== 'string' || !VALID_STATES.has(state.state)) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态值无效')
  }
  if (typeof state.migrationId !== 'string' || !/^[a-z0-9-]{4,64}$/i.test(state.migrationId)) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移编号无效')
  }
  if (typeof state.instanceId !== 'string' || state.instanceId.length === 0) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态缺少安装实例标识')
  }
  if (
    state.active !== 'legacy' &&
    state.active !== 'encrypted' &&
    state.active !== 'unknown'
  ) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态权威来源无效')
  }
  if (state.formatVersion !== SUPPORTED_FORMAT_VERSION) {
    throw new StorageMigrationError('FORMAT_UNSUPPORTED', '迁移数据格式版本不受支持')
  }
  try {
    assertGenerationName(state.generation)
  } catch {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态中的加密代目录名称无效')
  }
  if (!state.files || typeof state.files !== 'object' || Array.isArray(state.files)) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态文件清单无效')
  }
  for (const [rel, progress] of Object.entries(state.files)) {
    try {
      assertSafeRelativePath(rel, '迁移状态文件路径')
    } catch {
      throw new StorageMigrationError('STATE_CORRUPT', '迁移状态包含非法文件路径')
    }
    if (
      !progress ||
      typeof progress !== 'object' ||
      typeof progress.bytes !== 'number' ||
      typeof progress.plaintextSha256 !== 'string' ||
      typeof progress.ciphertextSha256 !== 'string' ||
      (progress.status !== 'copied' && progress.status !== 'verified')
    ) {
      throw new StorageMigrationError('STATE_CORRUPT', `迁移状态文件记录无效：${rel}`)
    }
  }
  if (!Array.isArray(state.damagedFiles)) {
    state.damagedFiles = []
  }
  if (
    !state.plaintextBackup ||
    typeof state.plaintextBackup !== 'object' ||
    typeof state.plaintextBackup.retained !== 'boolean'
  ) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态缺少明文备份记录')
  }
  if (
    typeof state.startedAt !== 'number' ||
    typeof state.updatedAt !== 'number' ||
    typeof state.totalBytes !== 'number' ||
    typeof state.copiedBytes !== 'number'
  ) {
    throw new StorageMigrationError('STATE_CORRUPT', '迁移状态计数字段无效')
  }
  return state as MigrationStateFile
}

type InspectOutcome =
  | { kind: 'missing' }
  | { kind: 'ok'; state: MigrationStateFile }
  | { kind: 'corrupt'; message: string }
  | { kind: 'unsupported'; message: string }

type GenerationCheck =
  | {
      ok: true
      summary: StorageSummary
      decrypted: LegacyFileMap
    }
  | {
      ok: false
      reason: 'missing' | 'incomplete' | 'corrupt' | 'mismatch' | 'key-unavailable'
      code: MigrationErrorCode
      message: string
    }

export interface LifecycleDecision {
  lifecycle: LifecycleStatus
  authoritative: 'legacy' | 'encrypted' | 'unknown'
  currentState: MigrationState | null
  readableDirs: string[]
  writableDirs: string[]
  canMigrate: boolean
  canSwitch: boolean
  canRollback: boolean
  canCleanupBackup: boolean
  requiresUserConfirmation: boolean
  autoRecoverable: boolean
  failurePreservesOriginal: true
  reason: string
}

export class StorageMigrator {
  private readonly sourceDir: string
  private readonly encryptedRoot: string
  private readonly provider: FileKeyProvider
  private readonly now: () => number
  private readonly statePath: string
  private readonly lockPath: string
  private copiedCount = 0
  private readonly options: MigrationOptions

  constructor(options: MigrationOptions) {
    this.options = options
    this.sourceDir = options.sourceDir
    this.encryptedRoot = options.encryptedRoot
    this.provider = options.provider
    this.now = options.now ?? Date.now
    this.statePath = join(this.encryptedRoot, STATE_FILE)
    this.lockPath = join(this.encryptedRoot, LOCK_FILE)
  }

  private checkpoint(point: string, detail?: number): void {
    this.options.hooks?.onCheckpoint?.(point, detail)
  }

  private inspectDetailed(): InspectOutcome {
    const kind = pathKind(this.statePath)
    if (kind === 'missing') return { kind: 'missing' }
    if (kind !== 'file') {
      return { kind: 'corrupt', message: '迁移状态路径不是普通文件' }
    }
    let raw: string
    try {
      raw = readFileSync(this.statePath, 'utf8')
    } catch {
      return { kind: 'corrupt', message: '迁移状态文件不可读' }
    }
    if (raw.trim() === '') return { kind: 'corrupt', message: '迁移状态文件为空' }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { kind: 'corrupt', message: '迁移状态文件 JSON 损坏' }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'corrupt', message: '迁移状态文件结构无效' }
    }
    const version = (parsed as { version?: unknown }).version
    if (version !== MIGRATION_STATE_VERSION) {
      return {
        kind: 'unsupported',
        message: `不支持的迁移状态版本：${String(version)}（原数据保持不变）`,
      }
    }
    try {
      return { kind: 'ok', state: validateStateShape(parsed) }
    } catch (error) {
      if (error instanceof StorageMigrationError && error.code === 'FORMAT_UNSUPPORTED') {
        return { kind: 'unsupported', message: error.message }
      }
      return {
        kind: 'corrupt',
        message: error instanceof Error ? error.message : '迁移状态文件无效',
      }
    }
  }

  inspect(): MigrationStateFile | null {
    const outcome = this.inspectDetailed()
    if (outcome.kind === 'missing') return null
    if (outcome.kind === 'ok') return outcome.state
    throw new StorageMigrationError(
      outcome.kind === 'unsupported' ? 'FORMAT_UNSUPPORTED' : 'STATE_CORRUPT',
      outcome.message,
    )
  }

  private persist(state: MigrationStateFile): void {
    state.updatedAt = this.now()
    writeJsonAtomicDurable(this.statePath, state)
  }

  private maybeCrash(state: MigrationState): void {
    if (this.options.crashAtState && state === this.options.crashAtState) {
      this.options.crashAtState = undefined
      throw new SimulatedCrashError(`模拟崩溃于状态 ${state}`)
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    mkdirSync(this.encryptedRoot, { recursive: true, mode: 0o700 })
    const token = randomUUID()
    const staleMs = this.options.lockStaleMs ?? 60_000
    let acquired = false
    // 独占创建锁文件（wx）；已存在则判定存活/过期。
    for (let attempt = 0; attempt < 3 && !acquired; attempt += 1) {
      try {
        const fd = openSync(this.lockPath, 'wx', 0o600)
        try {
          const payload = Buffer.from(
            JSON.stringify({ pid: process.pid, token, acquiredAt: this.now() }),
            'utf8',
          )
          writeSync(fd, payload)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        acquired = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const existing = this.readLockInfo()
        if (!existing || this.isStaleLock(existing, staleMs)) {
          try {
            // 只删除仍然是同一份过期锁；避免误删刚被别的进程替换的新锁。
            const currentRaw = existsSync(this.lockPath)
              ? readFileSync(this.lockPath, 'utf8')
              : ''
            if (existing && currentRaw !== existing.raw) continue
            if (currentRaw === '' || existing) unlinkSync(this.lockPath)
          } catch {
            /* 另一个进程可能已释放锁，重试独占创建 */
          }
          continue
        }
        throw new StorageMigrationError(
          'LOCKED',
          `已有迁移或清理操作正在进行（pid=${existing.pid}），请稍后重试`,
        )
      }
    }
    if (!acquired) {
      throw new StorageMigrationError('LOCKED', '无法获得迁移锁，请稍后重试')
    }
    try {
      return await fn()
    } finally {
      try {
        const current = this.readLockInfo()
        if (current && current.token === token) unlinkSync(this.lockPath)
      } catch {
        /* 锁可能已被判定过期并回收 */
      }
    }
  }

  private readLockInfo(): { pid: number; token: string; acquiredAt: number; raw: string } | null {
    try {
      const raw = readFileSync(this.lockPath, 'utf8')
      const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown; acquiredAt?: unknown }
      if (
        typeof parsed.pid !== 'number' ||
        typeof parsed.token !== 'string' ||
        typeof parsed.acquiredAt !== 'number'
      ) {
        return null
      }
      return { pid: parsed.pid, token: parsed.token, acquiredAt: parsed.acquiredAt, raw }
    } catch {
      return null
    }
  }

  private isStaleLock(
    lock: { pid: number; token: string; acquiredAt: number },
    staleMs: number,
  ): boolean {
    if (lock.pid === process.pid) return false
    try {
      process.kill(lock.pid, 0)
      return this.now() - lock.acquiredAt > staleMs
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return true
      // EPERM 表示进程存在但无权发信号：仍视为存活。
      return this.now() - lock.acquiredAt > staleMs
    }
  }

  private readSourceSnapshot(): { exists: boolean; files: LegacyFileMap } {
    const kind = pathKind(this.sourceDir)
    if (kind === 'missing') return { exists: false, files: {} }
    if (kind !== 'directory') {
      throw new StorageMigrationError(
        'SOURCE_UNAVAILABLE',
        '原始数据目录不是可读取的普通目录（可能是软链接或文件），拒绝视为空目录',
      )
    }
    try {
      return { exists: true, files: readFilesRecursive(this.sourceDir) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new StorageMigrationError(
        'SOURCE_UNAVAILABLE',
        `原始数据目录暂时无法读取（不会视为空目录）：${message}`,
      )
    }
  }

  private sourceFiles(): string[] {
    return Object.keys(this.readSourceSnapshot().files).sort()
  }

  private snapshotMatchesState(state: MigrationStateFile, files: LegacyFileMap): boolean {
    const expected = Object.keys(state.files).sort()
    const actual = Object.keys(files).sort()
    if (expected.length !== actual.length) return false
    for (let i = 0; i < expected.length; i += 1) {
      if (expected[i] !== actual[i]) return false
      const rel = expected[i]!
      const data = files[rel]!
      const progress = state.files[rel]!
      if (data.length !== progress.bytes || sha256(data) !== progress.plaintextSha256) {
        return false
      }
    }
    return true
  }

  private snapshotMatchesSnapshot(a: LegacyFileMap, b: LegacyFileMap): boolean {
    const keysA = Object.keys(a).sort()
    const keysB = Object.keys(b).sort()
    if (keysA.length !== keysB.length) return false
    for (let i = 0; i < keysA.length; i += 1) {
      if (keysA[i] !== keysB[i]) return false
      const rel = keysA[i]!
      if (sha256(a[rel]!) !== sha256(b[rel]!)) return false
    }
    return true
  }

  private discoverGenerations(): {
    names: string[]
    invalidEntries: string[]
    foreignEntries: string[]
  } {
    if (pathKind(this.encryptedRoot) !== 'directory') {
      return { names: [], invalidEntries: [], foreignEntries: [] }
    }
    const names: string[] = []
    const invalidEntries: string[] = []
    const foreignEntries: string[] = []
    for (const entry of readdirSync(this.encryptedRoot)) {
      if (entry === STATE_FILE || entry === LOCK_FILE) continue
      const full = join(this.encryptedRoot, entry)
      const kind = pathKind(full)
      if (entry.startsWith('gen-')) {
        if (kind === 'directory') names.push(entry)
        else invalidEntries.push(entry)
      } else if (!entry.startsWith(STATE_FILE)) {
        foreignEntries.push(entry)
      }
    }
    return { names: names.sort(), invalidEntries: invalidEntries.sort(), foreignEntries: foreignEntries.sort() }
  }

  private readGenerationManifest(genDir: string): GenerationManifest | null {
    const manifestPath = join(genDir, GENERATION_MANIFEST)
    if (pathKind(manifestPath) !== 'file') return null
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const manifest = parsed as Partial<GenerationManifest>
      if (manifest.version !== 1) return null
      if (typeof manifest.migrationId !== 'string' || manifest.migrationId.length === 0) return null
      if (typeof manifest.generation !== 'string') return null
      if (typeof manifest.instanceId !== 'string' || manifest.instanceId.length === 0) return null
      if (manifest.formatVersion !== SUPPORTED_FORMAT_VERSION) return null
      if (manifest.status !== 'copying' && manifest.status !== 'complete') return null
      if (typeof manifest.createdAt !== 'number') return null
      if (typeof manifest.semanticHash !== 'string') return null
      if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
        return null
      }
      for (const [rel, entry] of Object.entries(manifest.files)) {
        assertSafeRelativePath(rel, '代目录清单路径')
        if (
          !entry ||
          typeof entry.bytes !== 'number' ||
          typeof entry.plaintextSha256 !== 'string' ||
          typeof entry.ciphertextSha256 !== 'string'
        ) {
          return null
        }
      }
      return manifest as GenerationManifest
    } catch {
      return null
    }
  }

  private writeGenerationManifest(
    state: MigrationStateFile,
    status: GenerationManifest['status'],
    options: { createdAt?: number; completedAt?: number } = {},
  ): void {
    const files: GenerationManifest['files'] = {}
    for (const [rel, progress] of Object.entries(state.files).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      files[rel] = {
        bytes: progress.bytes,
        plaintextSha256: progress.plaintextSha256,
        ciphertextSha256: progress.ciphertextSha256,
      }
    }
    const manifest: GenerationManifest = {
      version: 1,
      migrationId: state.migrationId,
      generation: state.generation,
      instanceId: state.instanceId,
      formatVersion: state.formatVersion,
      status,
      createdAt: options.createdAt ?? state.startedAt,
      ...(status === 'complete'
        ? { completedAt: options.completedAt ?? this.now() }
        : {}),
      semanticHash: state.semanticHash ?? hashSummary(summarizeFileMap({})),
      files,
    }
    const genDir = join(this.encryptedRoot, state.generation)
    if (pathKind(genDir) !== 'directory') {
      throw new StorageMigrationError(
        'GENERATION_MISSING',
        '无法写入代目录清单：加密代目录不存在',
      )
    }
    writeFileAtomicDurable(join(genDir, GENERATION_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  private listGenerationFiles(genDir: string): {
    files: Set<string>
    invalid: string[]
  } {
    const files = new Set<string>()
    const invalid: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const rel = relative(genDir, full).split('\\').join('/')
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile()) {
          if (rel !== GENERATION_MANIFEST) files.add(rel)
        } else {
          invalid.push(rel)
        }
      }
    }
    walk(genDir)
    return { files, invalid }
  }

  /**
   * 独立验证一个 generation 的当前完整性。任何结论都基于实际磁盘与解密结果，
   * 不信任 verifiedAt；不改动任何文件，也不创建缺失目录。
   */
  private verifyGeneration(state: MigrationStateFile): GenerationCheck {
    let generation: string
    try {
      generation = assertGenerationName(state.generation)
    } catch (error) {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'GENERATION_MISMATCH',
        message: error instanceof Error ? error.message : '加密代目录名称无效',
      }
    }
    if (state.formatVersion !== SUPPORTED_FORMAT_VERSION) {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'FORMAT_UNSUPPORTED',
        message: `不支持的加密数据格式版本：${String(state.formatVersion)}`,
      }
    }
    const genDir = join(this.encryptedRoot, generation)
    const dirKind = pathKind(genDir)
    if (dirKind === 'missing') {
      return {
        ok: false,
        reason: 'missing',
        code: 'GENERATION_MISSING',
        message: `加密代目录缺失：${generation}（原始数据保持不变）`,
      }
    }
    if (dirKind !== 'directory') {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'GENERATION_MISMATCH',
        message: `加密代目录不是普通目录：${generation}`,
      }
    }
    let currentInstance: string | null
    try {
      currentInstance = this.provider.peekInstanceId()
    } catch (error) {
      return {
        ok: false,
        reason: 'key-unavailable',
        code: 'KEY_MISSING',
        message: error instanceof Error ? error.message : '安装实例标识损坏',
      }
    }
    if (currentInstance === null) {
      return {
        ok: false,
        reason: 'key-unavailable',
        code: 'KEY_MISSING',
        message: '安装实例标识缺失，无法确认加密数据归属（原数据未改动）',
      }
    }
    if (currentInstance !== state.instanceId) {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'GENERATION_MISMATCH',
        message: '加密代目录不属于当前安装实例',
      }
    }
    const manifest = this.readGenerationManifest(genDir)
    if (!manifest) {
      return {
        ok: false,
        reason: 'incomplete',
        code: 'GENERATION_MISMATCH',
        message: '加密代目录清单缺失或格式无效',
      }
    }
    if (
      manifest.generation !== generation ||
      manifest.migrationId !== state.migrationId ||
      manifest.instanceId !== state.instanceId ||
      manifest.formatVersion !== state.formatVersion ||
      manifest.status !== 'complete'
    ) {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'GENERATION_MISMATCH',
        message: '加密代目录与迁移记录不一致（编号/实例/格式版本/完成状态不匹配）',
      }
    }
    if (manifest.semanticHash !== (state.semanticHash ?? '')) {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'GENERATION_MISMATCH',
        message: '加密代目录语义摘要与迁移记录不一致',
      }
    }
    const stateRels = Object.keys(state.files).sort()
    const manifestRels = Object.keys(manifest.files).sort()
    if (stateRels.length !== manifestRels.length) {
      return {
        ok: false,
        reason: 'mismatch',
        code: 'GENERATION_MISMATCH',
        message: '加密代目录清单与迁移记录文件集合不一致',
      }
    }
    for (let i = 0; i < stateRels.length; i += 1) {
      const rel = stateRels[i]!
      if (rel !== manifestRels[i]) {
        return {
          ok: false,
          reason: 'mismatch',
          code: 'GENERATION_MISMATCH',
          message: '加密代目录清单与迁移记录文件集合不一致',
        }
      }
      const progress = state.files[rel]!
      const manifestEntry = manifest.files[rel]!
      if (
        progress.bytes !== manifestEntry.bytes ||
        progress.plaintextSha256 !== manifestEntry.plaintextSha256 ||
        progress.ciphertextSha256 !== manifestEntry.ciphertextSha256
      ) {
        return {
          ok: false,
          reason: 'mismatch',
          code: 'GENERATION_MISMATCH',
          message: `加密代目录清单与迁移记录文件哈希不一致：${rel}`,
        }
      }
    }
    let actualFiles: { files: Set<string>; invalid: string[] }
    try {
      actualFiles = this.listGenerationFiles(genDir)
    } catch {
      return {
        ok: false,
        reason: 'incomplete',
        code: 'DATA_INCOMPLETE',
        message: '无法读取加密代目录列表',
      }
    }
    if (actualFiles.invalid.length > 0) {
      return {
        ok: false,
        reason: 'corrupt',
        code: 'DATA_INCOMPLETE',
        message: '加密代目录包含无法识别的链接或特殊文件',
      }
    }
    const expectedEnc = new Set(stateRels.map((rel) => `${rel}.enc`))
    for (const expected of expectedEnc) {
      if (!actualFiles.files.has(expected)) {
        return {
          ok: false,
          reason: 'incomplete',
          code: 'GENERATION_MISSING',
          message: `加密代目录缺少必要文件：${expected}`,
        }
      }
    }
    for (const actual of actualFiles.files) {
      if (!expectedEnc.has(actual)) {
        return {
          ok: false,
          reason: 'mismatch',
          code: 'GENERATION_MISMATCH',
          message: '加密代目录包含未登记的额外文件',
        }
      }
    }
    const store = new EncryptedStore({
      dir: genDir,
      provider: this.provider,
      purpose: 'storage',
    })
    const decrypted: LegacyFileMap = {}
    for (const rel of stateRels) {
      const progress = state.files[rel]!
      const target = join(genDir, `${rel}.enc`)
      let cipherBytes: Buffer
      try {
        if (pathKind(target) !== 'file') {
          return {
            ok: false,
            reason: 'incomplete',
            code: 'GENERATION_MISSING',
            message: `加密文件缺失或不是普通文件：${rel}`,
          }
        }
        cipherBytes = readFileSync(target)
      } catch {
        return {
          ok: false,
          reason: 'incomplete',
          code: 'DATA_INCOMPLETE',
          message: `加密文件读取失败：${rel}`,
        }
      }
      if (sha256(cipherBytes) !== progress.ciphertextSha256) {
        return {
          ok: false,
          reason: 'corrupt',
          code: 'VERIFY_FAILED',
          message: `密文哈希不一致：${rel}`,
        }
      }
      let plain: Buffer | null
      try {
        plain = store.readFileOrNull(`${rel}.enc`)
      } catch (error) {
        if (error instanceof KeyError) {
          const keyUnavailable =
            error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED'
          return {
            ok: false,
            reason: keyUnavailable ? 'key-unavailable' : 'corrupt',
            code:
              error.code === 'KEY_DENIED'
                ? 'KEY_DENIED'
                : error.code === 'KEY_UNAVAILABLE'
                  ? 'KEY_UNAVAILABLE'
                  : error.code === 'KEY_MISSING'
                    ? 'KEY_MISSING'
                    : 'VERIFY_FAILED',
            message: `${error.code}: ${error.message}（原数据未改动）`,
          }
        }
        return {
          ok: false,
          reason: 'corrupt',
          code: 'VERIFY_FAILED',
          message: `解密失败：${rel}`,
        }
      }
      if (!plain) {
        return {
          ok: false,
          reason: 'incomplete',
          code: 'GENERATION_MISSING',
          message: `加密文件缺失：${rel}`,
        }
      }
      if (sha256(plain) !== progress.plaintextSha256) {
        return {
          ok: false,
          reason: 'corrupt',
          code: 'VERIFY_FAILED',
          message: `解密内容校验失败：${rel}`,
        }
      }
      decrypted[rel] = plain
    }
    const summary = summarizeFileMap(decrypted)
    if (hashSummary(summary) !== state.semanticHash) {
      return {
        ok: false,
        reason: 'corrupt',
        code: 'VERIFY_FAILED',
        message: '加密代目录业务语义校验不一致（项目/会话/消息/工具/关联关系）',
      }
    }
    return { ok: true, summary, decrypted }
  }

  private resultOf(
    state: MigrationStateFile,
    overrides: Partial<MigrationResult> = {},
  ): MigrationResult {
    const lifecycle = overrides.lifecycle ?? this.lifecycleOf(state)
    return {
      state: state.state,
      active: state.active,
      migrationId: state.migrationId,
      generation: state.generation,
      lifecycle,
      authoritative: state.active,
      ...(state.error ? { error: state.error } : {}),
      ...overrides,
    }
  }

  private lifecycleOf(state: MigrationStateFile): LifecycleStatus {
    if (state.state === 'completed' && state.active === 'encrypted') {
      if (state.plaintextBackup.status === 'partial' || state.plaintextBackup.status === 'cleaning') {
        return 'backup-cleanup-pending'
      }
      return 'encrypted-active'
    }
    if (state.state === 'preparing') return 'migration-preparing'
    if (state.state === 'copying') return 'migration-copying'
    if (state.state === 'verifying') return 'migration-verifying'
    if (state.state === 'switching') return 'migration-switching'
    if (state.state === 'recovery-required') return 'recovery-required'
    if (state.state === 'data-incomplete') return 'data-incomplete'
    if (state.state === 'key-unavailable') return 'key-unavailable'
    if (state.state === 'rollback-required') return 'rollback-required'
    if (state.state === 'failed') {
      if (state.error?.code === 'KEY_UNAVAILABLE' || state.error?.code === 'KEY_DENIED') {
        return 'key-unavailable'
      }
      if (state.error?.code === 'DATA_INCOMPLETE' || state.error?.code === 'VERIFY_FAILED') {
        return 'data-incomplete'
      }
      if (state.error?.code === 'FORMAT_UNSUPPORTED') return 'unsupported-version'
      return 'recovery-required'
    }
    if (state.state === 'interrupted' || state.state === 'not-started') return 'interrupted'
    return 'legacy-active'
  }

  private failureResult(
    state: MigrationStateFile,
    code: MigrationErrorCode,
    message: string,
    lifecycle: LifecycleStatus,
  ): MigrationResult {
    return {
      state: state.state,
      active: state.active,
      migrationId: state.migrationId,
      generation: state.generation,
      lifecycle,
      authoritative: state.active,
      error: { code, message },
      requiresConfirmation: lifecycle === 'recovery-required' || lifecycle === 'data-incomplete',
      autoRecoverable: false,
    }
  }

  private handleBrokenGeneration(
    state: MigrationStateFile,
    check: Exclude<GenerationCheck, { ok: true }>,
  ): MigrationResult {
    let legacyExists = false
    let legacyMatches = false
    try {
      const snapshot = this.readSourceSnapshot()
      legacyExists = snapshot.exists && Object.keys(snapshot.files).length > 0
      legacyMatches = legacyExists && this.snapshotMatchesState(state, snapshot.files)
    } catch {
      legacyExists = false
    }
    state.state = 'recovery-required'
    state.active = legacyMatches ? 'legacy' : 'unknown'
    state.error = {
      code: check.code,
      message: `${check.message}${legacyMatches ? '；原始明文仍完整可用，可显式回退/重试' : '；未确认可用权威副本'}`,
    }
    this.persist(state)
    return this.failureResult(
      state,
      check.code,
      state.error.message,
      legacyMatches ? 'recovery-required' : 'data-incomplete',
    )
  }

  private async executeLocked(): Promise<MigrationResult> {
    const outcome = this.inspectDetailed()
    if (outcome.kind === 'corrupt') {
      let legacyAvailable = false
      try {
        legacyAvailable = this.readSourceSnapshot().exists
      } catch {
        legacyAvailable = false
      }
      const generations = this.discoverGenerations()
      return {
        state: 'recovery-required',
        active: 'unknown',
        migrationId: '',
        generation: '',
        lifecycle: 'recovery-required',
        authoritative: 'unknown',
        error: {
          code: 'STATE_CORRUPT',
          message: `${outcome.message}；状态文件已原样保留，未自动初始化空数据${
            legacyAvailable || generations.names.length > 0 ? '（检测到已有数据副本）' : ''
          }`,
        },
        detectedGenerations: generations.names,
        requiresConfirmation: true,
        autoRecoverable: false,
      }
    }
    if (outcome.kind === 'unsupported') {
      return {
        state: 'failed',
        active: 'legacy',
        migrationId: '',
        generation: '',
        lifecycle: 'unsupported-version',
        authoritative: 'legacy',
        error: { code: 'FORMAT_UNSUPPORTED', message: outcome.message },
        requiresConfirmation: true,
        autoRecoverable: false,
      }
    }
    const existing = outcome.kind === 'ok' ? outcome.state : null

    if (existing && existing.state === 'completed' && existing.active === 'encrypted') {
      const check = this.verifyGeneration(existing)
      if (check.ok) {
        return {
          state: 'completed',
          active: 'encrypted',
          migrationId: existing.migrationId,
          generation: existing.generation,
          lifecycle: 'encrypted-active',
          authoritative: 'encrypted',
        }
      }
      if (check.reason === 'key-unavailable') {
        return {
          state: existing.state,
          active: existing.active,
          migrationId: existing.migrationId,
          generation: existing.generation,
          lifecycle: 'key-unavailable',
          authoritative: existing.active,
          error: { code: check.code, message: check.message },
          autoRecoverable: true,
        }
      }
      return this.handleBrokenGeneration(existing, check)
    }

    if (existing && existing.state === 'switching') {
      const check = this.verifyGeneration(existing)
      if (!check.ok) {
        if (check.reason === 'key-unavailable') {
          existing.error = { code: check.code, message: check.message }
          this.persist(existing)
          return this.failureResult(existing, check.code, check.message, 'key-unavailable')
        }
        return this.handleBrokenGeneration(existing, check)
      }
      this.checkpoint('recovery-switching-verified', 1)
      if (!existing.verifiedAt) {
        existing.active = 'legacy'
        existing.state = 'rollback-required'
        existing.error = {
          code: 'INTERRUPTED',
          message: '切换阶段中断且尚未完成校验，已保持原始明文为权威',
        }
        this.persist(existing)
        return this.resultOf(existing, { lifecycle: 'rollback-required' })
      }
      // 重新核对原始目录：恢复期间旧数据发生合法新增/修改时不得切换到旧快照。
      let legacyNow: { exists: boolean; files: LegacyFileMap }
      try {
        legacyNow = this.readSourceSnapshot()
      } catch (error) {
        const message = error instanceof Error ? error.message : '原始目录不可访问'
        existing.state = 'recovery-required'
        existing.active = 'legacy'
        existing.error = { code: 'SOURCE_UNAVAILABLE', message }
        this.persist(existing)
        return this.failureResult(existing, 'SOURCE_UNAVAILABLE', message, 'recovery-required')
      }
      if (legacyNow.exists) {
        if (!this.snapshotMatchesState(existing, legacyNow.files)) {
          existing.state = 'recovery-required'
          existing.active = 'legacy'
          existing.error = {
            code: 'SOURCE_CHANGED',
            message: '切换恢复时原始数据已发生变化（存在更新数据），已保持明文为权威，拒绝切换到旧快照',
          }
          this.persist(existing)
          return this.failureResult(existing, 'SOURCE_CHANGED', existing.error.message, 'recovery-required')
        }
      }
      existing.active = 'encrypted'
      existing.state = 'completed'
      delete existing.error
      this.persist(existing)
      this.checkpoint('recovery-completed', 1)
      return {
        state: 'completed',
        active: 'encrypted',
        migrationId: existing.migrationId,
        generation: existing.generation,
        summary: check.summary,
        lifecycle: 'encrypted-active',
        authoritative: 'encrypted',
      }
    }

    if (existing && existing.state === 'failed' && existing.active === 'encrypted') {
      const check = this.verifyGeneration(existing)
      if (!check.ok) {
        if (check.reason === 'key-unavailable') {
          return {
            ...this.resultOf(existing),
            lifecycle: 'key-unavailable',
            error: { code: check.code, message: check.message },
          }
        }
        return this.handleBrokenGeneration(existing, check)
      }
      return this.resultOf(existing)
    }

    if (existing && (existing.state === 'recovery-required' || existing.state === 'key-unavailable')) {
      return this.resultOf(existing, {
        requiresConfirmation: true,
        autoRecoverable: existing.state === 'key-unavailable',
      })
    }

    // 无状态文件：绝不能仅凭「原始目录为空」判定首次安装。
    if (!existing) {
      const generations = this.discoverGenerations()
      if (generations.names.length > 0 || generations.invalidEntries.length > 0) {
        let sourceExists = false
        try {
          sourceExists = this.readSourceSnapshot().exists
        } catch {
          sourceExists = false
        }
        const complete: string[] = []
        for (const name of generations.names) {
          const genDir = join(this.encryptedRoot, name)
          const manifest = this.readGenerationManifest(genDir)
          if (
            manifest &&
            manifest.status === 'complete' &&
            manifest.generation === name &&
            Object.keys(manifest.files).every(
              (rel) => pathKind(join(genDir, `${rel}.enc`)) === 'file',
            )
          ) {
            complete.push(name)
          }
        }
        return {
          state: 'failed',
          active: sourceExists ? 'legacy' : 'unknown',
          migrationId: '',
          generation: '',
          lifecycle: 'recovery-required',
          authoritative: sourceExists ? 'legacy' : 'unknown',
          error: {
            code: 'UNREGISTERED_ENCRYPTED_DATA',
            message:
              '检测到未登记或未完成的加密数据目录，拒绝覆盖或重新初始化（可显式调用 adoptGeneration 恢复）',
          },
          detectedGenerations: generations.names,
          detectedGenerationsComplete: complete,
          requiresConfirmation: true,
          autoRecoverable: false,
        }
      }
      if (generations.foreignEntries.length > 0) {
        return {
          state: 'recovery-required',
          active: 'unknown',
          migrationId: '',
          generation: '',
          lifecycle: 'recovery-required',
          authoritative: 'unknown',
          error: {
            code: 'RECOVERY_REQUIRED',
            message: '加密数据根目录包含未识别条目，拒绝初始化为空数据',
          },
          requiresConfirmation: true,
          autoRecoverable: false,
        }
      }
      const presence = this.provider.peekPresence()
      const hasExistingKeys =
        presence.keyCount !== null && presence.keyCount > 0
          ? true
          : presence.instanceFile || presence.registryFile
      const snapshot = this.readSourceSnapshot()
      if (!snapshot.exists && hasExistingKeys) {
        return {
          state: 'recovery-required',
          active: 'unknown',
          migrationId: '',
          generation: '',
          lifecycle: 'data-incomplete',
          authoritative: 'unknown',
          error: {
            code: 'DATA_INCOMPLETE',
            message: '检测到密钥/实例记录但数据目录缺失，拒绝创建新的空数据目录',
          },
          requiresConfirmation: true,
          autoRecoverable: false,
        }
      }
      if (Object.keys(snapshot.files).length === 0) {
        if (snapshot.exists && hasExistingKeys) {
          return {
            state: 'recovery-required',
            active: 'unknown',
            migrationId: '',
            generation: '',
            lifecycle: 'data-incomplete',
            authoritative: 'unknown',
            error: {
              code: 'DATA_INCOMPLETE',
              message: '已存在密钥/实例记录但原始与加密数据均缺失，拒绝初始化空数据',
            },
            requiresConfirmation: true,
            autoRecoverable: false,
          }
        }
        // 真正首次安装：无历史数据、无密钥、无代目录。
        const migrationId = randomUUID().slice(0, 12)
        const generation = `gen-${migrationId}`
        mkdirSync(join(this.encryptedRoot, generation), { recursive: true, mode: 0o700 })
        const fresh: MigrationStateFile = {
          version: MIGRATION_STATE_VERSION,
          state: 'completed',
          migrationId,
          formatVersion: SUPPORTED_FORMAT_VERSION,
          instanceId: this.provider.instanceId,
          generation,
          active: 'encrypted',
          startedAt: this.now(),
          updatedAt: this.now(),
          totalBytes: 0,
          copiedBytes: 0,
          semanticHash: hashSummary(summarizeFileMap({})),
          files: {},
          damagedFiles: [],
          plaintextBackup: { retained: false, status: 'cleaned' },
        }
        this.writeGenerationManifest(fresh, 'complete')
        this.persist(fresh)
        return {
          state: 'completed',
          active: 'encrypted',
          migrationId,
          generation,
          summary: summarizeFileMap({}),
          lifecycle: 'fresh-install',
          authoritative: 'encrypted',
        }
      }
    }

    const state: MigrationStateFile = existing
      ? existing
      : {
          version: MIGRATION_STATE_VERSION,
          state: 'not-started',
          migrationId: randomUUID().slice(0, 12),
          formatVersion: SUPPORTED_FORMAT_VERSION,
          instanceId: this.provider.instanceId,
          generation: '',
          active: 'legacy',
          startedAt: this.now(),
          updatedAt: this.now(),
          totalBytes: 0,
          copiedBytes: 0,
          files: {},
          damagedFiles: [],
          plaintextBackup: { retained: true, status: 'retained', cleanedFiles: [] },
        }
    if (!existing) state.generation = `gen-${state.migrationId}`

    const currentInstance = this.provider.peekInstanceId()
    if (currentInstance !== null && state.instanceId !== currentInstance) {
      state.state = 'failed'
      state.error = {
        code: 'FORMAT_UNSUPPORTED',
        message: '迁移状态不属于当前安装实例（原数据未改动）',
      }
      return this.resultOf(state, { lifecycle: 'recovery-required', authoritative: 'legacy' })
    }

    try {
      state.state = 'preparing'
      delete state.error
      delete state.verifiedAt
      this.persist(state)
      this.maybeCrash('preparing')
      this.checkpoint('preparing')

      const legacySnapshot = this.readSourceSnapshot()
      const legacy = legacySnapshot.files
      this.validateLegacyFormats(legacy)
      const summaryBefore = summarizeFileMap(legacy)
      const semanticHash = hashSummary(summaryBefore)

      // 旧记录与当前源快照不一致（源发生变化）时改用新代目录，保留旧代目录副本。
      if (
        existing &&
        ['failed', 'interrupted', 'rollback-required'].includes(existing.state) &&
        pathKind(join(this.encryptedRoot, state.generation)) === 'directory'
      ) {
        const recorded = state.files
        let reusable = true
        for (const [rel, progress] of Object.entries(recorded)) {
          const data = legacy[rel]
          if (!data || data.length !== progress.bytes || sha256(data) !== progress.plaintextSha256) {
            reusable = false
            break
          }
        }
        if (!reusable) {
          let suffix = 1
          let next = `gen-${state.migrationId}-r${suffix}`
          while (pathKind(join(this.encryptedRoot, next)) !== 'missing') {
            suffix += 1
            next = `gen-${state.migrationId}-r${suffix}`
          }
          state.generation = next
          state.files = {}
          state.damagedFiles = []
        }
      }

      const totalBytes = Object.values(legacy).reduce((sum, data) => sum + data.length, 0)
      state.totalBytes = totalBytes
      state.semanticHash = semanticHash
      state.copiedBytes = Object.values(state.files).reduce((sum, file) => sum + file.bytes, 0)

      const needed = Math.ceil(totalBytes * 1.6) + 64 * 1024
      if (
        this.options.availableDiskBytes !== undefined &&
        this.options.availableDiskBytes < needed
      ) {
        throw new StorageMigrationError(
          'DISK_FULL',
          `磁盘可用空间不足：需要约 ${needed} 字节，可用 ${this.options.availableDiskBytes} 字节（原数据未改动）`,
        )
      }

      try {
        this.provider.getOrCreateKey('storage', { create: true })
      } catch (error) {
        if (error instanceof KeyError) {
          throw new StorageMigrationError(
            error.code === 'KEY_DENIED' ? 'KEY_DENIED' : 'KEY_UNAVAILABLE',
            `${error.code}: ${error.message}（原数据未改动）`,
          )
        }
        throw error
      }

      state.state = 'copying'
      this.persist(state)
      this.maybeCrash('copying')
      this.checkpoint('copying')

      const genDir = join(this.encryptedRoot, state.generation)
      if (pathKind(genDir) === 'missing') {
        mkdirSync(genDir, { recursive: true, mode: 0o700 })
      }
      this.checkpoint('generation-created')
      this.writeGenerationManifest(state, 'copying')
      const store = new EncryptedStore({
        dir: genDir,
        provider: this.provider,
        purpose: 'storage',
      })
      for (const rel of Object.keys(legacy).sort()) {
        const data = legacy[rel]!
        const plaintextHash = sha256(data)
        const progress = state.files[rel]
        const encryptedRel = `${rel}.enc`
        const targetPath = join(store.dir, encryptedRel)
        if (progress && pathKind(targetPath) === 'file') {
          const existingCipher = readFileSync(targetPath)
          if (sha256(existingCipher) === progress.ciphertextSha256) {
            if (progress.plaintextSha256 === plaintextHash) {
              continue
            }
            throw new StorageMigrationError(
              'VERIFY_FAILED',
              `检查点记录与源文件内容不一致（校验失败）：${rel}`,
            )
          }
        }
        this.assertStableSource(rel, data)
        store.writeFile(encryptedRel, data)
        const cipherBytes = readFileSync(targetPath)
        const ciphertextHash = sha256(cipherBytes)
        state.files[rel] = {
          relPath: rel,
          bytes: data.length,
          plaintextSha256: plaintextHash,
          ciphertextSha256: ciphertextHash,
          status: 'copied',
        }
        state.copiedBytes = Object.values(state.files).reduce((sum, file) => sum + file.bytes, 0)
        this.persist(state)
        this.copiedCount += 1
        this.checkpoint('copied-file', this.copiedCount)
        if (
          this.options.crashAfterCopiedFiles !== undefined &&
          this.copiedCount >= this.options.crashAfterCopiedFiles
        ) {
          this.options.crashAfterCopiedFiles = undefined
          throw new SimulatedCrashError('模拟复制阶段崩溃')
        }
        if (
          this.options.failAfterCopiedFiles !== undefined &&
          this.copiedCount >= this.options.failAfterCopiedFiles
        ) {
          throw new StorageMigrationError('INTERRUPTED', '模拟复制中断')
        }
        if (this.options.signal?.aborted) {
          throw new StorageMigrationError('USER_CANCELLED', '用户在迁移过程中取消')
        }
      }
      this.checkpoint('all-copied', Object.keys(state.files).length)
      this.writeGenerationManifest(state, 'copying')
      const afterCopy = this.readSourceSnapshot()
      if (!this.snapshotMatchesSnapshot(legacy, afterCopy.files)) {
        throw new StorageMigrationError('SOURCE_CHANGED', '迁移期间源目录文件集合或内容发生变化，已中止')
      }

      state.state = 'verifying'
      this.persist(state)
      this.maybeCrash('verifying')
      this.checkpoint('verifying')
      const decrypted: LegacyFileMap = {}
      const rels = Object.keys(state.files).sort()
      for (let index = 0; index < rels.length; index += 1) {
        const rel = rels[index]!
        const progress = state.files[rel]!
        const plain = store.readFileOrNull(`${rel}.enc`)
        if (!plain) throw new StorageMigrationError('VERIFY_FAILED', `加密文件缺失：${rel}`)
        const cipherBytes = readFileSync(join(store.dir, `${rel}.enc`))
        if (sha256(cipherBytes) !== progress.ciphertextSha256) {
          throw new StorageMigrationError('VERIFY_FAILED', `密文哈希不一致：${rel}`)
        }
        if (sha256(plain) !== progress.plaintextSha256) {
          throw new StorageMigrationError('VERIFY_FAILED', `解密内容校验失败：${rel}`)
        }
        decrypted[rel] = plain
        progress.status = 'verified'
        this.checkpoint('verified-file', index + 1)
      }
      const summaryAfter = summarizeFileMap(decrypted)
      if (hashSummary(summaryAfter) !== semanticHash) {
        throw new StorageMigrationError('VERIFY_FAILED', '迁移后语义校验不一致（原数据未改动）')
      }
      state.copiedBytes = state.totalBytes
      state.verifiedAt = this.now()
      this.writeGenerationManifest(state, 'complete')
      this.persist(state)
      this.checkpoint('verified-at')

      // 切换前最后一刻重新确认当前源数据仍与迁移快照一致（防止最后写入丢失）。
      const rightBeforeSwitch = this.readSourceSnapshot()
      if (!this.snapshotMatchesSnapshot(legacy, rightBeforeSwitch.files)) {
        throw new StorageMigrationError(
          'SOURCE_CHANGED',
          '切换前检测到源数据发生变化，已中止切换并保持明文为权威',
        )
      }
      this.checkpoint('before-switching')

      state.state = 'switching'
      this.persist(state)
      this.maybeCrash('switching')
      this.checkpoint('switching-persisted')
      state.active = 'encrypted'
      state.state = 'completed'
      this.persist(state)
      this.checkpoint('completed-before-cleanup')
      return {
        state: 'completed',
        active: 'encrypted',
        migrationId: state.migrationId,
        generation: state.generation,
        summary: summaryAfter,
        lifecycle: 'encrypted-active',
        authoritative: 'encrypted',
      }
    } catch (error) {
      if (error instanceof SimulatedCrashError) throw error
      const code = error instanceof StorageMigrationError ? error.code : 'INTERRUPTED'
      const message = error instanceof Error ? error.message : String(error)
      state.error = { code, message }
      if (code === 'USER_CANCELLED' || code === 'INTERRUPTED') {
        state.state = 'interrupted'
      } else {
        state.state = 'failed'
      }
      if (state.active !== 'encrypted') state.active = 'legacy'
      try {
        this.persist(state)
      } catch {
        /* 状态文件写入失败时保留原始数据，返回错误 */
      }
      const lifecycle: LifecycleStatus =
        code === 'KEY_UNAVAILABLE' || code === 'KEY_DENIED'
          ? 'key-unavailable'
          : code === 'SOURCE_UNAVAILABLE'
            ? 'recovery-required'
            : code === 'DISK_FULL' || code === 'SOURCE_CHANGED' || code === 'USER_CANCELLED'
              ? 'interrupted'
              : 'interrupted'
      return this.failureResult(state, code, message, lifecycle)
    }
  }

  async run(): Promise<MigrationResult> {
    try {
      // 加密根目录不存在时先做只读预检，避免在「已有密钥但数据缺失」时创建空目录。
      if (pathKind(this.encryptedRoot) === 'missing') {
        const snapshot = this.readSourceSnapshot()
        const presence = this.provider.peekPresence()
        const hasExistingKeys =
          (presence.keyCount !== null && presence.keyCount > 0) ||
          presence.instanceFile ||
          presence.registryFile
        if (Object.keys(snapshot.files).length === 0 && snapshot.exists === false && hasExistingKeys) {
          return {
            state: 'recovery-required',
            active: 'unknown',
            migrationId: '',
            generation: '',
            lifecycle: 'data-incomplete',
            authoritative: 'unknown',
            error: {
              code: 'DATA_INCOMPLETE',
              message: '检测到密钥/实例记录但数据目录缺失，拒绝创建新的空数据目录',
            },
            requiresConfirmation: true,
            autoRecoverable: false,
          }
        }
        if (Object.keys(snapshot.files).length === 0 && snapshot.exists && hasExistingKeys) {
          return {
            state: 'recovery-required',
            active: 'unknown',
            migrationId: '',
            generation: '',
            lifecycle: 'data-incomplete',
            authoritative: 'unknown',
            error: {
              code: 'DATA_INCOMPLETE',
              message: '已存在密钥/实例记录但原始与加密数据均缺失，拒绝初始化空数据',
            },
            requiresConfirmation: true,
            autoRecoverable: false,
          }
        }
      }
      return await this.withLock(() => this.executeLocked())
    } catch (error) {
      if (error instanceof StorageMigrationError) {
        const lifecycle: LifecycleStatus =
          error.code === 'LOCKED'
            ? 'recovery-required'
            : error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED'
              ? 'key-unavailable'
              : error.code === 'SOURCE_UNAVAILABLE'
                ? 'recovery-required'
                : 'interrupted'
        return {
          state: error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED' ? 'key-unavailable' : 'failed',
          active: 'legacy',
          migrationId: '',
          generation: '',
          lifecycle,
          authoritative: 'legacy',
          error: { code: error.code, message: error.message },
          requiresConfirmation: error.code !== 'LOCKED',
          autoRecoverable: error.code === 'LOCKED' || error.code === 'KEY_UNAVAILABLE',
        }
      }
      throw error
    }
  }

  async recover(): Promise<MigrationResult> {
    return this.run()
  }

  /** 显式恢复没有状态文件/状态损坏但存在完整加密代目录的安装。 */
  async adoptGeneration(
    generation: string,
    options: { confirm: boolean },
  ): Promise<MigrationResult> {
    if (!options.confirm) {
      throw new StorageMigrationError('RECOVERY_REQUIRED', '恢复代目录需要显式确认（confirm: true）')
    }
    let genName: string
    try {
      genName = assertGenerationName(generation)
    } catch (error) {
      throw new StorageMigrationError(
        'GENERATION_MISMATCH',
        error instanceof Error ? error.message : '代目录名称无效',
      )
    }
    return this.withLock(async () => {
      const outcome = this.inspectDetailed()
      if (outcome.kind === 'ok') {
        throw new StorageMigrationError('STATE_EXISTS', '已存在有效的迁移状态文件，拒绝覆盖')
      }
      if (outcome.kind === 'unsupported') {
        throw new StorageMigrationError('FORMAT_UNSUPPORTED', outcome.message)
      }
      const genDir = join(this.encryptedRoot, genName)
      if (pathKind(genDir) !== 'directory') {
        throw new StorageMigrationError('GENERATION_MISSING', `加密代目录不存在：${genName}`)
      }
      const manifest = this.readGenerationManifest(genDir)
      if (!manifest) {
        throw new StorageMigrationError('GENERATION_MISMATCH', '代目录缺少有效清单，无法确认归属与完整性')
      }
      if (manifest.generation !== genName || manifest.status !== 'complete') {
        throw new StorageMigrationError('GENERATION_MISMATCH', '代目录清单与目录名或完成状态不一致')
      }
      const currentInstance = this.provider.peekInstanceId()
      if (currentInstance === null || currentInstance !== manifest.instanceId) {
        throw new StorageMigrationError('GENERATION_MISMATCH', '代目录不属于当前安装实例')
      }
      const state: MigrationStateFile = {
        version: MIGRATION_STATE_VERSION,
        state: 'completed',
        migrationId: manifest.migrationId,
        formatVersion: manifest.formatVersion,
        instanceId: manifest.instanceId,
        generation: manifest.generation,
        active: 'encrypted',
        startedAt: manifest.createdAt,
        updatedAt: this.now(),
        totalBytes: Object.values(manifest.files).reduce((sum, file) => sum + file.bytes, 0),
        copiedBytes: Object.values(manifest.files).reduce((sum, file) => sum + file.bytes, 0),
        semanticHash: manifest.semanticHash,
        verifiedAt: manifest.completedAt ?? this.now(),
        files: Object.fromEntries(
          Object.entries(manifest.files).map(([rel, entry]) => [
            rel,
            {
              relPath: rel,
              bytes: entry.bytes,
              plaintextSha256: entry.plaintextSha256,
              ciphertextSha256: entry.ciphertextSha256,
              status: 'verified' as const,
            },
          ]),
        ),
        damagedFiles: [],
        plaintextBackup: { retained: false, status: 'cleaned', cleanedFiles: [] },
      }
      const check = this.verifyGeneration(state)
      if (!check.ok) {
        throw new StorageMigrationError(check.code, check.message)
      }
      let sourceExists = false
      try {
        sourceExists = this.readSourceSnapshot().exists
      } catch {
        sourceExists = false
      }
      if (sourceExists) {
        state.plaintextBackup = { retained: true, status: 'retained', cleanedFiles: [] }
      }
      // 损坏/缺失的状态文件保留恢复副本后再写入新状态。
      const kind = pathKind(this.statePath)
      if (kind === 'file') {
        const backup = `${this.statePath}.recovery-${this.now()}`
        copyFileSync(this.statePath, backup)
      } else if (kind !== 'missing') {
        throw new StorageMigrationError('STATE_CORRUPT', '迁移状态路径被非普通文件占用，拒绝覆盖')
      }
      this.persist(state)
      return {
        state: 'completed',
        active: 'encrypted',
        migrationId: state.migrationId,
        generation: state.generation,
        summary: check.summary,
        lifecycle: 'encrypted-active',
        authoritative: 'encrypted',
      }
    })
  }

  /** 显式回退到明文目录（仅在明文备份仍完整保留时可用）。 */
  async rollback(): Promise<void> {
    return this.withLock(async () => {
      const state = this.inspect()
      if (!state) throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '没有可回退的迁移记录')
      if (!state.plaintextBackup.retained) {
        throw new StorageMigrationError(
          'ROLLBACK_UNAVAILABLE',
          '明文备份已清理，无法直接回退（请使用加密备份恢复）',
        )
      }
      if (
        state.plaintextBackup.status === 'partial' ||
        (state.plaintextBackup.cleanedFiles?.length ?? 0) > 0
      ) {
        throw new StorageMigrationError(
          'ROLLBACK_UNAVAILABLE',
          '明文备份清理已经开始或部分完成，无法安全回退',
        )
      }
      let snapshot: { exists: boolean; files: LegacyFileMap }
      try {
        snapshot = this.readSourceSnapshot()
      } catch {
        throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '原始明文目录无法读取，无法回退')
      }
      if (!snapshot.exists) {
        throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '原始明文目录不存在，无法回退')
      }
      state.active = 'legacy'
      state.state = 'rollback-required'
      state.error = { code: 'INTERRUPTED', message: '用户回退到原始明文目录' }
      this.persist(state)
    })
  }

  /**
   * 清理明文迁移备份：仅删除与迁移记录逐文件一致、且属于本次迁移快照的文件。
   * 任一文件内容变化、新增未知文件、软链接/目录替换、并发写入或加密侧校验
   * 失败时拒绝删除并记录已完成进度。
   */
  async cleanupPlaintextBackup(options: {
    confirm: boolean
    hooks?: MigrationHooks
  }): Promise<void> {
    if (!options.confirm) {
      throw new StorageMigrationError(
        'ROLLBACK_UNAVAILABLE',
        '清理明文备份需要用户明确确认（confirm: true）',
      )
    }
    const hooks = options.hooks ?? this.options.hooks
    return this.withLock(async () => {
      const state = this.inspect()
      if (!state || state.state !== 'completed' || state.active !== 'encrypted') {
        throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '迁移尚未完成，不能清理明文备份')
      }
      const check = this.verifyGeneration(state)
      if (!check.ok) {
        if (check.reason === 'key-unavailable') {
          throw new StorageMigrationError(
            check.code === 'KEY_DENIED' ? 'KEY_DENIED' : 'KEY_UNAVAILABLE',
            `加密侧密钥不可用，拒绝清理明文备份：${check.message}`,
          )
        }
        throw new StorageMigrationError(
          'VERIFY_FAILED',
          `加密侧校验失败，拒绝清理明文备份：${check.message}`,
        )
      }
      const sourceKind = pathKind(this.sourceDir)
      if (sourceKind === 'missing') {
        const allCleaned =
          state.plaintextBackup.status === 'cleaned' &&
          state.plaintextBackup.retained === false
        if (allCleaned) return
        throw new StorageMigrationError(
          'CLEANUP_CONFLICT',
          '原始明文目录不存在，拒绝把清理标记为完成',
        )
      }
      if (sourceKind !== 'directory') {
        throw new StorageMigrationError(
          'CLEANUP_CONFLICT',
          '原始明文路径不是普通目录（可能被替换为软链接或文件），拒绝清理',
        )
      }
      const expectedRels = Object.keys(state.files).sort()
      for (const rel of expectedRels) {
        try {
          assertSafeRelativePath(rel, '清理目标路径')
        } catch {
          throw new StorageMigrationError('CLEANUP_CONFLICT', '迁移记录包含非法路径，拒绝清理')
        }
      }
      state.plaintextBackup = {
        ...state.plaintextBackup,
        cleanedFiles: [...(state.plaintextBackup.cleanedFiles ?? [])],
        status: state.plaintextBackup.status ?? 'retained',
      }
      const cleaned = new Set(state.plaintextBackup.cleanedFiles!)

      // 扫描源目录树（不跟随软链接），任何未知文件/链接/特殊成员都会阻止清理。
      const tree = this.scanSourceTree(state)

      // 清理前完整校验所有待删除文件；任一异常不删除任何文件。
      const validated = new Map<
        string,
        { size: number; mtimeMs: number; ino: string; dev: string; sha256: string }
      >()
      for (const rel of expectedRels) {
        const target = join(this.sourceDir, rel)
        const kind = pathKind(target)
        if (cleaned.has(rel)) {
          if (kind !== 'missing') {
            throw new StorageMigrationError(
              'CLEANUP_CONFLICT',
              `已清理文件位置出现新的数据，拒绝覆盖或删除：${rel}`,
            )
          }
          continue
        }
        if (kind === 'missing') {
          // 清理中断可能发生在 unlink 与状态持久化之间：加密侧已验证完整，
          // 将该文件记为已清理，保持幂等。
          cleaned.add(rel)
          continue
        }
        if (kind !== 'file') {
          throw new StorageMigrationError(
            'CLEANUP_CONFLICT',
            `待清理路径被替换为${kind === 'symlink' ? '软链接' : kind === 'directory' ? '目录' : '特殊文件'}：${rel}`,
          )
        }
        let data: Buffer
        try {
          data = readFileSync(target)
        } catch {
          throw new StorageMigrationError('CLEANUP_CONFLICT', `待清理文件无法读取：${rel}`)
        }
        const expected = state.files[rel]!
        if (data.length !== expected.bytes || sha256(data) !== expected.plaintextSha256) {
          throw new StorageMigrationError(
            'CLEANUP_CONFLICT',
            `原始明文内容在迁移后发生变化，拒绝删除：${rel}`,
          )
        }
        const info = this.identityOf(target)
        validated.set(rel, { ...info, sha256: expected.plaintextSha256 })
      }
      if (tree.extraEntries.length > 0) {
        throw new StorageMigrationError(
          'CLEANUP_CONFLICT',
          `原始目录存在迁移快照之外的新增或未知条目，拒绝清理：${tree.extraEntries[0]}`,
        )
      }
      void tree

      state.plaintextBackup.status = 'cleaning'
      this.persist(state)

      for (const rel of expectedRels) {
        if (cleaned.has(rel)) continue
        const target = join(this.sourceDir, rel)
        try {
          hooks?.beforeCleanupDelete?.(rel)
        } catch (error) {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `清理前钩子中断：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_INTERRUPTED',
            `清理过程中断（已记录进度，可重试）：${error instanceof Error ? error.message : String(error)}`,
          )
        }
        // 删除前复核：路径类型、文件身份与内容必须仍与校验时一致（防竞态）。
        const kind = pathKind(target)
        if (kind !== 'file') {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `清理期间路径类型发生变化：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_CONFLICT',
            `清理期间路径类型发生变化，已停止：${rel}`,
          )
        }
        const before = validated.get(rel)!
        const info = this.identityOf(target)
        if (
          info.size !== before.size ||
          info.mtimeMs !== before.mtimeMs ||
          info.ino !== before.ino ||
          info.dev !== before.dev
        ) {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `清理期间文件身份发生变化：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_CONFLICT',
            `清理期间源文件被其他进程修改，已停止并保留数据：${rel}`,
          )
        }
        const current = readFileSync(target)
        if (sha256(current) !== before.sha256) {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `清理期间文件内容发生变化：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_CONFLICT',
            `清理期间源文件内容发生变化，已停止并保留数据：${rel}`,
          )
        }
        const finalInfo = this.identityOf(target)
        if (
          finalInfo.ino !== before.ino ||
          finalInfo.dev !== before.dev ||
          finalInfo.mtimeMs !== before.mtimeMs ||
          finalInfo.size !== before.size
        ) {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `清理前最终复核发现变化：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_CONFLICT',
            `清理前最终复核发现源文件变化，已停止：${rel}`,
          )
        }
        try {
          unlinkSync(target)
        } catch (error) {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `删除失败：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_INTERRUPTED',
            `清理明文文件失败（已记录进度，可重试）：${rel} ${error instanceof Error ? error.message : ''}`,
          )
        }
        cleaned.add(rel)
        state.plaintextBackup.cleanedFiles = [...cleaned].sort()
        this.persist(state)
        try {
          hooks?.afterCleanupDelete?.(rel)
          hooks?.onCheckpoint?.('cleanup-deleted', cleaned.size)
        } catch (error) {
          state.plaintextBackup.status = 'partial'
          state.plaintextBackup.error = `清理后钩子中断：${rel}`
          this.persist(state)
          throw new StorageMigrationError(
            'CLEANUP_INTERRUPTED',
            `清理过程中断（已记录进度，可重试）：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      // 清理后重新扫描：并发新增的数据不得删除，也不得误报全部完成。
      const afterTree = this.scanSourceTree(state)
      const remainingExpected = expectedRels.filter((rel) => pathKind(join(this.sourceDir, rel)) !== 'missing')
      if (afterTree.extraEntries.length > 0) {
        state.plaintextBackup.status = 'partial'
        state.plaintextBackup.error = `清理期间出现新增条目：${afterTree.extraEntries[0]}`
        this.persist(state)
        throw new StorageMigrationError(
          'CLEANUP_CONFLICT',
          `清理期间源目录出现新增数据（已保留，未删除）：${afterTree.extraEntries[0]}`,
        )
      }
      if (remainingExpected.length > 0) {
        state.plaintextBackup.status = 'partial'
        state.plaintextBackup.error = '仍有未清理的迁移文件'
        this.persist(state)
        throw new StorageMigrationError('CLEANUP_INTERRUPTED', '仍有未清理的迁移文件，可重试')
      }
      state.plaintextBackup = {
        retained: false,
        cleanedAt: this.now(),
        status: 'cleaned',
        cleanedFiles: [...cleaned].sort(),
      }
      this.persist(state)
    })
  }

  private identityOf(path: string): {
    size: number
    mtimeMs: number
    ino: string
    dev: string
  } {
    const st = statSync(path)
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ino: String(st.ino),
      dev: String(st.dev),
    }
  }

  private scanSourceTree(state: MigrationStateFile): { extraEntries: string[] } {
    const expectedDirs = new Set<string>()
    for (const rel of Object.keys(state.files)) {
      const segments = rel.split('/')
      for (let i = 1; i < segments.length; i += 1) {
        expectedDirs.add(segments.slice(0, i).join('/'))
      }
    }
    const expectedFiles = new Set(Object.keys(state.files))
    const extraEntries: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const rel = relative(this.sourceDir, full).split('\\').join('/')
        const kind = pathKind(full)
        if (kind === 'directory') {
          if (!expectedDirs.has(rel)) {
            extraEntries.push(rel)
            continue
          }
          walk(full)
        } else if (kind === 'file') {
          if (!expectedFiles.has(rel)) extraEntries.push(rel)
        } else {
          extraEntries.push(rel)
        }
      }
    }
    walk(this.sourceDir)
    return { extraEntries: extraEntries.sort() }
  }

  /**
   * 原型层：向已完成的加密安装写入/更新一个业务文件，并同步更新迁移状态与
   * 代目录清单（跨安装恢复演练中模拟应用修改与追加记录）。
   */
  async writeActiveFile(relativePath: string, data: Buffer): Promise<void> {
    const rel = assertSafeRelativePath(relativePath, '写入路径')
    await this.withLock(async () => {
      const state = this.inspect()
      if (!state || state.state !== 'completed' || state.active !== 'encrypted') {
        throw new StorageMigrationError('INTERRUPTED', '当前没有已完成的加密权威存储')
      }
      const check = this.verifyGeneration(state)
      if (!check.ok) {
        throw new StorageMigrationError(check.code, check.message)
      }
      const genDir = join(this.encryptedRoot, state.generation)
      const store = new EncryptedStore({
        dir: genDir,
        provider: this.provider,
        purpose: 'storage',
      })
      store.writeFile(`${rel}.enc`, data)
      const files: LegacyFileMap = { ...check.decrypted, [rel]: data }
      const summary = summarizeFileMap(files)
      const semanticHash = sha256(JSON.stringify(summary))
      const cipher = readFileSync(join(genDir, `${rel}.enc`))
      state.files[rel] = {
        relPath: rel,
        bytes: data.length,
        plaintextSha256: sha256(data),
        ciphertextSha256: sha256(cipher),
        status: 'verified',
      }
      for (const other of Object.keys(state.files)) {
        if (other === rel) continue
        const progress = state.files[other]!
        const plain = files[other]
        if (!plain) continue
        progress.status = 'verified'
      }
      state.semanticHash = semanticHash
      state.totalBytes = Object.values(files).reduce((sum, item) => sum + item.length, 0)
      state.copiedBytes = state.totalBytes
      state.verifiedAt = this.now()
      this.writeGenerationManifest(state, 'complete')
      this.persist(state)
    })
  }

  /** 当前活跃权威数据的加密存储（迁移完成并切换后可用）。 */
  activeStore(): EncryptedStore {
    const state = this.inspect()
    if (!state) throw new StorageMigrationError('INTERRUPTED', '尚未开始迁移')
    if (state.state !== 'completed' || state.active !== 'encrypted') {
      throw new StorageMigrationError('INTERRUPTED', '当前权威数据不是已完成的加密存储')
    }
    const check = this.verifyGeneration(state)
    if (!check.ok) {
      throw new StorageMigrationError(check.code, check.message)
    }
    return new EncryptedStore({
      dir: join(this.encryptedRoot, state.generation),
      provider: this.provider,
      purpose: 'storage',
    })
  }

  /** 只读生命周期评估（不修改任何文件，不访问密钥材料）。 */
  evaluateLifecycle(): LifecycleDecision {
    const outcome = this.inspectDetailed()
    const generational = this.discoverGenerations()
    const sourceExists = pathKind(this.sourceDir) === 'directory'
    if (outcome.kind === 'missing') {
      if (generational.names.length > 0) {
        return this.decision({
          lifecycle: 'recovery-required',
          authoritative: sourceExists ? 'legacy' : 'unknown',
          currentState: null,
          readableDirs: sourceExists ? ['legacy'] : [],
          writableDirs: [],
          canMigrate: false,
          canSwitch: false,
          canRollback: false,
          canCleanupBackup: false,
          requiresUserConfirmation: true,
          autoRecoverable: false,
          reason: '状态文件缺失但存在加密数据目录，需显式确认恢复（adoptGeneration）',
        })
      }
      if (!sourceExists) {
        return this.decision({
          lifecycle: 'fresh-install',
          authoritative: 'unknown',
          currentState: null,
          readableDirs: [],
          writableDirs: ['legacy', 'encrypted'],
          canMigrate: true,
          canSwitch: false,
          canRollback: false,
          canCleanupBackup: false,
          requiresUserConfirmation: false,
          autoRecoverable: true,
          reason: '无历史数据、无密钥记录，可初始化首次安装',
        })
      }
      return this.decision({
        lifecycle: 'legacy-active',
        authoritative: 'legacy',
        currentState: null,
        readableDirs: ['legacy'],
        writableDirs: ['legacy'],
        canMigrate: true,
        canSwitch: false,
        canRollback: false,
        canCleanupBackup: false,
        requiresUserConfirmation: false,
        autoRecoverable: true,
        reason: '存在原始明文数据，尚未开始迁移',
      })
    }
    if (outcome.kind !== 'ok') {
      return this.decision({
        lifecycle: outcome.kind === 'unsupported' ? 'unsupported-version' : 'recovery-required',
        authoritative: sourceExists ? 'legacy' : 'unknown',
        currentState: null,
        readableDirs: sourceExists ? ['legacy'] : [],
        writableDirs: [],
        canMigrate: false,
        canSwitch: false,
        canRollback: false,
        canCleanupBackup: false,
        requiresUserConfirmation: true,
        autoRecoverable: false,
        reason: outcome.message,
      })
    }
    const state = outcome.state
    const lifecycle = this.lifecycleOf(state)
    const encryptedReadable =
      state.active === 'encrypted' &&
      generational.names.includes(state.generation) &&
      lifecycle === 'encrypted-active'
    return this.decision({
      lifecycle,
      authoritative: state.active,
      currentState: state.state,
      readableDirs: [
        ...(sourceExists ? ['legacy'] : []),
        ...(encryptedReadable ? ['encrypted'] : []),
      ],
      writableDirs:
        state.active === 'encrypted' && lifecycle === 'encrypted-active'
          ? ['encrypted']
          : state.active === 'legacy'
            ? ['legacy']
            : [],
      canMigrate: ['not-started', 'failed', 'interrupted', 'rollback-required'].includes(
        state.state,
      ),
      canSwitch: state.state === 'switching',
      canRollback: state.plaintextBackup.retained,
      canCleanupBackup:
        state.state === 'completed' &&
        state.active === 'encrypted' &&
        state.plaintextBackup.retained &&
        state.plaintextBackup.status !== 'partial',
      requiresUserConfirmation: ['recovery-required', 'data-incomplete', 'rollback-required'].includes(
        state.state,
      ),
      autoRecoverable: ['switching', 'copying', 'verifying', 'preparing', 'interrupted'].includes(
        state.state,
      ),
      reason: state.error?.message ?? `当前状态：${state.state}`,
    })
  }

  private decision(value: Omit<LifecycleDecision, 'failurePreservesOriginal'>): LifecycleDecision {
    return { ...value, failurePreservesOriginal: true }
  }

  private dirHasEncryptedFiles(dir: string): boolean {
    if (pathKind(dir) !== 'directory') return false
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && this.dirHasEncryptedFiles(join(dir, entry.name))) return true
      if (entry.isFile() && entry.name.endsWith('.enc')) return true
    }
    return false
  }

  private validateLegacyFormats(files: LegacyFileMap): void {
    const projects = files['projects.json']
    if (!projects) return
    let parsed: { version?: unknown }
    try {
      parsed = JSON.parse(projects.toString('utf8')) as { version?: unknown }
    } catch {
      return
    }
    if (typeof parsed.version === 'number' && parsed.version > 1) {
      throw new StorageMigrationError(
        'FORMAT_UNSUPPORTED',
        `不支持的旧数据格式版本：${parsed.version}（原数据未改动）`,
      )
    }
  }

  private assertStableSource(rel: string, snapshot: Buffer): void {
    const path = join(this.sourceDir, rel)
    try {
      if (pathKind(path) !== 'file') {
        throw new StorageMigrationError('SOURCE_CHANGED', `源文件类型变化或已消失：${rel}`)
      }
      const stat = statSync(path)
      if (stat.size !== snapshot.length) {
        throw new StorageMigrationError('SOURCE_CHANGED', `源文件大小在迁移期间变化：${rel}`)
      }
      const current = readFileSync(path)
      if (sha256(current) !== sha256(snapshot)) {
        throw new StorageMigrationError('SOURCE_CHANGED', `源文件内容在迁移期间变化：${rel}`)
      }
    } catch (error) {
      if (error instanceof StorageMigrationError) throw error
      throw new StorageMigrationError('SOURCE_CHANGED', `源文件读取失败或已消失：${rel}`)
    }
  }
}

export { writeFileAtomicDurable }
