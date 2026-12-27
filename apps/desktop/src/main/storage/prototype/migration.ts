import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { EncryptedStore } from './encrypted-store'
import { KeyError, type FileKeyProvider } from './key-provider'
import {
  readFilesRecursive,
  summarizeFileMap,
  type LegacyFileMap,
  type StorageSummary,
} from './synthetic'

/**
 * 旧数据迁移原型（M9 第一阶段，仅用于隔离临时目录与合成数据）。
 *
 * 状态模型（与要求一致）：
 *   not-started → preparing → copying → verifying → switching → completed
 *   任何阶段失败/中断 → interrupted | failed | rollback-required
 *
 * 关键安全属性：
 * - 原始明文目录在整个过程中只被读取，绝不就地破坏性改写；新数据写入独立
 *   的加密代目录（`gen-<migrationId>`）。
 * - 每一步检查点写进 `migration-state.json`（仅元数据：相对路径、字节数、
 *   明文/密文 SHA-256、计数；不含用户内容与绝对路径）。
 * - 复制可重复执行：已完成且密文哈希校验通过的文件直接跳过，不重复插入记录。
 * - 切换前重新校验原始文件未被修改（stat + SHA-256），再逐文件解密核对
 *   明文哈希与语义摘要，全部通过后才原子写「active=encrypted」的完成状态。
 * - 状态文件与指针在同一份 JSON 里原子 rename：崩溃只会得到「旧的」或
 *   「新的」，不会出现半切换状态；`switching` 阶段崩溃由 recover 完成或回退。
 * - 明文原目录在用户显式确认清理之前保持可回退（rollback 只是把 active 改回
 *   legacy，原文件仍在）。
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

export const MIGRATION_STATE_VERSION = 1
const STATE_FILE = 'migration-state.json'

export type MigrationErrorCode =
  | 'FORMAT_UNSUPPORTED'
  | 'DISK_FULL'
  | 'USER_CANCELLED'
  | 'SOURCE_CHANGED'
  | 'VERIFY_FAILED'
  | 'KEY_UNAVAILABLE'
  | 'KEY_DENIED'
  | 'KEY_MISSING'
  | 'UNREGISTERED_ENCRYPTED_DATA'
  | 'ROLLBACK_UNAVAILABLE'
  | 'INTERRUPTED'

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

export interface MigrationStateFile {
  version: number
  state: MigrationState
  migrationId: string
  formatVersion: number
  instanceId: string
  /** 加密代目录名（相对 encryptedRoot，不含绝对路径）。 */
  generation: string
  /** 当前权威数据来源：迁移完成并切换后才是 encrypted。 */
  active: 'legacy' | 'encrypted'
  startedAt: number
  updatedAt: number
  totalBytes: number
  copiedBytes: number
  semanticHash?: string
  verifiedAt?: number
  files: Record<string, MigrationFileProgress>
  damagedFiles: string[]
  error?: { code: string; message: string }
  plaintextBackup: { retained: boolean; cleanedAt?: number }
}

export interface MigrationOptions {
  /** 现有明文数据目录（只读，不被就地修改）。 */
  sourceDir: string
  /** 加密数据根目录（状态文件与代目录所在位置）。 */
  encryptedRoot: string
  provider: FileKeyProvider
  now?: () => number
  /** 磁盘空间检查注入（测试模拟空间不足）。 */
  availableDiskBytes?: number
  /** 故障注入：完成 N 个文件复制后抛出中断错误。 */
  failAfterCopiedFiles?: number
  /** 故障注入：复制 N 个文件后持久化检查点并立即模拟进程崩溃。 */
  crashAfterCopiedFiles?: number
  /** 故障注入：持久化到指定状态后立即模拟进程崩溃。 */
  crashAtState?: MigrationState
  /** 用户取消（在切换之前生效）。 */
  signal?: { aborted: boolean }
}

export interface MigrationResult {
  state: MigrationState
  active: 'legacy' | 'encrypted'
  migrationId: string
  generation: string
  summary?: StorageSummary
  error?: { code: string; message: string }
}

class SimulatedCrashError extends Error {}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

function hashSummary(summary: StorageSummary): string {
  return sha256(JSON.stringify(summary))
}

export class StorageMigrator {
  private readonly sourceDir: string
  private readonly encryptedRoot: string
  private readonly provider: FileKeyProvider
  private readonly now: () => number
  private readonly statePath: string
  private copiedCount = 0
  private readonly options: MigrationOptions

  constructor(options: MigrationOptions) {
    this.options = options
    this.sourceDir = options.sourceDir
    this.encryptedRoot = options.encryptedRoot
    this.provider = options.provider
    this.now = options.now ?? Date.now
    this.statePath = join(this.encryptedRoot, STATE_FILE)
  }

  inspect(): MigrationStateFile | null {
    if (!existsSync(this.statePath)) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.statePath, 'utf8'))
    } catch {
      throw new StorageMigrationError('FORMAT_UNSUPPORTED', '迁移状态文件损坏，无法确认迁移阶段')
    }
    const state = parsed as Partial<MigrationStateFile>
    if (state.version !== MIGRATION_STATE_VERSION) {
      throw new StorageMigrationError(
        'FORMAT_UNSUPPORTED',
        `不支持的迁移状态版本：${String(state.version)}（原数据保持不变）`,
      )
    }
    return state as MigrationStateFile
  }

  private persist(state: MigrationStateFile): void {
    state.updatedAt = this.now()
    writeJsonAtomic(this.statePath, state)
  }

  private maybeCrash(state: MigrationState): void {
    if (this.options.crashAtState && state === this.options.crashAtState) {
      // 模拟进程在状态持久化后立即崩溃：不再执行任何收尾逻辑。
      this.options.crashAtState = undefined
      throw new SimulatedCrashError(`模拟崩溃于状态 ${state}`)
    }
  }

  private sourceFiles(): string[] {
    if (!existsSync(this.sourceDir)) return []
    return Object.keys(readFilesRecursive(this.sourceDir)).sort()
  }

  async run(): Promise<MigrationResult> {
    let existing: MigrationStateFile | null
    try {
      existing = this.inspect()
    } catch (error) {
      if (error instanceof StorageMigrationError) {
        return {
          state: 'failed',
          active: 'legacy',
          migrationId: '',
          generation: '',
          error: { code: error.code, message: error.message },
        }
      }
      throw error
    }

    // 已完成：幂等返回，不重复迁移、不重复写记录。
    if (existing && existing.state === 'completed' && existing.active === 'encrypted') {
      return {
        state: 'completed',
        active: 'encrypted',
        migrationId: existing.migrationId,
        generation: existing.generation,
      }
    }

    // switching 阶段崩溃恢复：已验证过则完成切换，否则回退到 legacy。
    if (existing && existing.state === 'switching') {
      if (existing.verifiedAt && existing.active === 'legacy') {
        existing.active = 'encrypted'
        existing.state = 'completed'
        this.persist(existing)
        return {
          state: 'completed',
          active: 'encrypted',
          migrationId: existing.migrationId,
          generation: existing.generation,
        }
      }
      existing.active = 'legacy'
      existing.state = 'rollback-required'
      existing.error = { code: 'INTERRUPTED', message: '切换阶段中断且尚未完成校验，已保持原始明文为权威' }
      this.persist(existing)
      return this.resultOf(existing)
    }

    const files = this.sourceFiles()
    if (files.length === 0 && !existing) {
      // 首次安装：没有历史数据。创建空加密代目录即可，不需要明文备份。
      const migrationId = randomUUID().slice(0, 12)
      const generation = `gen-${migrationId}`
      mkdirSync(join(this.encryptedRoot, generation), { recursive: true, mode: 0o700 })
      const fresh: MigrationStateFile = {
        version: MIGRATION_STATE_VERSION,
        state: 'completed',
        migrationId,
        formatVersion: 1,
        instanceId: this.provider.instanceId,
        generation,
        active: 'encrypted',
        startedAt: this.now(),
        updatedAt: this.now(),
        totalBytes: 0,
        copiedBytes: 0,
        files: {},
        damagedFiles: [],
        plaintextBackup: { retained: false },
      }
      this.persist(fresh)
      return {
        state: 'completed',
        active: 'encrypted',
        migrationId,
        generation,
        summary: summarizeFileMap({}),
      }
    }

    // 已有未登记加密数据（无状态文件）：绝不覆盖，交由人工/后续版本处理。
    if (!existing && existsSync(this.encryptedRoot)) {
      const entries = readdirSync(this.encryptedRoot).filter((name) => name.startsWith('gen-'))
      if (entries.some((name) => this.dirHasEncryptedFiles(join(this.encryptedRoot, name)))) {
        return {
          state: 'failed',
          active: 'legacy',
          migrationId: '',
          generation: '',
          error: {
            code: 'UNREGISTERED_ENCRYPTED_DATA',
            message: '检测到未登记的加密数据目录，拒绝覆盖或重新初始化',
          },
        }
      }
    }

    const state: MigrationStateFile = existing
      ? existing
      : {
          version: MIGRATION_STATE_VERSION,
          state: 'not-started',
          migrationId: randomUUID().slice(0, 12),
          formatVersion: 1,
          instanceId: this.provider.instanceId,
          generation: `gen-${randomUUID().slice(0, 12)}`,
          active: 'legacy',
          startedAt: this.now(),
          updatedAt: this.now(),
          totalBytes: 0,
          copiedBytes: 0,
          files: {},
          damagedFiles: [],
          plaintextBackup: { retained: true },
        }
    if (!existing) state.generation = `gen-${state.migrationId}`

    // 允许对可重试的失败（密钥暂不可用 / 磁盘不足 / 源文件变化 / 用户取消）继续。
    if (state.state === 'failed' && state.active === 'encrypted') {
      // 失败但指针已切到加密：必须人工处理，不自动回退。
      return this.resultOf(state)
    }

    try {
      if (state.instanceId !== this.provider.instanceId) {
        throw new StorageMigrationError('FORMAT_UNSUPPORTED', '迁移状态不属于当前安装实例')
      }
      // 1. 准备：校验源格式、磁盘空间、密钥可用性。
      state.state = 'preparing'
      delete state.error
      delete state.verifiedAt
      this.persist(state)
      this.maybeCrash('preparing')

      const legacy = readFilesRecursive(this.sourceDir)
      this.validateLegacyFormats(legacy)
      const summaryBefore = summarizeFileMap(legacy)
      const semanticHash = hashSummary(summaryBefore)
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

      // 密钥：已有密文时绝不新建覆盖；系统安全存储不可用时明确失败。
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

      // 2. 复制：逐文件加密到独立代目录，写检查点。
      state.state = 'copying'
      this.persist(state)
      this.maybeCrash('copying')
      mkdirSync(join(this.encryptedRoot, state.generation), { recursive: true, mode: 0o700 })
      const store = new EncryptedStore({
        dir: join(this.encryptedRoot, state.generation),
        provider: this.provider,
        purpose: 'storage',
      })
      for (const rel of Object.keys(legacy).sort()) {
        const data = legacy[rel]!
        const plaintextHash = sha256(data)
        const progress = state.files[rel]
        const encryptedRel = `${rel}.enc`
        const targetPath = join(store.dir, encryptedRel)
        if (progress && existsSync(targetPath)) {
          const existingCipher = readFileSync(targetPath)
          if (sha256(existingCipher) === progress.ciphertextSha256) {
            // 续跑：校验通过的已完成文件直接跳过，不重复写入。
            continue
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
      // 源文件在复制期间被外部修改：拒绝进入校验/切换。
      for (const rel of Object.keys(legacy).sort()) {
        this.assertStableSource(rel, legacy[rel]!)
      }
      const changed = this.sourceFiles()
      if (changed.length !== Object.keys(legacy).length) {
        throw new StorageMigrationError('SOURCE_CHANGED', '迁移期间源目录文件集合发生变化，已中止')
      }

      // 3. 校验：逐文件解密核对明文哈希 + 语义摘要。
      state.state = 'verifying'
      this.persist(state)
      this.maybeCrash('verifying')
      const decrypted: LegacyFileMap = {}
      for (const rel of Object.keys(state.files).sort()) {
        const progress = state.files[rel]!
        const cipherBytes = readFileSync(join(store.dir, `${rel}.enc`))
        if (sha256(cipherBytes) !== progress.ciphertextSha256) {
          throw new StorageMigrationError('VERIFY_FAILED', `密文哈希不一致：${rel}`)
        }
        const plain = store.readFileOrNull(`${rel}.enc`)
        if (!plain) throw new StorageMigrationError('VERIFY_FAILED', `加密文件缺失：${rel}`)
        if (sha256(plain) !== progress.plaintextSha256) {
          throw new StorageMigrationError('VERIFY_FAILED', `解密内容校验失败：${rel}`)
        }
        decrypted[rel] = plain
        progress.status = 'verified'
      }
      const summaryAfter = summarizeFileMap(decrypted)
      if (hashSummary(summaryAfter) !== semanticHash) {
        throw new StorageMigrationError('VERIFY_FAILED', '迁移后语义校验不一致（原数据未改动）')
      }
      for (const rel of Object.keys(state.files)) {
        const source = legacy[rel]
        if (source && sha256(source) !== state.files[rel]!.plaintextSha256) {
          throw new StorageMigrationError('SOURCE_CHANGED', `源文件在迁移期间发生变化：${rel}`)
        }
      }
      state.verifiedAt = this.now()
      state.copiedBytes = state.totalBytes
      this.persist(state)

      // 4. 切换：状态与指针在同一份文件里原子提交。
      state.state = 'switching'
      this.persist(state)
      this.maybeCrash('switching')
      state.active = 'encrypted'
      state.state = 'completed'
      this.persist(state)
      return {
        state: 'completed',
        active: 'encrypted',
        migrationId: state.migrationId,
        generation: state.generation,
        summary: summaryAfter,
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
      // 期间任何失败都保持 legacy 为权威（切换只在最后一步原子发生）。
      if (state.active !== 'encrypted') state.active = 'legacy'
      this.persist(state)
      return this.resultOf(state)
    }
  }

  /** 崩溃后恢复入口：等价于 run()，由状态机决定继续、完成或回退。 */
  async recover(): Promise<MigrationResult> {
    return this.run()
  }

  /** 显式回退到明文目录（仅在明文备份仍保留时可用）。 */
  async rollback(): Promise<void> {
    const state = this.inspect()
    if (!state) throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '没有可回退的迁移记录')
    if (!state.plaintextBackup.retained) {
      throw new StorageMigrationError(
        'ROLLBACK_UNAVAILABLE',
        '明文备份已清理，无法直接回退（请使用加密备份恢复）',
      )
    }
    if (!this.sourceFiles().length) {
      throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '原始明文目录内容缺失，无法回退')
    }
    state.active = 'legacy'
    state.state = 'rollback-required'
    state.error = { code: 'INTERRUPTED', message: '用户回退到原始明文目录' }
    this.persist(state)
  }

  /**
   * 清理明文迁移备份：仅在用户显式确认后调用，且要求加密侧已完成并保持完整。
   * 清理后无法再回退到明文，只能通过加密备份恢复。
   */
  async cleanupPlaintextBackup(options: { confirm: boolean }): Promise<void> {
    if (!options.confirm) {
      throw new StorageMigrationError(
        'ROLLBACK_UNAVAILABLE',
        '清理明文备份需要用户明确确认（confirm: true）',
      )
    }
    const state = this.inspect()
    if (!state || state.state !== 'completed' || state.active !== 'encrypted') {
      throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '迁移尚未完成，不能清理明文备份')
    }
    const store = this.activeStore()
    for (const rel of Object.keys(state.files)) {
      const plain = store.readFileOrNull(`${rel}.enc`)
      if (!plain || sha256(plain) !== state.files[rel]!.plaintextSha256) {
        throw new StorageMigrationError('ROLLBACK_UNAVAILABLE', '加密侧校验失败，拒绝清理明文备份')
      }
    }
    for (const rel of Object.keys(state.files)) {
      const target = join(this.sourceDir, rel)
      if (existsSync(target)) rmSync(target, { force: true })
    }
    state.plaintextBackup = { retained: false, cleanedAt: this.now() }
    this.persist(state)
  }

  /** 当前活跃权威数据的加密存储（迁移完成并切换后可用）。 */
  activeStore(): EncryptedStore {
    const state = this.inspect()
    if (!state) throw new StorageMigrationError('INTERRUPTED', '尚未开始迁移')
    if (state.active !== 'encrypted') {
      throw new StorageMigrationError('INTERRUPTED', '当前权威数据仍是明文目录，未切换到加密存储')
    }
    return new EncryptedStore({
      dir: join(this.encryptedRoot, state.generation),
      provider: this.provider,
      purpose: 'storage',
    })
  }

  private resultOf(state: MigrationStateFile): MigrationResult {
    return {
      state: state.state,
      active: state.active,
      migrationId: state.migrationId,
      generation: state.generation,
      ...(state.error ? { error: state.error } : {}),
    }
  }

  private dirHasEncryptedFiles(dir: string): boolean {
    if (!existsSync(dir)) return false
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
      // 源文件部分损坏：不阻断迁移，原样加密保留，损坏在诊断中记录。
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
