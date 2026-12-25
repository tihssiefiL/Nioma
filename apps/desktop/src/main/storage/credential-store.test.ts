import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CREDENTIALS_IPC, type CredentialProtectionStatus } from '@nioma/protocol'
import {
  CREDENTIAL_DATA_FILE,
  CREDENTIAL_KEY_REGISTRY_FILE,
  CREDENTIAL_POINTER_FILE,
  CredentialStore,
  LEGACY_MASTER_KEY_FILE,
  LEGACY_SECRETS_FILE,
  type SafeStorageAdapter,
} from './credential-store'

interface TestProtection {
  adapter: SafeStorageAdapter
  state: { available: boolean; locked: boolean; backend: string }
}

/**
 * 模拟 Electron safeStorage：用一把「系统密钥」包装/解开数据密钥，测试可切换
 * 可用性、锁定与 Linux 后端，也可以换一把系统密钥模拟换机器 / 换系统账户。
 */
function createProtection(
  options: { systemKey?: Buffer; available?: boolean; locked?: boolean; backend?: string } = {},
): TestProtection {
  const systemKey = options.systemKey ?? randomBytes(32)
  const state = {
    available: options.available ?? true,
    locked: options.locked ?? false,
    backend: options.backend ?? 'gnome_libsecret',
  }

  const wrap = (plain: string): Buffer => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', systemKey, iv)
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  }
  const unwrap = (blob: Buffer): string => {
    if (blob.length < 28) throw new Error('invalid wrapped blob')
    const decipher = createDecipheriv('aes-256-gcm', systemKey, blob.subarray(0, 12))
    decipher.setAuthTag(blob.subarray(12, 28))
    return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8')
  }

  const adapter: SafeStorageAdapter = {
    isEncryptionAvailable: () => state.available,
    encryptString: (plain) => {
      if (!state.available || state.locked) throw new Error('system protection unavailable')
      return wrap(plain)
    },
    decryptString: (blob) => {
      if (!state.available || state.locked) throw new Error('system protection unavailable')
      return unwrap(blob)
    },
    getSelectedStorageBackend: () => state.backend,
  }
  return { adapter, state }
}

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-credential-store-'))
  tempDirs.push(dir)
  return dir
}

function storeAt(dir: string, protection: TestProtection, platform: NodeJS.Platform = 'darwin'): CredentialStore {
  return new CredentialStore({ dir, protection: protection.adapter, platform })
}

function legacyEncrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.')
}

function v2Encrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v2', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.')
}

function writeLegacy(
  dir: string,
  values: Record<string, string>,
  options: { key?: Buffer | null; rawSecrets?: string } = {},
): Buffer | null {
  const key = options.key === undefined ? randomBytes(32) : options.key
  if (key) writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), key)
  if (options.rawSecrets !== undefined) {
    writeFileSync(join(dir, LEGACY_SECRETS_FILE), options.rawSecrets)
  } else {
    const payloads: Record<string, string> = {}
    for (const [id, value] of Object.entries(values)) {
      if (!key) throw new Error('legacy key is required for encrypted entries')
      payloads[id] = legacyEncrypt(key, value)
    }
    writeFileSync(join(dir, LEGACY_SECRETS_FILE), JSON.stringify(payloads, null, 2))
  }
  return key
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function expectState(status: CredentialProtectionStatus, state: CredentialProtectionStatus['state']): void {
  expect(status.state).toBe(state)
}

function snapshotFiles(dir: string, files: string[]): Record<string, string | null> {
  return Object.fromEntries(
    files.map((file) => [file, existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : null]),
  )
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('CredentialStore', () => {
  it('全新安装：尚未保存前不落盘；首次保存生成受保护的数据密钥，不再出现明文 master.key', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = storeAt(dir, protection)

    const fresh = store.getStatus()
    expectState(fresh, 'fresh')
    expect(fresh.available).toBe(true)
    expect(fresh.memoryOnly).toBe(false)
    expect(fresh.persistedReadable).toBe(true)
    expect(fresh.activeVersion).toBe('none')
    expect(fresh.legacyBackup).toBe(false)
    expect(readdirSync(dir)).toEqual([])

    store.set('ch-1', 'sk-test-123')
    expect(store.get('ch-1')).toBe('sk-test-123')
    const ready = store.getStatus()
    expectState(ready, 'ready')
    expect(ready.activeVersion).toBe('v2')
    expect(ready.available).toBe(true)
    expect(ready.memoryOnly).toBe(false)
    expect(ready.persistedReadable).toBe(true)
    expect(ready.legacyBackup).toBe(false)
    expect(ready.unreadableEntries).toBe(0)
    expect(ready.backend).toBe('keychain')

    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    expect(readdirSync(dir).sort()).toEqual([
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    const dataRaw = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
    expect(dataRaw).not.toContain('sk-test-123')
    const data = readJson(join(dir, CREDENTIAL_DATA_FILE))
    expect(data.version).toBe(2)
    expect(data.purpose).toBe('credentials')
    expect(data.cipher).toBe('aes-256-gcm')
    const entries = data.entries as Record<string, string>
    expect(Object.values(entries)[0]?.startsWith('v2.')).toBe(true)

    const registryRaw = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')
    const registry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
    const keyEntry = (registry.keys as Record<string, Record<string, unknown>>).credentials!
    expect(keyEntry.purpose).toBe('credentials')
    expect(keyEntry.keyVersion).toBe(1)
    expect(keyEntry.protection).toBe('safeStorage')
    expect(keyEntry.algorithm).toBe('aes-256-gcm')
    expect(typeof keyEntry.keyId).toBe('string')
    expect(typeof keyEntry.createdAt).toBe('number')

    // 只持久化系统保护后的密钥；原始 32 字节密钥不落盘。
    const rawDataKeyBase64 = protection.adapter.decryptString(
      Buffer.from(keyEntry.wrappedKey as string, 'base64'),
    )
    expect(rawDataKeyBase64).not.toBe(keyEntry.wrappedKey)
    expect(Buffer.from(rawDataKeyBase64, 'base64').length).toBe(32)
    expect(registryRaw).not.toContain(rawDataKeyBase64)
    expect(dataRaw).not.toContain(rawDataKeyBase64)

    const pointer = readJson(join(dir, CREDENTIAL_POINTER_FILE))
    expect(pointer).toMatchObject({
      version: 1,
      purpose: 'credentials',
      active: 'v2',
      file: CREDENTIAL_DATA_FILE,
      keyId: keyEntry.keyId,
      keyVersion: 1,
    })

    // 同一 OS 用户 / 同一系统保护身份重开可读。
    const reopened = storeAt(dir, protection)
    expectState(reopened.getStatus(), 'ready')
    expect(reopened.get('ch-1')).toBe('sk-test-123')
  })

  it('删除条目与前缀删除后重新打开仍生效', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = storeAt(dir, protection)
    store.set('plugin.com.acme.demo.token', 'a')
    store.set('plugin.com.acme.demo.other', 'b')
    store.set('plugin.com.acme.other.token', 'c')
    store.set('ch-1', 'd')

    store.delete('plugin.com.acme.demo.other')
    store.deleteByPrefix('plugin.com.acme.demo.')

    expect(store.get('plugin.com.acme.demo.token')).toBeNull()
    expect(store.get('plugin.com.acme.demo.other')).toBeNull()
    expect(store.get('plugin.com.acme.other.token')).toBe('c')
    expect(store.get('ch-1')).toBe('d')

    const reopened = storeAt(dir, protection)
    expect(reopened.get('plugin.com.acme.demo.token')).toBeNull()
    expect(reopened.get('plugin.com.acme.other.token')).toBe('c')
    expect(reopened.get('ch-1')).toBe('d')
  })

  it('空字符串凭据也能保存并读回', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = storeAt(dir, protection)
    store.set('ch-empty', '')
    expect(store.get('ch-empty')).toBe('')
    expect(storeAt(dir, protection).get('ch-empty')).toBe('')
  })

  it('旧版升级：严格校验并逐条解密，写入独立新版本并核对，再切换指针与清理旧文件', () => {
    const dir = tempDir()
    const protection = createProtection()
    writeLegacy(dir, { 'ch-1': 'sk-legacy-1', 'plugin.demo.token': 'tok-legacy-2' })

    const store = storeAt(dir, protection)
    const status = store.getStatus()
    expectState(status, 'ready')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(false)
    expect(status.unreadableEntries).toBe(0)
    expect(store.get('ch-1')).toBe('sk-legacy-1')
    expect(store.get('plugin.demo.token')).toBe('tok-legacy-2')

    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    expect(readdirSync(dir).sort()).toEqual([
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    // 重启后仍能读取，值一致。
    const reopened = storeAt(dir, protection)
    expectState(reopened.getStatus(), 'ready')
    expect(reopened.get('ch-1')).toBe('sk-legacy-1')
    expect(reopened.get('plugin.demo.token')).toBe('tok-legacy-2')
  })

  it('旧版空 secrets.json 也完成迁移并清理旧密钥', () => {
    const dir = tempDir()
    const protection = createProtection()
    writeLegacy(dir, {}, { key: randomBytes(32), rawSecrets: '{}' })

    const store = storeAt(dir, protection)
    expectState(store.getStatus(), 'ready')
    expect(store.getStatus().activeVersion).toBe('v2')
    expect(store.get('ch-1')).toBeNull()
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
  })

  it('旧版文件损坏（无效 JSON / 非法条目 / 无法解密）保留原文件且不生成新密钥', () => {
    const cases: Array<{ name: string; write: (dir: string) => void }> = [
      {
        name: '无效 JSON',
        write: (dir) => {
          writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), randomBytes(32))
          writeFileSync(join(dir, LEGACY_SECRETS_FILE), '{not-json')
        },
      },
      {
        name: '非字符串条目',
        write: (dir) => {
          writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), randomBytes(32))
          writeFileSync(join(dir, LEGACY_SECRETS_FILE), JSON.stringify({ 'ch-1': 42 }))
        },
      },
      {
        name: '密文被篡改',
        write: (dir) => {
          const key = randomBytes(32)
          const payload = legacyEncrypt(key, 'sk-legacy')
          const parts = payload.split('.')
          const tag = parts[2]!
          parts[2] = `${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`
          writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), key)
          writeFileSync(join(dir, LEGACY_SECRETS_FILE), JSON.stringify({ 'ch-1': parts.join('.') }))
        },
      },
    ]

    for (const testCase of cases) {
      const dir = tempDir()
      testCase.write(dir)
      const before = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      const protection = createProtection()
      const store = storeAt(dir, protection)

      const status = store.getStatus()
      expectState(status, 'corrupt')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(status.persistedReadable).toBe(false)
      expect(status.message).toContain('CREDENTIAL_DATA_CORRUPT')
      expect(store.get('ch-1')).toBeNull()
      expect(readdirSync(dir).sort()).toEqual([LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE].sort())
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(before)

      // 损坏期间的新凭据仅会话内有效，不写入损坏目录。
      store.set('ch-session', 'sk-session')
      expect(store.get('ch-session')).toBe('sk-session')
      expect(readdirSync(dir).sort()).toEqual([LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE].sort())
    }
  })

  it('旧版缺 master.key 或长度错误：state key-missing，绝不自动生成替代密钥；恢复后重试可迁移并落盘会话值', () => {
    for (const mode of ['missing', 'bad-length'] as const) {
      const dir = tempDir()
      const protection = createProtection()
      const originalKey = randomBytes(32)
      writeLegacy(dir, { 'ch-1': 'sk-legacy' }, { key: originalKey })
      if (mode === 'missing') unlinkSync(join(dir, LEGACY_MASTER_KEY_FILE))
      else writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), randomBytes(16))
      const before = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])

      const store = storeAt(dir, protection)
      const status = store.getStatus()
      expectState(status, 'key-missing')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(status.persistedReadable).toBe(false)
      expect(status.message).toContain('CREDENTIAL_KEY_MISSING')
      expect(store.get('ch-1')).toBeNull()
      expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(before)

      store.set('ch-session', 'sk-session')
      store.retry()
      expectState(store.getStatus(), 'key-missing')

      // 恢复原密钥后重试：完成迁移，并在验证后落盘损坏期间保存的会话值。
      writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), originalKey)
      const retried = store.retry()
      expectState(retried, 'ready')
      expect(retried.activeVersion).toBe('v2')
      expect(retried.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(store.get('ch-session')).toBe('sk-session')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      const reopened = storeAt(dir, protection)
      expect(reopened.get('ch-1')).toBe('sk-legacy')
      expect(reopened.get('ch-session')).toBe('sk-session')
    }
  })

  it('系统保护不可用（Linux basic_text）：不写盘、仅会话内存；切换为真实密钥环后重试落盘', () => {
    const dir = tempDir()
    const protection = createProtection({ available: true, backend: 'basic_text' })
    const store = storeAt(dir, protection, 'linux')

    const initial = store.getStatus()
    expectState(initial, 'unavailable')
    expect(initial.available).toBe(false)
    expect(initial.backend).toBe('basic_text')
    expect(initial.memoryOnly).toBe(true)
    expect(initial.persistedReadable).toBe(false)
    expect(initial.activeVersion).toBe('none')
    expect(initial.message).toContain('CREDENTIAL_STORE_UNAVAILABLE')
    expect(initial.hint).toContain('重试解锁')
    expect(readdirSync(dir)).toEqual([])

    store.set('ch-1', 'sk-session')
    expect(store.get('ch-1')).toBe('sk-session')
    expect(readdirSync(dir)).toEqual([])
    store.retry()
    expectState(store.getStatus(), 'unavailable')
    expect(store.get('ch-1')).toBe('sk-session')

    protection.state.backend = 'gnome_libsecret'
    const ready = store.retry()
    expectState(ready, 'ready')
    expect(ready.available).toBe(true)
    expect(ready.backend).toBe('gnome_libsecret')
    expect(ready.activeVersion).toBe('v2')
    expect(ready.memoryOnly).toBe(false)
    expect(store.get('ch-1')).toBe('sk-session')
    expect(readdirSync(dir).sort()).toEqual([
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    const reopened = storeAt(dir, protection, 'linux')
    expectState(reopened.getStatus(), 'ready')
    expect(reopened.get('ch-1')).toBe('sk-session')
  })

  it('已有 v2 数据时系统保护不可用：读取失败但保留原文件，会话内改动在解锁后按顺序落盘', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('ch-1', 'sk-1')
    first.set('ch-keep', 'sk-keep')
    const before = snapshotFiles(dir, [
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    protection.state.available = false
    const locked = storeAt(dir, protection)
    const status = locked.getStatus()
    expectState(status, 'unavailable')
    expect(status.activeVersion).toBe('v2')
    expect(status.memoryOnly).toBe(true)
    expect(status.persistedReadable).toBe(false)
    expect(status.message).toContain('CREDENTIAL_STORE_UNAVAILABLE')
    expect(locked.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    locked.set('ch-2', 'sk-2')
    locked.delete('ch-1')
    expect(locked.get('ch-2')).toBe('sk-2')
    expect(locked.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    protection.state.available = true
    const ready = locked.retry()
    expectState(ready, 'ready')
    expect(locked.get('ch-1')).toBeNull()
    expect(locked.get('ch-2')).toBe('sk-2')
    expect(locked.get('ch-keep')).toBe('sk-keep')

    const reopened = storeAt(dir, protection)
    expect(reopened.get('ch-1')).toBeNull()
    expect(reopened.get('ch-2')).toBe('sk-2')
    expect(reopened.get('ch-keep')).toBe('sk-keep')
  })

  it('系统钥匙串锁定（可用性仍为 true 但无法解包）：保留数据，解锁后重试恢复', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('ch-1', 'sk-1')
    const before = snapshotFiles(dir, [
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    protection.state.locked = true
    const locked = storeAt(dir, protection)
    const status = locked.getStatus()
    expectState(status, 'unavailable')
    expect(status.available).toBe(true)
    expect(status.memoryOnly).toBe(true)
    expect(status.persistedReadable).toBe(false)
    expect(status.message).toContain('CREDENTIAL_STORE_UNAVAILABLE')
    expect(locked.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    locked.set('ch-2', 'sk-2')
    expect(locked.get('ch-2')).toBe('sk-2')

    protection.state.locked = false
    const ready = locked.retry()
    expectState(ready, 'ready')
    expect(locked.get('ch-1')).toBe('sk-1')
    expect(locked.get('ch-2')).toBe('sk-2')
    expect(storeAt(dir, protection).get('ch-2')).toBe('sk-2')
  })

  it('复制目录到另一把系统密钥（另一 OS 用户 / 机器）无法解包，不改写原数据', () => {
    const dir = tempDir()
    const owner = createProtection({ systemKey: randomBytes(32) })
    const first = storeAt(dir, owner)
    first.set('ch-1', 'sk-1')
    const before = snapshotFiles(dir, [
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    const otherUser = createProtection({ systemKey: randomBytes(32) })
    const stranger = storeAt(dir, otherUser)
    const status = stranger.getStatus()
    expectState(status, 'unavailable')
    expect(stranger.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    // 原主人仍可读取，说明陌生用户没有覆盖状态。
    expect(storeAt(dir, owner).get('ch-1')).toBe('sk-1')
  })

  it('包装密钥缺失或损坏：key-missing，不自动生成新密钥；恢复原文件后重试成功', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('ch-1', 'sk-1')
    const registryRaw = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')
    const before = snapshotFiles(dir, [
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    unlinkSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
    const missing = storeAt(dir, protection)
    const status = missing.getStatus()
    expectState(status, 'key-missing')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(false)
    expect(status.memoryOnly).toBe(true)
    expect(status.persistedReadable).toBe(false)
    expect(status.message).toContain('CREDENTIAL_KEY_MISSING')
    expect(missing.get('ch-1')).toBeNull()
    expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)
    expect(snapshotFiles(dir, [CREDENTIAL_POINTER_FILE, CREDENTIAL_DATA_FILE])).toEqual({
      [CREDENTIAL_POINTER_FILE]: before[CREDENTIAL_POINTER_FILE],
      [CREDENTIAL_DATA_FILE]: before[CREDENTIAL_DATA_FILE],
    })

    missing.set('ch-2', 'sk-session')
    expect(missing.get('ch-2')).toBe('sk-session')
    missing.retry()
    expectState(missing.getStatus(), 'key-missing')

    // 恢复原包装密钥后重试：可读回原值，损坏期间会话值落盘。
    writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), registryRaw)
    const ready = missing.retry()
    expectState(ready, 'ready')
    expect(missing.get('ch-1')).toBe('sk-1')
    expect(missing.get('ch-2')).toBe('sk-session')
    const reopened = storeAt(dir, protection)
    expect(reopened.get('ch-1')).toBe('sk-1')
    expect(reopened.get('ch-2')).toBe('sk-session')
  })

  it('包装密钥文件损坏（无效 JSON / 无效 wrappedKey / 与版本指针不匹配）均不覆盖，报 key-missing', () => {
    const cases: Array<{ name: string; corrupt: (dir: string) => void }> = [
      {
        name: '无效 JSON',
        corrupt: (dir) => writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), '{bad'),
      },
      {
        name: '无效 wrappedKey',
        corrupt: (dir) => {
          const registry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
          const keys = registry.keys as Record<string, Record<string, unknown>>
          keys.credentials!.wrappedKey = '!!!not-base64!!!'
          writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), JSON.stringify(registry))
        },
      },
      {
        name: '与指针不匹配',
        corrupt: (dir) => {
          const pointer = readJson(join(dir, CREDENTIAL_POINTER_FILE))
          pointer.keyId = 'some-other-key-id'
          writeFileSync(join(dir, CREDENTIAL_POINTER_FILE), JSON.stringify(pointer))
        },
      },
    ]

    for (const testCase of cases) {
      const dir = tempDir()
      const protection = createProtection()
      const first = storeAt(dir, protection)
      first.set('ch-1', 'sk-1')
      testCase.corrupt(dir)
      const before = snapshotFiles(dir, [
        CREDENTIAL_KEY_REGISTRY_FILE,
        CREDENTIAL_POINTER_FILE,
        CREDENTIAL_DATA_FILE,
      ])

      const store = storeAt(dir, protection)
      const status = store.getStatus()
      expectState(status, 'key-missing')
      expect(status.message).toContain('CREDENTIAL_KEY_MISSING')
      expect(store.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)
    }
  })

  it('数据文件损坏：state corrupt 保留文件；修复后重试并落盘会话改动', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('ch-1', 'sk-1')
    const dataRaw = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
    writeFileSync(join(dir, CREDENTIAL_DATA_FILE), '{broken')
    const corrupted = snapshotFiles(dir, [
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    const store = storeAt(dir, protection)
    const status = store.getStatus()
    expectState(status, 'corrupt')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(false)
    expect(status.memoryOnly).toBe(true)
    expect(status.persistedReadable).toBe(false)
    expect(status.message).toContain('CREDENTIAL_DATA_CORRUPT')
    expect(store.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(corrupted))).toEqual(corrupted)

    store.set('ch-2', 'sk-session')
    expect(store.get('ch-2')).toBe('sk-session')
    expect(snapshotFiles(dir, Object.keys(corrupted))).toEqual(corrupted)

    writeFileSync(join(dir, CREDENTIAL_DATA_FILE), dataRaw)
    const ready = store.retry()
    expectState(ready, 'ready')
    expect(store.get('ch-1')).toBe('sk-1')
    expect(store.get('ch-2')).toBe('sk-session')
    const reopened = storeAt(dir, protection)
    expect(reopened.get('ch-1')).toBe('sk-1')
    expect(reopened.get('ch-2')).toBe('sk-session')
  })

  it('损坏条目：其余条目可读，unreadableEntries 与提示可见，新写入不丢失坏条目原密文', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('good-1', 'sk-good-1')
    first.set('bad-1', 'sk-bad')
    first.set('good-2', 'sk-good-2')

    const data = readJson(join(dir, CREDENTIAL_DATA_FILE))
    const entries = data.entries as Record<string, string>
    const parts = entries['bad-1']!.split('.')
    const tag = parts[2]!
    parts[2] = `${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`
    entries['bad-1'] = parts.join('.')
    writeFileSync(join(dir, CREDENTIAL_DATA_FILE), JSON.stringify(data))

    const store = storeAt(dir, protection)
    const status = store.getStatus()
    expectState(status, 'ready')
    expect(status.unreadableEntries).toBe(1)
    expect(status.hint).toContain('1 条')
    expect(store.get('bad-1')).toBeNull()
    expect(store.get('good-1')).toBe('sk-good-1')
    expect(store.get('good-2')).toBe('sk-good-2')

    store.set('good-3', 'sk-good-3')
    const reopened = storeAt(dir, protection)
    expect(reopened.getStatus().unreadableEntries).toBe(1)
    expect(reopened.get('good-3')).toBe('sk-good-3')
    expect(reopened.get('bad-1')).toBeNull()
  })

  it('迁移中断（已写新密钥与暂存密文、指针未切换）：按旧版重新迁移并补写指针', () => {
    const dir = tempDir()
    const protection = createProtection()
    writeLegacy(dir, { 'ch-1': 'sk-legacy-1', 'ch-2': 'sk-legacy-2' })

    const stagedKey = randomBytes(32)
    const stagedKeyId = 'staged-key-id'
    const wrapped = protection.adapter.encryptString(stagedKey.toString('base64')).toString('base64')
    writeFileSync(
      join(dir, CREDENTIAL_KEY_REGISTRY_FILE),
      JSON.stringify({
        version: 1,
        keys: {
          credentials: {
            purpose: 'credentials',
            keyId: stagedKeyId,
            keyVersion: 1,
            algorithm: 'aes-256-gcm',
            protection: 'safeStorage',
            wrappedKey: wrapped,
            createdAt: 1,
          },
        },
      }),
    )
    writeFileSync(
      join(dir, CREDENTIAL_DATA_FILE),
      JSON.stringify({
        version: 2,
        purpose: 'credentials',
        keyId: stagedKeyId,
        keyVersion: 1,
        cipher: 'aes-256-gcm',
        entries: { stale: v2Encrypt(stagedKey, 'stale-value') },
      }),
    )
    const before = snapshotFiles(dir, [
      LEGACY_MASTER_KEY_FILE,
      LEGACY_SECRETS_FILE,
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    const store = storeAt(dir, protection)
    const status = store.getStatus()
    expectState(status, 'ready')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(false)
    expect(store.get('ch-1')).toBe('sk-legacy-1')
    expect(store.get('ch-2')).toBe('sk-legacy-2')
    expect(store.get('stale')).toBeNull()
    expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
    expect(readJson(join(dir, CREDENTIAL_POINTER_FILE))).toMatchObject({
      keyId: stagedKeyId,
      migratedFrom: 'legacy',
    })
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    // 复用了中断前已写入的合法密钥，没有另生成一把替代密钥。
    const beforeWrapper = (
      JSON.parse(before[CREDENTIAL_KEY_REGISTRY_FILE]!) as {
        keys: { credentials: { wrappedKey: string } }
      }
    ).keys.credentials.wrappedKey
    const afterRegistry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
    expect((afterRegistry.keys as Record<string, Record<string, unknown>>).credentials!.wrappedKey).toBe(
      beforeWrapper,
    )
    expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy-1')
  })

  it('迁移中断（指针已切换、旧文件未清理）：以新版为准并完成旧文件清理', () => {
    const dir = tempDir()
    const protection = createProtection()
    writeLegacy(dir, { 'ch-original': 'sk-v2' })
    const migrated = storeAt(dir, protection)
    expectState(migrated.getStatus(), 'ready')

    // 模拟清理前崩溃：旧版文件仍在（内容与新版不同），指针已指向 v2。
    writeLegacy(dir, { 'ch-legacy-different': 'sk-old' })
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)

    const reopened = storeAt(dir, protection)
    const status = reopened.getStatus()
    expectState(status, 'ready')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(false)
    expect(reopened.get('ch-original')).toBe('sk-v2')
    expect(reopened.get('ch-legacy-different')).toBeNull()
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
  })

  it('旧文件清理失败：保留旧副本并在状态与提示中显示风险', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = storeAt(dir, protection)
    store.set('ch-1', 'sk-1')

    // 让 master.key 变成无法 unlink 的目录，模拟旧副本清理失败。
    mkdirSync(join(dir, LEGACY_MASTER_KEY_FILE))
    const reopened = storeAt(dir, protection)
    const status = reopened.getStatus()
    expectState(status, 'ready')
    expect(status.legacyBackup).toBe(true)
    expect(status.hint).toContain('CREDENTIAL_LEGACY_BACKUP')
    expect(reopened.get('ch-1')).toBe('sk-1')
  })

  it('指针已切换但新数据损坏时保留旧副本，不自动降级回旧版', () => {
    const dir = tempDir()
    const protection = createProtection()
    writeLegacy(dir, { 'ch-new': 'sk-new' })
    storeAt(dir, protection)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)

    // 旧备份文件重新出现（例如用户从备份恢复），同时新版数据被损坏。
    writeLegacy(dir, { 'ch-old': 'sk-old' })
    writeFileSync(join(dir, CREDENTIAL_DATA_FILE), '{broken')

    const store = storeAt(dir, protection)
    const status = store.getStatus()
    expectState(status, 'corrupt')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(true)
    expect(status.memoryOnly).toBe(true)
    expect(store.get('ch-new')).toBeNull()
    expect(store.get('ch-old')).toBeNull()
    // 旧密钥与旧密文仍在磁盘等待人工处理，没有自动切换回去。
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
    expect(readJson(join(dir, CREDENTIAL_POINTER_FILE))).toMatchObject({ active: 'v2' })
    expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(true)
  })

  it('首次初始化中断（已写密钥与密文但无指针）：采纳暂存并为数据补写版本指针', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('ch-1', 'sk-1')
    unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))

    const adopted = storeAt(dir, protection)
    const status = adopted.getStatus()
    expectState(status, 'ready')
    expect(status.activeVersion).toBe('v2')
    expect(status.legacyBackup).toBe(false)
    expect(adopted.get('ch-1')).toBe('sk-1')
    expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
    expect(storeAt(dir, protection).get('ch-1')).toBe('sk-1')
  })

  it('状态变化通过订阅通知，且状态对象不含密钥或密文', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = storeAt(dir, protection)
    const seen: CredentialProtectionStatus[] = []
    const unsubscribe = store.subscribe((status) => seen.push(status))

    store.set('ch-1', 'sk-1')

    expect(seen.length).toBeGreaterThan(0)
    expect(seen.at(-1)?.state).toBe('ready')
    const serialized = JSON.stringify(seen)
    expect(serialized).not.toContain('sk-1')
    expect(serialized).not.toContain(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8'))
    unsubscribe()
    expect(CREDENTIALS_IPC.STATUS).toBe('credentials:status')
  })
})
