import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describeError } from '@nioma/protocol'
import type {
  CredentialActiveVersion,
  CredentialProtectionState,
  CredentialProtectionStatus,
  ErrorCode,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from './safe-file'
import type { SecretStore } from './secret-store'

export const CREDENTIAL_KEY_REGISTRY_FILE = 'secret-keys.json'
export const CREDENTIAL_POINTER_FILE = 'secrets.state.json'
export const CREDENTIAL_DATA_FILE = 'secrets.v2.json'
/**
 * 旧版迁移的提交状态文件（第三轮 P0）。
 *
 * - pending：切换版本指针前写入，记录从旧版读到的完整条目清单（ID 集合、
 *   数量、值的 HMAC 摘要）；恢复未完成迁移时必须据此重新校验新版数据，
 *   不能只凭「现有条目都能解密」。
 * - committed：新版数据完整验证通过后写入；此后新版是唯一权威，旧文件
 *   仅作为待清理副本，用户后续的修改/删除不会再被旧数据覆盖或复活。
 *
 * 文件保留（不删除）：迁移完成后若旧副本因清理失败或从备份恢复而再次出现，
 * 仍能据此判定新版权威并安全清理。
 */
export const CREDENTIAL_MIGRATION_FILE = 'secrets.migration.json'
/** 旧版 FileSecretStore 的密文文件，只读迁移后清理。 */
export const LEGACY_SECRETS_FILE = 'secrets.json'
/** 旧版同目录明文密钥，迁移完成后清理；绝不再生成。 */
export const LEGACY_MASTER_KEY_FILE = 'master.key'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const DATA_KEY_PURPOSE = 'credentials'
const DATA_KEY_VERSION = 1
const DATA_FORMAT_VERSION = 2
const POINTER_FORMAT_VERSION = 1
const ENTRY_VERSION_V2 = 'v2'
const ENTRY_VERSION_V1 = 'v1'
/** 异常期间的临时凭据提示：界面、状态与实际行为共用同一表述。 */
const SESSION_ONLY_HINT =
  '新填写的凭据仅本次会话有效，不会写入磁盘，恢复后也不会自动保存，也不会覆盖已保存的凭据；如需持久保存请重新填写。'
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Electron 45 async safeStorage decrypt 返回值（result / shouldReEncrypt）。 */
export interface SafeStorageDecryptResult {
  result: string
  shouldReEncrypt: boolean
}

/**
 * Electron 45 safeStorage 适配面。凭据存储不直接 import electron，
 * 便于单测注入可控的系统保护（可用性、锁定、不同系统密钥）。
 *
 * 生产实现（electron-safe-storage.ts）只调用 Electron 异步 API：
 * isAsyncEncryptionAvailable / encryptStringAsync / decryptStringAsync。
 * 下方的同步成员仅作为「已预热内存缓存 / 测试同步适配器」兼容面，
 * 绝不允许在 Electron 实现中回退到已弃用的同步 safeStorage API。
 */
export interface SafeStorageAdapter {
  isAsyncEncryptionAvailable?(): Promise<boolean>
  encryptStringAsync?(plainText: string): Promise<Buffer>
  decryptStringAsync?(encrypted: Buffer): Promise<SafeStorageDecryptResult | string>
  /** 可选：强制重新探测系统保护可用性并更新内存缓存。 */
  refreshAsync?(): Promise<SafeStorageProbe>
  /** Electron 生产适配器：读取启动时异步预热的内存探测缓存。 */
  getCachedProbe?(): SafeStorageProbe
  /** Electron 生产适配器：仅从已预热解密缓存读取，不调用任何同步系统 API。 */
  decryptStringCached?(encrypted: Buffer): string
  /** 可选：同步测试适配器实现（仅测试注入；Electron 生产实现不提供）。 */
  isEncryptionAvailable?(): boolean
  encryptString?(plainText: string): Buffer
  decryptString?(encrypted: Buffer): string
  /** Linux 上显式检查 backend；basic_text 视为系统保护不可用。 */
  getSelectedStorageBackend?(): string
}

/** 系统保护（safeStorage）当前可用性与后端名称。 */
export interface SafeStorageProbe {
  available: boolean
  backend: string
}

function backendForPlatform(
  protection: SafeStorageAdapter,
  platform: NodeJS.Platform,
): string {
  if (platform === 'darwin') return 'keychain'
  if (platform === 'win32') return 'dpapi'
  if (platform === 'linux') {
    try {
      return typeof protection.getSelectedStorageBackend === 'function'
        ? protection.getSelectedStorageBackend()
        : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  return 'safeStorage'
}

function applyLinuxBackendCheck(
  available: boolean,
  backend: string,
  platform: NodeJS.Platform,
): boolean {
  if (!available || platform !== 'linux') return available
  // Linux 只有真实钥匙环才算系统保护；basic_text / unknown 一律视为不可用。
  return (
    backend === 'gnome_libsecret' ||
    backend === 'kwallet' ||
    backend === 'kwallet5' ||
    backend === 'kwallet6'
  )
}

/**
 * 探测 Electron safeStorage 的系统保护可用性（同步缓存 / 测试适配器）。
 *
 * CredentialStore 与搜索索引密钥存储共用同一判定（Linux 上只有真实密钥环
 * 才算可用，basic_text / unknown 一律视为不可用），避免两处口径漂移。
 * 生产 Electron 适配器必须先通过 initialize()/refreshAsync() 异步预热缓存。
 */
export function probeSafeStorageProtection(
  protection: SafeStorageAdapter,
  platform: NodeJS.Platform = process.platform,
): SafeStorageProbe {
  const backend = backendForPlatform(protection, platform)
  let available = false
  try {
    if (typeof protection.getCachedProbe === 'function') {
      const cached = protection.getCachedProbe()
      available = cached.available
    } else if (typeof protection.isEncryptionAvailable === 'function') {
      available = protection.isEncryptionAvailable()
    }
  } catch {
    available = false
  }
  return { available: applyLinuxBackendCheck(available, backend, platform), backend }
}

/**
 * 异步探测 Electron 45 safeStorage 可用性（优先走 isAsyncEncryptionAvailable）。
 * options.refresh=true 时要求适配器重新探测（用于解锁后重试）。
 */
export async function probeSafeStorageProtectionAsync(
  protection: SafeStorageAdapter,
  platform: NodeJS.Platform = process.platform,
  options: { refresh?: boolean } = {},
): Promise<SafeStorageProbe> {
  if (options.refresh && typeof protection.refreshAsync === 'function') {
    try {
      const refreshed = await protection.refreshAsync()
      const backend = refreshed.backend || backendForPlatform(protection, platform)
      return {
        available: applyLinuxBackendCheck(refreshed.available, backend, platform),
        backend,
      }
    } catch {
      // 刷新失败按不可用处理，保留原数据等待下一次重试。
    }
  }
  const backend = backendForPlatform(protection, platform)
  let available = false
  try {
    if (typeof protection.isAsyncEncryptionAvailable === 'function') {
      available = await protection.isAsyncEncryptionAvailable()
    } else if (typeof protection.isEncryptionAvailable === 'function') {
      available = protection.isEncryptionAvailable()
    }
  } catch {
    available = false
  }
  return { available: applyLinuxBackendCheck(available, backend, platform), backend }
}

/** 使用适配器的异步接口加密；仅在明确注入同步测试适配器时回退同步方法。 */
export async function encryptStringWithProtection(
  protection: SafeStorageAdapter,
  plainText: string,
): Promise<Buffer> {
  if (typeof protection.encryptStringAsync === 'function') {
    const encrypted = await protection.encryptStringAsync(plainText)
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      throw new Error('系统保护返回了无效的加密结果')
    }
    return encrypted
  }
  if (typeof protection.encryptString === 'function') {
    return protection.encryptString(plainText)
  }
  throw new Error('系统保护适配器不支持加密')
}

/**
 * 使用适配器的异步接口解密，并正确处理 Electron 45 的
 * `{ result, shouldReEncrypt }` 返回：shouldReEncrypt=true 时再读取一次结果，
 * 并重新加密得到可回写磁盘的新密文（保持原有磁盘格式）。
 */
export async function decryptStringWithProtection(
  protection: SafeStorageAdapter,
  encrypted: Buffer,
): Promise<{ result: string; shouldReEncrypt: boolean; reEncrypted?: Buffer }> {
  if (typeof protection.decryptStringAsync === 'function') {
    const raw = await protection.decryptStringAsync(encrypted)
    if (typeof raw === 'string') {
      return { result: raw, shouldReEncrypt: false }
    }
    if (!raw || typeof raw.result !== 'string') {
      throw new Error('系统保护返回了无效的解密结果')
    }
    let result = raw.result
    let shouldReEncrypt = raw.shouldReEncrypt === true
    if (shouldReEncrypt) {
      // Electron 文档：shouldReEncrypt=true 时再次调用 decryptStringAsync 获取新结果。
      try {
        const again = await protection.decryptStringAsync(encrypted)
        if (typeof again === 'string') {
          if (again.length > 0) result = again
          shouldReEncrypt = false
        } else if (again && typeof again.result === 'string') {
          if (again.result.length > 0) result = again.result
          shouldReEncrypt = again.shouldReEncrypt === true
        }
      } catch {
        // 再次读取失败不影响已解出的明文；仍按需要重新加密。
      }
      let reEncrypted: Buffer | undefined
      try {
        reEncrypted = await encryptStringWithProtection(protection, result)
      } catch {
        // 重新加密失败不丢失原密文：由调用方保留旧密文等待下次重试。
      }
      return {
        result,
        shouldReEncrypt: true,
        ...(reEncrypted ? { reEncrypted } : {}),
      }
    }
    return { result, shouldReEncrypt }
  }
  if (typeof protection.decryptStringCached === 'function') {
    return { result: protection.decryptStringCached(encrypted), shouldReEncrypt: false }
  }
  if (typeof protection.decryptString === 'function') {
    return { result: protection.decryptString(encrypted), shouldReEncrypt: false }
  }
  throw new Error('系统保护适配器不支持解密')
}

/** 同步读取已预热缓存/测试适配器解密的兼容入口。 */
export function decryptStringCachedWithProtection(
  protection: SafeStorageAdapter,
  encrypted: Buffer,
): string {
  if (typeof protection.decryptStringCached === 'function') {
    return protection.decryptStringCached(encrypted)
  }
  if (typeof protection.decryptString === 'function') {
    return protection.decryptString(encrypted)
  }
  throw new Error('系统保护尚未完成异步初始化，无法同步解密')
}

/** 凭据存储写入的文件；测试钩子与错误提示用同一套名称。 */
export type CredentialStoreFile = 'registry' | 'data' | 'pointer' | 'migration'

/**
 * 测试用故障注入钩子（生产路径不传）。
 *
 * - beforeWrite：原子写开始前调用，抛错即模拟该次写入失败（目标文件不落盘）；
 * - afterWrite：原子写成功后调用，可改写文件模拟「写完即损坏」；
 * - beforeUnlinkLegacy：清理旧版文件前调用，抛错即模拟清理失败（旧文件保留）。
 */
export interface CredentialStoreHooks {
  beforeWrite?: (file: CredentialStoreFile, path: string) => void
  afterWrite?: (file: CredentialStoreFile, path: string) => void
  beforeUnlinkLegacy?: (file: string, path: string) => void
}

export interface CredentialStoreOptions {
  dir?: string
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
  now?: () => number
  randomId?: () => string
  hooks?: CredentialStoreHooks
}

const credentialDirLocks = new Map<string, Promise<void>>()

/** 同一配置目录的异步初始化/密钥创建串行化，避免并发实例重复生成凭据密钥。 */
async function withCredentialDirLock<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = credentialDirLocks.get(dir) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  credentialDirLocks.set(dir, current)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (credentialDirLocks.get(dir) === current) credentialDirLocks.delete(dir)
  }
}

class KeyUnavailableError extends Error {}
class KeyMissingError extends Error {}
class KeyVerifyError extends Error {}
class DataCorruptError extends Error {}
class MigrationError extends Error {}
class StoreWriteError extends Error {}

interface StoredCredentialKey {
  purpose: typeof DATA_KEY_PURPOSE
  keyId: string
  keyVersion: number
  algorithm: 'aes-256-gcm'
  protection: 'safeStorage'
  wrappedKey: string
  createdAt: number
}

interface KeyRegistry {
  version: 1
  keys: Record<string, unknown>
}

interface StorePointer {
  version: 1
  purpose: typeof DATA_KEY_PURPOSE
  active: 'v2'
  file: typeof CREDENTIAL_DATA_FILE
  keyId: string
  keyVersion: number
  migratedFrom?: 'legacy'
}

interface DataEnvelope {
  version: 2
  purpose: typeof DATA_KEY_PURPOSE
  keyId: string
  keyVersion: number
  cipher: 'aes-256-gcm'
  entries: Record<string, string>
}

const MIGRATION_FORMAT_VERSION = 1
const MIGRATION_KIND = 'legacy-v2'

interface PendingMigrationState {
  version: typeof MIGRATION_FORMAT_VERSION
  purpose: typeof DATA_KEY_PURPOSE
  migration: typeof MIGRATION_KIND
  state: 'pending'
  keyId: string
  keyVersion: number
  /** 切换前旧版完整条目 ID（排序后），用于发现缺失/额外/替换。 */
  entryIds: string[]
  /** 旧版明文字典（ID + 值）的 HMAC-SHA256，用于发现值不一致。 */
  manifestDigest: string
  startedAt: number
}

interface CommittedMigrationState {
  version: typeof MIGRATION_FORMAT_VERSION
  purpose: typeof DATA_KEY_PURPOSE
  migration: typeof MIGRATION_KIND
  state: 'committed'
  keyId: string
  keyVersion: number
  committedAt: number
}

type MigrationState = PendingMigrationState | CommittedMigrationState

type MigrationStateRead =
  | { status: 'missing' }
  | { status: 'invalid'; detail: string }
  | { status: 'pending'; state: PendingMigrationState }
  | { status: 'committed'; state: CommittedMigrationState }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorDetail(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  return fallback
}

/** 严格 base64：拒绝非法字符、错误补位与 Node 的宽松解码。 */
function decodeBase64(value: string, allowEmpty: boolean): Buffer {
  if (value.length === 0) {
    if (allowEmpty) return Buffer.alloc(0)
    throw new Error('空的 base64 字段')
  }
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) throw new Error('无效的 base64 字段')
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64') !== value) throw new Error('无效的 base64 字段')
  return decoded
}

function readJsonObject(path: string): Record<string, unknown> {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw new DataCorruptError('文件不可读')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new DataCorruptError('不是有效 JSON')
  }
  if (!isPlainObject(parsed)) throw new DataCorruptError('顶层结构不是对象')
  return parsed
}

function splitEntry(
  payload: string,
  version: 'v1' | 'v2',
): { iv: Buffer; tag: Buffer; data: Buffer } {
  const parts = payload.split('.')
  if (parts.length !== 4) throw new Error('未知的密文格式')
  const entryVersion = parts[0]
  const ivText = parts[1]
  const tagText = parts[2]
  const dataText = parts[3]
  if (entryVersion !== version || ivText === undefined || tagText === undefined || dataText === undefined) {
    throw new Error('未知的密文格式')
  }
  const iv = decodeBase64(ivText, false)
  const tag = decodeBase64(tagText, false)
  // 新格式允许空字符串明文（密文段为空）；旧版实现拒绝空密文段。
  const data = decodeBase64(dataText, version === 'v2')
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('密文长度无效')
  return { iv, tag, data }
}

function decryptEntry(key: Buffer, payload: string, version: 'v1' | 'v2'): string {
  const { iv, tag, data } = splitEntry(payload, version)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

function encryptEntry(key: Buffer, plain: string): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [
    ENTRY_VERSION_V2,
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join('.')
}

function countUnreadableEntries(key: Buffer, entries: Record<string, string>): number {
  let count = 0
  for (const payload of Object.values(entries)) {
    try {
      decryptEntry(key, payload, 'v2')
    } catch {
      count += 1
    }
  }
  return count
}

function verifyEntries(
  key: Buffer,
  entries: Record<string, string>,
  expected: Record<string, string>,
): boolean {
  const actualIds = Object.keys(entries)
  const expectedIds = Object.keys(expected)
  if (actualIds.length !== expectedIds.length) return false
  for (const id of expectedIds) {
    if (!Object.prototype.hasOwnProperty.call(entries, id)) return false
    const payload = entries[id]
    const expectedValue = expected[id]
    if (payload === undefined || expectedValue === undefined) return false
    try {
      if (decryptEntry(key, payload, 'v2') !== expectedValue) return false
    } catch {
      return false
    }
  }
  return true
}

function decryptAllEntries(
  key: Buffer,
  entries: Record<string, string>,
): { ok: true; plain: Record<string, string> } | { ok: false; detail: string } {
  const plain: Record<string, string> = {}
  for (const [id, payload] of Object.entries(entries)) {
    try {
      plain[id] = decryptEntry(key, payload, 'v2')
    } catch {
      return { ok: false, detail: '新版凭据条目无法解密' }
    }
  }
  return { ok: true, plain }
}

function plaintextMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aIds = Object.keys(a)
  const bIds = Object.keys(b)
  if (aIds.length !== bIds.length) return false
  for (const id of aIds) {
    if (!Object.prototype.hasOwnProperty.call(b, id)) return false
    if (a[id] !== b[id]) return false
  }
  return true
}

/** 旧版明文清单摘要：以凭据数据密钥做 HMAC，不暴露任何凭据值的明文或裸哈希。 */
function computeMigrationDigest(key: Buffer, plain: Record<string, string>): string {
  const ids = Object.keys(plain).sort()
  const hmac = createHmac('sha256', key)
  hmac.update('nioma.credentials.legacy-migration.v1\n')
  hmac.update(JSON.stringify(ids.map((id) => [id, plain[id]])))
  return hmac.digest('hex')
}

function digestsEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

/** 新版数据对照 pending 清单做完整校验：ID 集合/数量、密钥版本、逐条解密与值摘要。 */
function verifyPendingMigration(
  key: Buffer,
  meta: { keyId: string; keyVersion: number },
  entries: Record<string, string>,
  pending: PendingMigrationState,
): string | null {
  if (pending.keyId !== meta.keyId || pending.keyVersion !== meta.keyVersion) {
    return '迁移状态记录的密钥与版本指针不匹配'
  }
  const actualIds = Object.keys(entries)
  if (actualIds.length !== pending.entryIds.length) {
    return '新版凭据条目数量与迁移清单不一致'
  }
  if (new Set(pending.entryIds).size !== pending.entryIds.length) {
    return '迁移清单条目 ID 重复'
  }
  const expected = new Set(pending.entryIds)
  for (const id of actualIds) {
    if (!expected.has(id)) return '新版凭据条目 ID 与迁移清单不一致'
  }
  const decrypted = decryptAllEntries(key, entries)
  if (!decrypted.ok) return decrypted.detail
  if (!digestsEqual(computeMigrationDigest(key, decrypted.plain), pending.manifestDigest)) {
    return '新版凭据值与迁移清单校验不一致'
  }
  return null
}

function parseMigrationState(obj: Record<string, unknown>): MigrationStateRead {
  if (
    obj.version !== MIGRATION_FORMAT_VERSION ||
    obj.purpose !== DATA_KEY_PURPOSE ||
    obj.migration !== MIGRATION_KIND ||
    typeof obj.keyId !== 'string' ||
    !obj.keyId ||
    obj.keyVersion !== DATA_KEY_VERSION ||
    (obj.state !== 'pending' && obj.state !== 'committed')
  ) {
    return { status: 'invalid', detail: '迁移状态文件结构无效' }
  }
  if (obj.state === 'committed') {
    if (typeof obj.committedAt !== 'number' || !Number.isFinite(obj.committedAt)) {
      return { status: 'invalid', detail: '迁移提交状态缺少有效时间' }
    }
    return {
      status: 'committed',
      state: {
        version: MIGRATION_FORMAT_VERSION,
        purpose: DATA_KEY_PURPOSE,
        migration: MIGRATION_KIND,
        state: 'committed',
        keyId: obj.keyId,
        keyVersion: obj.keyVersion,
        committedAt: obj.committedAt,
      },
    }
  }
  if (
    !Array.isArray(obj.entryIds) ||
    !obj.entryIds.every((id): id is string => typeof id === 'string' && id.length > 0) ||
    typeof obj.manifestDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(obj.manifestDigest) ||
    typeof obj.startedAt !== 'number' ||
    !Number.isFinite(obj.startedAt)
  ) {
    return { status: 'invalid', detail: '迁移清单结构无效' }
  }
  return {
    status: 'pending',
    state: {
      version: MIGRATION_FORMAT_VERSION,
      purpose: DATA_KEY_PURPOSE,
      migration: MIGRATION_KIND,
      state: 'pending',
      keyId: obj.keyId,
      keyVersion: obj.keyVersion,
      entryIds: obj.entryIds,
      manifestDigest: obj.manifestDigest,
      startedAt: obj.startedAt,
    },
  }
}

function backendLabel(backend: string): string {
  switch (backend) {
    case 'keychain':
      return 'macOS 钥匙串'
    case 'dpapi':
      return 'Windows DPAPI'
    case 'gnome_libsecret':
      return 'Linux libsecret 密钥环'
    case 'kwallet':
    case 'kwallet5':
    case 'kwallet6':
      return 'KDE KWallet 密钥环'
    case 'basic_text':
      return 'Linux basic_text（明文）'
    case 'unknown':
      return '未知系统保护后端'
    case 'safeStorage':
      return 'Electron safeStorage'
    default:
      return backend || '系统保护'
  }
}

function readPointerFile(path: string): StorePointer {
  let obj: Record<string, unknown>
  try {
    obj = readJsonObject(path)
  } catch (error) {
    throw new DataCorruptError(`凭据版本指针${errorDetail(error, '损坏')}`)
  }
  if (
    obj.version !== POINTER_FORMAT_VERSION ||
    obj.purpose !== DATA_KEY_PURPOSE ||
    obj.active !== 'v2' ||
    obj.file !== CREDENTIAL_DATA_FILE ||
    typeof obj.keyId !== 'string' ||
    !obj.keyId ||
    obj.keyVersion !== DATA_KEY_VERSION ||
    (obj.migratedFrom !== undefined && obj.migratedFrom !== 'legacy') ||
    (obj.switchedAt !== undefined && typeof obj.switchedAt !== 'number')
  ) {
    throw new DataCorruptError('凭据版本指针结构无效')
  }
  return {
    version: 1,
    purpose: DATA_KEY_PURPOSE,
    active: 'v2',
    file: CREDENTIAL_DATA_FILE,
    keyId: obj.keyId,
    keyVersion: obj.keyVersion,
    ...(obj.migratedFrom === 'legacy' ? { migratedFrom: 'legacy' as const } : {}),
  }
}

function readDataFile(path: string): DataEnvelope {
  let obj: Record<string, unknown>
  try {
    obj = readJsonObject(path)
  } catch (error) {
    throw new DataCorruptError(`凭据数据文件${errorDetail(error, '损坏')}`)
  }
  if (
    obj.version !== DATA_FORMAT_VERSION ||
    obj.purpose !== DATA_KEY_PURPOSE ||
    obj.cipher !== 'aes-256-gcm' ||
    typeof obj.keyId !== 'string' ||
    !obj.keyId ||
    obj.keyVersion !== DATA_KEY_VERSION ||
    !isPlainObject(obj.entries)
  ) {
    throw new DataCorruptError('凭据数据文件结构无效')
  }
  const entries: Record<string, string> = {}
  for (const [id, value] of Object.entries(obj.entries)) {
    if (!id || typeof value !== 'string') throw new DataCorruptError('凭据条目结构无效')
    entries[id] = value
  }
  return {
    version: 2,
    purpose: DATA_KEY_PURPOSE,
    keyId: obj.keyId,
    keyVersion: obj.keyVersion,
    cipher: 'aes-256-gcm',
    entries,
  }
}

interface StatusDetails {
  activeVersion: CredentialActiveVersion
  legacyBackup: boolean
  unreadableEntries: number
  memoryOnly: boolean
  persistedReadable: boolean
  message: string
  hint?: string
}

/**
 * 凭据的保护存储（P0）。
 *
 * 文件布局（配置目录）：
 * - `secret-keys.json`：按用途保存的数据密钥。只存 safeStorage 包装后的密钥与
 *   用途 / keyVersion / keyId 元数据；当前只写入 `credentials`，其余用途留待后续。
 * - `secrets.v2.json`：AES-256-GCM 密文条目（`v2.<iv>.<tag>.<data>`）与 keyId/keyVersion。
 * - `secrets.state.json`：版本指针，记录当前生效的新版数据文件与密钥标识。写入指针
 *   是迁移的原子切换点。
 * - 旧版 `master.key` / `secrets.json`：只读迁移，验证通过并切换指针后清理；
 *   清理未完成时保留并给出风险提示，绝不自动生成替代密钥覆盖原密文。
 *
 * 系统保护不可用、密钥缺失/损坏、数据文件损坏时，读取既有持久化凭据返回 null
 * 并保留原文件；此时的 set/delete 只作用于本次会话内存（不写盘、也不排队等待解锁
 * 后落盘），恢复可读后会话临时值丢弃，既有持久化凭据重新成为唯一事实来源。
 */
export class CredentialStore implements SecretStore {
  private readonly dir: string
  private readonly protection: SafeStorageAdapter
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly hooks: CredentialStoreHooks

  private status: CredentialProtectionStatus = {
    state: 'fresh',
    backend: 'unknown',
    available: false,
    memoryOnly: true,
    persistedReadable: false,
    activeVersion: 'none',
    legacyBackup: false,
    unreadableEntries: 0,
    message: '尚未检查凭据保护',
  }
  private lastEmitted = ''
  private key: Buffer | null = null
  private keyId: string | null = null
  private keyVersion: number | null = null
  private entries: Record<string, string> = {}
  private migrating = false
  private sessionValues = new Map<string, string>()
  /** 异步初始化阶段已解开的包装密钥缓存（entry.wrappedKey -> 明文 base64）。 */
  private readonly decryptedWrapped = new Map<string, string>()
  private initPromise: Promise<CredentialProtectionStatus> | null = null
  private readonly listeners = new Set<(status: CredentialProtectionStatus) => void>()

  constructor(options: CredentialStoreOptions) {
    this.dir = options.dir ?? getConfigDir()
    this.protection = options.protection
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
    this.hooks = options.hooks ?? {}
    this.reload()
    this.lastEmitted = JSON.stringify(this.status)
  }

  /**
   * 主进程启动时异步初始化：探测系统保护（Electron 异步 API）、异步解开已有
   * 包装密钥（处理 shouldReEncrypt）或在首次初始化时异步生成密钥，然后复用
   * 内存中的密钥执行同步读取逻辑。并发调用共享同一个初始化 Promise。
   */
  async initialize(): Promise<CredentialProtectionStatus> {
    if (!this.initPromise) this.initPromise = this.initializeInternal()
    return this.initPromise
  }

  private async initializeInternal(): Promise<CredentialProtectionStatus> {
    const probe = await this.probeProtectionAsync()
    try {
      await this.warmOrCreateCredentialKey(probe)
      this.reload(probe)
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    }
    this.emitIfChanged()
    return this.getStatus()
  }

  /** 异步重试：强制重新探测系统保护、刷新解密缓存并保留/恢复原有数据。 */
  async retryAsync(): Promise<CredentialProtectionStatus> {
    const probe = await this.probeProtectionAsync({ refresh: true })
    try {
      await this.warmOrCreateCredentialKey(probe)
      this.reload(probe)
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    }
    this.emitIfChanged()
    return this.getStatus()
  }

  private async warmOrCreateCredentialKey(probe: SafeStorageProbe): Promise<void> {
    if (!probe.available) return
    await withCredentialDirLock(this.dir, async () => {
      const registry = this.readKeyRegistry()
      const entry = registry ? this.readCredentialEntry(registry) : null
      if (entry) {
        let wrapped: Buffer
        try {
          wrapped = decodeBase64(entry.wrappedKey, false)
        } catch {
          return
        }
        try {
          const decrypted = await decryptStringWithProtection(this.protection, wrapped)
          this.decryptedWrapped.set(entry.wrappedKey, decrypted.result)
          if (decrypted.shouldReEncrypt && decrypted.reEncrypted) {
            const nextWrapped = decrypted.reEncrypted.toString('base64')
            this.decryptedWrapped.set(nextWrapped, decrypted.result)
            const nextRegistry: KeyRegistry = {
              version: 1,
              keys: {
                ...(registry?.keys ?? {}),
                [DATA_KEY_PURPOSE]: { ...entry, wrappedKey: nextWrapped },
              },
            }
            try {
              this.writeRegistry(nextRegistry)
            } catch {
              // 回写新密文失败不阻塞启动：旧密文与缓存明文仍可用于本次会话。
            }
          }
        } catch {
          // 系统保护暂时锁定/解密失败：保留原密文，reload 会进入不可用状态允许重试。
        }
        return
      }

      // 没有 credentials 条目：只在新库（首次初始化）或合法旧版迁移时创建密钥；
      // 指针/数据/迁移状态已存在但密钥缺失时绝不自动生成替代密钥。
      const pointerExists = existsSync(join(this.dir, CREDENTIAL_POINTER_FILE))
      const dataExists = existsSync(join(this.dir, CREDENTIAL_DATA_FILE))
      const migration = this.readMigrationState()
      const legacy = this.hasLegacyFiles()
      if (pointerExists || dataExists || migration.status !== 'missing') return
      if (legacy) {
        try {
          this.readLegacyPlaintext()
        } catch {
          return
        }
      }
      await this.createCredentialKeyAsync(registry)
    })
  }

  private async createCredentialKeyAsync(registry: KeyRegistry | null): Promise<void> {
    const key = randomBytes(KEY_BYTES)
    let wrapped: Buffer
    try {
      wrapped = await encryptStringWithProtection(this.protection, key.toString('base64'))
    } catch {
      throw new KeyUnavailableError('系统保护无法包装新密钥（钥匙串可能已锁定）')
    }
    const wrappedKey = wrapped.toString('base64')
    const entry: StoredCredentialKey = {
      purpose: DATA_KEY_PURPOSE,
      keyId: this.randomId(),
      keyVersion: DATA_KEY_VERSION,
      algorithm: 'aes-256-gcm',
      protection: 'safeStorage',
      wrappedKey,
      createdAt: this.now(),
    }
    const nextRegistry: KeyRegistry = {
      version: 1,
      keys: { ...(registry?.keys ?? {}), [DATA_KEY_PURPOSE]: entry },
    }
    this.writeRegistry(nextRegistry)
    this.decryptedWrapped.set(wrappedKey, key.toString('base64'))
  }

  getStatus(): CredentialProtectionStatus {
    return { ...this.status }
  }

  subscribe(listener: (status: CredentialProtectionStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 重试：重新探测系统保护、解锁密钥并继续未完成的迁移 / 清理。 */
  retry(): CredentialProtectionStatus {
    try {
      this.reload()
    } catch (error) {
      this.handleLoadError(error, this.probeProtection(), {
        activeVersion: this.status.activeVersion,
        legacyBackup: this.hasLegacyFiles(),
      })
    }
    this.emitIfChanged()
    return this.getStatus()
  }

  get(id: string): string | null {
    if (this.status.memoryOnly) return this.sessionValues.get(id) ?? null
    if (this.status.state !== 'ready' || !this.key) return null
    const payload = this.entries[id]
    if (payload === undefined) return null
    try {
      return decryptEntry(this.key, payload, 'v2')
    } catch (error) {
      console.warn(
        '[CredentialStore] 条目解密失败，原密文保留:',
        errorDetail(error, 'decrypt failed'),
      )
      this.refreshUnreadableEntries()
      return null
    }
  }

  set(id: string, value: string): void {
    this.assertNotMigrating()
    if (this.status.state === 'fresh' && !this.status.memoryOnly) {
      this.initializeFresh(this.probeProtection())
    }
    if (this.status.memoryOnly || this.status.state !== 'ready' || !this.key) {
      // 系统保护不可用/数据不可读时的新凭据只在本次会话内存中有效，不写盘也不排队。
      this.sessionValues.set(id, value)
      this.emitIfChanged()
      return
    }
    const meta = this.activeMeta()
    if (!meta) {
      this.sessionValues.set(id, value)
      this.emitIfChanged()
      return
    }
    const nextEntries = { ...this.entries, [id]: encryptEntry(this.key, value) }
    try {
      this.writeDataFile(meta, nextEntries)
    } catch (error) {
      throw new Error(
        describeError('CREDENTIAL_STORE_WRITE_FAILED', errorDetail(error, '原子写入失败')),
      )
    }
    this.entries = nextEntries
    this.refreshUnreadableEntries()
    this.emitIfChanged()
  }

  delete(id: string): void {
    this.assertNotMigrating()
    if (this.status.state === 'fresh' && !this.status.memoryOnly) return
    if (this.status.memoryOnly || this.status.state !== 'ready' || !this.key) {
      this.sessionValues.delete(id)
      this.emitIfChanged()
      return
    }
    if (!Object.prototype.hasOwnProperty.call(this.entries, id)) return
    const meta = this.activeMeta()
    if (!meta) return
    const nextEntries = { ...this.entries }
    delete nextEntries[id]
    try {
      this.writeDataFile(meta, nextEntries)
    } catch (error) {
      throw new Error(
        describeError('CREDENTIAL_STORE_WRITE_FAILED', errorDetail(error, '原子写入失败')),
      )
    }
    this.entries = nextEntries
    this.refreshUnreadableEntries()
    this.emitIfChanged()
  }

  deleteByPrefix(prefix: string): void {
    this.assertNotMigrating()
    if (this.status.state === 'fresh' && !this.status.memoryOnly) return
    if (this.status.memoryOnly || this.status.state !== 'ready' || !this.key) {
      for (const id of [...this.sessionValues.keys()]) {
        if (id.startsWith(prefix)) this.sessionValues.delete(id)
      }
      this.emitIfChanged()
      return
    }
    const meta = this.activeMeta()
    if (!meta) return
    const nextEntries = { ...this.entries }
    let changed = false
    for (const id of Object.keys(nextEntries)) {
      if (id.startsWith(prefix)) {
        delete nextEntries[id]
        changed = true
      }
    }
    if (!changed) return
    try {
      this.writeDataFile(meta, nextEntries)
    } catch (error) {
      throw new Error(
        describeError('CREDENTIAL_STORE_WRITE_FAILED', errorDetail(error, '原子写入失败')),
      )
    }
    this.entries = nextEntries
    this.refreshUnreadableEntries()
    this.emitIfChanged()
  }

  private assertNotMigrating(): void {
    // 旧版迁移期间冻结写入：迁移同步执行，这里再守住任何后续重入入口。
    if (this.migrating) {
      throw new Error(describeError('CREDENTIAL_STORE_UNAVAILABLE', '正在迁移旧版凭据，请稍候重试'))
    }
  }

  // ---------------------------------------------------------------- probing

  private probeProtection(): { available: boolean; backend: string } {
    return probeSafeStorageProtection(this.protection, this.platform)
  }

  private probeProtectionAsync(options: { refresh?: boolean } = {}): Promise<SafeStorageProbe> {
    return probeSafeStorageProtectionAsync(this.protection, this.platform, options)
  }

  // ------------------------------------------------------------------ status

  private buildStatus(
    state: CredentialProtectionState,
    probe: { available: boolean; backend: string },
    details: StatusDetails,
  ): CredentialProtectionStatus {
    const status: CredentialProtectionStatus = {
      state,
      backend: probe.backend,
      available: probe.available,
      memoryOnly: details.memoryOnly,
      persistedReadable: details.persistedReadable,
      activeVersion: details.activeVersion,
      legacyBackup: details.legacyBackup,
      unreadableEntries: details.unreadableEntries,
      message: details.message,
    }
    if (details.hint !== undefined) status.hint = details.hint
    return status
  }

  private freshStatus(probe: { available: boolean; backend: string }): CredentialProtectionStatus {
    return this.buildStatus('fresh', probe, {
      activeVersion: 'none',
      legacyBackup: false,
      unreadableEntries: 0,
      memoryOnly: false,
      persistedReadable: true,
      message: '尚未保存凭据',
    })
  }

  private readyStatus(
    probe: { available: boolean; backend: string },
    options: { activeVersion: CredentialActiveVersion; legacyBackup: boolean; unreadableEntries: number },
  ): CredentialProtectionStatus {
    const hints: string[] = []
    if (options.legacyBackup) {
      hints.push(
        describeError('CREDENTIAL_LEGACY_BACKUP', '旧版 master.key / secrets.json 尚未清理，请勿复制或分享配置目录'),
      )
    }
    if (options.unreadableEntries > 0) {
      hints.push(
        `有 ${options.unreadableEntries} 条凭据条目无法解密，原密文已保留，其余条目不受影响`,
      )
    }
    return this.buildStatus('ready', probe, {
      activeVersion: options.activeVersion,
      legacyBackup: options.legacyBackup,
      unreadableEntries: options.unreadableEntries,
      memoryOnly: false,
      persistedReadable: true,
      message: `凭据由系统保护（${backendLabel(probe.backend)}）`,
      ...(hints.length > 0 ? { hint: hints.join('；') } : {}),
    })
  }

  private unavailableStatus(
    probe: { available: boolean; backend: string },
    options: { activeVersion: CredentialActiveVersion; legacyBackup: boolean; detail?: string },
  ): CredentialProtectionStatus {
    const reason =
      options.detail ??
      (probe.backend === 'basic_text'
        ? 'Linux 当前密钥环为 basic_text，不提供系统级保护'
        : `${backendLabel(probe.backend)} 不可用或尚未解锁`)
    let hint = `${SESSION_ONLY_HINT} 解锁后点击重试解锁。`
    if (options.activeVersion === 'legacy') {
      hint = `旧版凭据尚未迁移，原数据已保留；解锁系统钥匙串后点击重试解锁，会先迁移并清理旧密钥。${SESSION_ONLY_HINT}`
    } else if (options.activeVersion === 'v2') {
      hint = `已保存的凭据暂时无法读取，原数据不会被覆盖。${SESSION_ONLY_HINT} 解锁后点击重试解锁。`
    }
    if (options.legacyBackup && options.activeVersion === 'v2') {
      hint += ' 旧版 master.key / secrets.json 仍留在磁盘。'
    }
    return this.buildStatus('unavailable', probe, {
      activeVersion: options.activeVersion,
      legacyBackup: options.legacyBackup,
      unreadableEntries: 0,
      memoryOnly: true,
      persistedReadable: false,
      message: describeError('CREDENTIAL_STORE_UNAVAILABLE', reason),
      hint,
    })
  }

  private keyMissingStatus(
    probe: { available: boolean; backend: string },
    options: { activeVersion: CredentialActiveVersion; legacyBackup: boolean; detail?: string },
  ): CredentialProtectionStatus {
    let hint = `原数据已保留，不会自动生成替代密钥覆盖；恢复原密钥文件后点击重新检查。${SESSION_ONLY_HINT}`
    if (options.legacyBackup) hint += ' 旧版 master.key / secrets.json 仍留在磁盘。'
    return this.buildStatus('key-missing', probe, {
      activeVersion: options.activeVersion,
      legacyBackup: options.legacyBackup,
      unreadableEntries: 0,
      memoryOnly: true,
      persistedReadable: false,
      message: describeError('CREDENTIAL_KEY_MISSING', options.detail),
      hint,
    })
  }

  private corruptStatus(
    probe: { available: boolean; backend: string },
    options: {
      activeVersion: CredentialActiveVersion
      legacyBackup: boolean
      code: ErrorCode
      detail?: string
    },
  ): CredentialProtectionStatus {
    let hint = `原文件已保留，不会被自动覆盖；修复后点击重新检查。${SESSION_ONLY_HINT}`
    if (options.legacyBackup) hint += ' 旧版 master.key / secrets.json 也保持原样。'
    return this.buildStatus('corrupt', probe, {
      activeVersion: options.activeVersion,
      legacyBackup: options.legacyBackup,
      unreadableEntries: 0,
      memoryOnly: true,
      persistedReadable: false,
      message: describeError(options.code, options.detail),
      hint,
    })
  }

  private assignStatus(next: CredentialProtectionStatus): void {
    this.status = next
  }

  private emitIfChanged(): void {
    const serialized = JSON.stringify(this.status)
    if (serialized === this.lastEmitted) return
    this.lastEmitted = serialized
    const snapshot = this.getStatus()
    for (const listener of this.listeners) listener(snapshot)
  }

  private refreshUnreadableEntries(): void {
    if (!this.key || this.status.state !== 'ready') return
    const count = countUnreadableEntries(this.key, this.entries)
    if (count === this.status.unreadableEntries) return
    this.assignStatus(
      this.readyStatus(
        { available: this.status.available, backend: this.status.backend },
        {
          activeVersion: this.status.activeVersion,
          legacyBackup: this.status.legacyBackup,
          unreadableEntries: count,
        },
      ),
    )
    this.emitIfChanged()
  }

  // ------------------------------------------------------------------ loading

  private hasLegacyFiles(): boolean {
    return (
      existsSync(join(this.dir, LEGACY_SECRETS_FILE)) ||
      existsSync(join(this.dir, LEGACY_MASTER_KEY_FILE))
    )
  }

  private activeMeta(): { keyId: string; keyVersion: number } | null {
    if (!this.keyId || this.keyVersion === null) return null
    return { keyId: this.keyId, keyVersion: this.keyVersion }
  }

  private reload(probe: SafeStorageProbe = this.probeProtection()): void {
    this.key = null
    this.keyId = null
    this.keyVersion = null
    this.entries = {}

    const pointerPath = join(this.dir, CREDENTIAL_POINTER_FILE)
    const dataPath = join(this.dir, CREDENTIAL_DATA_FILE)
    const pointerExists = existsSync(pointerPath)
    const dataExists = existsSync(dataPath)
    const legacyBackup = this.hasLegacyFiles()
    const migration = this.readMigrationState()

    try {
      if (pointerExists) {
        readPointerFile(pointerPath)
        if (!probe.available) {
          this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'v2', legacyBackup }))
          return
        }
        // 未提交的迁移：必须按切换前写入的完整清单重新校验新版数据，
        // 不能仅凭现有条目都能解密就判定迁移成功。
        if (migration.status === 'pending') {
          this.resumePendingMigration(probe, migration.state)
          return
        }
        if (migration.status === 'invalid' && legacyBackup) {
          throw new DataCorruptError(`迁移状态文件损坏（${migration.detail}），旧版副本已保留`)
        }
        const active = this.loadActiveV2FromDisk()
        // 已有迁移提交记录（新版为唯一权威）：后续用户的修改/删除不回退，
        // 若旧副本仍因清理失败或从备份恢复而存在，只做幂等清理。
        if (migration.status === 'committed') {
          if (
            migration.state.keyId !== active.meta.keyId ||
            migration.state.keyVersion !== active.meta.keyVersion
          ) {
            throw new MigrationError('迁移提交状态与当前版本指针/凭据密钥不一致，保留现有文件')
          }
          this.finalizeActive(probe, active.key, active.meta, active.entries, {
            activeVersion: 'v2',
            legacyBackup,
          })
          return
        }
        if (legacyBackup) {
          // 旧版本指针格式（无迁移状态文件）：先尝试用旧文件完整校验新版；
          // 不匹配或无法校验时保留旧副本且不恢复旧值。
          this.reconcileUnverifiedLegacy(probe, active)
          return
        }
        this.finalizeActive(probe, active.key, active.meta, active.entries, {
          activeVersion: 'v2',
          legacyBackup: false,
        })
        return
      }

      // 版本指针不存在。必须先看迁移状态，不能因为旧版文件仍在就直接
      // migrateLegacy()：已提交迁移后新版才是唯一权威，旧文件只是待清理副本。
      if (migration.status === 'invalid') {
        throw new DataCorruptError(
          `迁移状态文件损坏（${migration.detail}），保留现有文件且不自动执行旧版迁移`,
        )
      }
      if (migration.status === 'pending') {
        if (!probe.available) {
          this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'v2', legacyBackup }))
          return
        }
        this.recoverPendingWithoutPointer(probe, migration.state)
        return
      }
      if (migration.status === 'committed') {
        if (!probe.available) {
          this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'v2', legacyBackup }))
          return
        }
        this.recoverCommittedWithoutPointer(probe, migration.state)
        return
      }

      // 版本指针与迁移状态都缺失，但旧版业务数据（secrets.json）与新版数据文件
      // 同时存在：无法证明哪一份是权威来源，禁止直接 migrateLegacy() 覆盖新版。
      // 仅当两份数据都能完整验证且逐条一致时才完成迁移，否则异常保护。
      if (dataExists && existsSync(join(this.dir, LEGACY_SECRETS_FILE))) {
        if (!probe.available) {
          this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'v2', legacyBackup }))
          return
        }
        this.reconcileLegacyAndStagedWithoutState(probe)
        return
      }

      // 没有迁移状态文件（历史 v2 用户，或旧版本未写状态的中断迁移）：
      // 仅有暂存 v2 时校验后采纳（仅残留旧版 master.key 不影响新版为权威）；
      // 否则仅剩旧版时按旧版迁移。
      if (dataExists) {
        if (!probe.available) {
          this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'v2', legacyBackup }))
          return
        }
        this.adoptStagedStore(probe)
        return
      }

      if (legacyBackup) {
        if (!probe.available) {
          this.assignStatus(
            this.unavailableStatus(probe, { activeVersion: 'legacy', legacyBackup: true }),
          )
          return
        }
        this.migrateLegacy(probe)
        return
      }

      if (!probe.available) {
        this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'none', legacyBackup: false }))
        return
      }

      // 恢复可读后就不再保留异常期间填写的临时凭据（它们从未落盘，也不会自动保存）。
      this.sessionValues.clear()
      this.assignStatus(this.freshStatus(probe))
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: pointerExists || dataExists ? 'v2' : legacyBackup ? 'legacy' : 'none',
        legacyBackup,
      })
    }
  }

  private handleLoadError(
    error: unknown,
    probe: { available: boolean; backend: string },
    context: { activeVersion: CredentialActiveVersion; legacyBackup: boolean },
  ): void {
    this.key = null
    this.keyId = null
    this.keyVersion = null
    this.entries = {}

    if (error instanceof KeyUnavailableError) {
      this.assignStatus(
        this.unavailableStatus(probe, {
          activeVersion: context.activeVersion,
          legacyBackup: context.legacyBackup,
          detail: error.message,
        }),
      )
      return
    }
    if (error instanceof KeyMissingError || error instanceof KeyVerifyError) {
      this.assignStatus(
        this.keyMissingStatus(probe, {
          activeVersion: context.activeVersion,
          legacyBackup: context.legacyBackup,
          detail: error.message,
        }),
      )
      return
    }
    if (error instanceof MigrationError) {
      this.assignStatus(
        this.corruptStatus(probe, {
          activeVersion: context.activeVersion,
          legacyBackup: context.legacyBackup,
          code: 'CREDENTIAL_MIGRATION_FAILED',
          detail: error.message,
        }),
      )
      return
    }
    if (error instanceof StoreWriteError) {
      this.assignStatus(
        this.corruptStatus(probe, {
          activeVersion: context.activeVersion,
          legacyBackup: context.legacyBackup,
          code: 'CREDENTIAL_STORE_WRITE_FAILED',
          detail: error.message,
        }),
      )
      return
    }
    if (error instanceof DataCorruptError) {
      this.assignStatus(
        this.corruptStatus(probe, {
          activeVersion: context.activeVersion,
          legacyBackup: context.legacyBackup,
          code: 'CREDENTIAL_DATA_CORRUPT',
          detail: error.message,
        }),
      )
      return
    }
    this.assignStatus(
      this.corruptStatus(probe, {
        activeVersion: context.activeVersion,
        legacyBackup: context.legacyBackup,
        code: 'CREDENTIAL_DATA_CORRUPT',
        detail: '无法读取凭据存储',
      }),
    )
  }

  private loadCredentialKey(): { key: Buffer; entry: StoredCredentialKey } {
    const registry = this.readKeyRegistry()
    if (!registry) throw new KeyMissingError('secret-keys.json 不存在')
    const entry = this.readCredentialEntry(registry)
    if (!entry) throw new KeyMissingError('secret-keys.json 中缺少 credentials 用途密钥')
    const key = this.unwrapCredentialKey(entry)
    return { key, entry }
  }

  private readKeyRegistry(): KeyRegistry | null {
    const path = join(this.dir, CREDENTIAL_KEY_REGISTRY_FILE)
    if (!existsSync(path)) return null
    let obj: Record<string, unknown>
    try {
      obj = readJsonObject(path)
    } catch (error) {
      throw new KeyMissingError(`secret-keys.json ${errorDetail(error, '无法读取')}`)
    }
    if (obj.version !== 1 || !isPlainObject(obj.keys)) {
      throw new KeyMissingError('secret-keys.json 结构无效')
    }
    return { version: 1, keys: obj.keys }
  }

  private readCredentialEntry(registry: KeyRegistry): StoredCredentialKey | null {
    const raw = registry.keys[DATA_KEY_PURPOSE]
    if (raw === undefined) return null
    if (!isPlainObject(raw)) throw new KeyMissingError('credentials 密钥条目损坏')
    const { purpose, keyId, keyVersion, algorithm, protection, wrappedKey, createdAt } = raw
    if (
      purpose !== DATA_KEY_PURPOSE ||
      typeof keyId !== 'string' ||
      !keyId ||
      keyVersion !== DATA_KEY_VERSION ||
      algorithm !== 'aes-256-gcm' ||
      protection !== 'safeStorage' ||
      typeof wrappedKey !== 'string' ||
      !wrappedKey ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt)
    ) {
      throw new KeyMissingError('credentials 密钥元数据无效')
    }
    return {
      purpose: DATA_KEY_PURPOSE,
      keyId,
      keyVersion,
      algorithm: 'aes-256-gcm',
      protection: 'safeStorage',
      wrappedKey,
      createdAt,
    }
  }

  private unwrapCredentialKey(entry: StoredCredentialKey): Buffer {
    let wrapped: Buffer
    try {
      wrapped = decodeBase64(entry.wrappedKey, false)
    } catch {
      throw new KeyMissingError('包装密钥格式无效')
    }
    let plain: string
    const cached = this.decryptedWrapped.get(entry.wrappedKey)
    if (cached !== undefined) {
      plain = cached
    } else {
      if (
        typeof this.protection.decryptStringCached !== 'function' &&
        typeof this.protection.decryptString !== 'function'
      ) {
        throw new KeyUnavailableError('系统保护无法解开包装密钥（钥匙串可能已锁定）')
      }
      try {
        plain = decryptStringCachedWithProtection(this.protection, wrapped)
      } catch {
        // 系统保护可能暂时锁定或包装密钥已损坏；保留原数据，允许解锁后重试。
        throw new KeyUnavailableError('系统保护无法解开包装密钥（钥匙串可能已锁定）')
      }
    }
    let decoded: Buffer
    try {
      decoded = decodeBase64(plain, false)
    } catch {
      throw new KeyMissingError('包装密钥内容无效')
    }
    if (decoded.length !== KEY_BYTES) throw new KeyMissingError('包装密钥长度不正确')
    return decoded
  }

  private wrapCredentialKey(key: Buffer): string {
    if (typeof this.protection.encryptString !== 'function') {
      throw new KeyUnavailableError('系统保护异步初始化未完成，无法包装新密钥')
    }
    try {
      return this.protection.encryptString(key.toString('base64')).toString('base64')
    } catch {
      throw new KeyUnavailableError('系统保护无法包装新密钥（钥匙串可能已锁定）')
    }
  }

  private ensureCredentialKey(): {
    key: Buffer
    meta: { keyId: string; keyVersion: number }
  } {
    const registry = this.readKeyRegistry()
    if (registry) {
      const existing = this.readCredentialEntry(registry)
      if (existing) {
        const key = this.unwrapCredentialKey(existing)
        return { key, meta: { keyId: existing.keyId, keyVersion: existing.keyVersion } }
      }
    }
    const key = randomBytes(KEY_BYTES)
    const entry: StoredCredentialKey = {
      purpose: DATA_KEY_PURPOSE,
      keyId: this.randomId(),
      keyVersion: DATA_KEY_VERSION,
      algorithm: 'aes-256-gcm',
      protection: 'safeStorage',
      wrappedKey: this.wrapCredentialKey(key),
      createdAt: this.now(),
    }
    const nextRegistry: KeyRegistry = {
      version: 1,
      keys: { ...(registry?.keys ?? {}), [DATA_KEY_PURPOSE]: entry },
    }
    this.writeRegistry(nextRegistry)
    return { key, meta: { keyId: entry.keyId, keyVersion: entry.keyVersion } }
  }

  /**
   * 原子写 JSON，并按测试钩子注入故障。所有凭据相关文件写入都经过这里，
   * 便于在写入前后注入失败而不依赖文件系统权限。
   */
  private writeJsonFile(file: CredentialStoreFile, path: string, value: unknown): void {
    const fileName =
      file === 'registry'
        ? CREDENTIAL_KEY_REGISTRY_FILE
        : file === 'data'
          ? CREDENTIAL_DATA_FILE
          : file === 'pointer'
            ? CREDENTIAL_POINTER_FILE
            : CREDENTIAL_MIGRATION_FILE
    try {
      this.hooks.beforeWrite?.(file, path)
      writeJsonFileAtomic(path, value)
    } catch (error) {
      throw new StoreWriteError(`写入 ${fileName} 失败：${errorDetail(error, '未知错误')}`)
    }
    try {
      this.hooks.afterWrite?.(file, path)
    } catch (error) {
      throw new StoreWriteError(`写入 ${fileName} 失败：${errorDetail(error, '未知错误')}`)
    }
  }

  private writeRegistry(registry: KeyRegistry): void {
    this.writeJsonFile('registry', join(this.dir, CREDENTIAL_KEY_REGISTRY_FILE), registry)
  }

  /**
   * 从磁盘重新读取 secret-keys.json 并经系统保护（safeStorage）解包，
   * 严格校验元数据与长度后，要求解包结果与刚写入 / 持有的密钥一致。
   */
  private verifyPersistedCredentialKey(expected: {
    key: Buffer
    meta: { keyId: string; keyVersion: number }
  }): { key: Buffer; meta: { keyId: string; keyVersion: number } } {
    const { key, entry } = this.loadCredentialKey()
    if (entry.keyId !== expected.meta.keyId || entry.keyVersion !== expected.meta.keyVersion) {
      throw new KeyVerifyError('回读的凭据密钥标识与写入不一致')
    }
    if (!key.equals(expected.key)) {
      throw new KeyVerifyError('回读解包的凭据密钥与写入不一致')
    }
    return { key, meta: { keyId: entry.keyId, keyVersion: entry.keyVersion } }
  }

  /**
   * 正常启动路径的 v2 读取：磁盘版本指针 → 注册表解包密钥 → 数据文件，
   * 三者的 keyId / keyVersion 必须一致，返回重新解包得到的密钥。
   */
  private loadActiveV2FromDisk(): {
    key: Buffer
    meta: { keyId: string; keyVersion: number }
    entries: Record<string, string>
  } {
    const pointer = readPointerFile(join(this.dir, CREDENTIAL_POINTER_FILE))
    const { key, entry } = this.loadCredentialKey()
    if (entry.keyId !== pointer.keyId || entry.keyVersion !== pointer.keyVersion) {
      throw new KeyMissingError('包装密钥与凭据版本指针不匹配')
    }
    const envelope = readDataFile(join(this.dir, CREDENTIAL_DATA_FILE))
    if (envelope.keyId !== entry.keyId || envelope.keyVersion !== entry.keyVersion) {
      throw new KeyMissingError('包装密钥与凭据密文不匹配')
    }
    return {
      key,
      meta: { keyId: entry.keyId, keyVersion: entry.keyVersion },
      entries: envelope.entries,
    }
  }

  /**
   * 版本指针丢失时的恢复读取：不依赖指针，直接从注册表解包密钥并读取数据文件，
   * 校验 keyId/keyVersion 一致，返回密文条目（后续由调用方做完整性校验）。
   */
  private loadRegistryDataForRecovery(): {
    key: Buffer
    meta: { keyId: string; keyVersion: number }
    entries: Record<string, string>
  } {
    const { key, entry } = this.loadCredentialKey()
    const meta = { keyId: entry.keyId, keyVersion: entry.keyVersion }
    const dataPath = join(this.dir, CREDENTIAL_DATA_FILE)
    if (!existsSync(dataPath)) throw new DataCorruptError('凭据数据文件缺失')
    const envelope = readDataFile(dataPath)
    if (envelope.keyId !== meta.keyId || envelope.keyVersion !== meta.keyVersion) {
      throw new KeyMissingError('包装密钥与凭据密文不匹配')
    }
    return { key, meta, entries: envelope.entries }
  }

  /** 供错误状态使用：按 reload() 的优先级判断磁盘上当前权威版本。 */
  private activeVersionOnDisk(): CredentialActiveVersion {
    if (existsSync(join(this.dir, CREDENTIAL_POINTER_FILE))) return 'v2'
    if (this.hasLegacyFiles()) return 'legacy'
    if (existsSync(join(this.dir, CREDENTIAL_DATA_FILE))) return 'v2'
    return 'none'
  }

  private writeDataFile(meta: { keyId: string; keyVersion: number }, entries: Record<string, string>): void {
    const envelope: DataEnvelope = {
      version: DATA_FORMAT_VERSION,
      purpose: DATA_KEY_PURPOSE,
      keyId: meta.keyId,
      keyVersion: meta.keyVersion,
      cipher: 'aes-256-gcm',
      entries,
    }
    this.writeJsonFile('data', join(this.dir, CREDENTIAL_DATA_FILE), envelope)
  }

  private writePointerFile(
    meta: { keyId: string; keyVersion: number },
    migratedFrom?: 'legacy',
  ): void {
    const pointer: Record<string, unknown> = {
      version: POINTER_FORMAT_VERSION,
      purpose: DATA_KEY_PURPOSE,
      active: 'v2',
      file: CREDENTIAL_DATA_FILE,
      keyId: meta.keyId,
      keyVersion: meta.keyVersion,
    }
    if (migratedFrom) {
      pointer.migratedFrom = migratedFrom
      pointer.switchedAt = this.now()
    }
    this.writeJsonFile('pointer', join(this.dir, CREDENTIAL_POINTER_FILE), pointer)
  }

  private migrationStatePath(): string {
    return join(this.dir, CREDENTIAL_MIGRATION_FILE)
  }

  private readMigrationState(): MigrationStateRead {
    const path = this.migrationStatePath()
    if (!existsSync(path)) return { status: 'missing' }
    let obj: Record<string, unknown>
    try {
      obj = readJsonObject(path)
    } catch (error) {
      return { status: 'invalid', detail: errorDetail(error, '无法读取') }
    }
    return parseMigrationState(obj)
  }

  private writeMigrationState(state: MigrationState): void {
    this.writeJsonFile('migration', this.migrationStatePath(), state)
  }

  private committedMigrationState(meta: { keyId: string; keyVersion: number }): CommittedMigrationState {
    return {
      version: MIGRATION_FORMAT_VERSION,
      purpose: DATA_KEY_PURPOSE,
      migration: MIGRATION_KIND,
      state: 'committed',
      keyId: meta.keyId,
      keyVersion: meta.keyVersion,
      committedAt: this.now(),
    }
  }

  /**
   * 恢复未提交的迁移：按切换前写入的 pending 清单重新加载并完整校验新版数据。
   *
   * - 校验通过：先提交迁移完成状态，再幂等清理旧副本；
   * - 缺失/损坏/被替换/值不一致：保留旧版密钥与密文，不提交、不清理、不改写；
   * - 已经提交过的重复校验同样幂等。
   */
  private resumePendingMigration(
    probe: { available: boolean; backend: string },
    pending: PendingMigrationState,
  ): void {
    try {
      const active = this.loadActiveV2FromDisk()
      const reason = verifyPendingMigration(active.key, active.meta, active.entries, pending)
      if (reason !== null) throw new MigrationError(reason)
      this.writeMigrationState(this.committedMigrationState(active.meta))
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    }
  }

  /**
   * 版本指针丢失但迁移状态为 committed：新版是唯一权威。
   *
   * - 只有注册表密钥、用途/版本/keyId 与数据文件一致，且全部条目可解密时，
   *   才安全重建版本指针并（在提交有效的前提下）清理残留旧副本；
   * - 新版数据缺失/损坏密钥不匹配/存在无法解密条目等无法证明完整时，
   *   进入异常保护状态，保留现有一切文件，绝不回退旧版或重新导入旧凭据。
   */
  private recoverCommittedWithoutPointer(
    probe: { available: boolean; backend: string },
    committed: CommittedMigrationState,
  ): void {
    try {
      const { key, meta, entries } = this.loadRegistryDataForRecovery()
      if (committed.keyId !== meta.keyId || committed.keyVersion !== meta.keyVersion) {
        throw new MigrationError('迁移提交状态与当前凭据密钥不一致，保留现有文件')
      }
      const decrypted = decryptAllEntries(key, entries)
      if (!decrypted.ok) {
        throw new MigrationError(
          `迁移已提交但新版凭据无法完整解密：${decrypted.detail}，保留现有文件`,
        )
      }
      this.writePointerFile(meta, 'legacy')
      const active = this.loadActiveV2FromDisk()
      if (active.meta.keyId !== meta.keyId || active.meta.keyVersion !== meta.keyVersion) {
        throw new MigrationError('重建版本指针后密钥元数据不一致，保留现有文件')
      }
      if (countUnreadableEntries(active.key, active.entries) > 0) {
        throw new MigrationError('重建版本指针后新版凭据完整性校验失败，保留现有文件')
      }
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    }
  }

  /**
   * 版本指针丢失但迁移状态为 pending：继续按待校验清单完整验证新版数据。
   * 通过后先重建指针、再写 committed、最后清理旧文件；失败保留全部现有文件。
   */
  private recoverPendingWithoutPointer(
    probe: { available: boolean; backend: string },
    pending: PendingMigrationState,
  ): void {
    try {
      const { key, meta, entries } = this.loadRegistryDataForRecovery()
      const reason = verifyPendingMigration(key, meta, entries, pending)
      if (reason !== null) throw new MigrationError(reason)
      this.writePointerFile(meta, 'legacy')
      const active = this.loadActiveV2FromDisk()
      if (active.meta.keyId !== meta.keyId || active.meta.keyVersion !== meta.keyVersion) {
        throw new MigrationError('重建版本指针后密钥元数据不一致，保留现有文件')
      }
      const reasonAfter = verifyPendingMigration(active.key, active.meta, active.entries, pending)
      if (reasonAfter !== null) {
        throw new MigrationError(`重建版本指针后重新校验失败：${reasonAfter}`)
      }
      this.writeMigrationState(this.committedMigrationState(active.meta))
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    }
  }

  /**
   * 旧版本指针格式（没有迁移状态文件）且旧副本仍在磁盘时：
   *
   * - 旧文件可完整读取且与新版逐条相等：视为迁移已验证，补写提交状态后清理；
   * - 不匹配或旧文件不完整：保留旧副本、不清理、不用旧值覆盖或复活新版；
   *   新版自身可解密时仍作为读取来源（另以 legacyBackup 提示风险）。
   */
  private reconcileUnverifiedLegacy(
    probe: { available: boolean; backend: string },
    active: {
      key: Buffer
      meta: { keyId: string; keyVersion: number }
      entries: Record<string, string>
    },
  ): void {
    try {
      let verified = false
      try {
        const legacyPlain = this.readLegacyPlaintext()
        const decrypted = decryptAllEntries(active.key, active.entries)
        verified = decrypted.ok && plaintextMapsEqual(decrypted.plain, legacyPlain)
      } catch {
        verified = false
      }
      if (verified) {
        this.writeMigrationState(this.committedMigrationState(active.meta))
        this.finalizeActive(probe, active.key, active.meta, active.entries, {
          activeVersion: 'v2',
          legacyBackup: this.hasLegacyFiles(),
        })
        return
      }
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
        allowLegacyCleanup: false,
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    }
  }

  /**
   * 版本指针与迁移状态均缺失，但旧版文件与新版数据文件同时存在。
   *
   * 这是无法证明权威来源的历史兼容歧义（第四轮报告第 8 节）：
   * - 两份数据都能完整验证且逐条完全一致：允许完成迁移（补写版本指针与
   *   迁移提交状态，再清理旧副本），重复启动/retry 幂等；
   * - 任何不一致、无法解密或文件损坏：进入异常保护，保留全部现有文件，
   *   不自动迁移旧版、不覆盖新版、不删除恢复材料、不生成替代密钥。
   */
  private reconcileLegacyAndStagedWithoutState(
    probe: { available: boolean; backend: string },
  ): void {
    try {
      let legacyPlain: Record<string, string>
      try {
        legacyPlain = this.readLegacyPlaintext()
      } catch (error) {
        throw new MigrationError(
          `旧版凭据无法完整读取（${errorDetail(error, '未知错误')}），且旧版与新版数据同时存在，保留全部文件`,
        )
      }
      let key: Buffer
      let meta: { keyId: string; keyVersion: number }
      let entries: Record<string, string>
      try {
        const recovered = this.loadRegistryDataForRecovery()
        key = recovered.key
        meta = recovered.meta
        entries = recovered.entries
      } catch (error) {
        throw new MigrationError(
          `新版凭据数据无法可靠读取（${errorDetail(error, '未知错误')}），且旧版数据同时存在，保留全部文件`,
        )
      }
      const decrypted = decryptAllEntries(key, entries)
      if (!decrypted.ok) {
        throw new MigrationError(
          `新版凭据数据无法完整解密（${decrypted.detail}），且旧版数据同时存在，保留全部文件`,
        )
      }
      if (!plaintextMapsEqual(decrypted.plain, legacyPlain)) {
        throw new MigrationError(
          '旧版与新版凭据数据同时存在且内容不一致，无法确认权威来源；保留全部文件，未自动迁移或覆盖',
        )
      }
      // 内容逐条一致：迁移的数据已完整落到新版。先写版本指针（提交点），
      // 再写迁移提交状态，最后才幂等清理旧副本。
      this.writePointerFile(meta, 'legacy')
      const active = this.loadActiveV2FromDisk()
      if (active.meta.keyId !== meta.keyId || active.meta.keyVersion !== meta.keyVersion) {
        throw new MigrationError('重建版本指针后密钥元数据不一致，保留现有文件')
      }
      this.writeMigrationState(this.committedMigrationState(active.meta))
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    }
  }

  private initializeFresh(probe: { available: boolean; backend: string }): void {
    if (!probe.available) {
      this.assignStatus(this.unavailableStatus(probe, { activeVersion: 'none', legacyBackup: false }))
      return
    }
    try {
      // 1. 生成或复用凭据密钥并写入注册表。
      const prepared = this.ensureCredentialKey()
      // 2. 从磁盘回读注册表并经系统保护解包，确认写入的密钥可恢复且与内存一致。
      const verified = this.verifyPersistedCredentialKey(prepared)
      const meta = verified.meta
      // 3. 写入初始密文并回读核对。
      this.writeDataFile(meta, {})
      const staged = readDataFile(join(this.dir, CREDENTIAL_DATA_FILE))
      if (staged.keyId !== meta.keyId || staged.keyVersion !== meta.keyVersion) {
        throw new KeyVerifyError('新写入的凭据密文与密钥不匹配')
      }
      if (!verifyEntries(verified.key, staged.entries, {})) {
        throw new KeyVerifyError('新写入的凭据密文回读校验失败')
      }
      // 4. 原子切换版本指针。
      this.writePointerFile(meta)
      // 5. 按正常启动路径（指针 + 注册表解包 + 数据文件）再验证一次。
      const active = this.loadActiveV2FromDisk()
      if (active.meta.keyId !== meta.keyId || active.meta.keyVersion !== meta.keyVersion) {
        throw new KeyVerifyError('初始化后的版本指针与密钥不匹配')
      }
      if (!verifyEntries(active.key, active.entries, {})) {
        throw new KeyVerifyError('初始化后按启动路径回读的凭据校验失败')
      }
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: false,
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: false,
      })
    }
  }

  private adoptStagedStore(probe: { available: boolean; backend: string }): void {
    try {
      const { key, entry } = this.loadCredentialKey()
      const meta = { keyId: entry.keyId, keyVersion: entry.keyVersion }
      const envelope = readDataFile(join(this.dir, CREDENTIAL_DATA_FILE))
      if (envelope.keyId !== meta.keyId || envelope.keyVersion !== meta.keyVersion) {
        throw new KeyMissingError('包装密钥与暂存密文不匹配')
      }
      if (countUnreadableEntries(key, envelope.entries) > 0) {
        throw new DataCorruptError('暂存凭据密文存在无法解密的条目')
      }
      this.writePointerFile(meta)
      // 补写指针后按正常启动路径（指针 + 注册表解包 + 数据文件）重新核对。
      const active = this.loadActiveV2FromDisk()
      if (active.meta.keyId !== meta.keyId || active.meta.keyVersion !== meta.keyVersion) {
        throw new KeyMissingError('暂存凭据的版本指针与密钥不匹配')
      }
      if (countUnreadableEntries(active.key, active.entries) > 0) {
        throw new DataCorruptError('暂存凭据按启动路径回读后存在无法解密的条目')
      }
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    }
  }

  private readLegacyPlaintext(): Record<string, string> {
    const secretsPath = join(this.dir, LEGACY_SECRETS_FILE)
    if (!existsSync(secretsPath)) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(secretsPath, 'utf8'))
    } catch {
      throw new DataCorruptError('旧版 secrets.json 不是有效 JSON')
    }
    if (!isPlainObject(parsed)) throw new DataCorruptError('旧版 secrets.json 顶层结构无效')
    const payloads: Record<string, string> = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (!id || typeof value !== 'string') throw new DataCorruptError('旧版 secrets.json 含非字符串条目')
      payloads[id] = value
    }
    if (Object.keys(payloads).length === 0) return {}

    let legacyKey: Buffer
    try {
      legacyKey = readFileSync(join(this.dir, LEGACY_MASTER_KEY_FILE))
    } catch {
      throw new KeyMissingError('旧版 master.key 缺失')
    }
    if (legacyKey.length !== KEY_BYTES) throw new KeyMissingError('旧版 master.key 长度不正确')

    const plain: Record<string, string> = {}
    for (const [id, payload] of Object.entries(payloads)) {
      try {
        plain[id] = decryptEntry(legacyKey, payload, 'v1')
      } catch {
        throw new DataCorruptError('旧版 secrets.json 条目无法解密或格式无效')
      }
    }
    return plain
  }

  private migrateLegacy(probe: { available: boolean; backend: string }): void {
    this.migrating = true
    try {
      // 1. 旧版数据严格校验并逐条解密；失败即停，不创建新密钥、不改任何文件。
      const plain = this.readLegacyPlaintext()

      // 2. 准备新数据密钥（已有合法包装密钥则复用，不覆盖原状态），写入注册表。
      const prepared = this.ensureCredentialKey()

      // 3. 从磁盘重新读取 secret-keys.json，经系统保护重新解包，严格校验
      //    用途/版本/标识/长度以及和刚写入密钥的一致性。
      const recovered = this.verifyPersistedCredentialKey(prepared)
      const meta = recovered.meta

      // 4. 用重新解包得到的密钥（而不是内存里的原 key）逐条重加密到新数据文件。
      const entries: Record<string, string> = {}
      for (const [id, value] of Object.entries(plain)) {
        entries[id] = encryptEntry(recovered.key, value)
      }
      this.writeDataFile(meta, entries)

      // 5. 重新打开新版本并用重新解包的密钥逐条核对值一致，未通过不切换指针。
      const staged = readDataFile(join(this.dir, CREDENTIAL_DATA_FILE))
      if (staged.keyId !== meta.keyId || staged.keyVersion !== meta.keyVersion) {
        throw new MigrationError('新版本密文与密钥不匹配')
      }
      if (!verifyEntries(recovered.key, staged.entries, plain)) {
        throw new MigrationError('重新打开新版本后逐条核对不一致')
      }

      // 6. 在切换指针前写入待校验的迁移状态（完整条目清单 + 值摘要）。
      //    进程在切换后任何一步崩溃，下次启动都能据此重新验证新版完整性。
      const pending: PendingMigrationState = {
        version: MIGRATION_FORMAT_VERSION,
        purpose: DATA_KEY_PURPOSE,
        migration: MIGRATION_KIND,
        state: 'pending',
        keyId: meta.keyId,
        keyVersion: meta.keyVersion,
        entryIds: Object.keys(plain).sort(),
        manifestDigest: computeMigrationDigest(recovered.key, plain),
        startedAt: this.now(),
      }
      this.writeMigrationState(pending)

      // 7. 原子切换版本指针（提交点）。
      this.writePointerFile(meta, 'legacy')

      // 8. 切换后按正常启动路径（磁盘指针 + 注册表解包 + 数据文件）重新验证，
      //    并用迁移清单校验 ID 集合/数量/值；失败不自动回退，旧版文件仍然保留。
      const active = this.loadActiveV2FromDisk()
      if (active.meta.keyId !== meta.keyId || active.meta.keyVersion !== meta.keyVersion) {
        throw new MigrationError('切换后的版本指针与密钥不匹配')
      }
      const pendingReason = verifyPendingMigration(active.key, active.meta, active.entries, pending)
      if (pendingReason !== null) {
        throw new MigrationError(`切换后重新读取的凭据不一致：${pendingReason}`)
      }

      // 9. 完整验证通过后写入迁移提交状态；此后新版为唯一权威，
      //    用户后续修改/删除不会被旧副本覆盖或复活。
      this.writeMigrationState(this.committedMigrationState(active.meta))

      // 10. 提交后才清理旧版密钥与密文；清理失败保留旧副本并提示风险。
      this.finalizeActive(probe, active.key, active.meta, active.entries, {
        activeVersion: 'v2',
        legacyBackup: this.hasLegacyFiles(),
      })
    } catch (error) {
      this.handleLoadError(error, probe, {
        activeVersion: this.activeVersionOnDisk(),
        legacyBackup: this.hasLegacyFiles(),
      })
    } finally {
      this.migrating = false
    }
  }

  private finalizeActive(
    probe: { available: boolean; backend: string },
    key: Buffer,
    meta: { keyId: string; keyVersion: number },
    entries: Record<string, string>,
    options: {
      activeVersion: CredentialActiveVersion
      legacyBackup: boolean
      /** 旧副本尚未经完整校验时必须为 false：保留旧文件但绝不自动清理。 */
      allowLegacyCleanup?: boolean
    },
  ): void {
    // 异常期间填写的临时凭据只在本次会话有效：恢复可读后丢弃、不自动落盘，
    // 避免未经用户确认覆盖既有持久化凭据（持久化数据重新成为唯一事实来源）。
    this.sessionValues.clear()

    const nextEntries = { ...entries }
    const unreadableEntries = countUnreadableEntries(key, nextEntries)
    let legacyBackup = options.legacyBackup
    // 只有已完整校验（非未验证恢复）且新版全部条目可解密时才清理旧版密钥与密文。
    if (legacyBackup && unreadableEntries === 0 && options.allowLegacyCleanup !== false) {
      legacyBackup = !this.cleanupLegacyFiles()
    }

    this.key = key
    this.keyId = meta.keyId
    this.keyVersion = meta.keyVersion
    this.entries = nextEntries
    this.assignStatus(
      this.readyStatus(probe, {
        activeVersion: options.activeVersion,
        legacyBackup,
        unreadableEntries,
      }),
    )
  }

  private cleanupLegacyFiles(): boolean {
    for (const file of [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE]) {
      const path = join(this.dir, file)
      try {
        this.hooks.beforeUnlinkLegacy?.(file, path)
        unlinkSync(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
      }
    }
    return !this.hasLegacyFiles()
  }
}
