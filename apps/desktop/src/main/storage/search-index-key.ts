import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import {
  CREDENTIAL_KEY_REGISTRY_FILE,
  decryptStringCachedWithProtection,
  decryptStringWithProtection,
  encryptStringWithProtection,
  probeSafeStorageProtection,
  probeSafeStorageProtectionAsync,
  type SafeStorageAdapter,
} from './credential-store'
import { writeJsonFileAtomic } from './safe-file'

/**
 * 搜索索引专用数据密钥（P1）。
 *
 * 与凭据数据密钥分开：索引库是派生缓存，密钥可以随显式重建轮换，也不需要
 * 在迁移凭据时联动。密钥本身是 32 字节随机数，只以 Electron safeStorage
 * 包装后的形式落在配置目录 `secret-keys.json` 的 `keys.index` 条目里（与
 * CredentialStore 共用同一个注册表文件，写入时保留其他用途的条目）。
 *
 * 失败语义：
 * - 系统保护不可用（含 Linux basic_text）：不生成、不读取、不覆盖；
 * - 注册表或条目损坏：不覆盖原文件，返回 unreadable；
 * - 只有显式重建（调用方在用户确认后）才允许 create() 轮换密钥。
 */

const KEY_BYTES = 32
/** `secret-keys.json` 中保留给搜索索引的条目名；credentials 条目不动。 */
export const INDEX_KEY_ENTRY = 'index'
const INDEX_KEY_PURPOSE = 'index'
const REGISTRY_VERSION = 1
const STORED_KEY_VERSION = 1
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export interface SearchIndexKeyMaterial {
  key: Buffer
  keyId: string
  keyVersion: number
}

export type SearchIndexKeyLoadResult =
  | ({ status: 'ok' } & SearchIndexKeyMaterial)
  /** 系统保护不可用；索引不可启用，不生成明文库。 */
  | { status: 'unavailable'; backend: string; detail?: string }
  /** 注册表或 `keys.index` 条目不存在；若已有密文库需走显式重建。 */
  | { status: 'missing'; detail?: string }
  /** 条目存在但解不开 / 结构无效；不覆盖，保留原样等待显式重建。 */
  | { status: 'unreadable'; detail?: string }

export type SearchIndexKeyCreateResult =
  | ({ ok: true } & SearchIndexKeyMaterial)
  | { ok: false; reason: 'unavailable' | 'unreadable' | 'write-failed'; detail?: string }

export interface SearchIndexKeyStoreOptions {
  dir?: string
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
  now?: () => number
  randomId?: () => string
  randomKey?: () => Buffer
}

interface StoredIndexKey {
  purpose: typeof INDEX_KEY_PURPOSE
  keyId: string
  keyVersion: number
  protection: 'safeStorage'
  wrappedKey: string
  createdAt: number
}

type RegistryRead =
  | { status: 'missing' }
  | { status: 'ok'; keys: Record<string, unknown> }
  | { status: 'invalid'; detail: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 严格 base64：拒绝非法字符、错误补位与宽松解码后再编码不一致的内容。 */
function decodeBase64Strict(value: string): Buffer | null {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) return null
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64') !== value) return null
  return decoded
}

function readRegistry(dir: string): RegistryRead {
  const path = join(dir, CREDENTIAL_KEY_REGISTRY_FILE)
  if (!existsSync(path)) return { status: 'missing' }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { status: 'invalid', detail: 'secret-keys.json 不可读' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { status: 'invalid', detail: 'secret-keys.json 不是有效 JSON' }
  }
  if (!isRecord(parsed) || parsed.version !== REGISTRY_VERSION || !isRecord(parsed.keys)) {
    return { status: 'invalid', detail: 'secret-keys.json 结构无效' }
  }
  return { status: 'ok', keys: parsed.keys }
}

function parseStoredEntry(raw: unknown): StoredIndexKey | null {
  if (!isRecord(raw)) return null
  const { purpose, keyId, keyVersion, protection, wrappedKey, createdAt } = raw
  if (
    purpose !== INDEX_KEY_PURPOSE ||
    typeof keyId !== 'string' ||
    !keyId ||
    typeof keyVersion !== 'number' ||
    !Number.isInteger(keyVersion) ||
    keyVersion < 1 ||
    protection !== 'safeStorage' ||
    typeof wrappedKey !== 'string' ||
    !wrappedKey ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  ) {
    return null
  }
  return {
    purpose: INDEX_KEY_PURPOSE,
    keyId,
    keyVersion,
    protection: 'safeStorage',
    wrappedKey,
    createdAt,
  }
}

const registryWriteLocks = new Map<string, Promise<void>>()

/** 同一配置目录的 secret-keys.json 读取/回写与密钥创建串行化，避免并发覆盖。 */
async function withRegistryWriteLock<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = registryWriteLocks.get(dir) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  registryWriteLocks.set(dir, current)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (registryWriteLocks.get(dir) === current) registryWriteLocks.delete(dir)
  }
}

export class SearchIndexKeyStore {
  private readonly dir: string
  private readonly protection: SafeStorageAdapter
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly randomKey: () => Buffer

  constructor(options: SearchIndexKeyStoreOptions) {
    this.dir = options.dir ?? getConfigDir()
    this.protection = options.protection
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
    this.randomKey = options.randomKey ?? (() => randomBytes(KEY_BYTES))
  }

  /** 系统保护是否可用（与 CredentialStore 同一判定；同步读取已预热缓存）。 */
  availability(): { available: boolean; backend: string } {
    return probeSafeStorageProtection(this.protection, this.platform)
  }

  /** 适配器是否提供 Electron 45 异步接口（生产实现为 true）。 */
  supportsAsyncProtection(): boolean {
    return (
      typeof this.protection.isAsyncEncryptionAvailable === 'function' ||
      typeof this.protection.encryptStringAsync === 'function' ||
      typeof this.protection.decryptStringAsync === 'function'
    )
  }

  /** 异步刷新系统保护可用性（Electron 45 isAsyncEncryptionAvailable）。 */
  async availabilityAsync(options: { refresh?: boolean } = {}): Promise<{ available: boolean; backend: string }> {
    return probeSafeStorageProtectionAsync(this.protection, this.platform, options)
  }


  /** 读取现有索引密钥；不创建、不修改、不覆盖任何文件。 */
  load(): SearchIndexKeyLoadResult {
    const probe = this.availability()
    if (!probe.available) {
      return { status: 'unavailable', backend: probe.backend }
    }
    const registry = readRegistry(this.dir)
    if (registry.status === 'invalid') return { status: 'unreadable', detail: registry.detail }
    if (registry.status === 'missing') return { status: 'missing' }
    const raw = registry.keys[INDEX_KEY_ENTRY]
    if (raw === undefined) return { status: 'missing' }
    const entry = parseStoredEntry(raw)
    if (!entry) return { status: 'unreadable', detail: 'keys.index 条目损坏' }

    const wrapped = decodeBase64Strict(entry.wrappedKey)
    if (!wrapped) return { status: 'unreadable', detail: '包装密钥格式无效' }
    let plain: string
    if (
      typeof this.protection.decryptStringCached !== 'function' &&
      typeof this.protection.decryptString !== 'function'
    ) {
      return { status: 'unreadable', detail: '系统保护尚未完成异步初始化' }
    }
    try {
      plain = decryptStringCachedWithProtection(this.protection, wrapped)
    } catch {
      // 钥匙串可能暂时锁定或系统密钥已变化：保留原条目，允许解锁后重试。
      return { status: 'unreadable', detail: '系统保护无法解开索引密钥' }
    }
    const key = decodeBase64Strict(plain)
    if (!key || key.length !== KEY_BYTES) {
      return { status: 'unreadable', detail: '索引密钥长度不正确' }
    }
    return { status: 'ok', key, keyId: entry.keyId, keyVersion: entry.keyVersion }
  }

  /**
   * 异步读取现有索引密钥：通过 Electron 45 异步解密接口解开包装密钥并正确处理
   * shouldReEncrypt（需要时用异步加密生成新密文并回写同一磁盘格式，其他用途条目
   * 原样保留）。失败时保留原文件，允许系统保护恢复后重试。
   */
  async loadAsync(): Promise<SearchIndexKeyLoadResult> {
    return withRegistryWriteLock(this.dir, async () => {
    const probe = await this.availabilityAsync()
    if (!probe.available) {
      return { status: 'unavailable', backend: probe.backend }
    }
    const registry = readRegistry(this.dir)
    if (registry.status === 'invalid') return { status: 'unreadable', detail: registry.detail }
    if (registry.status === 'missing') return { status: 'missing' }
    const raw = registry.keys[INDEX_KEY_ENTRY]
    if (raw === undefined) return { status: 'missing' }
    const entry = parseStoredEntry(raw)
    if (!entry) return { status: 'unreadable', detail: 'keys.index 条目损坏' }

    const wrapped = decodeBase64Strict(entry.wrappedKey)
    if (!wrapped) return { status: 'unreadable', detail: '包装密钥格式无效' }
    let decrypted: { result: string; shouldReEncrypt: boolean; reEncrypted?: Buffer }
    try {
      decrypted = await decryptStringWithProtection(this.protection, wrapped)
    } catch {
      // 钥匙串可能暂时锁定或系统密钥已变化：保留原条目，允许解锁后重试。
      return { status: 'unreadable', detail: '系统保护无法解开索引密钥' }
    }
    if (decrypted.shouldReEncrypt && decrypted.reEncrypted) {
      const nextEntry: StoredIndexKey = {
        ...entry,
        wrappedKey: decrypted.reEncrypted.toString('base64'),
      }
      try {
        writeJsonFileAtomic(join(this.dir, CREDENTIAL_KEY_REGISTRY_FILE), {
          version: REGISTRY_VERSION,
          keys: { ...registry.keys, [INDEX_KEY_ENTRY]: nextEntry },
        })
      } catch {
        // 回写新密文失败保留旧密文，本次仍可使用已解开的明文密钥。
      }
    }
    const key = decodeBase64Strict(decrypted.result)
    if (!key || key.length !== KEY_BYTES) {
      return { status: 'unreadable', detail: '索引密钥长度不正确' }
    }
    return { status: 'ok', key, keyId: entry.keyId, keyVersion: entry.keyVersion }
    })
  }

  /**
   * 异步生成并保存新的索引密钥（首次初始化 / 显式重建轮换）。
   * 串行执行，确保并发调用不会重复生成覆盖；只允许覆盖 keys.index。
   */
  async createAsync(): Promise<SearchIndexKeyCreateResult> {
    return withRegistryWriteLock(this.dir, async () => {
      const probe = await this.availabilityAsync()
      if (!probe.available) {
        return { ok: false, reason: 'unavailable', detail: `系统保护不可用（${probe.backend}）` }
      }
      const registry = readRegistry(this.dir)
      if (registry.status === 'invalid') {
        return { ok: false, reason: 'unreadable', detail: registry.detail }
      }
      const existingKeys = registry.status === 'ok' ? registry.keys : {}

      const key = this.randomKey()
      if (key.length !== KEY_BYTES) {
        return { ok: false, reason: 'write-failed', detail: '随机密钥长度不正确' }
      }
      let wrappedKey: string
      try {
        wrappedKey = (
          await encryptStringWithProtection(this.protection, key.toString('base64'))
        ).toString('base64')
      } catch {
        return { ok: false, reason: 'unavailable', detail: '系统保护无法包装索引密钥' }
      }
      const entry: StoredIndexKey = {
        purpose: INDEX_KEY_PURPOSE,
        keyId: this.randomId(),
        keyVersion: STORED_KEY_VERSION,
        protection: 'safeStorage',
        wrappedKey,
        createdAt: this.now(),
      }
      const nextKeys: Record<string, unknown> = { ...existingKeys, [INDEX_KEY_ENTRY]: entry }
      try {
        writeJsonFileAtomic(join(this.dir, CREDENTIAL_KEY_REGISTRY_FILE), {
          version: REGISTRY_VERSION,
          keys: nextKeys,
        })
      } catch {
        return { ok: false, reason: 'write-failed', detail: '写入 secret-keys.json 失败' }
      }
      return { ok: true, key, keyId: entry.keyId, keyVersion: entry.keyVersion }
    })
  }

  /**
   * 生成并保存新的索引密钥（显式重建时也用它轮换）。
   *
   * 只允许覆盖 `keys.index`，注册表里其他用途（如 credentials）原样保留；
   * 注册表损坏时拒绝写入，绝不覆盖原文件。
   */
  create(): SearchIndexKeyCreateResult {
    const probe = this.availability()
    if (!probe.available) {
      return { ok: false, reason: 'unavailable', detail: `系统保护不可用（${probe.backend}）` }
    }
    const registry = readRegistry(this.dir)
    if (registry.status === 'invalid') {
      return { ok: false, reason: 'unreadable', detail: registry.detail }
    }
    const existingKeys = registry.status === 'ok' ? registry.keys : {}

    const key = this.randomKey()
    if (key.length !== KEY_BYTES) {
      return { ok: false, reason: 'write-failed', detail: '随机密钥长度不正确' }
    }
    let wrappedKey: string
    if (typeof this.protection.encryptString !== 'function') {
      return { ok: false, reason: 'unavailable', detail: '系统保护尚未完成异步初始化' }
    }
    try {
      wrappedKey = this.protection.encryptString(key.toString('base64')).toString('base64')
    } catch {
      return { ok: false, reason: 'unavailable', detail: '系统保护无法包装索引密钥' }
    }
    const entry: StoredIndexKey = {
      purpose: INDEX_KEY_PURPOSE,
      keyId: this.randomId(),
      keyVersion: STORED_KEY_VERSION,
      protection: 'safeStorage',
      wrappedKey,
      createdAt: this.now(),
    }
    const nextKeys: Record<string, unknown> = { ...existingKeys, [INDEX_KEY_ENTRY]: entry }
    try {
      writeJsonFileAtomic(join(this.dir, CREDENTIAL_KEY_REGISTRY_FILE), {
        version: REGISTRY_VERSION,
        keys: nextKeys,
      })
    } catch {
      return { ok: false, reason: 'write-failed', detail: '写入 secret-keys.json 失败' }
    }
    return { ok: true, key, keyId: entry.keyId, keyVersion: entry.keyVersion }
  }
}
