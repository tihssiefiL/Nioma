/**
 * 第二十六轮：统一系统安全存储能力/健康状态模型测试。
 * 全部使用内存模拟的 SafeStorage/MockKeyring 与隔离目录，不访问真实系统钥匙串。
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SafeStorageAdapter } from './credential-store'
import {
  classifySystemKeyringHealth,
  evaluatePlatformKeyringStatus,
  type PlatformKeyringStatus,
} from './system-keyring-adapters'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState, writeStorageState } from './prototype/storage-state'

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

function protection(available: boolean, backend = 'keychain', throwText?: string): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(text),
    decryptString: (data) => data.toString('utf8'),
    getSelectedStorageBackend: () => {
      if (throwText) throw new Error(throwText)
      return backend
    },
  }
}

function statusFor(
  platform: NodeJS.Platform,
  available: boolean,
  backend: string,
  throwText?: string,
): PlatformKeyringStatus {
  return evaluatePlatformKeyringStatus({
    protection: protection(available, backend, throwText),
    platform,
  })
}

describe('round26 system keyring health model', () => {
  it('covers available / uninitialized / unavailable / locked / user-denied / insecure-backend / key-missing / identity-mismatch / recovery-needed', () => {
    const root = tempDir('nioma-r26-key-')
    const keyDir = join(root, 'keys')
    mkdirSync(keyDir)

    const okMac = classifySystemKeyringHealth({
      platformStatus: statusFor('darwin', true, 'keychain'),
      keyDir,
      storageRoot: root,
    })
    expect(okMac.state).toBe('uninitialized')
    expect(okMac.available).toBe(true)

    createInitialStorageState({
      rootDir: root,
      installationId: 'install-r26',
      now: () => 1_700_000_000_000,
    })
    const provider = new FileKeyProvider({
      dataDir: keyDir,
      keyring: new MockSystemKeyring('account-r26', randomBytes(32)),
      namespace: 'experiment',
    })
    provider.getOrCreateKey('storage', { create: true })
    const ready = classifySystemKeyringHealth({
      platformStatus: statusFor('darwin', true, 'keychain'),
      keyDir,
      storageRoot: root,
      provider: { describe: () => provider.describe() },
    })
    expect(ready.state).toBe('available')
    expect(ready.diagnostic.keyFilesPresent).toBe(true)
    expect(ready.diagnostic.keyCount).toBeGreaterThan(0)

    // 平台不可用（未锁定/未知）与锁定语义。
    expect(
      classifySystemKeyringHealth({
        platformStatus: statusFor('darwin', false, 'keychain'),
      }).state,
    ).toBe('locked')
    const deniedStatus: PlatformKeyringStatus = {
      ...statusFor('darwin', true, 'keychain'),
      available: false,
      code: 'KEY_DENIED',
      guidance: '用户拒绝了授权',
    }
    expect(
      classifySystemKeyringHealth({ platformStatus: deniedStatus }).state,
    ).toBe('user-denied')
    // 显式错误码覆盖：用户拒绝 / 密钥丢失 / 安装身份不一致。
    expect(
      classifySystemKeyringHealth({
        platformStatus: statusFor('darwin', true, 'keychain'),
        lastErrorCode: 'KEY_DENIED',
      }).state,
    ).toBe('user-denied')
    expect(
      classifySystemKeyringHealth({
        platformStatus: statusFor('darwin', true, 'keychain'),
        lastErrorCode: 'KEY_MISSING',
      }).state,
    ).toBe('key-missing')
    expect(
      classifySystemKeyringHealth({
        platformStatus: statusFor('darwin', true, 'keychain'),
        lastErrorCode: 'KEY_MISMATCH',
      }).state,
    ).toBe('identity-mismatch')

    // Linux 不安全后端：绝不识别为安全可用。
    const linuxBasic = classifySystemKeyringHealth({
      platformStatus: statusFor('linux', true, 'basic_text'),
    })
    expect(linuxBasic.state).toBe('insecure-backend')
    expect(linuxBasic.available).toBe(false)
    expect(linuxBasic.insecureBackend).toBe(true)
    const linuxUnknown = classifySystemKeyringHealth({
      platformStatus: statusFor('linux', true, 'unknown'),
    })
    expect(linuxUnknown.state).toBe('insecure-backend')
    // Linux 真实 Secret Service 后端。
    const linuxSecret = classifySystemKeyringHealth({
      platformStatus: statusFor('linux', true, 'gnome_libsecret'),
    })
    expect(linuxSecret.state).not.toBe('insecure-backend')
    // Windows DPAPI。
    const win = classifySystemKeyringHealth({
      platformStatus: statusFor('win32', true, 'dpapi'),
    })
    expect(win.backendId).toBe('windows-dpapi')

    // 有加密数据但密钥丢失 -> key-missing。
    const keyMissingRoot = tempDir('nioma-r26-keymissing-')
    createInitialStorageState({
      rootDir: keyMissingRoot,
      installationId: 'install-x',
      now: () => 1_700_000_000_000,
    })
    expect(
      classifySystemKeyringHealth({
        platformStatus: statusFor('darwin', true, 'keychain'),
        keyDir: join(keyMissingRoot, 'keys-empty'),
        storageRoot: keyMissingRoot,
      }).state,
    ).toBe('key-missing')

    // 状态文件损坏 -> recovery-needed。
    const corruptRoot = tempDir('nioma-r26-corrupt-')
    mkdirSync(join(corruptRoot, 'state'), { recursive: true })
    writeFileSync(join(corruptRoot, 'state', 'storage-state.json'), '{not-json')
    const corrupt = classifySystemKeyringHealth({
      platformStatus: statusFor('darwin', true, 'keychain'),
      storageRoot: corruptRoot,
    })
    expect(corrupt.state).toBe('recovery-needed')
    // writeStorageState 只用于确保状态写入路径可用（隔离目录）。
    writeStorageState(corruptRoot, {
      format: 'nioma-encrypted-storage-state',
      schemaVersion: 1,
      installationId: 'install-y',
      generation: 0,
      projectIndex: { initialized: false, schemaVersion: 1 },
      createdAt: 1,
      updatedAt: 1,
    })
  })
})
