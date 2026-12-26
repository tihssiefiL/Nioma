import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto'
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutionRecordProtection } from '@nioma/protocol'
import type { SafeStorageAdapter } from '../storage/credential-store'
import { probeSafeStorageProtection } from '../storage/credential-store'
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

/**
 * 执行记录正文的本地加密。
 *
 * 随机 32 字节数据密钥只由 Electron safeStorage（钥匙串 / DPAPI / 密钥环）
 * 包装后写入磁盘；AES-256-GCM 是 Node 标准实现，不自行设计密码学算法。
 * safeStorage 不可用时拒绝保存正文，绝不静默退回明文。
 */
export class ExecutionRecordCrypto {
  private dataKey: Buffer | null = null
  private keyLoaded = false
  private probeState: ExecutionRecordProtection | null = null

  constructor(
    private readonly dir: string,
    private readonly protection: SafeStorageAdapter,
    private readonly now: () => number = Date.now,
  ) {}

  probe(): ExecutionRecordProtection {
    if (this.probeState) return this.probeState
    const probe = probeSafeStorageProtection(this.protection)
    this.probeState = probe.available
      ? { available: true, backend: probe.backend }
      : {
          available: false,
          backend: probe.backend,
          reason: '系统安全存储不可用，详细正文不会被保存（不会退回明文存储）',
        }
    return this.probeState
  }

  private loadKey(createIfMissing = true): Buffer {
    if (this.keyLoaded && this.dataKey) return this.dataKey
    const keyPath = join(this.dir, KEY_FILE)
    if (existsSync(keyPath)) {
      this.keyLoaded = true
      try {
        const stored = JSON.parse(readFileSync(keyPath, 'utf8')) as Partial<StoredKeyFile>
        if (
          stored.version !== FORMAT_VERSION ||
          stored.algorithm !== 'aes-256-gcm' ||
          stored.protection !== 'safeStorage' ||
          typeof stored.wrappedKey !== 'string'
        ) {
          throw new ProtectedDataError('执行记录密钥文件格式无效')
        }
        const decrypted = this.protection.decryptString(Buffer.from(stored.wrappedKey, 'base64'))
        const key = Buffer.from(decrypted, 'base64')
        if (key.length !== KEY_BYTES) throw new ProtectedDataError('执行记录密钥长度无效')
        this.dataKey = key
        this.keyLoaded = true
        return key
      } catch (error) {
        if (error instanceof ProtectedDataError) throw error
        throw new ProtectedDataError('系统安全存储无法解锁执行记录密钥')
      }
    }
    if (!createIfMissing) {
      throw new ProtectedDataError('执行记录密钥文件不存在，无法解密已有记录')
    }
    this.keyLoaded = true
    if (!this.probe().available) throw new ProtectionUnavailableError()
    const key = randomBytes(KEY_BYTES)
    let wrapped: Buffer
    try {
      wrapped = this.protection.encryptString(key.toString('base64'))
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
    this.dataKey = key
    return key
  }

  /** 加密任意二进制正文；输出格式：[version][iv][tag][ciphertext]。 */
  encrypt(plain: Buffer): Buffer {
    const key = this.loadKey()
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([Buffer.from([FORMAT_VERSION]), iv, tag, ciphertext])
  }

  decrypt(payload: Buffer): Buffer {
    if (payload.length < 1 + IV_BYTES + TAG_BYTES) throw new ProtectedDataError('受保护数据损坏')
    if (payload[0] !== FORMAT_VERSION) throw new ProtectedDataError('受保护数据版本不兼容')
    const key = this.loadKey(false)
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
