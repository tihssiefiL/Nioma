/**
 * 第二十五轮：系统安全存储平台适配层隔离验证脚本。
 *
 * 仅使用临时目录与内存模拟 SafeStorageAdapter，不读取/写入真实系统钥匙串或
 * 真实凭据；真实 macOS Keychain/Windows/Linux 系统环境与签名安装包验收保持 NOT VERIFIED。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SafeStorageAdapter } from '../apps/desktop/src/main/storage/credential-store'
import {
  createPlatformSystemKeyring,
  evaluatePlatformKeyringStatus,
  LINUX_SECRET_SERVICE_BACKENDS,
} from '../apps/desktop/src/main/storage/system-keyring-adapters'
import { FileKeyProvider } from '../apps/desktop/src/main/storage/prototype/key-provider'

function mockProtection(
  platform: NodeJS.Platform,
  backend: string,
  rootKey: Buffer,
): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    ...(platform === 'linux' ? { getSelectedStorageBackend: () => backend } : {}),
    encryptString: (plain: string) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', rootKey, iv)
      const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), ct])
    },
    decryptString: (encrypted: Buffer) => {
      const iv = encrypted.subarray(0, 12)
      const tag = encrypted.subarray(12, 28)
      const ct = encrypted.subarray(28)
      const decipher = createDecipheriv('aes-256-gcm', rootKey, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
    },
  }
}

const matrix = [
  { platform: 'darwin' as const, backend: 'keychain' },
  { platform: 'win32' as const, backend: 'dpapi' },
  ...LINUX_SECRET_SERVICE_BACKENDS.map((backend) => ({ platform: 'linux' as const, backend })),
  { platform: 'linux' as const, backend: 'basic_text' },
  { platform: 'linux' as const, backend: 'unknown' },
]
const results: Array<Record<string, unknown>> = []
for (const item of matrix) {
  const rootKey = randomBytes(32)
  const protection = mockProtection(item.platform, item.backend, rootKey)
  const status = evaluatePlatformKeyringStatus({ protection, platform: item.platform })
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r25-keyring-verify-'))
  try {
    const { keyring } = createPlatformSystemKeyring({ protection, platform: item.platform })
    let roundTrip = false
    let deniedReason = ''
    if (status.available) {
      const provider = new FileKeyProvider({ dataDir: dir, keyring, namespace: 'storage' })
      const key = provider.getOrCreateKey('storage', { create: true })
      const reopened = new FileKeyProvider({
        dataDir: dir,
        keyring: createPlatformSystemKeyring({ protection, platform: item.platform }).keyring,
        namespace: 'storage',
      })
      roundTrip = reopened.getOrCreateKey('storage', { create: false }).key.equals(key.key)
    } else {
      const provider = new FileKeyProvider({ dataDir: dir, keyring, namespace: 'storage' })
      try {
        provider.getOrCreateKey('storage', { create: true })
      } catch (error) {
        deniedReason = (error as { reason?: string }).reason ?? String(error)
      }
    }
    results.push({
      platform: item.platform,
      backend: item.backend,
      backendId: status.backendId,
      available: status.available,
      insecureBackend: status.insecureBackend,
      code: status.code,
      roundTrip,
      rejectedReason: deniedReason || null,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
process.stdout.write(
  `${JSON.stringify(
    {
      ok: results.every((r) =>
        r.available ? r.roundTrip === true : String(r.backend) === 'basic_text' || String(r.backend) === 'unknown' || r.platform === 'linux',
      ),
      isolated: true,
      realPlatformVerification: 'NOT VERIFIED',
      results,
    },
    null,
    2,
  )}\n`,
)
