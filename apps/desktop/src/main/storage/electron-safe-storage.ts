import { safeStorage } from 'electron'
import type {
  SafeStorageAdapter,
  SafeStorageDecryptResult,
  SafeStorageProbe,
} from './credential-store'

/**
 * Electron 45 safeStorage 异步主进程适配器。
 *
 * 约束：
 * - 只调用 Electron 异步 API：isAsyncEncryptionAvailable / encryptStringAsync /
 *   decryptStringAsync，绝不调用已弃用的同步接口，也不屏蔽弃用警告；
 * - Linux 继续拒绝 basic_text / unknown 等弱后端，绝不降级明文；
 * - 启动时由主进程 await initialize() 完成异步探测；后续同步读取只访问已预热的
 *   内存缓存（系统保护可用性 / 已解开的包装密钥），不会触碰 Electron 同步 API；
 * - 并发初始化共享同一个 probe Promise，避免重复初始化；解密缓存以密文为键，
 *   新生成的包装密文也会在 encryptStringAsync / decryptStringAsync 后写入缓存；
 * - decryptStringAsync 原样保留 Electron 的 `{ result, shouldReEncrypt }` 语义，
 *   由调用方按 shouldReEncrypt 处理重新加密与回写。
 */

const LINUX_SAFE_BACKENDS = new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
])

let cachedProbe: SafeStorageProbe = { available: false, backend: 'unknown' }
let probeInitialized = false
let probeInFlight: Promise<SafeStorageProbe> | null = null

/** 已由 Electron 异步接口解开/生成的包装密文缓存（base64 -> 明文）。 */
const plaintextByCiphertext = new Map<string, string>()

function selectedBackend(): string {
  if (process.platform === 'darwin') return 'keychain'
  if (process.platform === 'win32') return 'dpapi'
  if (process.platform === 'linux') {
    try {
      return typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  return 'safeStorage'
}

async function runProbe(): Promise<SafeStorageProbe> {
  let available = false
  try {
    available = await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    available = false
  }
  const backend = selectedBackend()
  if (available && process.platform === 'linux') {
    // 保留 Linux 弱加密后端安全检查：basic_text / unknown 一律视为不可用。
    available = LINUX_SAFE_BACKENDS.has(backend)
  }
  cachedProbe = { available, backend }
  probeInitialized = true
  return cachedProbe
}

async function ensureProbe(refresh: boolean): Promise<SafeStorageProbe> {
  if (!refresh && probeInitialized) return cachedProbe
  if (!probeInFlight) {
    const task = runProbe()
      .catch((): SafeStorageProbe => {
        cachedProbe = { available: false, backend: 'unknown' }
        probeInitialized = true
        return cachedProbe
      })
      .finally(() => {
        if (probeInFlight === task) probeInFlight = null
      })
    probeInFlight = task
  }
  return probeInFlight
}

export interface ElectronSafeStorageAdapter extends SafeStorageAdapter {
  initialize(): Promise<SafeStorageProbe>
  refreshAsync(): Promise<SafeStorageProbe>
  getCachedProbe(): SafeStorageProbe
  decryptStringCached(encrypted: Buffer): string
}

export const electronSafeStorage: ElectronSafeStorageAdapter = {
  /** 主进程启动时异步初始化：探测可用性并缓存，幂等且并发调用共享同一次探测。 */
  async initialize(): Promise<SafeStorageProbe> {
    return ensureProbe(false)
  },

  /** 解锁后重试：强制重新异步探测可用性并更新缓存。 */
  async refreshAsync(): Promise<SafeStorageProbe> {
    return ensureProbe(true)
  },

  async isAsyncEncryptionAvailable(): Promise<boolean> {
    const probe = await ensureProbe(true)
    return probe.available
  },

  async encryptStringAsync(plainText: string): Promise<Buffer> {
    const encrypted = await safeStorage.encryptStringAsync(plainText)
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      throw new Error('safeStorage.encryptStringAsync 返回了无效结果')
    }
    plaintextByCiphertext.set(encrypted.toString('base64'), plainText)
    return encrypted
  },

  async decryptStringAsync(encrypted: Buffer): Promise<SafeStorageDecryptResult> {
    const raw = await safeStorage.decryptStringAsync(encrypted)
    const result =
      typeof raw === 'string'
        ? raw
        : raw && typeof raw === 'object' && typeof raw.result === 'string'
          ? raw.result
          : null
    if (result === null) {
      throw new Error('safeStorage.decryptStringAsync 返回了无效结果')
    }
    const shouldReEncrypt =
      typeof raw === 'object' && raw !== null && raw.shouldReEncrypt === true
    plaintextByCiphertext.set(encrypted.toString('base64'), result)
    return { result, shouldReEncrypt }
  },

  /** 读取启动时异步预热的内存探测缓存（不调用 Electron 同步 API）。 */
  getCachedProbe(): SafeStorageProbe {
    return probeInitialized
      ? { ...cachedProbe }
      : { available: false, backend: 'unknown' }
  },

  /** 同步解密只读取已预热的异步解密缓存；缓存未命中时抛出，由上层保留原数据等待重试。 */
  decryptStringCached(encrypted: Buffer): string {
    const cached = plaintextByCiphertext.get(encrypted.toString('base64'))
    if (cached === undefined) {
      throw new Error('safeStorage 解密缓存未预热，请先完成异步初始化或等待重试')
    }
    return cached
  },

  getSelectedStorageBackend(): string {
    try {
      if (typeof safeStorage.getSelectedStorageBackend === 'function') {
        return safeStorage.getSelectedStorageBackend()
      }
    } catch {
      /* fall through */
    }
    return cachedProbe.backend
  },
}

/** 启动时调用：异步完成系统保护探测（幂等、并发调用安全，共享同一次探测）。 */
export async function initializeElectronSafeStorage(): Promise<SafeStorageProbe> {
  return ensureProbe(false)
}

/** 供测试隔离使用：清空探测与解密缓存（生产代码不调用）。 */
export function resetElectronSafeStorageStateForTests(): void {
  cachedProbe = { available: false, backend: 'unknown' }
  probeInitialized = false
  probeInFlight = null
  plaintextByCiphertext.clear()
}
