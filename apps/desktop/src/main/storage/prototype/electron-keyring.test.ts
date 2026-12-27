import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SafeStorageAdapter } from '../credential-store'
import {
  BUSINESS_STORAGE_KEY_NAMESPACE,
  BUSINESS_STORAGE_KEY_PURPOSE,
  SafeStorageSystemKeyring,
  createBusinessStorageKeyProvider,
} from './electron-keyring'
import { KeyError, type DataKey } from './key-provider'

/**
 * 业务数据密钥提供器 + 模拟 Electron safeStorage 适配验证。
 * 不访问真实系统钥匙串与生产凭据文件（全部在临时目录 + 内存模拟保护）。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-key-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type ProtectState = {
  available: boolean
  backend: string
  failEncrypt?: 'denied' | 'error'
  failDecrypt?: boolean
}

function createProtection(
  state: ProtectState,
  rootKey: Buffer = randomBytes(32),
): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => state.available,
    getSelectedStorageBackend: () => state.backend,
    encryptString: (plainText: string) => {
      if (!state.available) throw new Error('encryption unavailable')
      if (state.failEncrypt === 'denied') throw new Error('user denied keychain access')
      if (state.failEncrypt === 'error') throw new Error('keychain locked')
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

describe('SafeStorageSystemKeyring 与业务数据密钥提供器', () => {
  it('通过模拟 safeStorage 创建/读取/轮换业务数据密钥，且与凭据文件完全隔离', () => {
    const dir = tempDir()
    // 预置生产凭据/索引文件，确认不被读取或改写。
    const secretKeys = '{"version":1,"keys":{"credentials":{"purpose":"credentials"},"index":{"purpose":"index"}}}\n'
    const secretsV2 = '{"envelope":"CREDENTIAL-CIPHERTEXT-SENTINEL"}\n'
    writeFileSync(join(dir, 'secret-keys.json'), secretKeys)
    writeFileSync(join(dir, 'secrets.v2.json'), secretsV2)

    const state: ProtectState = { available: true, backend: 'keychain' }
    const rootKey = randomBytes(32)
    const fixedKey = Buffer.alloc(32, 7)
    let idCounter = 0
    const provider = createBusinessStorageKeyProvider({
      dataDir: dir,
      protection: createProtection(state, rootKey),
      platform: 'darwin',
      randomKey: () => fixedKey,
      randomId: () => `deterministic-kid-${++idCounter}`,
    })

    const key = provider.getOrCreateKey(BUSINESS_STORAGE_KEY_PURPOSE, { create: true })
    expect(key.purpose).toBe('storage')
    expect(key.key.equals(fixedKey)).toBe(true)
    expect(key.keyVersion).toBe(1)

    // 只创建业务命名空间文件；凭据文件内容逐字节不变。
    expect(readFileSync(join(dir, 'secret-keys.json'), 'utf8')).toBe(secretKeys)
    expect(readFileSync(join(dir, 'secrets.v2.json'), 'utf8')).toBe(secretsV2)
    expect(readFileSync(join(dir, `${BUSINESS_STORAGE_KEY_NAMESPACE}-instance.json`), 'utf8')).toContain(
      'instanceId',
    )
    const registryRaw = readFileSync(
      join(dir, `${BUSINESS_STORAGE_KEY_NAMESPACE}-keys.json`),
      'utf8',
    )
    const registry = JSON.parse(registryRaw) as {
      instanceId: string
      keys: Record<string, { purpose: string; protection: string; wrappedKey: string; kid: string }>
    }
    expect(registry.instanceId).toBe(provider.instanceId)
    expect(Object.keys(registry.keys)).toEqual([key.kid])
    const entry = registry.keys[key.kid]!
    expect(entry.purpose).toBe('storage')
    expect(entry.protection).toBe('system-keyring')
    // 注册表不含明文密钥（固定密钥的 hex/base64/原始字节都不应出现）。
    expect(registryRaw).not.toContain(fixedKey.toString('hex'))
    expect(registryRaw).not.toContain(fixedKey.toString('base64'))
    expect(registryRaw).not.toContain('\x07\x07')
    // 仅存包装后的密钥，解包依赖系统保护。
    expect(Buffer.from(entry.wrappedKey, 'base64').length).toBeGreaterThan(32)

    // 重新打开（新 provider/新 keyring 同一系统保护）可读取同一密钥。
    const reopened = createBusinessStorageKeyProvider({
      dataDir: dir,
      protection: createProtection(state, rootKey),
      platform: 'darwin',
    })
    expect(reopened.instanceId).toBe(provider.instanceId)
    expect((reopened.getOrCreateKey('storage', { create: false }) as DataKey).key.equals(fixedKey)).toBe(
      true,
    )

    // 轮换：新 kid/keyVersion=2，旧密钥仍可用于解密历史密文。
    const rotated = provider.rotateExistingKey('storage')
    expect(rotated.keyVersion).toBe(2)
    expect(rotated.kid).not.toBe(key.kid)
    expect(provider.getKeyById(key.kid).key.equals(fixedKey)).toBe(true)
    expect(provider.getOrCreateKey('storage', { create: false }).kid).toBe(rotated.kid)
    provider.retireKey(key.kid)
    expect(() => provider.getKeyById(key.kid)).toThrowError(KeyError)
  })

  it('系统安全存储不可用/锁定/用户拒绝：明确错误，不生成新密钥覆盖旧记录', () => {
    const dir = tempDir()
    const state: ProtectState = { available: true, backend: 'keychain' }
    const rootKey = randomBytes(32)
    const provider = createBusinessStorageKeyProvider({
      dataDir: dir,
      protection: createProtection(state, rootKey),
      platform: 'darwin',
      randomKey: () => Buffer.alloc(32, 9),
    })
    provider.getOrCreateKey('storage', { create: true })
    const registryPath = join(dir, `${BUSINESS_STORAGE_KEY_NAMESPACE}-keys.json`)
    const registryBefore = readFileSync(registryPath, 'utf8')

    // 不可用：不能创建/读取，且不写注册表。
    state.available = false
    const unavailable = createBusinessStorageKeyProvider({
      dataDir: dir,
      protection: createProtection(state, rootKey),
      platform: 'darwin',
    })
    expect(() => unavailable.getOrCreateKey('storage', { create: true })).toThrowError(
      expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
    )
    expect(() => unavailable.getOrCreateKey('storage', { create: false })).toThrowError(
      expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
    )
    expect(readFileSync(registryPath, 'utf8')).toBe(registryBefore)

    // 授权拒绝 -> KEY_DENIED
    state.available = true
    state.backend = 'keychain'
    const deniedProtection = createProtection({ available: true, backend: 'keychain', failEncrypt: 'denied' }, rootKey)
    const deniedProvider = createBusinessStorageKeyProvider({
      dataDir: tempDir(),
      protection: deniedProtection,
      platform: 'darwin',
    })
    expect(() => deniedProvider.getOrCreateKey('storage', { create: true })).toThrowError(
      expect.objectContaining({ code: 'KEY_DENIED' }),
    )

    // 解开失败（系统账户/设备不匹配）：KEY_MISMATCH，不覆盖原注册表。
    const wrongRoot = createBusinessStorageKeyProvider({
      dataDir: dir,
      protection: createProtection({ available: true, backend: 'keychain' }, randomBytes(32)),
      platform: 'darwin',
    })
    expect(() => wrongRoot.getOrCreateKey('storage', { create: false })).toThrowError(
      expect.objectContaining({ code: 'KEY_MISMATCH' }),
    )
    expect(readFileSync(registryPath, 'utf8')).toBe(registryBefore)
  })

  it('Linux basic_text 后端视为不可用；后端状态可被明确探测', () => {
    const state: ProtectState = { available: true, backend: 'basic_text' }
    const keyring = new SafeStorageSystemKeyring({
      protection: createProtection(state),
      platform: 'linux',
    })
    expect(keyring.isAvailable()).toBe(false)
    expect(keyring.probe()).toEqual({ available: false, backend: 'basic_text' })
    expect(() => keyring.wrap(Buffer.alloc(32), 'ctx')).toThrowError(
      expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
    )
    state.backend = 'gnome_libsecret'
    expect(keyring.isAvailable()).toBe(true)
  })

  it('包装上下文绑定：密文换位或解错上下文时拒绝', () => {
    const state: ProtectState = { available: true, backend: 'keychain' }
    const keyring = new SafeStorageSystemKeyring({
      protection: createProtection(state),
      platform: 'darwin',
    })
    const plain = Buffer.alloc(32, 4)
    const wrapped = keyring.wrap(plain, 'inst|storage|v1|kid-a')
    expect(keyring.unwrap(wrapped, 'inst|storage|v1|kid-a').equals(plain)).toBe(true)
    expect(() => keyring.unwrap(wrapped, 'inst|storage|v1|kid-b')).toThrowError(
      expect.objectContaining({ code: 'KEY_MISMATCH' }),
    )
    wrapped[0] = 99
    expect(() => keyring.unwrap(wrapped, 'inst|storage|v1|kid-a')).toThrowError(
      expect.objectContaining({ code: 'KEY_CORRUPT' }),
    )
  })

  it('诊断信息与错误文案不包含密钥材料', () => {
    const dir = tempDir()
    const state: ProtectState = { available: true, backend: 'keychain' }
    const secretKey = Buffer.alloc(32, 0xab)
    const provider = createBusinessStorageKeyProvider({
      dataDir: dir,
      protection: createProtection(state),
      platform: 'darwin',
      randomKey: () => secretKey,
    })
    const key = provider.getOrCreateKey('storage', { create: true })
    const description = JSON.stringify(provider.describe())
    expect(description).not.toContain(secretKey.toString('hex'))
    expect(description).not.toContain(secretKey.toString('base64'))
    expect(description).not.toContain('key"')
    expect(Object.keys(provider.describe())).toEqual(['instanceId', 'keyringAvailable', 'keys'])

    state.available = false
    let message = ''
    let code = ''
    try {
      provider.getOrCreateKey('storage', { create: true })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
      code = error instanceof KeyError ? error.code : ''
    }
    expect(code).toBe('KEY_UNAVAILABLE')
    expect(message).not.toContain(secretKey.toString('hex'))
    expect(message).not.toContain(key.kid.length > 0 ? secretKey.toString('base64') : '')
    expect(readdirSync(dir).sort()).toEqual([
      `${BUSINESS_STORAGE_KEY_NAMESPACE}-instance.json`,
      `${BUSINESS_STORAGE_KEY_NAMESPACE}-keys.json`,
    ])
  })
})

describe('系统密钥能力探测与用途隔离（第十九轮）', () => {
  it('可用 / 不可用 / 拒绝分别给出明确能力与重试提示，不写入或生成密钥', async () => {
    const { probeSystemKeyringCapability, BUSINESS_KEY_PURPOSES } = await import('./electron-keyring')
    const state: ProtectState = { available: true, backend: 'keychain' }
    const protection = createProtection(state, randomBytes(32))
    const ok = probeSystemKeyringCapability({ protection, platform: 'darwin' })
    expect(ok.available).toBe(true)
    expect(ok.code).toBe('OK')
    state.available = false
    const unavailable = probeSystemKeyringCapability({ protection, platform: 'linux' })
    expect(unavailable.available).toBe(false)
    expect(unavailable.code).toBe('KEY_UNAVAILABLE')
    expect(unavailable.retryable).toBe(true)
    expect(unavailable.guidance).toContain('不会自动降级明文')
    expect(unavailable.guidance).toContain('不会重新生成密钥')
    // 用途分离且与搜索索引/凭据用途不重叠
    expect(new Set(Object.values(BUSINESS_KEY_PURPOSES)).size).toBe(4)
    expect(Object.values(BUSINESS_KEY_PURPOSES)).not.toContain('index')
    expect(Object.values(BUSINESS_KEY_PURPOSES)).not.toContain('credentials')
  })
})
