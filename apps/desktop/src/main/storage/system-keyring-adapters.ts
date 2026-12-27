import type { SafeStorageAdapter } from './credential-store'
import { probeSafeStorageProtection } from './credential-store'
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
