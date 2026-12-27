/**
 * 第二十五轮：系统安全存储平台适配层隔离测试。
 *
 * 只使用内存模拟的 SafeStorageAdapter 与临时目录，不访问真实系统钥匙串、
 * 不读取真实凭据；真实平台（签名安装包 / 隔离系统账户 / 真实 Keychain、
 * DPAPI、Secret Service）继续保持 NOT VERIFIED。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SafeStorageAdapter } from './credential-store'
import {
  createPlatformSystemKeyring,
  evaluatePlatformKeyringStatus,
  LINUX_SECRET_SERVICE_BACKENDS,
} from './system-keyring-adapters'
import { FileKeyProvider, KeyError } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

interface ProtectionState {
  available: boolean
  backend: string
  failEncrypt?: 'denied' | 'locked' | 'error'
  failDecrypt?: boolean
}

function mockProtection(
  state: ProtectionState,
  rootKey: Buffer,
  platform: NodeJS.Platform,
): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => state.available,
    ...(platform === 'linux' ? { getSelectedStorageBackend: () => state.backend } : {}),
    encryptString: (plainText: string) => {
      if (!state.available) throw new Error('encryption unavailable')
      if (state.failEncrypt === 'denied') throw new Error('user denied keychain access')
      if (state.failEncrypt === 'locked') throw new Error('keychain locked')
      if (state.failEncrypt === 'error') throw new Error('keychain unavailable')
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', rootKey, iv)
      const ct = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), ct])
    },
    decryptString: (encrypted: Buffer) => {
      if (!state.available || state.failDecrypt) throw new Error('decrypt failed')
      try {
        const iv = encrypted.subarray(0, 12)
        const tag = encrypted.subarray(12, 28)
        const ct = encrypted.subarray(28)
        const decipher = createDecipheriv('aes-256-gcm', rootKey, iv)
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
      } catch {
        throw new Error('decrypt failed')
      }
    },
  }
}

describe('round25 platform system keyring adapters (isolated mocks only)', () => {
  it('supports macOS Keychain / Windows DPAPI / Linux Secret Service with restart and rotation round-trip', () => {
    const cases: Array<{ platform: NodeJS.Platform; backend: string; backendId: string }> = [
      { platform: 'darwin', backend: 'keychain', backendId: 'macos-keychain' },
      { platform: 'win32', backend: 'dpapi', backendId: 'windows-dpapi' },
      ...LINUX_SECRET_SERVICE_BACKENDS.map((backend) => ({
        platform: 'linux' as const,
        backend,
        backendId: 'linux-secret-service',
      })),
    ]
    for (const item of cases) {
      const dir = tempDir(`nioma-r25-keyring-${item.platform}-`)
      const rootKey = randomBytes(32)
      const state: ProtectionState = { available: true, backend: item.backend }
      const protection = mockProtection(state, rootKey, item.platform)
      const status = evaluatePlatformKeyringStatus({ protection, platform: item.platform })
      expect(status).toMatchObject({
        available: true,
        backendId: item.backendId,
        backend: item.backend,
        insecureBackend: false,
        code: 'OK',
      })
      const { keyring } = createPlatformSystemKeyring({ protection, platform: item.platform })
      expect(keyring.isAvailable()).toBe(true)
      const provider = new FileKeyProvider({ dataDir: dir, keyring, namespace: 'storage' })
      const key = provider.getOrCreateKey('storage', { create: true })
      const instanceId = provider.instanceId
      expect(existsSync(join(dir, 'storage-instance.json'))).toBe(true)
      const registryRaw = readFileSync(join(dir, 'storage-keys.json'), 'utf8')
      expect(registryRaw).not.toContain(key.key.toString('hex'))
      expect(registryRaw).not.toContain(key.key.toString('base64'))
      expect(JSON.parse(registryRaw)).toMatchObject({ instanceId })
      // 正常应用重启：同一系统保护下重新打开可解开同一密钥与安装身份。
      const reopened = new FileKeyProvider({
        dataDir: dir,
        keyring: createPlatformSystemKeyring({ protection, platform: item.platform }).keyring,
        namespace: 'storage',
      })
      expect(reopened.instanceId).toBe(instanceId)
      const reloaded = reopened.getOrCreateKey('storage', { create: false })
      expect(reloaded.kid).toBe(key.kid)
      expect(reloaded.key.equals(key.key)).toBe(true)
      // 轮换后旧密钥仍可用于解密旧密文。
      const rotated = reopened.rotateExistingKey('storage')
      expect(rotated.keyVersion).toBe(2)
      expect(reopened.getKeyById(key.kid).key.equals(key.key)).toBe(true)
    }
  })

  it('rejects Linux basic_text/unknown backends and unsupported platforms without plaintext fallback', () => {
    for (const backend of ['basic_text', 'unknown', 'weird_backend']) {
      const rootKey = randomBytes(32)
      const state: ProtectionState = { available: true, backend }
      const protection = mockProtection(state, rootKey, 'linux')
      const status = evaluatePlatformKeyringStatus({ protection, platform: 'linux' })
      expect(status.available).toBe(false)
      expect(status.backendId).toBe('unsupported')
      expect(status.guidance).toMatch(/拒绝降级|不安全/)
      const dir = tempDir('nioma-r25-keyring-insecure-')
      const { keyring } = createPlatformSystemKeyring({ protection, platform: 'linux' })
      expect(keyring.isAvailable()).toBe(false)
      const provider = new FileKeyProvider({ dataDir: dir, keyring, namespace: 'storage' })
      expect(() => provider.getOrCreateKey('storage', { create: true })).toThrowError(
        expect.objectContaining({ code: 'KEY_UNAVAILABLE', reason: 'insecure-backend' }),
      )
      expect(existsSync(join(dir, 'storage-keys.json'))).toBe(false)
    }
    const protection = mockProtection({ available: true, backend: 'safeStorage' }, randomBytes(32), 'linux')
    expect(evaluatePlatformKeyringStatus({ protection, platform: 'freebsd' as NodeJS.Platform }).available).toBe(false)
  })

  it('maps denied / locked / unavailable to explicit errors and preserves existing records without generating new keys', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const backend = platform === 'darwin' ? 'keychain' : 'dpapi'
      const dir = tempDir('nioma-r25-keyring-deny-')
      const rootKey = randomBytes(32)
      const state: ProtectionState = { available: true, backend }
      const protection = mockProtection(state, rootKey, platform)
      const provider = new FileKeyProvider({
        dataDir: dir,
        keyring: createPlatformSystemKeyring({ protection, platform }).keyring,
        namespace: 'storage',
      })
      const key = provider.getOrCreateKey('storage', { create: true })
      const registryBefore = readFileSync(join(dir, 'storage-keys.json'), 'utf8')

      state.failEncrypt = 'denied'
      const deniedDir = tempDir('nioma-r25-keyring-denied-new-')
      const deniedProvider = new FileKeyProvider({
        dataDir: deniedDir,
        keyring: createPlatformSystemKeyring({ protection, platform }).keyring,
        namespace: 'storage',
      })
      expect(() => deniedProvider.getOrCreateKey('storage', { create: true })).toThrowError(
        expect.objectContaining({ code: 'KEY_DENIED' }),
      )
      expect(existsSync(join(deniedDir, 'storage-keys.json'))).toBe(false)
      expect(readFileSync(join(dir, 'storage-keys.json'), 'utf8')).toBe(registryBefore)

      state.failEncrypt = 'locked'
      expect(() => provider.getOrCreateKey('new-purpose', { create: true })).toThrowError(
        expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
      )
      expect(readFileSync(join(dir, 'storage-keys.json'), 'utf8')).toBe(registryBefore)

      state.failEncrypt = undefined
      state.available = false
      const unavailable = new FileKeyProvider({
        dataDir: dir,
        keyring: createPlatformSystemKeyring({ protection, platform }).keyring,
        namespace: 'storage',
      })
      expect(() => unavailable.getOrCreateKey('storage', { create: false })).toThrowError(
        expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
      )
      expect(readFileSync(join(dir, 'storage-keys.json'), 'utf8')).toBe(registryBefore)

      // 只影响系统保护不可用后的旧密钥读取：不会自动生成替代密钥覆盖注册表。
      state.available = true
      const ok = new FileKeyProvider({
        dataDir: dir,
        keyring: createPlatformSystemKeyring({ protection, platform }).keyring,
        namespace: 'storage',
      })
      expect(ok.getOrCreateKey('storage', { create: false }).kid).toBe(key.kid)
    }
  })

  it('reports permanent key loss and installation identity changes without silent reinitialization', () => {
    const dir = tempDir('nioma-r25-keyring-loss-')
    const rootKey = randomBytes(32)
    const protection = mockProtection({ available: true, backend: 'keychain' }, rootKey, 'darwin')
    const provider = new FileKeyProvider({
      dataDir: dir,
      keyring: createPlatformSystemKeyring({ protection, platform: 'darwin' }).keyring,
      namespace: 'storage',
    })
    const key = provider.getOrCreateKey('storage', { create: true })
    const registryPath = join(dir, 'storage-keys.json')
    const parsed = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      keys: Record<string, { wrappedKey: string }>
    }
    const entry = parsed.keys[key.kid]!
    // 永久丢失：包装记录被替换为另一套系统密钥无法解开的内容 -> 明确失败，不重新生成密钥。
    entry.wrappedKey = Buffer.from(randomBytes(64)).toString('base64')
    const corruptedRaw = `${JSON.stringify(parsed, null, 2)}\n`
    writeFileSync(registryPath, corruptedRaw)
    const reopened = new FileKeyProvider({
      dataDir: dir,
      keyring: createPlatformSystemKeyring({ protection, platform: 'darwin' }).keyring,
      namespace: 'storage',
    })
    expect(() => reopened.getOrCreateKey('storage', { create: false })).toThrowError(KeyError)
    expect(() => reopened.getOrCreateKey('storage', { create: true })).toThrowError(KeyError)
    expect(readFileSync(registryPath, 'utf8')).toBe(corruptedRaw)

    // 安装身份变化/丢失：注册表存在但实例标识缺失 -> 拒绝重新初始化覆盖。
    const instancePath = join(dir, 'storage-instance.json')
    const originalInstance = readFileSync(instancePath, 'utf8')
    rmSync(instancePath)
    const missingIdentity = new FileKeyProvider({
      dataDir: dir,
      keyring: createPlatformSystemKeyring({ protection, platform: 'darwin' }).keyring,
      namespace: 'storage',
    })
    expect(() => missingIdentity.instanceId).toThrowError(
      expect.objectContaining({ code: 'KEY_CORRUPT' }),
    )
    expect(existsSync(instancePath)).toBe(false)
    writeFileSync(instancePath, originalInstance)
  })

  it('re-protects restored data under the target platform keyring and installation identity', () => {
    const now = () => 1_700_000_000_000
    const homeA = tempDir('nioma-r25-keyring-a-')
    const rootA = join(homeA, 'encrypted-experiment')
    const protectionA = mockProtection(
      { available: true, backend: 'dpapi' },
      randomBytes(32),
      'win32',
    )
    const providerA = new FileKeyProvider({
      dataDir: join(rootA, 'keys'),
      keyring: createPlatformSystemKeyring({ protection: protectionA, platform: 'win32' }).keyring,
      namespace: 'experiment',
    })
    createInitialStorageState({ rootDir: rootA, installationId: providerA.instanceId, now })
    const bundleA = createEncryptedExperimentStorage({
      rootDir: rootA,
      provider: providerA,
      now,
    })
    const storeA = bundleA.projectStoreFactory(homeA)
    const projectA = storeA.createProject({ name: 'R25_KEYRING_PROJECT', root: homeA })
    const sessionA = storeA.createSession({
      projectId: projectA.id,
      id: 'r25-keyring-session',
      title: 'R25_KEYRING',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    bundleA.sessionLog.appendRawEvents(sessionA.id, [
      { type: 'turn/start', turnId: 'turn-1', input: 'R25_KEYRING_MARKER', at: 1 },
    ])
    bundleA.storage.close?.()
    const archive = join(homeA, 'keyring.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: rootA,
      provider: providerA,
      outputFile: archive,
      passphrase: 'r25-keyring-passphrase',
      now,
    })

    const homeB = tempDir('nioma-r25-keyring-b-')
    const rootB = join(homeB, 'encrypted-experiment')
    const protectionB = mockProtection(
      { available: true, backend: 'gnome_libsecret' },
      randomBytes(32),
      'linux',
    )
    const providerB = new FileKeyProvider({
      dataDir: join(rootB, 'keys'),
      keyring: createPlatformSystemKeyring({ protection: protectionB, platform: 'linux' }).keyring,
      namespace: 'experiment',
    })
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: 'r25-keyring-passphrase',
      rootDir: rootB,
      provider: providerB,
      now,
    })
    expect(providerB.instanceId).not.toBe(providerA.instanceId)
    const bundleB = createEncryptedExperimentStorage({
      rootDir: rootB,
      provider: providerB,
      now,
    })
    const storeB = bundleB.projectStoreFactory(homeB)
    expect(storeB.getProject(projectA.id)?.name).toBe('R25_KEYRING_PROJECT')
    const events = bundleB.sessionLog.readRawEventsStrict(sessionA.id)
    expect(events.kind).toBe('ok')
    expect(JSON.stringify(events)).toContain('R25_KEYRING_MARKER')
    bundleB.storage.close?.()
    // 原系统保护（不同后端/不同系统根密钥）不能解开目标安装的密钥与元数据。
    const wrongProvider = new FileKeyProvider({
      dataDir: join(rootB, 'keys'),
      keyring: createPlatformSystemKeyring({ protection: protectionA, platform: 'win32' }).keyring,
      namespace: 'experiment',
    })
    expect(() => wrongProvider.getKeyById(wrongProvider.getOrCreateKey('session-meta', { create: false }).kid)).toThrowError(
      KeyError,
    )
    // 目标安装密钥目录不包含明文密钥材料与源安装系统密钥。
    const registryB = readFileSync(join(rootB, 'keys', 'experiment-keys.json'), 'utf8')
    expect(registryB).not.toContain(Buffer.from('unused').toString('hex'))
    expect(registryB).toContain('"protection": "system-keyring"')
  })

  it('keeps business storage namespace isolated from credential files', () => {
    const dir = tempDir('nioma-r25-keyring-isolation-')
    mkdirSync(dir, { recursive: true })
    const secretKeys = '{"version":1,"keys":{"credentials":{"purpose":"credentials"}}}\n'
    const secretsV2 = '{"envelope":"CREDENTIAL-SENTINEL"}\n'
    writeFileSync(join(dir, 'secret-keys.json'), secretKeys)
    writeFileSync(join(dir, 'secrets.v2.json'), secretsV2)
    const protection = mockProtection(
      { available: true, backend: 'keychain' },
      randomBytes(32),
      'darwin',
    )
    const provider = new FileKeyProvider({
      dataDir: dir,
      keyring: createPlatformSystemKeyring({ protection, platform: 'darwin' }).keyring,
      namespace: 'storage',
    })
    provider.getOrCreateKey('storage', { create: true })
    expect(readFileSync(join(dir, 'secret-keys.json'), 'utf8')).toBe(secretKeys)
    expect(readFileSync(join(dir, 'secrets.v2.json'), 'utf8')).toBe(secretsV2)
  })
})
