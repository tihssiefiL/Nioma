/**
 * 第二十六轮系统安全存储平台准备验证（隔离模拟，不触碰真实系统钥匙串）。
 *
 * 输出统一健康状态矩阵与真实平台验证状态；真实 Keychain / DPAPI / Secret Service
 * 仍需在隔离系统账户与签名安装包上完成，保持 NOT VERIFIED。
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SafeStorageAdapter } from '../apps/desktop/src/main/storage/credential-store'
import {
  classifySystemKeyringHealth,
  evaluatePlatformKeyringStatus,
} from '../apps/desktop/src/main/storage/system-keyring-adapters'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'

function adapter(available: boolean, backend: string): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(text),
    decryptString: (data) => data.toString('utf8'),
    getSelectedStorageBackend: () => backend,
  }
}

const cases: Array<{ platform: NodeJS.Platform; available: boolean; backend: string; errorCode?: string; expect: string }> = [
  { platform: 'darwin', available: true, backend: 'keychain', expect: 'available' },
  { platform: 'darwin', available: false, backend: 'keychain', expect: 'locked' },
  { platform: 'darwin', available: true, backend: 'keychain', errorCode: 'KEY_DENIED', expect: 'user-denied' },
  { platform: 'darwin', available: true, backend: 'keychain', errorCode: 'KEY_MISSING', expect: 'key-missing' },
  { platform: 'darwin', available: true, backend: 'keychain', errorCode: 'KEY_MISMATCH', expect: 'identity-mismatch' },
  { platform: 'win32', available: true, backend: 'dpapi', expect: 'available' },
  { platform: 'linux', available: true, backend: 'gnome_libsecret', expect: 'available' },
  { platform: 'linux', available: true, backend: 'kwallet6', expect: 'available' },
  { platform: 'linux', available: true, backend: 'basic_text', expect: 'insecure-backend' },
  { platform: 'linux', available: true, backend: 'unknown', expect: 'insecure-backend' },
]

const results = cases.map((item) => {
  const platformStatus = evaluatePlatformKeyringStatus({
    protection: adapter(item.available, item.backend),
    platform: item.platform,
  })
  const report = classifySystemKeyringHealth({
    platformStatus,
    ...(item.errorCode ? { lastErrorCode: item.errorCode } : {}),
  })
  return {
    platform: item.platform,
    backend: item.backend,
    expected: item.expect,
    state: report.state,
    available: report.available,
    insecureBackend: report.insecureBackend,
    guidance: report.guidance,
    ok: report.state === item.expect,
  }
})

// 隔离密钥生命周期：初始化 → 重启读取 → 身份变化拒绝。
const dir = mkdtempSync(join(tmpdir(), 'nioma-r26-keyring-'))
let lifecycle = { initialized: false, reopened: false, identityMismatchRejected: false }
try {
  const keyDir = join(dir, 'keys')
  mkdirSync(keyDir, { recursive: true })
  createInitialStorageState({
    rootDir: dir,
    installationId: 'install-isolated',
    now: () => 1_700_000_000_000,
  })
  const ring = new MockSystemKeyring('isolated-account-r26', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: keyDir, keyring: ring, namespace: 'experiment' })
  const key = provider.getOrCreateKey('storage', { create: true })
  lifecycle.initialized = Boolean(key.kid)
  const reopened = new FileKeyProvider({ dataDir: keyDir, keyring: ring, namespace: 'experiment' })
  reopened.getOrCreateKey('storage', { create: false })
  lifecycle.reopened = true
  const other = new FileKeyProvider({
    dataDir: keyDir,
    keyring: new MockSystemKeyring('different-account', randomBytes(32)),
    namespace: 'experiment',
  })
  try {
    other.getOrCreateKey('storage', { create: false })
  } catch (error) {
    lifecycle.identityMismatchRejected = String((error as { code?: string }).code).startsWith('KEY_')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const output = {
  ok: results.every((item) => item.ok) && lifecycle.initialized && lifecycle.reopened && lifecycle.identityMismatchRejected,
  isolated: true,
  realPlatformVerification: 'NOT VERIFIED',
  platformReadiness: {
    macosKeychain: 'isolation-pass / real-signed-install NOT VERIFIED',
    windowsDpapi: 'isolation-pass / real-signed-install NOT VERIFIED',
    linuxSecretService: 'isolation-pass / real-desktop-session NOT VERIFIED',
    linuxInsecureBackendRejected: true,
  },
  results,
  lifecycle,
}
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
if (!output.ok) process.exitCode = 1
