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
  type CredentialStoreHooks,
  type SafeStorageAdapter,
} from './credential-store'
import { INDEX_KEY_ENTRY, SearchIndexKeyStore } from './search-index-key'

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

function storeAt(
  dir: string,
  protection: TestProtection,
  platform: NodeJS.Platform = 'darwin',
  hooks?: CredentialStoreHooks,
): CredentialStore {
  return new CredentialStore({
    dir,
    protection: protection.adapter,
    platform,
    ...(hooks ? { hooks } : {}),
  })
}

/** 用可控的 encrypt/decrypt 包装层构造测试用 protection（不拦截其他调用）。 */
function protectionWithDecrypt(
  protection: TestProtection,
  decrypt: (blob: Buffer) => string,
): TestProtection {
  return {
    adapter: {
      isEncryptionAvailable: () => protection.adapter.isEncryptionAvailable!(),
      encryptString: (plain) => protection.adapter.encryptString!(plain),
      decryptString: (blob) => decrypt(blob),
      getSelectedStorageBackend: () => protection.adapter.getSelectedStorageBackend?.() ?? 'gnome_libsecret',
    },
    state: protection.state,
  }
}

function registryKeys(dir: string): Record<string, Record<string, unknown>> {
  return readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE)).keys as Record<
    string,
    Record<string, unknown>
  >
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

/** 第三轮 P0：迁移提交状态文件（测试用字面量，便于对旧实现复现失败）。 */
const MIGRATION_FILE = 'secrets.migration.json'

/** 从注册表取出真实凭据数据密钥（仅测试用于构造可解密的篡改条目）。 */
function credentialDataKey(dir: string, protection: TestProtection): Buffer {
  const entry = registryKeys(dir).credentials!
  const raw = protection.adapter.decryptString!(Buffer.from(entry.wrappedKey as string, 'base64'))
  return Buffer.from(raw, 'base64')
}

function rewriteV2Entries(
  dir: string,
  protection: TestProtection,
  mutate: (entries: Record<string, string>, key: Buffer) => void,
): void {
  const data = readJson(join(dir, CREDENTIAL_DATA_FILE))
  const entries = { ...(data.entries as Record<string, string>) }
  mutate(entries, credentialDataKey(dir, protection))
  data.entries = entries
  writeFileSync(join(dir, CREDENTIAL_DATA_FILE), JSON.stringify(data, null, 2))
}

/**
 * 复现真实中断：迁移完成指针切换后立即异常。
 * 此时 secrets.state.json 已指向 v2，旧版 master.key / secrets.json 仍在，
 * 迁移状态为 pending（未提交）。
 */
function startInterruptedMigration(
  dir: string,
  protection: TestProtection,
  values: Record<string, string>,
): CredentialStore {
  writeLegacy(dir, values)
  let crashed = false
  return storeAt(dir, protection, 'darwin', {
    afterWrite: (file) => {
      if (file === 'pointer' && !crashed) {
        crashed = true
        throw new Error('crash after pointer switch')
      }
    },
  })
}

/**
 * 迁移成功（committed）但旧文件清理失败的均匀场景：旧副本残留，新版是权威。
 */
function migratedWithLegacyResidual(
  dir: string,
  protection: TestProtection,
  values: Record<string, string>,
): CredentialStore {
  writeLegacy(dir, values)
  return storeAt(dir, protection, 'darwin', {
    beforeUnlinkLegacy: () => {
      throw new Error('EBUSY')
    },
  })
}

const ALL_CREDENTIAL_FILES = [
  LEGACY_MASTER_KEY_FILE,
  LEGACY_SECRETS_FILE,
  CREDENTIAL_KEY_REGISTRY_FILE,
  CREDENTIAL_POINTER_FILE,
  CREDENTIAL_DATA_FILE,
  MIGRATION_FILE,
]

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
    const rawDataKeyBase64 = protection.adapter.decryptString!(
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
      MIGRATION_FILE,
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

  it('旧版缺 master.key 或长度错误：state key-missing，绝不自动生成替代密钥；恢复后重试仅迁移旧数据，临时凭据不自动落盘', () => {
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
      expect(status.hint).toContain('仅本次会话')
      expect(status.hint).toContain('不会自动保存')
      expect(store.get('ch-1')).toBeNull()
      expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(before)

      store.set('ch-session', 'sk-session')
      store.retry()
      expectState(store.getStatus(), 'key-missing')
      expect(store.get('ch-session')).toBe('sk-session')

      // 恢复原密钥后重试：完成迁移；异常期间填写的临时凭据不会自动落盘。
      writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), originalKey)
      const retried = store.retry()
      expectState(retried, 'ready')
      expect(retried.activeVersion).toBe('v2')
      expect(retried.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(store.get('ch-session')).toBeNull()
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      const reopened = storeAt(dir, protection)
      expect(reopened.get('ch-1')).toBe('sk-legacy')
      expect(reopened.get('ch-session')).toBeNull()
    }
  })

  it('系统保护不可用（Linux basic_text）：不写盘、仅会话内存；切换为真实密钥环后不自动落盘临时值', () => {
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
    expect(initial.hint).toContain('仅本次会话')
    expect(initial.hint).toContain('不会自动保存')
    expect(readdirSync(dir)).toEqual([])

    store.set('ch-1', 'sk-session')
    expect(store.get('ch-1')).toBe('sk-session')
    expect(readdirSync(dir)).toEqual([])
    store.retry()
    expectState(store.getStatus(), 'unavailable')
    expect(store.get('ch-1')).toBe('sk-session')

    protection.state.backend = 'gnome_libsecret'
    // 恢复系统保护只解除限制：异常期间填写的临时凭据不会自动写盘。
    const unlocked = store.retry()
    expectState(unlocked, 'fresh')
    expect(unlocked.available).toBe(true)
    expect(unlocked.backend).toBe('gnome_libsecret')
    expect(unlocked.activeVersion).toBe('none')
    expect(unlocked.memoryOnly).toBe(false)
    expect(store.get('ch-1')).toBeNull()
    expect(readdirSync(dir)).toEqual([])

    // 用户明确重新填写并保存后才落盘。
    store.set('ch-1', 'sk-session')
    expectState(store.getStatus(), 'ready')
    expect(readdirSync(dir).sort()).toEqual([
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])
    const reopened = storeAt(dir, protection, 'linux')
    expectState(reopened.getStatus(), 'ready')
    expect(reopened.get('ch-1')).toBe('sk-session')
  })

  it('已有 v2 数据时系统保护不可用：保留原文件，解锁后丢弃会话临时改动、不覆盖原有持久化凭据', () => {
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
    expect(status.hint).toContain('不会自动保存')
    expect(locked.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    locked.set('ch-2', 'sk-2')
    locked.set('ch-keep', 'sk-temp-override')
    locked.delete('ch-1')
    expect(locked.get('ch-2')).toBe('sk-2')
    expect(locked.get('ch-keep')).toBe('sk-temp-override')
    expect(locked.get('ch-1')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    protection.state.available = true
    const ready = locked.retry()
    expectState(ready, 'ready')
    // 会话临时改动全部丢弃，磁盘上的既有持久化凭据重新成为唯一来源。
    expect(locked.get('ch-1')).toBe('sk-1')
    expect(locked.get('ch-keep')).toBe('sk-keep')
    expect(locked.get('ch-2')).toBeNull()

    const reopened = storeAt(dir, protection)
    expect(reopened.get('ch-1')).toBe('sk-1')
    expect(reopened.get('ch-keep')).toBe('sk-keep')
    expect(reopened.get('ch-2')).toBeNull()
  })

  it('异常期间的 set / delete / deleteByPrefix 只影响本次会话视图，磁盘完全不变', () => {
    const dir = tempDir()
    const protection = createProtection()
    const first = storeAt(dir, protection)
    first.set('ch-1', 'sk-1')
    first.set('ch-2', 'sk-2')
    first.set('plugin.a.token', 'p-a')
    first.set('plugin.b.token', 'p-b')
    const before = snapshotFiles(dir, [
      CREDENTIAL_KEY_REGISTRY_FILE,
      CREDENTIAL_POINTER_FILE,
      CREDENTIAL_DATA_FILE,
    ])

    protection.state.available = false
    const locked = storeAt(dir, protection)
    locked.set('ch-1', 'sk-temp')
    expect(locked.get('ch-1')).toBe('sk-temp')
    locked.delete('ch-2')
    expect(locked.get('ch-2')).toBeNull()
    locked.deleteByPrefix('plugin.a.')
    expect(locked.get('plugin.a.token')).toBeNull()
    expect(locked.get('plugin.b.token')).toBeNull()
    locked.set('ch-new', 'sk-new')
    expect(locked.get('ch-new')).toBe('sk-new')
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)

    protection.state.available = true
    expectState(locked.retry(), 'ready')
    expect(locked.get('ch-1')).toBe('sk-1')
    expect(locked.get('ch-2')).toBe('sk-2')
    expect(locked.get('plugin.a.token')).toBe('p-a')
    expect(locked.get('plugin.b.token')).toBe('p-b')
    expect(locked.get('ch-new')).toBeNull()
    expect(snapshotFiles(dir, Object.keys(before))).toEqual(before)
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
    expect(locked.get('ch-2')).toBeNull()
    expect(storeAt(dir, protection).get('ch-2')).toBeNull()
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

    // 恢复原包装密钥后重试：可读回原值；损坏期间的临时凭据不自动落盘。
    writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), registryRaw)
    const ready = missing.retry()
    expectState(ready, 'ready')
    expect(missing.get('ch-1')).toBe('sk-1')
    expect(missing.get('ch-2')).toBeNull()
    const reopened = storeAt(dir, protection)
    expect(reopened.get('ch-1')).toBe('sk-1')
    expect(reopened.get('ch-2')).toBeNull()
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

  it('数据文件损坏：state corrupt 保留文件；修复后重试恢复原值且不落盘会话改动', () => {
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
    expect(store.get('ch-2')).toBeNull()
    const reopened = storeAt(dir, protection)
    expect(reopened.get('ch-1')).toBe('sk-1')
    expect(reopened.get('ch-2')).toBeNull()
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

  it('迁移中断（已写新密钥与暂存密文、指针与迁移状态均未写入）：新旧数据不一致进入异常保护，不自动覆盖暂存新版', () => {
    // 业务语义调整（最终补充 P0）：旧实现将本场景按旧版为源重新迁移，直接覆盖
    // 已有的暂存新版数据。但「旧文件 + 暂存新版 + 无指针 + 无迁移状态」也可能是
    // 迁移提交后权威状态丢失、用户已修改/删除/新增凭据，无法证明旧版为权威。
    // 按数据安全原则改为：两份数据都能完整验证且逐条一致才完成迁移；否则异常
    // 保护并保留全部文件，不自动覆盖任何一份数据。
    const dir = tempDir()
    const protection = createProtection()
    writeLegacy(dir, { 'ch-1': 'sk-legacy-1', 'ch-2': 'sk-legacy-2' })

    const stagedKey = randomBytes(32)
    const stagedKeyId = 'staged-key-id'
    const wrapped = protection.adapter.encryptString!(stagedKey.toString('base64')).toString('base64')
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
    const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)
    const expectedUnchanged = { ...before, [CREDENTIAL_POINTER_FILE]: null, [MIGRATION_FILE]: null }
    expect(before[CREDENTIAL_POINTER_FILE]).toBeNull()
    expect(before[MIGRATION_FILE]).toBeNull()

    const store = storeAt(dir, protection)
    const status = store.getStatus()
    expectState(status, 'corrupt')
    expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
    expect(status.memoryOnly).toBe(true)
    expect(status.legacyBackup).toBe(true)
    expect(status.activeVersion).toBe('v2')
    expect(store.get('ch-1')).toBeNull()
    expect(store.get('ch-2')).toBeNull()
    expect(store.get('stale')).toBeNull()
    expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(expectedUnchanged)
    expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
    expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
    expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
    expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
    expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(true)

    // 反复 retry / 重启幂等：不改写任何文件。
    expect(store.retry().state).toBe('corrupt')
    expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(expectedUnchanged)
    expect(storeAt(dir, protection).getStatus().state).toBe('corrupt')
    expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(expectedUnchanged)

    // 人工移除归属不明的暂存新版数据后，仅剩旧版数据，按正常迁移恢复。
    rmSync(join(dir, CREDENTIAL_DATA_FILE))
    const migrated = storeAt(dir, protection)
    expectState(migrated.getStatus(), 'ready')
    expect(migrated.getStatus().legacyBackup).toBe(false)
    expect(migrated.get('ch-1')).toBe('sk-legacy-1')
    expect(migrated.get('ch-2')).toBe('sk-legacy-2')
    expect(migrated.get('stale')).toBeNull()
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

  describe('密钥恢复验证与故障注入（P0）', () => {
    it('迁移：包装成功后系统保护解包失败时停住，不写密文/指针且旧版文件不变，解锁后可重试完成', () => {
      const dir = tempDir()
      const protection = createProtection()
      let decryptFails = true
      const faulty = protectionWithDecrypt(protection, (blob) => {
        if (decryptFails) throw new Error('keychain locked')
        return protection.adapter.decryptString!(blob)
      })
      writeLegacy(dir, { 'ch-1': 'sk-legacy-1', 'ch-2': 'sk-legacy-2' })
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])

      const store = storeAt(dir, faulty)
      const status = store.getStatus()
      expectState(status, 'unavailable')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(status.message).toContain('CREDENTIAL_STORE_UNAVAILABLE')
      expect(store.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      // 包装密钥已写入（encryptString 成功），解锁后重试会复用这把密钥。
      const wrapped = registryKeys(dir).credentials?.wrappedKey
      expect(typeof wrapped).toBe('string')

      decryptFails = false
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.activeVersion).toBe('v2')
      expect(ready.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy-1')
      expect(store.get('ch-2')).toBe('sk-legacy-2')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(registryKeys(dir).credentials?.wrappedKey).toBe(wrapped)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy-1')
    })

    it('迁移：包装密钥写入后损坏（JSON 损坏 / wrappedKey 损坏）不切换指针、不删旧文件，修复后可重试', () => {
      for (const mode of ['invalid-json', 'bad-wrapped-key'] as const) {
        const dir = tempDir()
        const protection = createProtection()
        writeLegacy(dir, { 'ch-1': 'sk-legacy' })
        const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
        let corrupted = false
        const store = storeAt(dir, protection, 'darwin', {
          afterWrite: (file, path) => {
            if (file !== 'registry' || corrupted) return
            corrupted = true
            if (mode === 'invalid-json') {
              writeFileSync(path, '{corrupted')
            } else {
              const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
                keys: Record<string, Record<string, unknown>>
              }
              parsed.keys.credentials!.wrappedKey = randomBytes(48).toString('base64')
              writeFileSync(path, JSON.stringify(parsed))
            }
          },
        })

        const status = store.getStatus()
        expect(corrupted).toBe(true)
        expect(['key-missing', 'unavailable']).toContain(status.state)
        expect(status.activeVersion).toBe('legacy')
        expect(status.legacyBackup).toBe(true)
        expect(status.memoryOnly).toBe(true)
        expect(store.get('ch-1')).toBeNull()
        expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
        expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
        expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)

        // 人工修复：丢弃已损坏且无对应新版密文的注册表，重试会重新生成密钥并完成迁移。
        rmSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), { force: true })
        const ready = store.retry()
        expectState(ready, 'ready')
        expect(ready.activeVersion).toBe('v2')
        expect(ready.legacyBackup).toBe(false)
        expect(store.get('ch-1')).toBe('sk-legacy')
        expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
      }
    })

    it('迁移：解包得到等长但内容不同的密钥时拒绝继续，保留旧版文件，恢复正确解包后可重试', () => {
      const dir = tempDir()
      const protection = createProtection()
      let wrongKey = true
      const faulty = protectionWithDecrypt(protection, (blob) => {
        if (wrongKey) return randomBytes(32).toString('base64')
        return protection.adapter.decryptString!(blob)
      })
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])

      const store = storeAt(dir, faulty)
      const status = store.getStatus()
      expectState(status, 'key-missing')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(store.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)

      wrongKey = false
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.activeVersion).toBe('v2')
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('迁移：secret-keys.json 写入失败时保留旧版文件且不写密文，修复后可重试', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      let fail = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeWrite: (file) => {
          if (fail && file === 'registry') throw new Error('disk full')
        },
      })

      const status = store.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)

      fail = false
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.activeVersion).toBe('v2')
      expect(ready.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
    })

    it('迁移：新密文写入失败时保留旧版文件与已写注册表，重试复用同一包装密钥完成迁移', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      let fail = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeWrite: (file) => {
          if (fail && file === 'data') throw new Error('no space left')
        },
      })

      const status = store.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      const wrapped = registryKeys(dir).credentials?.wrappedKey
      expect(typeof wrapped).toBe('string')
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)

      fail = false
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
      // 没有因为写入失败而另生成替代密钥覆盖已有条目。
      expect(registryKeys(dir).credentials?.wrappedKey).toBe(wrapped)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
    })

    it('迁移：指针切换写入失败时保持旧版为权威版本，旧文件保留，重试可完成切换', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      let fail = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeWrite: (file) => {
          if (fail && file === 'pointer') throw new Error('pointer write failed')
        },
      })

      const status = store.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      // 新密文已暂存但尚未提交。
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(true)

      fail = false
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.activeVersion).toBe('v2')
      expect(ready.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
    })

    it('迁移：指针切换后发生异常时不删旧文件、不自动降级；重试后恢复已验证状态并清理旧文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      let explode = true
      const store = storeAt(dir, protection, 'darwin', {
        afterWrite: (file) => {
          if (file === 'pointer' && explode) {
            explode = false
            throw new Error('post-switch crash')
          }
        },
      })

      const status = store.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(status.activeVersion).toBe('v2')
      expect(status.legacyBackup).toBe(true)
      // 指针与密文均已写入，旧版密钥与密文仍然保留。
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)

      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.activeVersion).toBe('v2')
      expect(ready.legacyBackup).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
    })

    it('迁移：验证通过但旧版文件清理失败时保留旧副本并提示风险，重试后清理', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      let failCleanup = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeUnlinkLegacy: () => {
          if (failCleanup) throw new Error('EBUSY')
        },
      })

      const status = store.getStatus()
      expectState(status, 'ready')
      expect(status.activeVersion).toBe('v2')
      expect(status.legacyBackup).toBe(true)
      expect(status.hint).toContain('CREDENTIAL_LEGACY_BACKUP')
      expect(store.get('ch-1')).toBe('sk-legacy')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)

      failCleanup = false
      const retried = store.retry()
      expectState(retried, 'ready')
      expect(retried.legacyBackup).toBe(false)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(store.get('ch-1')).toBe('sk-legacy')
    })

    it('迁移后用全新 CredentialStore 实例恢复全部凭据（多前缀与多条目）', () => {
      const dir = tempDir()
      const protection = createProtection()
      const legacyValues = {
        'ch-1': 'sk-1',
        'ch-2': 'sk-2',
        'plugin.com.acme.token': 'plugin-token',
        'worker-token-client-1': 'worker-token',
      }
      writeLegacy(dir, legacyValues)
      expectState(storeAt(dir, protection).getStatus(), 'ready')

      const reopened = new CredentialStore({
        dir,
        protection: protection.adapter,
        platform: 'darwin',
      })
      const status = reopened.getStatus()
      expectState(status, 'ready')
      expect(status.activeVersion).toBe('v2')
      expect(status.legacyBackup).toBe(false)
      expect(status.unreadableEntries).toBe(0)
      for (const [id, value] of Object.entries(legacyValues)) {
        expect(reopened.get(id)).toBe(value)
      }
      expect(reopened.get('missing')).toBeNull()
      expect(readdirSync(dir).sort()).toEqual([
        CREDENTIAL_KEY_REGISTRY_FILE,
        MIGRATION_FILE,
        CREDENTIAL_POINTER_FILE,
        CREDENTIAL_DATA_FILE,
      ])
    })

    it('新装首次保存：包装密钥回读解包不一致时拒绝写数据/指针，不产生不可恢复状态，修复后可保存', () => {
      const dir = tempDir()
      const protection = createProtection()
      let wrongKey = true
      const faulty = protectionWithDecrypt(protection, (blob) => {
        if (wrongKey) return randomBytes(32).toString('base64')
        return protection.adapter.decryptString!(blob)
      })
      const store = storeAt(dir, faulty)
      expectState(store.getStatus(), 'fresh')

      store.set('ch-1', 'sk-1')
      const failed = store.getStatus()
      expectState(failed, 'key-missing')
      expect(failed.memoryOnly).toBe(true)
      expect(failed.activeVersion).toBe('none')
      // 失败时只能落到会话内存，不写密文/指针。
      expect(store.get('ch-1')).toBe('sk-1')
      expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(true)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      const wrapped = registryKeys(dir).credentials?.wrappedKey
      expect(typeof wrapped).toBe('string')

      wrongKey = false
      // 恢复后重新检查为 fresh（不自动保存临时值），重新保存才落盘。
      expectState(store.retry(), 'fresh')
      expect(store.get('ch-1')).toBeNull()
      store.set('ch-1', 'sk-1')
      expectState(store.getStatus(), 'ready')
      expect(store.get('ch-1')).toBe('sk-1')
      expect(registryKeys(dir).credentials?.wrappedKey).toBe(wrapped)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-1')
    })

    it('新装首次保存：初始密文写入失败不产生不可恢复状态，重试后正常保存', () => {
      const dir = tempDir()
      const protection = createProtection()
      let fail = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeWrite: (file) => {
          if (fail && file === 'data') throw new Error('disk full')
        },
      })
      expectState(store.getStatus(), 'fresh')

      store.set('ch-1', 'sk-1')
      const failed = store.getStatus()
      expectState(failed, 'corrupt')
      expect(failed.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(failed.activeVersion).toBe('none')
      expect(store.get('ch-1')).toBe('sk-1')
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)

      fail = false
      expectState(store.retry(), 'fresh')
      expect(store.get('ch-1')).toBeNull()
      store.set('ch-1', 'sk-1')
      expectState(store.getStatus(), 'ready')
      expect(store.get('ch-1')).toBe('sk-1')
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-1')
    })

    it('与搜索索引共用 secret-keys.json：凭据初始化/迁移保留 keys.index，索引轮换保留 keys.credentials', () => {
      const dir = tempDir()
      const protection = createProtection()
      const indexStore = new SearchIndexKeyStore({
        dir,
        protection: protection.adapter,
        platform: 'darwin',
      })
      const created = indexStore.create()
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const indexEntry = registryKeys(dir)[INDEX_KEY_ENTRY]
      expect(indexEntry).toBeTruthy()

      // 旧版凭据迁移写入 credentials 条目时保留 index 条目。
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      const migrated = storeAt(dir, protection)
      expectState(migrated.getStatus(), 'ready')
      expect(registryKeys(dir)[INDEX_KEY_ENTRY]).toEqual(indexEntry)
      expect(migrated.get('ch-1')).toBe('sk-legacy')
      const loaded = indexStore.load()
      expect(loaded.status).toBe('ok')
      if (loaded.status === 'ok') expect(loaded.key.equals(created.key)).toBe(true)

      // 索引显式重建轮换密钥时保留 credentials 条目，凭据仍可读。
      const credentialsEntry = registryKeys(dir).credentials
      const rotated = indexStore.create()
      expect(rotated.ok).toBe(true)
      if (!rotated.ok) return
      expect(registryKeys(dir).credentials).toEqual(credentialsEntry)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy')
      const reloaded = indexStore.load()
      expect(reloaded.status).toBe('ok')
      if (reloaded.status === 'ok') expect(reloaded.key.equals(rotated.key)).toBe(true)
    })

    it('新装首次保存与搜索索引密钥共存：credentials 写入不覆盖已有 keys.index', () => {
      const dir = tempDir()
      const protection = createProtection()
      const indexStore = new SearchIndexKeyStore({
        dir,
        protection: protection.adapter,
        platform: 'darwin',
      })
      const created = indexStore.create()
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const indexEntry = registryKeys(dir)[INDEX_KEY_ENTRY]

      const store = storeAt(dir, protection)
      store.set('ch-1', 'sk-1')
      expectState(store.getStatus(), 'ready')
      expect(registryKeys(dir)[INDEX_KEY_ENTRY]).toEqual(indexEntry)
      expect(store.get('ch-1')).toBe('sk-1')
      const loaded = indexStore.load()
      expect(loaded.status).toBe('ok')
      if (loaded.status === 'ok') expect(loaded.key.equals(created.key)).toBe(true)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-1')
    })
  })

  describe('迁移提交状态与异常恢复（第三轮 P0）', () => {
    const legacyValues = {
      'ch-1': 'sk-legacy-1',
      'ch-2': 'sk-legacy-2',
      'plugin.demo.token': 'tok-legacy',
    }

    it('复现：指针切换后异常且新版 entries 为空，不判迁移完成、不删旧版 master.key / secrets.json', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = startInterruptedMigration(dir, protection, legacyValues)
      expect(store.getStatus().state).toBe('corrupt')
      expect(store.getStatus().activeVersion).toBe('v2')
      expect(store.getStatus().legacyBackup).toBe(true)

      const originalData = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      rewriteV2Entries(dir, protection, (entries) => {
        for (const id of Object.keys(entries)) delete entries[id]
      })
      const tamperedData = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')

      const retried = store.retry()
      // 核心回归断言：恢复路径不得清理旧版密钥与密文（修复前此处旧版 master.key 被删）。
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
      expectState(retried, 'corrupt')
      expect(retried.activeVersion).toBe('v2')
      expect(retried.legacyBackup).toBe(true)
      expect(retried.memoryOnly).toBe(true)
      expect(retried.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(store.get('ch-1')).toBeNull()
      // 篡改后的新版也不被改写。
      expect(readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')).toBe(tamperedData)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'pending' })

      // 全新实例（应用重启）同样不能把篡改后的新版判为已完成迁移。
      const fresh = storeAt(dir, protection)
      expectState(fresh.getStatus(), 'corrupt')
      expect(fresh.getStatus().legacyBackup).toBe(true)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)

      // 恢复正确的新版数据后可重新验证通过：提交、清理旧文件、凭据完整。
      writeFileSync(join(dir, CREDENTIAL_DATA_FILE), originalData)
      const recovered = fresh.retry()
      expectState(recovered, 'ready')
      expect(recovered.legacyBackup).toBe(false)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      for (const [id, value] of Object.entries(legacyValues)) expect(fresh.get(id)).toBe(value)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it.each([
      {
        name: '缺少部分凭据',
        mutate: (entries: Record<string, string>) => {
          delete entries['ch-2']
        },
      },
      {
        name: '存在额外凭据',
        mutate: (entries: Record<string, string>, key: Buffer) => {
          entries['ch-extra'] = v2Encrypt(key, 'sk-extra')
        },
      },
      {
        name: '数量相同但 ID 不一致（替换 ID）',
        mutate: (entries: Record<string, string>) => {
          entries['ch-replaced'] = entries['ch-1']!
          delete entries['ch-1']
        },
      },
      {
        name: '可正常解密但值与旧版不一致',
        mutate: (entries: Record<string, string>, key: Buffer) => {
          entries['ch-1'] = v2Encrypt(key, 'sk-different-value')
        },
      },
    ])('恢复未完成迁移时发现「$name」：保留旧版文件且不提交迁移', ({ mutate }) => {
      const dir = tempDir()
      const protection = createProtection()
      const store = startInterruptedMigration(dir, protection, legacyValues)
      const originalData = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      rewriteV2Entries(dir, protection, mutate)
      const tamperedData = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')

      const status = store.retry()
      expectState(status, 'corrupt')
      expect(status.activeVersion).toBe('v2')
      expect(status.legacyBackup).toBe(true)
      expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
      expect(readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')).toBe(tamperedData)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'pending' })

      // 恢复原数据后重试：完整验证通过才提交并清理。
      writeFileSync(join(dir, CREDENTIAL_DATA_FILE), originalData)
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(legacyValues)) expect(store.get(id)).toBe(value)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
    })

    it('新版包装密钥损坏或系统保护无法解包：保留旧版文件；修复后可完成迁移', () => {
      // 包装密钥损坏（注册表 wrappedKey 非法）
      const dir = tempDir()
      const protection = createProtection()
      const store = startInterruptedMigration(dir, protection, legacyValues)
      const registryRaw = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      const registry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
      ;(registry.keys as Record<string, Record<string, unknown>>).credentials!.wrappedKey = '!!!bad!!!'
      writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), JSON.stringify(registry))

      const broken = store.retry()
      expect(['key-missing', 'unavailable', 'corrupt']).toContain(broken.state)
      expect(broken.legacyBackup).toBe(true)
      expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'pending' })

      writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), registryRaw)
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(legacyValues)) expect(store.get(id)).toBe(value)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)

      // 系统保护暂时锁定（解锁后重试成功）
      const dir2 = tempDir()
      const protection2 = createProtection()
      startInterruptedMigration(dir2, protection2, legacyValues)
      const legacyBefore2 = snapshotFiles(dir2, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      protection2.state.locked = true
      const locked = storeAt(dir2, protection2)
      expectState(locked.getStatus(), 'unavailable')
      expect(locked.getStatus().legacyBackup).toBe(true)
      expect(snapshotFiles(dir2, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore2)
      protection2.state.locked = false
      expectState(locked.retry(), 'ready')
      expect(locked.getStatus().legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(legacyValues)) expect(locked.get(id)).toBe(value)
    })

    it('旧版文件部分缺失：待校验清单可证明新版完整时仍可提交清理；无法证明时保留剩余旧文件', () => {
      // 新版完整（与切换前清单一致），仅旧文件少了一个 master.key。
      const dir = tempDir()
      const protection = createProtection()
      const store = startInterruptedMigration(dir, protection, legacyValues)
      unlinkSync(join(dir, LEGACY_MASTER_KEY_FILE))
      const secretsBefore = readFileSync(join(dir, LEGACY_SECRETS_FILE), 'utf8')
      const ready = store.retry()
      expectState(ready, 'ready')
      expect(ready.legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(legacyValues)) expect(store.get(id)).toBe(value)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })

      // 新版本身缺失条目 + 旧文件部分缺失：无法校验，保留剩余旧文件且不改写。
      const dir2 = tempDir()
      const protection2 = createProtection()
      const store2 = startInterruptedMigration(dir2, protection2, legacyValues)
      rewriteV2Entries(dir2, protection2, (entries) => {
        delete entries['ch-2']
      })
      unlinkSync(join(dir2, LEGACY_MASTER_KEY_FILE))
      const remainingBefore = snapshotFiles(dir2, [LEGACY_SECRETS_FILE])
      const corrupt = store2.retry()
      expectState(corrupt, 'corrupt')
      expect(corrupt.legacyBackup).toBe(true)
      expect(snapshotFiles(dir2, [LEGACY_SECRETS_FILE])).toEqual(remainingBefore)
      expect(existsSync(join(dir2, LEGACY_SECRETS_FILE))).toBe(true)
      expect(readJson(join(dir2, MIGRATION_FILE))).toMatchObject({ state: 'pending' })
      expect(secretsBefore).toContain('v1.')
    })

    it('迁移状态文件写入失败：待校验状态写入失败不切换指针；提交状态写入失败不清理旧文件', () => {
      // 1) pending 状态写入失败：迁移停在旧版，旧文件与既有密钥不变。
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, legacyValues)
      let failPending = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeWrite: (file) => {
          if (file === 'migration' && failPending) {
            failPending = false
            throw new Error('disk full (state)')
          }
        },
      })
      const status = store.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(status.activeVersion).toBe('legacy')
      expect(status.legacyBackup).toBe(true)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      const wrapped = registryKeys(dir).credentials?.wrappedKey
      const retried = store.retry()
      expectState(retried, 'ready')
      expect(retried.legacyBackup).toBe(false)
      expect(registryKeys(dir).credentials?.wrappedKey).toBe(wrapped)
      for (const [id, value] of Object.entries(legacyValues)) expect(store.get(id)).toBe(value)

      // 2) 指针切换后提交状态写入失败：旧文件必须保留，重试后完成提交与清理。
      const dir2 = tempDir()
      const protection2 = createProtection()
      writeLegacy(dir2, legacyValues)
      let migrationWrites = 0
      let failCommit = true
      const store2 = storeAt(dir2, protection2, 'darwin', {
        beforeWrite: (file) => {
          if (file !== 'migration') return
          migrationWrites += 1
          if (failCommit && migrationWrites === 2) { 
            failCommit = false
            throw new Error('disk full (commit)')
          }
        },
      })
      const status2 = store2.getStatus()
      expectState(status2, 'corrupt')
      expect(status2.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
      expect(status2.activeVersion).toBe('v2')
      expect(status2.legacyBackup).toBe(true)
      expect(readJson(join(dir2, MIGRATION_FILE))).toMatchObject({ state: 'pending' })
      expect(existsSync(join(dir2, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir2, LEGACY_SECRETS_FILE))).toBe(true)
      const wrapped2 = registryKeys(dir2).credentials?.wrappedKey
      const ready2 = store2.retry()
      expectState(ready2, 'ready')
      expect(ready2.legacyBackup).toBe(false)
      expect(readJson(join(dir2, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      expect(registryKeys(dir2).credentials?.wrappedKey).toBe(wrapped2)
      for (const [id, value] of Object.entries(legacyValues)) expect(store2.get(id)).toBe(value)
      expect(existsSync(join(dir2, LEGACY_MASTER_KEY_FILE))).toBe(false)
    })

    it('迁移过程中反复重启/崩溃：状态可恢复且保持幂等，不重复生成密钥', () => {
      // 指针写入前反复崩溃：每次回到旧版路径，复用同一密钥。
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, legacyValues)
      let wrapped: unknown
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const crashing = storeAt(dir, protection, 'darwin', {
          beforeWrite: (file) => {
            if (file === 'pointer') throw new Error('crash before pointer commit')
          },
        })
        const status = crashing.getStatus()
        expectState(status, 'corrupt')
        expect(status.activeVersion).toBe('legacy')
        expect(status.legacyBackup).toBe(true)
        expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
        expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
        const current = registryKeys(dir).credentials?.wrappedKey
        if (wrapped === undefined) wrapped = current
        else expect(current).toBe(wrapped)
      }
      const doneBefore = storeAt(dir, protection)
      expectState(doneBefore.getStatus(), 'ready')
      expect(registryKeys(dir).credentials?.wrappedKey).toBe(wrapped)
      for (const [id, value] of Object.entries(legacyValues)) expect(doneBefore.get(id)).toBe(value)

      // 指针切换后多次重启都失败在写提交状态：每次保留旧版与 pending，不清理。
      const dir2 = tempDir()
      const protection2 = createProtection()
      startInterruptedMigration(dir2, protection2, legacyValues)
      const wrappedAfterSwitch = registryKeys(dir2).credentials?.wrappedKey
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const crashing = storeAt(dir2, protection2, 'darwin', {
          beforeWrite: (file) => {
            if (file === 'migration') throw new Error('state write failed on restart')
          },
        })
        const status = crashing.getStatus()
        expectState(status, 'corrupt')
        expect(status.legacyBackup).toBe(true)
        expect(readJson(join(dir2, MIGRATION_FILE))).toMatchObject({ state: 'pending' })
        expect(existsSync(join(dir2, LEGACY_MASTER_KEY_FILE))).toBe(true)
        expect(registryKeys(dir2).credentials?.wrappedKey).toBe(wrappedAfterSwitch)
      }
      const recovered = storeAt(dir2, protection2)
      expectState(recovered.getStatus(), 'ready')
      expect(recovered.getStatus().legacyBackup).toBe(false)
      expect(readJson(join(dir2, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      for (const [id, value] of Object.entries(legacyValues)) expect(recovered.get(id)).toBe(value)
      expect(existsSync(join(dir2, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir2, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('retry() 多次执行幂等；全新 CredentialStore 实例可恢复未完成迁移', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = startInterruptedMigration(dir, protection, legacyValues)
      const originalData = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
      const legacyBefore = snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])
      rewriteV2Entries(dir, protection, (entries) => {
        delete entries['ch-2']
      })
      const tampered = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
      for (let i = 0; i < 3; i += 1) {
        const status = store.retry()
        expectState(status, 'corrupt')
        expect(status.legacyBackup).toBe(true)
        expect(snapshotFiles(dir, [LEGACY_MASTER_KEY_FILE, LEGACY_SECRETS_FILE])).toEqual(legacyBefore)
        expect(readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')).toBe(tampered)
      }

      writeFileSync(join(dir, CREDENTIAL_DATA_FILE), originalData)
      // 全新实例完成恢复
      const fresh = storeAt(dir, protection)
      expectState(fresh.getStatus(), 'ready')
      expect(fresh.getStatus().legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(legacyValues)) expect(fresh.get(id)).toBe(value)
      // 已完成后重复 retry 幂等
      for (let i = 0; i < 2; i += 1) {
        const status = fresh.retry()
        expectState(status, 'ready')
        expect(status.legacyBackup).toBe(false)
        expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
        for (const [id, value] of Object.entries(legacyValues)) expect(fresh.get(id)).toBe(value)
      }
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('旧文件清理失败后用户正常修改/新增凭据：不回退、不覆盖，后续清理旧副本', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, legacyValues)
      let failCleanup = true
      const store = storeAt(dir, protection, 'darwin', {
        beforeUnlinkLegacy: () => {
          if (failCleanup) throw new Error('EBUSY')
        },
      })
      const status = store.getStatus()
      expectState(status, 'ready')
      expect(status.legacyBackup).toBe(true)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)

      // 用户在新版上合法修改、新增、删除。
      store.set('ch-1', 'sk-updated')
      store.set('ch-new', 'sk-new')
      store.delete('ch-2')
      expect(store.get('ch-1')).toBe('sk-updated')
      expect(store.get('ch-new')).toBe('sk-new')
      expect(store.get('ch-2')).toBeNull()

      failCleanup = false
      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      expect(reopened.get('ch-1')).toBe('sk-updated')
      expect(reopened.get('ch-2')).toBeNull()
      expect(reopened.get('ch-new')).toBe('sk-new')
      expect(reopened.get('plugin.demo.token')).toBe('tok-legacy')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('旧文件清理失败后用户正常删除凭据：不复活已删除凭据', () => {
      for (const deleteAll of [false, true]) {
        const dir = tempDir()
        const protection = createProtection()
        writeLegacy(dir, legacyValues)
        let failCleanup = true
        const store = storeAt(dir, protection, 'darwin', {
          beforeUnlinkLegacy: () => {
            if (failCleanup) throw new Error('EBUSY')
          },
        })
        expect(store.getStatus().legacyBackup).toBe(true)
        store.delete('ch-1')
        if (deleteAll) {
          store.delete('ch-2')
          store.delete('plugin.demo.token')
        }
        expect(store.get('ch-1')).toBeNull()
        if (deleteAll) expect(store.get('ch-2')).toBeNull()

        // 第四轮 P0 复现：迁移已提交（committed）且旧文件因清理失败残留，
        // 用户删除凭据后版本指针丢失；重启不得重新执行旧版迁移复活已删除凭据。
        unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
        failCleanup = false
        const reopened = storeAt(dir, protection)
        expectState(reopened.getStatus(), 'ready')
        expect(reopened.getStatus().legacyBackup).toBe(false)
        expect(reopened.get('ch-1')).toBeNull()
        if (deleteAll) {
          expect(reopened.get('ch-2')).toBeNull()
          expect(reopened.get('plugin.demo.token')).toBeNull()
        } else {
          expect(reopened.get('ch-2')).toBe('sk-legacy-2')
          expect(reopened.get('plugin.demo.token')).toBe('tok-legacy')
        }
        expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
        expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      }
    })

    it('迁移完成后所有凭据被用户合法删除：重启与清理旧副本都不产生复活', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, legacyValues)
      const store = storeAt(dir, protection)
      expectState(store.getStatus(), 'ready')
      for (const id of Object.keys(legacyValues)) store.delete(id)
      expect(store.get('ch-1')).toBeNull()
      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      for (const id of Object.keys(legacyValues)) expect(reopened.get(id)).toBeNull()
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('旧版本指针格式（无迁移状态文件）升级兼容：一致则补写提交并清理，不一致则保留旧副本且不覆盖新版', () => {
      // 一致的旧副本（模拟旧版本迁移完成但缺提交状态文件）
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, legacyValues)
      const migrated = storeAt(dir, protection)
      expectState(migrated.getStatus(), 'ready')
      rmSync(join(dir, MIGRATION_FILE))
      writeLegacy(dir, legacyValues)
      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      for (const [id, value] of Object.entries(legacyValues)) expect(reopened.get(id)).toBe(value)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)

      // 不一致的旧副本（旧备份/用户已在新版修改）：保留旧副本但不覆盖或复活旧值
      const dir2 = tempDir()
      const protection2 = createProtection()
      writeLegacy(dir2, legacyValues)
      expectState(storeAt(dir2, protection2).getStatus(), 'ready')
      rmSync(join(dir2, MIGRATION_FILE))
      writeLegacy(dir2, { 'ch-1': 'sk-old-backup', 'ch-deleted': 'sk-deleted-old' })
      const reopened2 = storeAt(dir2, protection2)
      const status2 = reopened2.getStatus()
      expectState(status2, 'ready')
      expect(status2.legacyBackup).toBe(true)
      expect(status2.hint).toContain('CREDENTIAL_LEGACY_BACKUP')
      expect(reopened2.get('ch-1')).toBe('sk-legacy-1')
      expect(reopened2.get('ch-deleted')).toBeNull()
      expect(existsSync(join(dir2, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir2, LEGACY_SECRETS_FILE))).toBe(true)
      // 之后用户继续修改新版，不会被旧备份覆盖。
      reopened2.set('ch-1', 'sk-user-updated')
      const reopened3 = storeAt(dir2, protection2)
      expect(reopened3.get('ch-1')).toBe('sk-user-updated')
      expect(reopened3.get('ch-deleted')).toBeNull()
      expect(existsSync(join(dir2, LEGACY_MASTER_KEY_FILE))).toBe(true)
    })

    it('已存在的 v2 用户升级兼容：无迁移状态文件与旧版指针字段均可正常读取，不产生额外迁移文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      const first = storeAt(dir, protection)
      first.set('ch-1', 'sk-existing')
      expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
      expectState(storeAt(dir, protection).getStatus(), 'ready')
      expect(readdirSync(dir).sort()).toEqual([
        CREDENTIAL_KEY_REGISTRY_FILE,
        CREDENTIAL_POINTER_FILE,
        CREDENTIAL_DATA_FILE,
      ])

      // 旧版本指针（migratedFrom=legacy、无迁移状态文件、无旧文件）同样兼容。
      const pointer = readJson(join(dir, CREDENTIAL_POINTER_FILE))
      pointer.migratedFrom = 'legacy'
      pointer.switchedAt = Date.now()
      writeFileSync(join(dir, CREDENTIAL_POINTER_FILE), JSON.stringify(pointer))
      const upgraded = storeAt(dir, protection)
      expectState(upgraded.getStatus(), 'ready')
      expect(upgraded.getStatus().activeVersion).toBe('v2')
      expect(upgraded.getStatus().legacyBackup).toBe(false)
      expect(upgraded.get('ch-1')).toBe('sk-existing')
    })
  })

  describe('迁移提交与指针丢失恢复（第四轮 P0）', () => {
    const values = {
      'ch-1': 'sk-legacy-1',
      'ch-2': 'sk-legacy-2',
      'plugin.demo.token': 'tok-legacy',
    }

    it('committed + 旧文件残留 + 指针丢失 + 用户已修改凭据：保持修改后的值并重建指针', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = migratedWithLegacyResidual(dir, protection, values)
      expectState(store.getStatus(), 'ready')
      expect(store.getStatus().legacyBackup).toBe(true)
      store.set('ch-1', 'sk-user-modified')

      const v2Before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))

      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      expect(reopened.get('ch-1')).toBe('sk-user-modified')
      expect(reopened.get('ch-2')).toBe('sk-legacy-2')
      expect(reopened.get('plugin.demo.token')).toBe('tok-legacy')
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
      expect(readJson(join(dir, CREDENTIAL_POINTER_FILE))).toMatchObject({
        active: 'v2',
        keyId: registryKeys(dir).credentials?.keyId,
      })
      // 新版数据、注册表、迁移状态均未被覆盖。
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual({
        ...v2Before,
        [LEGACY_MASTER_KEY_FILE]: null,
        [LEGACY_SECRETS_FILE]: null,
        [CREDENTIAL_POINTER_FILE]: expect.any(String),
      })
      expect(snapshotFiles(dir, [CREDENTIAL_KEY_REGISTRY_FILE, CREDENTIAL_DATA_FILE, MIGRATION_FILE])).toEqual(
        {
          [CREDENTIAL_KEY_REGISTRY_FILE]: v2Before[CREDENTIAL_KEY_REGISTRY_FILE],
          [CREDENTIAL_DATA_FILE]: v2Before[CREDENTIAL_DATA_FILE],
          [MIGRATION_FILE]: v2Before[MIGRATION_FILE],
        },
      )
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-user-modified')
    })

    it('committed + 旧文件残留 + 指针丢失 + 用户已新增凭据：新增凭据不丢失且不被旧版覆盖', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = migratedWithLegacyResidual(dir, protection, values)
      store.set('ch-added', 'sk-user-added')
      store.delete('ch-2')

      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      expect(reopened.get('ch-added')).toBe('sk-user-added')
      expect(reopened.get('ch-1')).toBe('sk-legacy-1')
      expect(reopened.get('ch-2')).toBeNull()
      expect(reopened.get('plugin.demo.token')).toBe('tok-legacy')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('committed + 旧文件残留 + 指针丢失 + 用户已删除全部凭据：不复活任何旧凭据', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = migratedWithLegacyResidual(dir, protection, values)
      for (const id of Object.keys(values)) store.delete(id)
      for (const id of Object.keys(values)) expect(store.get(id)).toBeNull()
      const dataBefore = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')

      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      for (const id of Object.keys(values)) expect(reopened.get(id)).toBeNull()
      expect(readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')).toBe(dataBefore)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
    })

    it('committed + 指针丢失 + 新版数据缺失：不重新导入旧凭据，保留全部现有文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      migratedWithLegacyResidual(dir, protection, values)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      unlinkSync(join(dir, CREDENTIAL_DATA_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_DATA_CORRUPT')
      expect(status.activeVersion).toBe('v2')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      // 原始文件全部保持未被覆盖：旧版副本未导入、未清理，指针/数据未生成。
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)
      expect(reopened.retry().state).toBe('corrupt')
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(storeAt(dir, protection).get('ch-1')).toBeNull()
    })

    it('committed + 指针丢失 + 新版密文损坏：异常保护且不覆盖/不清理任何文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      migratedWithLegacyResidual(dir, protection, values)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      rewriteV2Entries(dir, protection, (entries) => {
        const parts = entries['ch-1']!.split('.')
        const tag = parts[2]!
        parts[2] = `${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`
        entries['ch-1'] = parts.join('.')
      })
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(reopened.retry().state).toBe('corrupt')
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(storeAt(dir, protection).get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    })

    it('committed + 指针丢失 + 包装密钥损坏：保留全部文件；恢复原密钥后重建指针并清理旧文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      migratedWithLegacyResidual(dir, protection, values)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const registryRaw = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')
      const registry = readJson(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))
      ;(registry.keys as Record<string, Record<string, unknown>>).credentials!.wrappedKey = '!!!bad!!!'
      writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), JSON.stringify(registry))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'key-missing')
      expect(status.message).toContain('CREDENTIAL_KEY_MISSING')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(reopened.retry().state).toBe('key-missing')
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)

      writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), registryRaw)
      const recovered = storeAt(dir, protection)
      expectState(recovered.getStatus(), 'ready')
      expect(recovered.getStatus().legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(values)) expect(recovered.get(id)).toBe(value)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('committed + 指针损坏 + 旧文件仍然存在：保留所有文件（含损坏指针）不覆盖不清理', () => {
      const dir = tempDir()
      const protection = createProtection()
      migratedWithLegacyResidual(dir, protection, values)
      writeFileSync(join(dir, CREDENTIAL_POINTER_FILE), '{broken-pointer')
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_DATA_CORRUPT')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(readFileSync(join(dir, CREDENTIAL_POINTER_FILE), 'utf8')).toBe('{broken-pointer')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      expect(storeAt(dir, protection).get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    })

    it('pending + 指针丢失 + 新版完整：按待校验清单验证后重建指针、提交并清理旧文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      startInterruptedMigration(dir, protection, values)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'pending' })
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))

      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(values)) expect(reopened.get(id)).toBe(value)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
      expect(readJson(join(dir, CREDENTIAL_POINTER_FILE))).toMatchObject({
        active: 'v2',
        keyId: registryKeys(dir).credentials?.keyId,
        migratedFrom: 'legacy',
      })
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy-1')
    })

    it('pending + 指针丢失 + 新版数据不完整：保留全部文件不提交；恢复完整数据后可重试完成', () => {
      const dir = tempDir()
      const protection = createProtection()
      startInterruptedMigration(dir, protection, values)
      const originalData = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
      rewriteV2Entries(dir, protection, (entries) => {
        delete entries['ch-2']
      })
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'pending' })
      expect(reopened.retry().state).toBe('corrupt')
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)

      // 恢复完整新版数据后重试：完整校验通过再重建指针、提交与清理。
      writeFileSync(join(dir, CREDENTIAL_DATA_FILE), originalData)
      const ready = reopened.retry()
      expectState(ready, 'ready')
      expect(ready.legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(values)) expect(reopened.get(id)).toBe(value)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('迁移状态文件损坏 + 指针丢失 + 新旧文件同时存在：保留全部文件、不迁移不覆盖不清理', () => {
      const dir = tempDir()
      const protection = createProtection()
      migratedWithLegacyResidual(dir, protection, values)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      writeFileSync(join(dir, MIGRATION_FILE), '{broken-migration')
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_DATA_CORRUPT')
      expect(status.legacyBackup).toBe(true)
      expect(status.memoryOnly).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(readFileSync(join(dir, MIGRATION_FILE), 'utf8')).toBe('{broken-migration')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      expect(storeAt(dir, protection).get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    })

    it('committed 指针丢失恢复反复重启与 retry 幂等：写入失败不覆盖，成功后不复活', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = migratedWithLegacyResidual(dir, protection, values)
      store.delete('ch-1')
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      let fail = true
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const crashing = storeAt(dir, protection, 'darwin', {
          beforeWrite: (file) => {
            if (file === 'pointer' && fail) throw new Error('disk full')
          },
        })
        const status = crashing.getStatus()
        expectState(status, 'corrupt')
        expect(status.message).toContain('CREDENTIAL_STORE_WRITE_FAILED')
        expect(status.legacyBackup).toBe(true)
        expect(crashing.get('ch-1')).toBeNull()
        expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
        expect(crashing.retry().state).toBe('corrupt')
        expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      }

      fail = false
      const recovered = storeAt(dir, protection)
      expectState(recovered.getStatus(), 'ready')
      expect(recovered.getStatus().legacyBackup).toBe(false)
      expect(recovered.get('ch-1')).toBeNull()
      expect(recovered.get('ch-2')).toBe('sk-legacy-2')
      const afterSuccess = snapshotFiles(dir, ALL_CREDENTIAL_FILES)
      expect(afterSuccess[LEGACY_MASTER_KEY_FILE]).toBeNull()
      expect(afterSuccess[LEGACY_SECRETS_FILE]).toBeNull()
      expect(afterSuccess[CREDENTIAL_POINTER_FILE]).toBeTruthy()

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const next = storeAt(dir, protection)
        expectState(next.getStatus(), 'ready')
        expect(next.get('ch-1')).toBeNull()
        expect(next.get('ch-2')).toBe('sk-legacy-2')
        expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(afterSuccess)
      }
      expectState(recovered.retry(), 'ready')
      expect(recovered.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(afterSuccess)
    })
  })

  describe('历史兼容歧义：新旧数据并存而权威状态缺失（最终补充 P0）', () => {
    const values = {
      'ch-1': 'sk-legacy-1',
      'ch-2': 'sk-legacy-2',
      'plugin.demo.token': 'tok-legacy',
    }

    /** 迁移提交且旧文件残留后，再失去版本指针与迁移状态（权威状态完全缺失）。 */
    function legacyAndV2WithoutAuthority(
      dir: string,
      protection: TestProtection,
      mutate: (store: CredentialStore) => void,
    ): void {
      const store = migratedWithLegacyResidual(dir, protection, values)
      expectState(store.getStatus(), 'ready')
      mutate(store)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      unlinkSync(join(dir, MIGRATION_FILE))
    }

    function expectAnomalyProtection(
      reopened: CredentialStore,
      dir: string,
      before: Record<string, string | null>,
    ): void {
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(status.memoryOnly).toBe(true)
      expect(status.persistedReadable).toBe(false)
      expect(status.legacyBackup).toBe(true)
      expect(status.activeVersion).toBe('v2')
      expect(reopened.get('ch-1')).toBeNull()
      expect(reopened.get('ch-2')).toBeNull()
      expect(reopened.get('plugin.demo.token')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    }

    it('无迁移状态、无指针、旧文件残留、用户已删除凭据：异常保护且不复活已删除凭据', () => {
      const dir = tempDir()
      const protection = createProtection()
      legacyAndV2WithoutAuthority(dir, protection, (store) => {
        store.delete('ch-1')
        expect(store.get('ch-1')).toBeNull()
      })
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      expectAnomalyProtection(reopened, dir, before)
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
    })

    it('无迁移状态、无指针、用户已修改凭据：异常保护且不用旧值覆盖修改；恢复提交状态后保留修改值', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = migratedWithLegacyResidual(dir, protection, values)
      store.set('ch-1', 'sk-user-modified')
      expect(store.get('ch-1')).toBe('sk-user-modified')
      const migrationRaw = readFileSync(join(dir, MIGRATION_FILE), 'utf8')
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      unlinkSync(join(dir, MIGRATION_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      expectAnomalyProtection(reopened, dir, before)

      // 人工恢复迁移提交状态（相当于用户从备份还原权威状态）后，修改值仍在。
      writeFileSync(join(dir, MIGRATION_FILE), migrationRaw)
      const restored = storeAt(dir, protection)
      expectState(restored.getStatus(), 'ready')
      expect(restored.getStatus().legacyBackup).toBe(false)
      expect(restored.get('ch-1')).toBe('sk-user-modified')
      expect(restored.get('ch-2')).toBe('sk-legacy-2')
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
    })

    it('无迁移状态、无指针、用户已新增凭据：异常保护且新增凭据不丢失', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = migratedWithLegacyResidual(dir, protection, values)
      store.set('ch-added', 'sk-user-added')
      store.delete('ch-2')
      const migrationRaw = readFileSync(join(dir, MIGRATION_FILE), 'utf8')
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      unlinkSync(join(dir, MIGRATION_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      expectAnomalyProtection(reopened, dir, before)

      writeFileSync(join(dir, MIGRATION_FILE), migrationRaw)
      const restored = storeAt(dir, protection)
      expectState(restored.getStatus(), 'ready')
      expect(restored.get('ch-added')).toBe('sk-user-added')
      expect(restored.get('ch-2')).toBeNull()
      expect(restored.get('ch-1')).toBe('sk-legacy-1')
    })

    it('无迁移状态、无指针、用户已删除全部凭据：异常保护且不复活任何旧凭据', () => {
      const dir = tempDir()
      const protection = createProtection()
      legacyAndV2WithoutAuthority(dir, protection, (store) => {
        for (const id of Object.keys(values)) store.delete(id)
        for (const id of Object.keys(values)) expect(store.get(id)).toBeNull()
      })
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      expectAnomalyProtection(reopened, dir, before)
      expect(reopened.get('ch-1')).toBeNull()
      expect(reopened.get('ch-2')).toBeNull()
      expect(reopened.get('plugin.demo.token')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    })

    it('新旧数据完全一致且无权威状态：验证通过后安全完成迁移，不覆盖内容且幂等', () => {
      const dir = tempDir()
      const protection = createProtection()
      migratedWithLegacyResidual(dir, protection, values)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      unlinkSync(join(dir, MIGRATION_FILE))
      const v2DataBefore = readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')
      const registryBefore = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'ready')
      expect(status.activeVersion).toBe('v2')
      expect(status.legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(values)) expect(reopened.get(id)).toBe(value)
      expect(readJson(join(dir, CREDENTIAL_POINTER_FILE))).toMatchObject({
        active: 'v2',
        migratedFrom: 'legacy',
        keyId: registryKeys(dir).credentials?.keyId,
      })
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      expect(readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')).toBe(v2DataBefore)
      expect(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')).toBe(registryBefore)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)

      const afterSuccess = snapshotFiles(dir, ALL_CREDENTIAL_FILES)
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const next = storeAt(dir, protection)
        expectState(next.getStatus(), 'ready')
        expect(next.get('ch-1')).toBe('sk-legacy-1')
        expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(afterSuccess)
      }
      expectState(reopened.retry(), 'ready')
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(afterSuccess)
    })

    it('新旧数据不一致且无权威状态：进入异常保护，保留全部文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = storeAt(dir, protection)
      store.set('ch-1', 'sk-v2-only')
      // 旧备份出现（内容与新版不同）；该目录从未产生迁移状态。
      writeLegacy(dir, { 'ch-1': 'sk-old-backup', 'ch-deleted': 'sk-deleted-old' })
      expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(status.memoryOnly).toBe(true)
      expect(status.legacyBackup).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(reopened.get('ch-deleted')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(reopened.retry().state).toBe('corrupt')
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    })

    it('新版数据损坏但旧数据存在：异常保护，不回退旧版、不覆盖不清理', () => {
      const dir = tempDir()
      const protection = createProtection()
      legacyAndV2WithoutAuthority(dir, protection, (store) => {
        store.delete('ch-1')
      })
      writeFileSync(join(dir, CREDENTIAL_DATA_FILE), '{broken-v2')
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      expectAnomalyProtection(reopened, dir, before)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(true)
      expect(readFileSync(join(dir, CREDENTIAL_DATA_FILE), 'utf8')).toBe('{broken-v2')
    })

    it('旧版数据损坏但新版数据存在：异常保护，不覆盖新版也不删除旧文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = storeAt(dir, protection)
      store.set('ch-1', 'sk-v2')
      expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
      writeLegacy(dir, { 'ch-1': 'sk-legacy' })
      writeFileSync(join(dir, LEGACY_SECRETS_FILE), '{broken-legacy')
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)

      const reopened = storeAt(dir, protection)
      const status = reopened.getStatus()
      expectState(status, 'corrupt')
      expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
      expect(status.memoryOnly).toBe(true)
      expect(status.legacyBackup).toBe(true)
      expect(reopened.get('ch-1')).toBeNull()
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
      expect(readFileSync(join(dir, LEGACY_SECRETS_FILE), 'utf8')).toBe('{broken-legacy')
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(false)
      expect(existsSync(join(dir, MIGRATION_FILE))).toBe(false)
    })

    it('仅残留旧版 master.key（无旧版密文 secrets.json）且新版数据存在：校验新版并清理残留旧密钥', () => {
      const dir = tempDir()
      const protection = createProtection()
      const store = storeAt(dir, protection)
      store.set('ch-1', 'sk-v2')
      expectState(store.getStatus(), 'ready')
      // 清理阶段可能只删掉了旧 secrets.json 而残留旧 master.key；旧版业务数据不存在。
      writeFileSync(join(dir, LEGACY_MASTER_KEY_FILE), randomBytes(32))
      unlinkSync(join(dir, CREDENTIAL_POINTER_FILE))

      const reopened = storeAt(dir, protection)
      expectState(reopened.getStatus(), 'ready')
      expect(reopened.getStatus().activeVersion).toBe('v2')
      expect(reopened.getStatus().legacyBackup).toBe(false)
      expect(reopened.get('ch-1')).toBe('sk-v2')
      expect(existsSync(join(dir, CREDENTIAL_POINTER_FILE))).toBe(true)
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
    })

    it('仅存在旧版数据（无新版数据文件）：仍执行正常迁移并清理旧文件', () => {
      const dir = tempDir()
      const protection = createProtection()
      writeLegacy(dir, values)
      expect(existsSync(join(dir, CREDENTIAL_DATA_FILE))).toBe(false)

      const store = storeAt(dir, protection)
      expectState(store.getStatus(), 'ready')
      expect(store.getStatus().legacyBackup).toBe(false)
      for (const [id, value] of Object.entries(values)) expect(store.get(id)).toBe(value)
      expect(readJson(join(dir, MIGRATION_FILE))).toMatchObject({ state: 'committed' })
      expect(existsSync(join(dir, LEGACY_MASTER_KEY_FILE))).toBe(false)
      expect(existsSync(join(dir, LEGACY_SECRETS_FILE))).toBe(false)
      expect(storeAt(dir, protection).get('ch-1')).toBe('sk-legacy-1')
    })

    it('异常状态下反复重启与 retry 幂等：不改写任何文件、不生成新密钥、会话写入不落盘', () => {
      const dir = tempDir()
      const protection = createProtection()
      legacyAndV2WithoutAuthority(dir, protection, (store) => {
        store.delete('ch-1')
      })
      const before = snapshotFiles(dir, ALL_CREDENTIAL_FILES)
      const registryBefore = registryKeys(dir)

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const reopened = storeAt(dir, protection)
        const status = reopened.getStatus()
        expectState(status, 'corrupt')
        expect(status.message).toContain('CREDENTIAL_MIGRATION_FAILED')
        expect(status.memoryOnly).toBe(true)
        expect(reopened.get('ch-1')).toBeNull()
        expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
        expect(registryKeys(dir)).toEqual(registryBefore)

        for (let retryAttempt = 0; retryAttempt < 2; retryAttempt += 1) {
          expectState(reopened.retry(), 'corrupt')
          expect(reopened.get('ch-1')).toBeNull()
          expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
        }

        // 异常保护期间的新建/删除仅在本会话内存中有效，不写盘、不覆盖恢复材料。
        reopened.set('ch-session', 'sk-session-only')
        reopened.delete('ch-2')
        expect(reopened.get('ch-session')).toBe('sk-session-only')
        expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
        expect(storeAt(dir, protection).get('ch-session')).toBeNull()
      }
      expect(snapshotFiles(dir, ALL_CREDENTIAL_FILES)).toEqual(before)
    })
  })
})
