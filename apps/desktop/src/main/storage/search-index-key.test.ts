import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CREDENTIAL_KEY_REGISTRY_FILE, type SafeStorageAdapter } from './credential-store'
import { INDEX_KEY_ENTRY, SearchIndexKeyStore } from './search-index-key'

interface TestProtection {
  adapter: SafeStorageAdapter
  state: { available: boolean; locked: boolean; backend: string }
}

function createProtection(
  options: { available?: boolean; locked?: boolean; backend?: string; systemKey?: Buffer } = {},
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
  const dir = mkdtempSync(join(tmpdir(), 'nioma-index-key-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function readRegistry(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')) as Record<
    string,
    unknown
  >
}

describe('SearchIndexKeyStore', () => {
  it('creates keys.index while preserving existing credentials key entries', () => {
    const dir = tempDir()
    const protection = createProtection()
    const credentialsEntry = {
      purpose: 'credentials',
      keyId: 'cred-key',
      keyVersion: 1,
      algorithm: 'aes-256-gcm',
      protection: 'safeStorage',
      wrappedKey: 'AAAA',
      createdAt: 1,
    }
    writeFileSync(
      join(dir, CREDENTIAL_KEY_REGISTRY_FILE),
      JSON.stringify({ version: 1, keys: { credentials: credentialsEntry } }),
      'utf8',
    )
    const store = new SearchIndexKeyStore({ dir, protection: protection.adapter, platform: 'darwin' })

    const created = store.create()
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.key.length).toBe(32)

    const registry = readRegistry(dir)
    expect(registry.version).toBe(1)
    const keys = registry.keys as Record<string, unknown>
    expect(keys.credentials).toEqual(credentialsEntry)
    const entry = keys[INDEX_KEY_ENTRY] as Record<string, unknown>
    expect(entry).toMatchObject({
      purpose: 'index',
      keyId: created.keyId,
      keyVersion: 1,
      protection: 'safeStorage',
    })
    expect(typeof entry.wrappedKey).toBe('string')
    // 落盘的只是系统保护包装后的密文，不含明文密钥。
    expect(JSON.stringify(entry)).not.toContain(created.key.toString('base64'))

    const loaded = store.load()
    expect(loaded.status).toBe('ok')
    if (loaded.status !== 'ok') return
    expect(loaded.key.equals(created.key)).toBe(true)
    expect(loaded.keyId).toBe(created.keyId)
  })

  it('refuses to create a key when system protection is unavailable (basic_text)', () => {
    const dir = tempDir()
    const protection = createProtection({ backend: 'basic_text' })
    const store = new SearchIndexKeyStore({ dir, protection: protection.adapter, platform: 'linux' })

    expect(store.availability()).toEqual({ available: false, backend: 'basic_text' })
    expect(store.load()).toEqual({ status: 'unavailable', backend: 'basic_text' })
    expect(store.create()).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)
  })

  it('reports missing without writing any file', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = new SearchIndexKeyStore({ dir, protection: protection.adapter, platform: 'darwin' })

    expect(store.load()).toEqual({ status: 'missing' })
    expect(existsSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)
  })

  it('reports unreadable when the wrapped key cannot be unwrapped and never overwrites', () => {
    const dir = tempDir()
    const protection = createProtection()
    const store = new SearchIndexKeyStore({ dir, protection: protection.adapter, platform: 'darwin' })
    const created = store.create()
    expect(created.ok).toBe(true)

    // 换一把「系统密钥」（相当于换机器 / 系统账户）后解不开。
    const other = createProtection()
    const otherStore = new SearchIndexKeyStore({ dir, protection: other.adapter, platform: 'darwin' })
    expect(otherStore.load()).toMatchObject({ status: 'unreadable' })

    // 密钥环锁定：同样不解开也不覆盖。
    protection.state.locked = true
    expect(store.load()).toMatchObject({ status: 'unreadable' })
    protection.state.locked = false

    // 结构损坏：load 报 unreadable，create 拒绝写入并保留原文件。
    const raw = readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')
    writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), '{ not json', 'utf8')
    const corruptedStore = new SearchIndexKeyStore({
      dir,
      protection: protection.adapter,
      platform: 'darwin',
    })
    expect(corruptedStore.load()).toMatchObject({ status: 'unreadable' })
    expect(corruptedStore.create()).toMatchObject({ ok: false, reason: 'unreadable' })
    expect(readFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), 'utf8')).toBe('{ not json')

    writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), raw, 'utf8')
    expect(store.load().status).toBe('ok')
  })

  it('rotates the key on create while keeping other purposes intact', () => {
    const dir = tempDir()
    const protection = createProtection({ backend: 'gnome_libsecret' })
    const store = new SearchIndexKeyStore({
      dir,
      protection: protection.adapter,
      platform: 'linux',
    })
    const first = store.create()
    expect(first.ok).toBe(true)
    if (!first.ok) return

    // 写入一个 credentials 条目后再次 create，只替换 keys.index。
    const registry = readRegistry(dir)
    const keys = registry.keys as Record<string, unknown>
    keys.credentials = { purpose: 'credentials', keyId: 'cred-1' }
    writeFileSync(join(dir, CREDENTIAL_KEY_REGISTRY_FILE), JSON.stringify(registry), 'utf8')

    const second = store.create()
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.keyId).not.toBe(first.keyId)
    expect(second.key.equals(first.key)).toBe(false)

    const after = readRegistry(dir)
    const afterKeys = after.keys as Record<string, unknown>
    expect(afterKeys.credentials).toEqual({ purpose: 'credentials', keyId: 'cred-1' })
    expect((afterKeys[INDEX_KEY_ENTRY] as { keyId: string }).keyId).toBe(second.keyId)
  })
})
