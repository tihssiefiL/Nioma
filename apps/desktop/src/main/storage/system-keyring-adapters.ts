import type { SafeStorageAdapter } from './credential-store'
import { probeSafeStorageProtection } from './credential-store'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readStorageState } from './prototype/storage-state.ts'
import {
  SafeStorageSystemKeyring,
  probeSystemKeyringCapability,
  type SystemKeyringCapability,
} from './prototype/electron-keyring.ts'
import type { SystemKeyring } from './prototype/key-provider.ts'

/**
 * 第二十五轮：面向正式迁移准备的系统安全存储平台适配层。
 *
 * 分别明确 macOS Keychain / Windows DPAPI / Linux Secret Service 的后端要求：
 * - macOS：仅接受 Keychain（Electron safeStorage 后端 keychain）；
 * - Windows：仅接受 DPAPI；
 * - Linux：仅接受真实 Secret Service 后端（gnome_libsecret / kwallet*），
 *   basic_text 或未知后端一律拒绝，绝不静默降级明文；
 * - 其他平台不作为生产目标，直接拒绝。
 *
 * 本模块只包装现有 Electron safeStorage 适配面，不引入第二套系统凭据机制，
 * 不读取/写入真实系统钥匙串（真实平台验收仍需签名安装包与隔离系统账户，
 * 本轮保持 NOT VERIFIED）。
 */

export type SystemKeyringBackendId =
  | 'macos-keychain'
  | 'windows-dpapi'
  | 'linux-secret-service'
  | 'unsupported'

export interface PlatformKeyringStatus {
  platform: NodeJS.Platform
  backendId: SystemKeyringBackendId
  backend: string
  available: boolean
  insecureBackend: boolean
  code: SystemKeyringCapability['code']
  retryable: boolean
  guidance: string
}

export const LINUX_SECRET_SERVICE_BACKENDS = [
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
] as const

export function backendIdFor(input: {
  platform: NodeJS.Platform
  backend: string
}): SystemKeyringBackendId {
  if (input.platform === 'darwin' && input.backend === 'keychain') return 'macos-keychain'
  if (input.platform === 'win32' && input.backend === 'dpapi') return 'windows-dpapi'
  if (
    input.platform === 'linux' &&
    (LINUX_SECRET_SERVICE_BACKENDS as readonly string[]).includes(input.backend)
  ) {
    return 'linux-secret-service'
  }
  return 'unsupported'
}

export function evaluatePlatformKeyringStatus(options: {
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
}): PlatformKeyringStatus {
  const platform = options.platform ?? process.platform
  const probe = probeSafeStorageProtection(options.protection, platform)
  const capability = probeSystemKeyringCapability({
    protection: options.protection,
    platform,
  })
  const backendId = backendIdFor({ platform, backend: probe.backend })
  const insecureBackend = platform === 'linux' && backendId === 'unsupported'
  if (backendId !== 'unsupported' && probe.available) {
    return {
      platform,
      backendId,
      backend: probe.backend,
      available: true,
      insecureBackend: false,
      code: 'OK',
      retryable: false,
      guidance: '系统安全存储可用',
    }
  }
  if (insecureBackend) {
    return {
      platform,
      backendId,
      backend: probe.backend,
      available: false,
      insecureBackend: true,
      code: 'KEY_UNAVAILABLE',
      retryable: false,
      guidance:
        'Linux 当前密钥环不是真实 Secret Service 后端（basic_text/unknown），拒绝降级为不安全/明文存储；请配置 gnome-keyring 或 kwallet 后重试。',
    }
  }
  if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') {
    return {
      platform,
      backendId,
      backend: probe.backend,
      available: false,
      insecureBackend: false,
      code: 'KEY_UNAVAILABLE',
      retryable: false,
      guidance: '当前操作系统不在系统安全存储支持范围内，拒绝启用业务数据加密存储。',
    }
  }
  return {
    platform,
    backendId,
    backend: probe.backend,
    available: false,
    insecureBackend: false,
    code: capability.code === 'OK' ? 'KEY_UNAVAILABLE' : capability.code,
    retryable: capability.retryable,
    guidance: capability.guidance,
  }
}

export class MacOSKeychainKeyring extends SafeStorageSystemKeyring {
  constructor(protection: SafeStorageAdapter) {
    super({ protection, platform: 'darwin' })
  }
}

export class WindowsDpapiKeyring extends SafeStorageSystemKeyring {
  constructor(protection: SafeStorageAdapter) {
    super({ protection, platform: 'win32' })
  }
}

export class LinuxSecretServiceKeyring extends SafeStorageSystemKeyring {
  constructor(protection: SafeStorageAdapter) {
    super({ protection, platform: 'linux' })
  }
}

export function createPlatformSystemKeyring(options: {
  protection: SafeStorageAdapter
  platform?: NodeJS.Platform
}): { keyring: SystemKeyring; status: PlatformKeyringStatus } {
  const platform = options.platform ?? process.platform
  const status = evaluatePlatformKeyringStatus({ protection: options.protection, platform })
  if (platform === 'darwin') {
    return { keyring: new MacOSKeychainKeyring(options.protection), status }
  }
  if (platform === 'win32') {
    return { keyring: new WindowsDpapiKeyring(options.protection), status }
  }
  if (platform === 'linux') {
    return { keyring: new LinuxSecretServiceKeyring(options.protection), status }
  }
  return { keyring: new SafeStorageSystemKeyring({ protection: options.protection, platform }), status }
}


/**
 * 第二十六轮：统一系统安全存储健康状态（面向设置页与诊断）。
 *
 * 在原有能力探测（可用/不可用/拒绝/不安全后端）之上补齐：
 * 未初始化 / 已锁定 / 密钥丢失 / 安装身份不一致 / 需要恢复。
 * 只读取非敏感文件存在性与状态摘要，不读取密钥材料、不访问真实系统凭据。
 */
export type SystemKeyringHealthState =
  | 'available'
  | 'unavailable'
  | 'uninitialized'
  | 'locked'
  | 'user-denied'
  | 'key-missing'
  | 'insecure-backend'
  | 'identity-mismatch'
  | 'recovery-needed'

export interface SystemKeyringHealthReport {
  platform: NodeJS.Platform
  backendId: SystemKeyringBackendId
  backend: string
  state: SystemKeyringHealthState
  available: boolean
  insecureBackend: boolean
  retryable: boolean
  /** 非敏感的用户可操作说明。 */
  guidance: string
  /** 需要用户处理的事项（无则不出现）。 */
  userAction?: string
  /** 诊断摘要（只含状态与计数，不含密钥/凭据）。 */
  diagnostic: {
    keyFilesPresent: boolean
    keyCount: number
    storageState: ReturnType<typeof readStorageState>['kind'] | 'absent'
    keyringReportedAvailable?: boolean
  }
}

export function classifySystemKeyringHealth(input: {
  platformStatus: PlatformKeyringStatus
  /** 密钥数据目录（例如 <root>/keys）；省略表示只做平台能力探测。 */
  keyDir?: string
  /** 加密存储根目录（含 state/storage-state.json）；省略表示不判断恢复状态。 */
  storageRoot?: string
  /** 由调用方传入的密钥提供器摘要（不传则按目录文件判断）。 */
  provider?: { describe?: () => { keyringAvailable: boolean; keys: Array<{ kid: string }> } }
  /** 最近一次读取错误码（例如 KEY_MISSING / KEY_MISMATCH / KEY_UNAVAILABLE / KEY_DENIED）。 */
  lastErrorCode?: string
}): SystemKeyringHealthReport {
  const status = input.platformStatus
  let keyFilesPresent = false
  let keyCount = 0
  let keyringReportedAvailable: boolean | undefined
  if (input.provider?.describe) {
    try {
      const description = input.provider.describe()
      keyringReportedAvailable = description.keyringAvailable
      keyCount = description.keys.length
      keyFilesPresent = keyCount > 0
    } catch {
      keyFilesPresent = Boolean(input.keyDir && existsSync(input.keyDir))
    }
  } else if (input.keyDir) {
    try {
      const files = existsSync(input.keyDir) ? readdirSync(input.keyDir) : []
      keyFilesPresent = files.length > 0
    } catch {
      keyFilesPresent = false
    }
  }
  const stateRead = input.storageRoot ? readStorageState(input.storageRoot) : null
  const storageState = stateRead ? stateRead.kind : 'absent'
  const encryptedDataPresent =
    storageState === 'ok' ||
    (input.storageRoot !== undefined &&
      (storageState === 'absent' || storageState === 'corrupt') &&
      existsSync(join(input.storageRoot, 'meta')))

  const diagnostic = {
    keyFilesPresent,
    keyCount,
    storageState,
    ...(keyringReportedAvailable !== undefined ? { keyringReportedAvailable } : {}),
  }
  const base = {
    platform: status.platform,
    backendId: status.backendId,
    backend: status.backend,
    insecureBackend: status.insecureBackend,
    diagnostic,
  }

  if (status.insecureBackend) {
    return {
      ...base,
      state: 'insecure-backend',
      available: false,
      retryable: false,
      guidance: status.guidance,
      userAction: '配置 gnome-keyring / kwallet 等真实 Secret Service 后端后重试',
    }
  }
  if (input.lastErrorCode === 'KEY_DENIED') {
    return {
      ...base,
      state: 'user-denied',
      available: false,
      retryable: true,
      guidance: '用户拒绝了系统安全存储授权，原数据仍未改动；确认授权后重试',
      userAction: '重新触发系统授权并允许访问',
    }
  }
  if (input.lastErrorCode === 'KEY_MISSING') {
    return {
      ...base,
      state: 'key-missing',
      available: false,
      retryable: false,
      guidance: '找不到解密密钥，原加密数据仍保留；不会生成新密钥覆盖',
      userAction: '使用迁移前恢复材料从备份恢复，或检查系统钥匙串是否被清理',
    }
  }
  if (input.lastErrorCode === 'KEY_MISMATCH' || input.lastErrorCode === 'KEY_CORRUPT') {
    return {
      ...base,
      state: 'identity-mismatch',
      available: false,
      retryable: false,
      guidance: '系统安全存储无法解开当前安装密钥（安装身份/系统账户/设备不一致）',
      userAction: '恢复原安装的迁移前备份，或在当前安装重新执行恢复与工作区授权',
    }
  }
  if (storageState === 'corrupt') {
    return {
      ...base,
      state: 'recovery-needed',
      available: false,
      retryable: false,
      guidance: '加密存储初始化状态损坏，已阻止写入；需要显式恢复',
      userAction: '使用迁移前恢复材料恢复或查看诊断信息',
    }
  }
  if (storageState === 'absent' && encryptedDataPresent) {
    return {
      ...base,
      state: 'recovery-needed',
      available: false,
      retryable: false,
      guidance: '检测到加密业务数据但初始化状态缺失，拒绝按新安装处理',
      userAction: '使用恢复材料执行恢复流程',
    }
  }
  if (!status.available) {
    const locked = /locked|锁定/i.test(status.guidance) || status.code === 'KEY_UNAVAILABLE'
    return {
      ...base,
      state: status.code === 'KEY_DENIED' ? 'user-denied' : locked ? 'locked' : 'unavailable',
      available: false,
      retryable: status.retryable,
      guidance: status.guidance,
      userAction:
        status.code === 'KEY_DENIED'
          ? '允许系统安全存储访问后重试'
          : locked
            ? '解锁系统钥匙串 / 启动 Secret Service 后重试'
            : '检查系统安全存储配置后重试',
    }
  }
  if (!input.provider && !input.keyDir) {
    return {
      ...base,
      state: 'available',
      available: true,
      retryable: false,
      guidance: '系统安全存储可用（尚未初始化加密存储）',
    }
  }
  if (!keyFilesPresent && !encryptedDataPresent) {
    return {
      ...base,
      state: 'uninitialized',
      available: true,
      retryable: false,
      guidance: '系统安全存储可用；当前安装尚未初始化加密密钥',
    }
  }
  if (!keyFilesPresent && encryptedDataPresent) {
    return {
      ...base,
      state: 'key-missing',
      available: false,
      retryable: false,
      guidance: '检测到加密数据但当前安装密钥文件缺失',
      userAction: '使用迁移前恢复材料恢复加密存储',
    }
  }
  return {
    ...base,
    state: 'available',
    available: true,
    retryable: false,
    guidance: '系统安全存储可用，密钥与存储初始化状态正常',
  }
}
