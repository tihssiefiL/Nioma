import type { SafeStorageAdapter } from '../credential-store'
import {
  decryptStringCachedWithProtection,
  decryptStringWithProtection,
  encryptStringWithProtection,
  probeSafeStorageProtection,
} from '../credential-store'
import { FileKeyProvider, KeyError, type DataKey, type SystemKeyring } from './key-provider.ts'

/**
 * 真实 Electron safeStorage 的系统密钥环适配层（M9 第二轮）。
 *
 * - 仅复用主进程已有的 SafeStorageAdapter（Electron safeStorage），不引入第二套
 *   系统凭据机制；不写 renderer、不通过 IPC 传密钥、不进入日志/诊断文本。
 * - 业务数据密钥使用独立命名空间（storage-instance.json / storage-keys.json），
 *   与凭据（secret-keys.json / secrets.v2.json）和搜索索引密钥分离。
 * - 系统安全存储不可用/锁定/拒绝时抛出明确的 KeyError，绝不降级明文、绝不
 *   生成新密钥覆盖旧记录。
 * - 包装格式带版本与上下文（实例+用途+版本+kid），解开时校验上下文绑定。
 */

export const SAFE_STORAGE_WRAP_VERSION = 1
export const BUSINESS_STORAGE_KEY_PURPOSE = 'storage'
export const BUSINESS_STORAGE_KEY_NAMESPACE = 'storage'
/**
 * 各业务用途使用独立的 purpose（同一安装实例下互不复用密钥材料）：
 * 会话事件 / 项目会话元数据 / 长期记忆 / 文件变更备份。
 */
export const BUSINESS_KEY_PURPOSES = {
  sessionEvents: 'session-events',
  sessionMeta: 'session-meta',
  memory: 'memory',
  changeBackups: 'change-backups',
} as const

export interface SystemKeyringCapability {
  available: boolean
  backend: string
  code: 'OK' | 'KEY_UNAVAILABLE' | 'KEY_DENIED' | 'PROBE_FAILED'
  retryable: boolean
  /** 面向用户/诊断的非敏感提示：不会自动降级明文或重新生成密钥。 */
  guidance: string
  platform: string
}

/**
 * 系统安全存储能力探测（只读，不写钥匙串、不生成/读取任何密钥）：
 * 区分暂时不可用（可重试：解锁钥匙串/授权后重试）与永久拒绝，
 * 明确不会自动降级为明文存储，也不会在密钥不可用时自动重新生成密钥。
 */
export function probeSystemKeyringCapability(options: {
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
}): SystemKeyringCapability {
  const platform = options.platform ?? process.platform
  try {
    const probe = probeSafeStorageProtection(options.protection, platform)
    if (probe.available) {
      return {
        available: true,
        backend: probe.backend,
        code: 'OK',
        retryable: false,
        guidance: '系统安全存储可用',
        platform,
      }
    }
    return {
      available: false,
      backend: probe.backend,
      code: 'KEY_UNAVAILABLE',
      retryable: true,
      guidance:
        '系统安全存储暂时不可用（例如钥匙串已锁定或 Secret Service 未启动）；请解锁/授权后重试。不会自动降级明文，也不会重新生成密钥覆盖旧密文。',
      platform,
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    if (/denied|cancel|拒绝|取消/i.test(text)) {
      return {
        available: false,
        backend: 'unknown',
        code: 'KEY_DENIED',
        retryable: true,
        guidance: '用户拒绝了系统安全存储访问授权；确认授权后重试，不会降级明文或重新生成密钥。',
        platform,
      }
    }
    return {
      available: false,
      backend: 'unknown',
      code: 'PROBE_FAILED',
      retryable: true,
      guidance: `系统安全存储能力探测失败（${text.slice(0, 120)}）；不会降级明文或重新生成密钥。`,
      platform,
    }
  }
}
const MAX_CONTEXT_LENGTH = 512

export interface SafeStorageKeyringOptions {
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
}

function encodeBase64Strict(value: string): Buffer {
  if (value.length === 0 || value.length % 4 !== 0) {
    throw new KeyError('KEY_CORRUPT', '系统保护数据不是有效 base64')
  }
  const buf = Buffer.from(value, 'base64')
  if (buf.toString('base64') !== value) {
    throw new KeyError('KEY_CORRUPT', '系统保护数据不是有效 base64')
  }
  return buf
}

export class SafeStorageSystemKeyring implements SystemKeyring {
  private readonly protection: SafeStorageAdapter
  private readonly platform: NodeJS.Platform

  constructor(options: SafeStorageKeyringOptions) {
    this.protection = options.protection
    this.platform = options.platform ?? process.platform
  }

  probe(): { available: boolean; backend: string } {
    return probeSafeStorageProtection(this.protection, this.platform)
  }

  isAvailable(): boolean {
    return this.probe().available
  }

  private assertAvailable(operation: string): void {
    const probe = this.probe()
    if (probe.available) return
    if (
      this.platform === 'linux' &&
      !['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(probe.backend)
    ) {
      throw new KeyError(
        'KEY_UNAVAILABLE',
        `Linux 当前密钥环为 ${probe.backend}，拒绝使用不安全后端替代系统安全存储（无法${operation}业务数据密钥）`,
        'insecure-backend',
      )
    }
    throw new KeyError(
      'KEY_UNAVAILABLE',
      `系统安全存储不可用（平台：${this.platform}，后端：${probe.backend}），无法${operation}业务数据密钥`,
      probe.backend,
    )
  }

  private validateContext(context: string): void {
    if (typeof context !== 'string' || context.length === 0 || context.length > MAX_CONTEXT_LENGTH) {
      throw new KeyError('KEY_CORRUPT', '密钥包装上下文无效')
    }
  }

  private encodePayload(plain: Buffer, context: string): string {
    this.validateContext(context)
    return JSON.stringify({
      v: SAFE_STORAGE_WRAP_VERSION,
      context,
      key: plain.toString('base64'),
    })
  }

  private wrapEncrypted(encrypted: Buffer): Buffer {
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      throw new KeyError('KEY_UNAVAILABLE', '系统安全存储返回了无效的包装结果')
    }
    return Buffer.concat([Buffer.from([SAFE_STORAGE_WRAP_VERSION]), encrypted])
  }

  private wrapError(error: unknown): KeyError {
    const text = error instanceof Error ? error.message : String(error)
    if (/denied|cancel|拒绝|取消/i.test(text)) {
      return new KeyError('KEY_DENIED', '系统安全存储授权被拒绝，未写入新密钥')
    }
    return new KeyError('KEY_UNAVAILABLE', '系统安全存储暂时不可用，未写入新密钥')
  }

  /** 同步兼容入口：仅支持已预热缓存/同步测试适配器；Electron 生产路径使用 wrapAsync。 */
  wrap(plain: Buffer, context: string): Buffer {
    this.assertAvailable('包装')
    const payload = this.encodePayload(plain, context)
    if (typeof this.protection.encryptString !== 'function') {
      throw new KeyError('KEY_UNAVAILABLE', '系统安全存储需使用异步接口包装密钥')
    }
    try {
      return this.wrapEncrypted(this.protection.encryptString(payload))
    } catch (error) {
      if (error instanceof KeyError) throw error
      throw this.wrapError(error)
    }
  }

  /** Electron 45 异步加密包装（encryptStringAsync）。 */
  async wrapAsync(plain: Buffer, context: string): Promise<Buffer> {
    this.assertAvailable('包装')
    const payload = this.encodePayload(plain, context)
    try {
      return this.wrapEncrypted(await encryptStringWithProtection(this.protection, payload))
    } catch (error) {
      if (error instanceof KeyError) throw error
      throw this.wrapError(error)
    }
  }

  private decodePayload(payload: string, context: string): Buffer {
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      throw new KeyError('KEY_CORRUPT', '系统包装后的密钥内容无效')
    }
    const record = parsed as { v?: unknown; context?: unknown; key?: unknown } | null
    if (
      !record ||
      record.v !== SAFE_STORAGE_WRAP_VERSION ||
      typeof record.context !== 'string' ||
      typeof record.key !== 'string'
    ) {
      throw new KeyError('KEY_CORRUPT', '系统包装后的密钥字段无效')
    }
    if (record.context !== context) {
      throw new KeyError('KEY_MISMATCH', '系统包装上下文不匹配，拒绝解开')
    }
    const key = encodeBase64Strict(record.key)
    if (key.length === 0) {
      throw new KeyError('KEY_CORRUPT', '系统包装后的密钥为空')
    }
    return key
  }

  private assertWrappedHeader(wrapped: Buffer): void {
    if (wrapped.length < 2 || wrapped[0] !== SAFE_STORAGE_WRAP_VERSION) {
      throw new KeyError('KEY_CORRUPT', '系统包装后的密钥格式无效')
    }
  }

  /** 同步兼容入口：只读取已预热缓存/同步测试适配器；Electron 生产路径使用 unwrapAsync。 */
  unwrap(wrapped: Buffer, context: string): Buffer {
    this.assertAvailable('解开')
    this.validateContext(context)
    this.assertWrappedHeader(wrapped)
    if (
      typeof this.protection.decryptStringCached !== 'function' &&
      typeof this.protection.decryptString !== 'function'
    ) {
      throw new KeyError('KEY_MISMATCH', '系统安全存储尚未完成异步初始化，无法解开密钥')
    }
    let payload: string
    try {
      payload = decryptStringCachedWithProtection(this.protection, wrapped.subarray(1))
    } catch {
      throw new KeyError(
        'KEY_MISMATCH',
        '系统安全存储无法解开该密钥（系统账户、设备或访问授权不匹配）',
      )
    }
    return this.decodePayload(payload, context)
  }

  /** Electron 45 异步解密（decryptStringAsync，处理 result/shouldReEncrypt）。 */
  async unwrapAsync(wrapped: Buffer, context: string): Promise<Buffer> {
    this.assertAvailable('解开')
    this.validateContext(context)
    this.assertWrappedHeader(wrapped)
    let payload: string
    try {
      const decrypted = await decryptStringWithProtection(
        this.protection,
        wrapped.subarray(1),
      )
      payload = decrypted.result
    } catch {
      throw new KeyError(
        'KEY_MISMATCH',
        '系统安全存储无法解开该密钥（系统账户、设备或访问授权不匹配）',
      )
    }
    return this.decodePayload(payload, context)
  }
}

export interface BusinessStorageKeyProviderOptions {
  /** 业务数据安装目录（独立于凭据配置文件，密钥元数据不与凭据混用）。 */
  dataDir: string
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
  now?: () => number
  randomId?: () => string
  randomKey?: () => Buffer
}

/**
 * 创建面向业务数据加密的密钥提供器：独立命名空间、独立实例标识与密钥注册表，
 * 只通过 safeStorage 包装 32 字节业务数据密钥（purpose = storage）。
 */
export function createBusinessStorageKeyProvider(
  options: BusinessStorageKeyProviderOptions,
): FileKeyProvider {
  const keyring = new SafeStorageSystemKeyring({
    protection: options.protection,
    ...(options.platform ? { platform: options.platform } : {}),
  })
  return new FileKeyProvider({
    dataDir: options.dataDir,
    keyring,
    namespace: BUSINESS_STORAGE_KEY_NAMESPACE,
    ...(options.now ? { now: options.now } : {}),
    ...(options.randomId ? { randomId: options.randomId } : {}),
    ...(options.randomKey ? { randomKey: options.randomKey } : {}),
  })
}

export function businessStorageDataKey(provider: FileKeyProvider): DataKey {
  return provider.getOrCreateKey(BUSINESS_STORAGE_KEY_PURPOSE, { create: false })
}
