import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { acquireOwnershipLock, OwnershipLockError } from './lock-ownership.ts'
import { notifyWriteCommitted, type TransactionWriteContext } from '../transaction-write-observer.ts'

/**
 * M9 数据安全第一阶段：隔离的密钥提供器原型（不接入生产默认路径）。
 *
 * 设计原则：
 * - 数据密钥（DEK）是 32 字节随机数，只存在于内存和「系统安全存储包装后的
 *   形式」里；磁盘文件只有 wrappedKey，不出现明文密钥。
 * - 系统安全存储适配面（SystemKeyring）明确区分可用 / 不可用 / 锁定 / 用户拒绝，
 *   不可用时绝不静默降级为明文，也绝不生成新密钥覆盖已有密文。
 * - 一个安装实例（instanceId，首次创建时随机生成并留在数据目录）拥有独立密钥
 *   注册表与 AAD 上下文，不同目录/不同设备互不共享密钥。
 * - 密钥轮换：按 (purpose) 递增 keyVersion 生成新 kid，旧 kid 保留用于解密旧
 *   密文，全部重加密后可显式 retire。
 */

export type KeyErrorCode =
  | 'KEY_UNAVAILABLE'
  | 'KEY_DENIED'
  | 'KEY_MISSING'
  | 'KEY_CORRUPT'
  | 'KEY_MISMATCH'
  | 'KEY_FORMAT_UNSUPPORTED'

export class KeyError extends Error {
  readonly code: KeyErrorCode
  readonly reason?: string
  constructor(code: KeyErrorCode, message: string, reason?: string) {
    super(message)
    this.name = 'KeyError'
    this.code = code
    this.reason = reason
  }
}

/** 系统安全存储（对应 Electron safeStorage）的最小抽象面。 */
export interface SystemKeyring {
  isAvailable(): boolean
  /** 用系统密钥包装一段密钥材料；context 绑定实例与用途，防止跨实例搬运。 */
  wrap(plain: Buffer, context: string): Buffer
  unwrap(wrapped: Buffer, context: string): Buffer
}

/**
 * 模拟系统钥匙串（仅用于隔离测试）：内部用一把「系统根密钥」做 AES-256-GCM
 * 包装，语义对齐 macOS Keychain / Windows DPAPI / Linux Secret Service。
 *
 * 支持切换模式模拟：available / unavailable（无后端）/ locked（系统锁定）/
 * denied（用户取消授权）。不同 accountId 模拟不同系统账户或不同设备。
 */
export class MockSystemKeyring implements SystemKeyring {
  private mode: 'available' | 'unavailable' | 'locked' | 'denied' = 'available'
  private readonly accountId: string
  private readonly rootKey: Buffer

  constructor(accountId: string = 'account-default', rootKey: Buffer = randomBytes(32)) {
    if (rootKey.length !== 32) throw new Error('MockSystemKeyring 根密钥必须是 32 字节')
    this.accountId = accountId
    this.rootKey = Buffer.from(rootKey)
  }

  setMode(mode: 'available' | 'unavailable' | 'locked' | 'denied'): void {
    this.mode = mode
  }

  getMode(): string {
    return this.mode
  }

  /** 切换系统账户/设备：旧包装将无法解开（模拟换设备/换系统账户）。 */
  clone(): MockSystemKeyring {
    const copy = new MockSystemKeyring(this.accountId, this.rootKey)
    copy.mode = this.mode
    return copy
  }

  isAvailable(): boolean {
    return this.mode === 'available'
  }

  private assertAvailable(operation: string): void {
    if (this.mode === 'available') return
    if (this.mode === 'denied') {
      throw new KeyError('KEY_DENIED', `系统钥匙串授权被拒绝，无法${operation}密钥`)
    }
    if (this.mode === 'locked') {
      throw new KeyError('KEY_UNAVAILABLE', `系统钥匙串已锁定，无法${operation}密钥`, 'locked')
    }
    throw new KeyError('KEY_UNAVAILABLE', `系统安全存储不可用，无法${operation}密钥`, 'unavailable')
  }

  wrap(plain: Buffer, context: string): Buffer {
    this.assertAvailable('包装')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.rootKey, iv)
    cipher.setAAD(Buffer.from(`${this.accountId}|${context}`, 'utf8'))
    const ct = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([Buffer.from([1]), iv, tag, ct])
  }

  unwrap(wrapped: Buffer, context: string): Buffer {
    this.assertAvailable('解开')
    if (wrapped.length < 1 + 12 + 16 + 1 || wrapped[0] !== 1) {
      throw new KeyError('KEY_CORRUPT', '包装后的密钥格式无效')
    }
    const iv = wrapped.subarray(1, 13)
    const tag = wrapped.subarray(13, 29)
    const ct = wrapped.subarray(29)
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.rootKey, iv)
      decipher.setAAD(Buffer.from(`${this.accountId}|${context}`, 'utf8'))
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ct), decipher.final()])
    } catch {
      // 不同系统账户/设备或根密钥不匹配：认证失败，不产生任何明文。
      throw new KeyError('KEY_MISMATCH', '系统安全存储无法解开该密钥（系统账户或设备不匹配）')
    }
  }
}

export interface DataKey {
  readonly kid: string
  readonly purpose: string
  readonly keyVersion: number
  readonly key: Buffer
}

interface StoredKeyEntry {
  version: 1
  purpose: string
  kid: string
  keyVersion: number
  protection: 'system-keyring'
  wrappedKey: string
  createdAt: number
  retired?: boolean
}

interface KeyRegistry {
  version: 1
  instanceId: string
  keys: Record<string, StoredKeyEntry>
}

const KEY_BYTES = 32
const REGISTRY_VERSION = 1
const INSTANCE_FILE = 'prototype-instance.json'
const KEY_REGISTRY_FILE = 'prototype-keys.json'

function writeFileAtomic(
  path: string,
  content: string,
  writeContext?: TransactionWriteContext | null,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  notifyWriteCommitted(path, writeContext)
}

export interface KeyProviderOptions {
  /** 该安装实例的数据目录（密钥注册表与实例标识所在目录）。 */
  dataDir: string
  /** 系统安全存储实现（测试用 MockSystemKeyring；生产需接 Electron safeStorage）。 */
  keyring: SystemKeyring
  now?: () => number
  randomId?: () => string
  randomKey?: () => Buffer
  /**
   * 文件命名空间：不同用途/安装使用独立实例标识与密钥注册表文件，
   * 避免与生产凭据（secret-keys.json）或搜索索引密钥混用。
   * 默认 prototype（兼容既有测试/原型）。
   */
  namespace?: string
  /** 仅迁移事务传入：将本提供器实例的真实写入归属到该事务上下文。 */
  writeContext?: TransactionWriteContext | null
}

/**
 * 文件化密钥提供器原型：注册表 `prototype-keys.json` 只保存系统包装后的密钥。
 */
export class FileKeyProvider {
  private readonly dataDir: string
  private readonly namespace: string
  private readonly keyring: SystemKeyring
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly randomKey: () => Buffer
  private readonly writeContext: TransactionWriteContext | null
  private readonly instancePath: string
  private readonly registryPath: string
  private cachedInstanceId: string | null = null
  /** 注册表解析缓存（按 stat 指纹失效；仍每次读目录状态以感知跨进程轮换/退役）。 */
  private registryCache: { signature: string; registry: KeyRegistry } | null = null
  /** 热路径解的 DEK 内存缓存：每次使用前仍校验钥匙串可用与密钥未退役。 */
  private readonly hotKeyCache = new Map<string, DataKey>()

  constructor(options: KeyProviderOptions) {
    this.dataDir = options.dataDir
    this.keyring = options.keyring
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
    this.randomKey = options.randomKey ?? (() => randomBytes(KEY_BYTES))
    this.writeContext = options.writeContext ?? null
    const namespace = options.namespace ?? 'prototype'
    if (!/^[a-z0-9-]{1,32}$/.test(namespace)) {
      throw new Error('密钥命名空间名称无效')
    }
    this.namespace = namespace
    const instanceFile = namespace === 'prototype' ? INSTANCE_FILE : `${namespace}-instance.json`
    const registryFile = namespace === 'prototype' ? KEY_REGISTRY_FILE : `${namespace}-keys.json`
    this.instancePath = join(this.dataDir, instanceFile)
    this.registryPath = join(this.dataDir, registryFile)
  }

  /**
   * 读取或创建安装实例标识。
   *
   * 已有密钥注册表但没有实例标识时视为「密钥/元数据缺失」，不自动生成新的
   * 实例标识覆盖——否则旧密文会被误判为属于新实例。
   */
  private withRegistryLock<T>(purpose: string, fn: () => T): T {
    let lock
    try {
      lock = acquireOwnershipLock(`${this.registryPath}.lock`, {
        purpose,
        now: () => this.now(),
      })
    } catch (error) {
      if (error instanceof OwnershipLockError) {
        throw new KeyError(
          'KEY_UNAVAILABLE',
          `密钥注册表正被其他进程使用（${error.message}），拒绝并发修改`,
          'key-registry-busy',
        )
      }
      throw error
    }
    try {
      return fn()
    } finally {
      lock.release()
    }
  }

  get instanceId(): string {
    if (this.cachedInstanceId) return this.cachedInstanceId
    if (existsSync(this.instancePath)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(this.instancePath, 'utf8'))
      } catch {
        throw new KeyError('KEY_CORRUPT', '实例标识文件损坏')
      }
      const id = (parsed as { instanceId?: unknown } | null)?.instanceId
      if (typeof id !== 'string' || id.length < 8) {
        throw new KeyError('KEY_CORRUPT', '实例标识文件内容无效')
      }
      this.cachedInstanceId = id
      return id
    }
    if (existsSync(this.registryPath)) {
      throw new KeyError('KEY_CORRUPT', '密钥注册表存在但实例标识缺失，拒绝重新初始化')
    }
    // 多进程首次启动协调：拿到实例锁后重新检查，避免并发生成两个实例标识。
    let lock
    try {
      lock = acquireOwnershipLock(`${this.instancePath}.lock`, {
        purpose: 'key-instance-init',
        now: () => this.now(),
      })
    } catch (error) {
      if (error instanceof OwnershipLockError) {
        throw new KeyError(
          'KEY_UNAVAILABLE',
          `安装实例初始化正被其他进程占用：${error.message}`,
          'instance-init-busy',
        )
      }
      throw error
    }
    try {
      if (existsSync(this.instancePath)) {
        const parsed = JSON.parse(readFileSync(this.instancePath, 'utf8')) as {
          instanceId?: unknown
        }
        if (typeof parsed.instanceId !== 'string' || parsed.instanceId.length < 8) {
          throw new KeyError('KEY_CORRUPT', '实例标识文件内容无效')
        }
        this.cachedInstanceId = parsed.instanceId
        return parsed.instanceId
      }
      if (existsSync(this.registryPath)) {
        throw new KeyError('KEY_CORRUPT', '密钥注册表存在但实例标识缺失，拒绝重新初始化')
      }
      const id = this.randomId()
      writeFileAtomic(
        this.instancePath,
        `${JSON.stringify({ version: 1, instanceId: id, createdAt: this.now() }, null, 2)}\n`,
        this.writeContext,
      )
      this.cachedInstanceId = id
      return id
    } finally {
      lock.release()
    }
  }

  /**
   * 只读探测密钥目录的现状（不创建实例文件、不读取/解密密钥材料）。
   * 用于区分「真正首次安装」与「已有密钥但数据目录缺失/丢失」。
   */
  peekPresence(): {
    instanceFile: boolean
    registryFile: boolean
    keyCount: number | null
  } {
    const instanceFile = existsSync(this.instancePath)
    const registryFile = existsSync(this.registryPath)
    let keyCount: number | null = null
    if (registryFile) {
      try {
        keyCount = Object.keys(this.readRegistry()?.keys ?? {}).length
      } catch {
        keyCount = null
      }
    }
    return { instanceFile, registryFile, keyCount }
  }

  /** 该提供器数据目录（密钥注册表与实例标识所在目录）。 */
  get dataDirPath(): string {
    return this.dataDir
  }

  /**
   * 在另一个数据目录上创建共享同一系统钥匙串与命名空间的提供器。
   * 恢复事务用它在 staging 目录生成新安装身份与密钥，提交后再由原
   * provider 在目标目录读取同一份密钥状态（不复制源安装密钥）。
   */
  relocate(dataDir: string): FileKeyProvider {
    return new FileKeyProvider({
      dataDir,
      keyring: this.keyring,
      now: this.now,
      randomId: this.randomId,
      randomKey: this.randomKey,
      namespace: this.namespace,
      writeContext: this.writeContext,
    })
  }

  /** 只读探测实例标识，不创建新实例（用于打开已有目录前判断）。 */
  peekInstanceId(): string | null {
    if (this.cachedInstanceId) return this.cachedInstanceId
    if (!existsSync(this.instancePath)) return null
    try {
      const parsed = JSON.parse(readFileSync(this.instancePath, 'utf8')) as { instanceId?: unknown }
      return typeof parsed.instanceId === 'string' ? parsed.instanceId : null
    } catch {
      throw new KeyError('KEY_CORRUPT', '实例标识文件损坏')
    }
  }

  private readRegistry(): KeyRegistry | null {
    let signature: string
    try {
      const st = statSync(this.registryPath)
      signature = `${st.ino}:${st.size}:${st.mtimeMs}`
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.registryCache = null
        return null
      }
      throw new KeyError('KEY_UNAVAILABLE', '无法读取密钥注册表状态')
    }
    if (this.registryCache && this.registryCache.signature === signature) {
      return this.registryCache.registry
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.registryPath, 'utf8'))
    } catch {
      throw new KeyError('KEY_CORRUPT', '密钥注册表损坏，原文件保留')
    }
    const registry = parsed as Partial<KeyRegistry> | null
    if (
      !registry ||
      registry.version !== REGISTRY_VERSION ||
      typeof registry.instanceId !== 'string' ||
      !registry.keys ||
      typeof registry.keys !== 'object'
    ) {
      throw new KeyError('KEY_CORRUPT', '密钥注册表格式无效，原文件保留')
    }
    this.registryCache = { signature, registry: registry as KeyRegistry }
    return registry as KeyRegistry
  }

  private writeRegistry(registry: KeyRegistry): void {
    writeFileAtomic(
      this.registryPath,
      `${JSON.stringify(registry, null, 2)}\n`,
      this.writeContext,
    )
    this.registryCache = null
  }

  private contextFor(instanceId: string, entry: StoredKeyEntry): string {
    return `${instanceId}|${entry.purpose}|v${entry.keyVersion}|${entry.kid}`
  }

  private entryToKey(entry: StoredKeyEntry, instanceId: string): DataKey {
    if (entry.protection !== 'system-keyring') {
      throw new KeyError('KEY_FORMAT_UNSUPPORTED', `不支持的密钥保护方式：${String(entry.protection)}`)
    }
    if (!this.keyring.isAvailable()) {
      // 统一走 keyring 的明确错误（denied / locked / unavailable），绝不降级。
      // 通过调用一次 unwrap 让适配器给出精确原因（不可用时也会抛错）。
      this.keyring.unwrap(Buffer.alloc(0), 'probe')
    }
    const wrapped = Buffer.from(entry.wrappedKey, 'base64')
    const raw = this.keyring.unwrap(wrapped, this.contextFor(instanceId, entry))
    if (raw.length !== KEY_BYTES) throw new KeyError('KEY_CORRUPT', '密钥长度无效')
    return { kid: entry.kid, purpose: entry.purpose, keyVersion: entry.keyVersion, key: raw }
  }

  /**
   * 取指定用途的当前数据密钥；不存在且允许创建时生成新密钥。
   * 系统安全存储不可用时抛出明确错误，不创建明文密钥、不覆盖已有密文。
   */
  getOrCreateKey(purpose: string, options: { create?: boolean } = {}): DataKey {
    const create = options.create ?? true
    if (!options.create) return this.getOrCreateKeyUnlocked(purpose, options)
    // 已存在的密钥读取无需独占注册表锁：主进程与 utilityProcess 各自追加会话/
    // 事件记录时频繁读取同一用途密钥，若每次都抢占注册表锁会互相拒绝（busy）。
    // 只有真正需要创建新密钥时才进入独占锁路径，并在锁内重新检查。
    try {
      return this.getOrCreateKeyUnlocked(purpose, { create: false })
    } catch (error) {
      if (!(error instanceof KeyError) || error.code !== 'KEY_MISSING') throw error
    }
    return this.withRegistryLock('key-create', () => this.getOrCreateKeyUnlocked(purpose, options))
  }

  private getOrCreateKeyUnlocked(purpose: string, options: { create?: boolean } = {}): DataKey {
    const create = options.create ?? true
    const instanceId = this.instanceId
    const registry = this.readRegistry()
    const keys = registry?.keys ?? {}
    const entries = Object.values(keys).filter((entry) => entry.purpose === purpose)
    const active = entries
      .filter((entry) => !entry.retired)
      .sort((a, b) => b.keyVersion - a.keyVersion)[0]
    if (registry && registry.instanceId !== instanceId) {
      throw new KeyError('KEY_MISMATCH', '密钥注册表不属于当前安装实例')
    }
    if (active) return this.entryToKey(active, instanceId)
    if (!create) {
      throw new KeyError('KEY_MISSING', '数据密钥不存在（不会自动生成新密钥）')
    }
    if (!this.keyring.isAvailable()) {
      // 让适配器抛出具体原因（unavailable / locked / denied）。
      this.keyring.wrap(Buffer.alloc(0), 'probe')
      throw new KeyError('KEY_UNAVAILABLE', '系统安全存储不可用，拒绝创建数据密钥')
    }
    const key = this.randomKey()
    if (key.length !== KEY_BYTES) throw new KeyError('KEY_CORRUPT', '随机密钥长度无效')
    const kid = this.randomId()
    const keyVersion = entries.reduce((max, entry) => Math.max(max, entry.keyVersion), 0) + 1
    const baseEntry: StoredKeyEntry = {
      version: 1,
      purpose,
      kid,
      keyVersion,
      protection: 'system-keyring',
      wrappedKey: '',
      createdAt: this.now(),
    }
    let wrapped: Buffer
    try {
      wrapped = this.keyring.wrap(key, this.contextFor(instanceId, baseEntry))
    } catch (error) {
      if (error instanceof KeyError) throw error
      throw new KeyError('KEY_UNAVAILABLE', '系统安全存储无法包装新密钥')
    }
    const entry: StoredKeyEntry = { ...baseEntry, wrappedKey: wrapped.toString('base64') }
    const next: KeyRegistry = {
      version: REGISTRY_VERSION,
      instanceId,
      keys: { ...keys, [kid]: entry },
    }
    this.writeRegistry(next)
    return { kid, purpose, keyVersion, key }
  }

  /**
   * 密钥生命周期守卫：确认系统安全存储当前可用。
   * 已缓存 DEK 的长期写实例在每次追加/提交前应调用，避免系统钥匙串重新锁定后
   * 仍凭内存缓存继续读写；不可用时抛出明确的 KEY_UNAVAILABLE/KEY_DENIED。
   */
  assertKeyringAvailable(): void {
    if (this.keyring.isAvailable()) return
    // 由适配器给出精确原因（locked/unavailable/denied）。
    this.keyring.wrap(Buffer.alloc(0), 'availability-probe')
    throw new KeyError('KEY_UNAVAILABLE', '系统安全存储不可用')
  }

  /** 确认某个 kid 仍是该用途下未退役的有效密钥（防止已撤销密钥继续写入）。 */
  assertKeyActive(purpose: string, kid: string): void {
    const instanceId = this.instanceId
    const registry = this.readRegistry()
    if (!registry) throw new KeyError('KEY_MISSING', '密钥注册表不存在')
    if (registry.instanceId !== instanceId) {
      throw new KeyError('KEY_MISMATCH', '密钥注册表不属于当前安装实例')
    }
    const entry = registry.keys[kid]
    if (!entry) throw new KeyError('KEY_MISSING', '找不到该密钥标识对应的密钥')
    if (entry.retired) throw new KeyError('KEY_MISSING', '该密钥已退役，拒绝继续使用')
    if (entry.purpose !== purpose) {
      throw new KeyError('KEY_MISMATCH', '密钥用途与当前操作不一致')
    }
  }

  /** 按 kid 取密钥用于解密（不存在/已清理时报 KEY_MISSING，绝不新建）。 */
  getKeyById(kid: string): DataKey {
    const instanceId = this.instanceId
    const registry = this.readRegistry()
    if (!registry) throw new KeyError('KEY_MISSING', '密钥注册表不存在')
    if (registry.instanceId !== instanceId) {
      throw new KeyError('KEY_MISMATCH', '密钥注册表不属于当前安装实例')
    }
    const entry = registry.keys[kid]
    if (!entry) throw new KeyError('KEY_MISSING', '找不到该密钥标识对应的密钥')
    if (entry.retired) throw new KeyError('KEY_MISSING', '该密钥已退役，拒绝解密历史密文')
    return this.entryToKey(entry, instanceId)
  }

  /**
   * 热路径（如逐事件 spool 加密）：缓存已解包 DEK 的内存副本，但每次调用仍：
   * 1) 检查系统钥匙串当前可用（锁定/不可用时显式失败，不继续用缓存）；
   * 2) 按注册表 stat 指纹校验密钥仍存在、未退役、用途一致。
   * 这不是绕过钥匙串的旁路，只是避免每个事件重复 unwrap 与整文件解析。
   */
  getOrCreateCachedKey(purpose: string): DataKey {
    this.assertKeyringAvailable()
    const registry = this.readRegistry()
    if (!registry) return this.getOrCreateKey(purpose, { create: true })
    if (registry.instanceId !== this.instanceId) {
      throw new KeyError('KEY_MISMATCH', '密钥注册表不属于当前安装实例')
    }
    const entries = Object.values(registry.keys).filter(
      (entry) => entry.purpose === purpose && !entry.retired,
    )
    if (entries.length === 0) return this.getOrCreateKey(purpose, { create: true })
    const current = entries.sort((a, b) => b.keyVersion - a.keyVersion)[0]!
    return this.cachedEntryToKey(current, registry.instanceId)
  }

  getKeyByIdCached(kid: string): DataKey {
    this.assertKeyringAvailable()
    const instanceId = this.instanceId
    const registry = this.readRegistry()
    if (!registry) throw new KeyError('KEY_MISSING', '密钥注册表不存在')
    if (registry.instanceId !== instanceId) {
      throw new KeyError('KEY_MISMATCH', '密钥注册表不属于当前安装实例')
    }
    const entry = registry.keys[kid]
    if (!entry) throw new KeyError('KEY_MISSING', '找不到该密钥标识对应的密钥')
    if (entry.retired) throw new KeyError('KEY_MISSING', '该密钥已退役，拒绝解密历史密文')
    return this.cachedEntryToKey(entry, instanceId)
  }

  /** 丢弃热路径内存中的 DEK 副本（应用主动锁定/关闭时调用）。 */
  invalidateKeyCache(): void {
    this.hotKeyCache.clear()
  }

  private cachedEntryToKey(entry: StoredKeyEntry, instanceId: string): DataKey {
    const cached = this.hotKeyCache.get(entry.kid)
    if (
      cached &&
      cached.purpose === entry.purpose &&
      cached.keyVersion === entry.keyVersion &&
      cached.key.length === KEY_BYTES
    ) {
      return cached
    }
    const key = this.entryToKey(entry, instanceId)
    this.hotKeyCache.set(entry.kid, key)
    return key
  }

  /**
   * 显式轮换（要求当前用途已有密钥时才递增版本）：真实轮换用。
   * 与 rotateKey 的区别：这里即使当前没有密钥也会先要求已存在。
   */
  rotateExistingKey(purpose: string): DataKey {
    return this.withRegistryLock('key-rotate', () => this.rotateExistingKeyUnlocked(purpose))
  }

  private rotateExistingKeyUnlocked(purpose: string): DataKey {
    const instanceId = this.instanceId
    const registry = this.readRegistry()
    const keys = registry?.keys ?? {}
    const entries = Object.values(keys).filter((entry) => entry.purpose === purpose && !entry.retired)
    if (entries.length === 0) throw new KeyError('KEY_MISSING', '当前用途没有可轮换的密钥')
    const current = entries.sort((a, b) => b.keyVersion - a.keyVersion)[0]!
    const key = this.randomKey()
    const kid = this.randomId()
    const baseEntry: StoredKeyEntry = {
      version: 1,
      purpose,
      kid,
      keyVersion: current.keyVersion + 1,
      protection: 'system-keyring',
      wrappedKey: '',
      createdAt: this.now(),
    }
    const wrapped = this.keyring.wrap(key, this.contextFor(instanceId, baseEntry))
    const entry: StoredKeyEntry = { ...baseEntry, wrappedKey: wrapped.toString('base64') }
    this.writeRegistry({
      version: REGISTRY_VERSION,
      instanceId,
      keys: { ...keys, [kid]: entry },
    })
    return { kid, purpose, keyVersion: baseEntry.keyVersion, key }
  }

  /** 显式退役旧密钥：仅在确认历史密文已全部重加密后调用。 */
  retireKey(kid: string): void {
    this.withRegistryLock('key-retire', () => this.retireKeyUnlocked(kid))
  }

  private retireKeyUnlocked(kid: string): void {
    const instanceId = this.instanceId
    const registry = this.readRegistry()
    if (!registry || registry.instanceId !== instanceId) {
      throw new KeyError('KEY_MISSING', '密钥注册表不存在或不属于当前实例')
    }
    const entry = registry.keys[kid]
    if (!entry) throw new KeyError('KEY_MISSING', '找不到该密钥标识')
    this.writeRegistry({
      ...registry,
      keys: { ...registry.keys, [kid]: { ...entry, retired: true } },
    })
  }

  /** 诊断摘要：只暴露标识与数量，不暴露任何密钥材料。 */
  describe(): {
    instanceId: string
    keyringAvailable: boolean
    keys: Array<{ kid: string; purpose: string; keyVersion: number; retired: boolean }>
  } {
    const registry = this.readRegistry()
    const keys = registry ? Object.values(registry.keys) : []
    return {
      instanceId: this.peekInstanceId() ?? '',
      keyringAvailable: this.keyring.isAvailable(),
      keys: keys.map((entry) => ({
        kid: entry.kid,
        purpose: entry.purpose,
        keyVersion: entry.keyVersion,
        retired: entry.retired === true,
      })),
    }
  }
}

/** 常数时间比较（避免口令/摘要校验的风格差异；不用于密钥派生）。 */
export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}
