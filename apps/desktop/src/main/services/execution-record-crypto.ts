import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutionRecordProtection } from '@nioma/protocol'
import type { SafeStorageAdapter } from '../storage/credential-store'
import {
  decryptStringWithProtection,
  encryptStringWithProtection,
  probeSafeStorageProtection,
} from '../storage/credential-store'
import { writeJsonFileAtomic } from '../storage/safe-file'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const FORMAT_VERSION = 1
const KEY_FILE = 'key.json'

export class ProtectionUnavailableError extends Error {
  constructor(message = '系统安全存储不可用，详细正文不会被保存') {
    super(message)
    this.name = 'ProtectionUnavailableError'
  }
}

export class ProtectedDataError extends Error {
  constructor(message = '受保护的数据无法解密') {
    super(message)
    this.name = 'ProtectedDataError'
  }
}

interface StoredKeyFile {
  version: number
  algorithm: 'aes-256-gcm'
  protection: 'safeStorage'
  wrappedKey: string
  createdAt: number
}

const cryptoKeyInitLocks = new Map<string, Promise<void>>()

/** 同一执行记录目录的异步密钥初始化串行化，避免并发实例重复生成密钥。 */
async function withCryptoDirLock<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = cryptoKeyInitLocks.get(dir) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  cryptoKeyInitLocks.set(dir, current)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (cryptoKeyInitLocks.get(dir) === current) cryptoKeyInitLocks.delete(dir)
  }
}

/**
 * 执行记录正文的本地加密。
 *
 * 随机 32 字节数据密钥只由 Electron safeStorage（钥匙串 / DPAPI / 密钥环）异步
 * 包装后写入磁盘；AES-256-GCM 是 Node 标准实现，不自行设计密码学算法。
 * safeStorage 不可用时拒绝保存正文，绝不静默退回明文。
 */
export class ExecutionRecordCrypto {
  private dataKey: Buffer | null = null
  private keyPromise: Promise<Buffer> | null = null

  constructor(
    private readonly dir: string,
    private readonly protection: SafeStorageAdapter,
    private readonly now: () => number = Date.now,
  ) {}

  probe(): ExecutionRecordProtection {
    // 不缓存探测结果：系统凭据解锁/恢复后可立即反映最新可用性。
    const probe = probeSafeStorageProtection(this.protection)
    return probe.available
      ? { available: true, backend: probe.backend }
      : {
          available: false,
          backend: probe.backend,
          reason: '系统安全存储不可用，详细正文不会被保存（不会退回明文存储）',
        }
  }

  /** 启动时异步预热已有密钥（不生成新密钥；失败保留原文件允许重试）。 */
  async initialize(): Promise<void> {
    const keyPath = join(this.dir, KEY_FILE)
    if (!existsSync(keyPath)) return
    try {
      await this.getKey(false)
    } catch {
      // 系统保护可能暂时不可用/锁定：不修改 key.json 或加密数据，后续操作可重试。
    }
  }

  private async getKey(createIfMissing: boolean): Promise<Buffer> {
    if (this.dataKey) return this.dataKey
    if (this.keyPromise) return this.keyPromise
    let task!: Promise<Buffer>
    task = this.loadOrCreateKey(createIfMissing)
      .then((key) => {
        this.dataKey = key
        return key
      })
      .finally(() => {
        if (this.keyPromise === task) this.keyPromise = null
      })
    this.keyPromise = task
    return task
  }

  private async loadOrCreateKey(createIfMissing: boolean): Promise<Buffer> {
    // 跨实例并发初始化串行化：避免同一目录同时生成两把不同密钥覆盖 key.json。
    return withCryptoDirLock(this.dir, async () => {
      const keyPath = join(this.dir, KEY_FILE)
      if (existsSync(keyPath)) {
        let stored: Partial<StoredKeyFile>
        try {
          stored = JSON.parse(readFileSync(keyPath, 'utf8')) as Partial<StoredKeyFile>
        } catch {
          throw new ProtectedDataError('执行记录密钥文件格式无效')
        }
        if (
          stored.version !== FORMAT_VERSION ||
          stored.algorithm !== 'aes-256-gcm' ||
          stored.protection !== 'safeStorage' ||
          typeof stored.wrappedKey !== 'string'
        ) {
          throw new ProtectedDataError('执行记录密钥文件格式无效')
        }
        let decrypted: { result: string; shouldReEncrypt: boolean; reEncrypted?: Buffer }
        try {
          decrypted = await decryptStringWithProtection(
            this.protection,
            Buffer.from(stored.wrappedKey, 'base64'),
          )
        } catch {
          // 系统凭据服务可能暂时锁定/不可用：不移动或改写加密数据，允许重试。
          throw new ProtectionUnavailableError('系统安全存储暂时无法解锁执行记录密钥')
        }
        if (decrypted.shouldReEncrypt && decrypted.reEncrypted) {
          const nextStored: StoredKeyFile = {
            version: FORMAT_VERSION,
            algorithm: 'aes-256-gcm',
            protection: 'safeStorage',
            wrappedKey: decrypted.reEncrypted.toString('base64'),
            createdAt: typeof stored.createdAt === 'number' ? stored.createdAt : this.now(),
          }
          try {
            writeJsonFileAtomic(keyPath, nextStored)
          } catch {
            // 回写新密文失败保留旧密文，本次仍使用已解开的密钥。
          }
        }
        const key = Buffer.from(decrypted.result, 'base64')
        if (key.length !== KEY_BYTES) throw new ProtectedDataError('执行记录密钥长度无效')
        return key
      }
      if (!createIfMissing) {
        throw new ProtectedDataError('执行记录密钥文件不存在，无法解密已有记录')
      }
      if (!this.probe().available) throw new ProtectionUnavailableError()
      const key = randomBytes(KEY_BYTES)
      let wrapped: Buffer
      try {
        wrapped = await encryptStringWithProtection(this.protection, key.toString('base64'))
      } catch {
        throw new ProtectionUnavailableError()
      }
      const stored: StoredKeyFile = {
        version: FORMAT_VERSION,
        algorithm: 'aes-256-gcm',
        protection: 'safeStorage',
        wrappedKey: wrapped.toString('base64'),
        createdAt: this.now(),
      }
      mkdirSync(this.dir, { recursive: true })
      writeJsonFileAtomic(keyPath, stored)
      return key
    })
  }

  /** 加密任意二进制正文；输出格式：[version][iv][tag][ciphertext]。 */
  async encrypt(plain: Buffer): Promise<Buffer> {
    const key = await this.getKey(true)
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([Buffer.from([FORMAT_VERSION]), iv, tag, ciphertext])
  }

  async decrypt(payload: Buffer): Promise<Buffer> {
    if (payload.length < 1 + IV_BYTES + TAG_BYTES) throw new ProtectedDataError('受保护数据损坏')
    if (payload[0] !== FORMAT_VERSION) throw new ProtectedDataError('受保护数据版本不兼容')
    const key = await this.getKey(false)
    const iv = payload.subarray(1, 1 + IV_BYTES)
    const tag = payload.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES)
    const ciphertext = payload.subarray(1 + IV_BYTES + TAG_BYTES)
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new ProtectedDataError('受保护数据无法解密（密钥或内容可能已损坏）')
    }
  }
}
