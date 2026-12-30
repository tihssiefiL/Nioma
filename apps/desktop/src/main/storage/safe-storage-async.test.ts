import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CREDENTIAL_KEY_REGISTRY_FILE, CredentialStore, LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE } from './credential-store'
import {
  electronSafeStorage,
  initializeElectronSafeStorage,
  resetElectronSafeStorageStateForTests,
} from './electron-safe-storage'
import { INDEX_KEY_ENTRY, SearchIndexKeyStore } from './search-index-key'
import { ExecutionRecordCrypto, ProtectionUnavailableError } from '../services/execution-record-crypto'
import { SafeStorageSystemKeyring } from './prototype/electron-keyring'

const mockSafe = vi.hoisted(() => {
  const state = {
    available: true,
    backend: 'gnome_libsecret',
    version: 1,
    rotateV1: false,
    failDecrypt: false,
    probeCalls: 0,
    encryptCalls: 0,
    decryptCalls: 0,
    syncCalls: 0,
  }
  const encode = (version: number, plain: string): Buffer =>
    Buffer.from(`v${version}:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8')
  const decode = (buffer: Buffer): { version: number; plain: string } => {
    const text = buffer.toString('utf8')
    const match = /^v(\d+):([A-Za-z0-9+/=]*)$/.exec(text)
    if (!match) throw new Error('bad wrapped blob')
    return {
      version: Number(match[1]),
      plain: Buffer.from(match[2]!, 'base64').toString('utf8'),
    }
  }
  const syncCall = (): never => {
    state.syncCalls += 1
    throw new Error('deprecated synchronous safeStorage API must not be called')
  }
  return {
    state,
    reset(): void {
      state.available = true
      state.backend = 'gnome_libsecret'
      state.version = 1
      state.rotateV1 = false
      state.failDecrypt = false
      state.probeCalls = 0
      state.encryptCalls = 0
      state.decryptCalls = 0
      state.syncCalls = 0
    },
    safeStorage: {
      async isAsyncEncryptionAvailable(): Promise<boolean> {
        state.probeCalls += 1
        return state.available
      },
      async encryptStringAsync(plain: string): Promise<Buffer> {
        state.encryptCalls += 1
        if (!state.available) throw new Error('unavailable')
        return encode(state.version, plain)
      },
      async decryptStringAsync(buffer: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
        state.decryptCalls += 1
        if (!state.available) throw new Error('temporarily unavailable')
        if (state.failDecrypt) throw new Error('keychain locked')
        const decoded = decode(buffer)
        return {
          result: decoded.plain,
          shouldReEncrypt: state.rotateV1 && decoded.version < 2,
        }
      },
      getSelectedStorageBackend(): string {
        return state.backend
      },
      isEncryptionAvailable(): boolean {
        return syncCall()
      },
      encryptString(): Buffer {
        return syncCall()
      },
      decryptString(): string {
        return syncCall()
      },
    },
  }
})

vi.mock('electron', () => ({ safeStorage: mockSafe.safeStorage }))

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-safe-storage-async-'))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  mockSafe.reset()
  resetElectronSafeStorageStateForTests()
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>
}

function legacyEncrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join('.')
}

describe('Electron 45 safeStorage 异步适配器', () => {
  it('并发初始化共享单次异步探测，只走异步接口且缓存解密结果', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => initializeElectronSafeStorage()))
    expect(results.every((item) => item.available)).toBe(true)
    expect(mockSafe.state.probeCalls).toBe(1)
    // 重复初始化幂等：直接复用已缓存的探测结果。
    await initializeElectronSafeStorage()
    expect(mockSafe.state.probeCalls).toBe(1)
    expect(mockSafe.state.syncCalls).toBe(0)

    const encrypted = await electronSafeStorage.encryptStringAsync!('hello-async')
    expect(mockSafe.state.encryptCalls).toBe(1)
    const decrypted = await electronSafeStorage.decryptStringAsync!(encrypted)
    expect(decrypted).toEqual({ result: 'hello-async', shouldReEncrypt: false })
    expect(mockSafe.state.syncCalls).toBe(0)

    // 同步兼容面只读取内存缓存，不会调用 Electron 同步接口。
    expect(electronSafeStorage.getCachedProbe!().available).toBe(true)
    expect(electronSafeStorage.decryptStringCached!(encrypted)).toBe('hello-async')
    expect(electronSafeStorage.getCachedProbe!().backend).toBe(
      process.platform === 'linux'
        ? 'gnome_libsecret'
        : process.platform === 'win32'
          ? 'dpapi'
          : 'keychain',
    )
    expect(mockSafe.state.syncCalls).toBe(0)
  })

  it('保留 Linux 弱加密后端安全检查，basic_text 视为不可用', async () => {
    const original = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      mockSafe.state.backend = 'basic_text'
      const probe = await initializeElectronSafeStorage()
      expect(probe.available).toBe(false)
      expect(probe.backend).toBe('basic_text')
      expect(electronSafeStorage.getCachedProbe!().available).toBe(false)
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true })
    }
  })
})

describe('CredentialStore 异步初始化与兼容性', () => {
  it('首次初始化异步生成唯一凭据密钥，加解密可用且重启后旧数据可读', async () => {
    const dir = tempDir()
    const store = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await Promise.all([store.initialize(), store.initialize(), store.initialize()])
    expect(mockSafe.state.encryptCalls).toBe(1)
    expect(mockSafe.state.syncCalls).toBe(0)

    store.set('ch-1', 'sk-1')
    expect(store.get('ch-1')).toBe('sk-1')
    const registry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
    const wrappedKey = registry.keys.credentials.wrappedKey as string
    expect(typeof wrappedKey).toBe('string')
    expect(registry.keys.credentials.protection).toBe('safeStorage')

    // 模拟应用重启：清空内存缓存，从磁盘重新异步解包。
    resetElectronSafeStorageStateForTests()
    const reopened = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await reopened.initialize()
    expect(reopened.getStatus().state).toBe('ready')
    expect(reopened.get('ch-1')).toBe('sk-1')
    expect(readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.wrappedKey).toBe(wrappedKey)
    expect(mockSafe.state.syncCalls).toBe(0)
  })

  it('旧版 master.key/secrets.json 通过异步初始化继续迁移，保留原有数据', async () => {
    const dir = tempDir()
    const legacyKey = randomBytes(32)
    writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), legacyKey)
    writeFileSync(
      join(dir, LEGACY_SECRETS_FILE),
      JSON.stringify({ 'ch-legacy': legacyEncrypt(legacyKey, 'sk-legacy') }),
    )
    const store = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await store.initialize()
    expect(store.getStatus().state).toBe('ready')
    expect(store.get('ch-legacy')).toBe('sk-legacy')
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    expect(mockSafe.state.syncCalls).toBe(0)
  })

  it('shouldReEncrypt=true 时回写新的包装密文且保留凭据密文与值', async () => {
    const dir = tempDir()
    const first = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await first.initialize()
    first.set('ch-1', 'sk-1')
    const oldWrapped = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.wrappedKey as string
    const oldData = readFileSync(join(dir, 'secrets.v2.json'), 'utf8')

    // 模拟系统钥匙串密钥轮换：旧密文标记 shouldReEncrypt，新加密使用 v2。
    mockSafe.state.version = 2
    mockSafe.state.rotateV1 = true
    resetElectronSafeStorageStateForTests()
    const rotated = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await rotated.initialize()
    expect(rotated.getStatus().state).toBe('ready')
    expect(rotated.get('ch-1')).toBe('sk-1')
    const newWrapped = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.wrappedKey as string
    expect(newWrapped).not.toBe(oldWrapped)
    expect(Buffer.from(newWrapped, 'base64').toString('utf8').startsWith('v2:')).toBe(true)
    // 仅安全存储包装层轮换，AES-256-GCM 数据文件与磁盘格式保持不变。
    expect(readFileSync(join(dir, 'secrets.v2.json'), 'utf8')).toBe(oldData)

    resetElectronSafeStorageStateForTests()
    const restarted = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await restarted.initialize()
    expect(restarted.get('ch-1')).toBe('sk-1')
    expect(readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.wrappedKey).toBe(newWrapped)
  })

  it('跨实例并发初始化串行化，只生成一把凭据密钥', async () => {
    const dir = tempDir()
    const a = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    const b = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await Promise.all([a.initialize(), b.initialize()])
    expect(mockSafe.state.encryptCalls).toBe(1)
    const keyId = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.keyId
    a.set('ch-1', 'sk-a')
    expect(a.get('ch-1')).toBe('sk-a')
    expect(readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.keyId).toBe(keyId)
  })

  it('系统凭据服务暂时不可用时保留原密文，恢复后 retryAsync 重新解开', async () => {
    const dir = tempDir()
    const first = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    await first.initialize()
    first.set('ch-1', 'sk-1')
    const filesBefore = {
      registry: readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8'),
      data: readFileSync(join(dir, 'secrets.v2.json'), 'utf8'),
      pointer: readFileSync(join(dir, 'secrets.state.json'), 'utf8'),
    }

    mockSafe.state.available = false
    resetElectronSafeStorageStateForTests()
    const unavailable = new CredentialStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    const status = await unavailable.initialize()
    expect(status.state).toBe('unavailable')
    expect(status.memoryOnly).toBe(true)
    unavailable.set('ch-1', 'sk-session-only')
    expect(unavailable.get('ch-1')).toBe('sk-session-only')
    expect(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')).toBe(filesBefore.registry)
    expect(readFileSync(join(dir, 'secrets.v2.json'), 'utf8')).toBe(filesBefore.data)
    expect(readFileSync(join(dir, 'secrets.state.json'), 'utf8')).toBe(filesBefore.pointer)

    mockSafe.state.available = true
    const ready = await unavailable.retryAsync()
    expect(ready.state).toBe('ready')
    expect(ready.available).toBe(true)
    expect(unavailable.get('ch-1')).toBe('sk-1')
    expect(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')).toBe(filesBefore.registry)
    expect(readFileSync(join(dir, 'secrets.v2.json'), 'utf8')).toBe(filesBefore.data)
    expect(mockSafe.state.syncCalls).toBe(0)
  })
})

describe('SearchIndexKeyStore 异步加载/轮换/重试', () => {
  it('异步创建、重启加载、shouldReEncrypt 回写并保留 credentials 条目', async () => {
    const dir = tempDir()
    const store = new SearchIndexKeyStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    const created = await store.createAsync()
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const wrappedV1 = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.index.wrappedKey as string

    // 先写入一个 credentials 条目，确认索引轮换/回写不会覆盖其他用途。
    writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), JSON.stringify({
      version: 1,
      keys: {
        credentials: { purpose: 'credentials', wrappedKey: 'keep-me' },
        [INDEX_KEY_ENTRY]: readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.index,
      },
    }))

    mockSafe.state.version = 2
    mockSafe.state.rotateV1 = true
    resetElectronSafeStorageStateForTests()
    const restarted = new SearchIndexKeyStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    const loaded = await restarted.loadAsync()
    expect(loaded.status).toBe('ok')
    if (loaded.status !== 'ok') return
    expect(loaded.key.equals(created.key)).toBe(true)
    expect(loaded.keyId).toBe(created.keyId)
    const registry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
    expect(registry.keys.credentials.wrappedKey).toBe('keep-me')
    expect(registry.keys.index.wrappedKey).not.toBe(wrappedV1)
    expect(Buffer.from(registry.keys.index.wrappedKey as string, 'base64').toString('utf8').startsWith('v2:')).toBe(true)

    // 重启后新密文再次加载仍得到相同密钥；临时解密失败保留原条目。
    resetElectronSafeStorageStateForTests()
    const restartedAgain = new SearchIndexKeyStore({ dir, protection: electronSafeStorage, platform: 'darwin' })
    const loadedAgain = await restartedAgain.loadAsync()
    expect(loadedAgain.status).toBe('ok')
    if (loadedAgain.status !== 'ok') return
    expect(loadedAgain.key.equals(created.key)).toBe(true)

    // 显式重建/轮换：生成新密钥且保留 credentials 条目，旧密钥被替换。
    const rotated = await restartedAgain.createAsync()
    expect(rotated.ok).toBe(true)
    if (!rotated.ok) return
    expect(rotated.key.equals(created.key)).toBe(false)
    expect(rotated.keyId).not.toBe(created.keyId)
    expect(readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys.credentials.wrappedKey).toBe('keep-me')
    const afterRotate = await restartedAgain.loadAsync()
    expect(afterRotate.status).toBe('ok')
    if (afterRotate.status !== 'ok') return
    expect(afterRotate.key.equals(rotated.key)).toBe(true)

    mockSafe.state.failDecrypt = true
    const beforeFail = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')
    const failed = await restartedAgain.loadAsync()
    expect(failed.status).toBe('unreadable')
    expect(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')).toBe(beforeFail)
    mockSafe.state.failDecrypt = false
    expect((await restartedAgain.loadAsync()).status).toBe('ok')
  })
})

describe('ExecutionRecordCrypto 异步密钥与旧数据兼容', () => {
  it('异步首次生成密钥、并发加密只生成一把密钥，重启后可解密且保留磁盘格式', async () => {
    const dir = tempDir()
    await initializeElectronSafeStorage()
    const encryptBefore = mockSafe.state.encryptCalls
    const crypto = new ExecutionRecordCrypto(dir, electronSafeStorage)
    const [blobA, blobB] = await Promise.all([
      crypto.encrypt(Buffer.from('record-a')),
      crypto.encrypt(Buffer.from('record-b')),
    ])
    expect(mockSafe.state.encryptCalls - encryptBefore).toBe(1)
    expect(blobA[0]).toBe(1)
    const keyFile = readJson(join(dir, 'key.json'))
    expect(keyFile).toMatchObject({ version: 1, algorithm: 'aes-256-gcm', protection: 'safeStorage' })
    expect(JSON.stringify(keyFile)).not.toContain('record-a')

    resetElectronSafeStorageStateForTests()
    mockSafe.state.version = 2
    mockSafe.state.rotateV1 = true
    const reopened = new ExecutionRecordCrypto(dir, electronSafeStorage)
    expect((await reopened.decrypt(blobA)).toString()).toBe('record-a')
    expect((await reopened.decrypt(blobB)).toString()).toBe('record-b')
    const rotatedKeyFile = readJson(join(dir, 'key.json'))
    expect(rotatedKeyFile.wrappedKey).not.toBe(keyFile.wrappedKey)
    expect(Buffer.from(rotatedKeyFile.wrappedKey, 'base64').toString('utf8').startsWith('v2:')).toBe(true)

    resetElectronSafeStorageStateForTests()
    const restarted = new ExecutionRecordCrypto(dir, electronSafeStorage)
    expect((await restarted.decrypt(blobA)).toString()).toBe('record-a')

    mockSafe.state.failDecrypt = true
    const failing = new ExecutionRecordCrypto(dir, electronSafeStorage)
    await expect(failing.decrypt(blobA)).rejects.toBeInstanceOf(ProtectionUnavailableError)
    mockSafe.state.failDecrypt = false
    expect((await failing.decrypt(blobA)).toString()).toBe('record-a')
    expect(mockSafe.state.syncCalls).toBe(0)
  })
})

describe('ExecutionRecordCrypto 跨实例并发', () => {
  it('两个实例同时加密只生成一把密钥，互相可解密', async () => {
    const dir = tempDir()
    await initializeElectronSafeStorage()
    const before = mockSafe.state.encryptCalls
    const a = new ExecutionRecordCrypto(dir, electronSafeStorage)
    const b = new ExecutionRecordCrypto(dir, electronSafeStorage)
    const [blobA, blobB] = await Promise.all([
      a.encrypt(Buffer.from('a')),
      b.encrypt(Buffer.from('b')),
    ])
    expect(mockSafe.state.encryptCalls - before).toBe(1)
    const reopened = new ExecutionRecordCrypto(dir, electronSafeStorage)
    expect((await reopened.decrypt(blobA)).toString()).toBe('a')
    expect((await reopened.decrypt(blobB)).toString()).toBe('b')
  })
})

describe('SafeStorageSystemKeyring 异步包装', () => {
  it('wrapAsync/unwrapAsync 保持原有包装格式并跨重启可解开', async () => {
    await initializeElectronSafeStorage()
    const keyring = new SafeStorageSystemKeyring({ protection: electronSafeStorage, platform: 'darwin' })
    const key = randomBytes(32)
    const wrapped = await keyring.wrapAsync(key, 'ctx-1')
    expect(wrapped[0]).toBe(1)
    expect((await keyring.unwrapAsync(wrapped, 'ctx-1')).equals(key)).toBe(true)
    await expect(keyring.unwrapAsync(wrapped, 'ctx-2')).rejects.toThrow()
    resetElectronSafeStorageStateForTests()
    const restarted = new SafeStorageSystemKeyring({ protection: electronSafeStorage, platform: 'darwin' })
    // 同步 unwrap 只读预热缓存，未预热时必须明确失败而不是调用同步 Electron API。
    expect(() => restarted.unwrap(wrapped, 'ctx-1')).toThrow()
    expect(mockSafe.state.syncCalls).toBe(0)
  })
})
