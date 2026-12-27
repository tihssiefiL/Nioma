import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EncryptedAppendLog } from './prototype/encrypted-append-store'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { EncryptedStore } from './prototype/encrypted-store'

/**
 * 第二十一轮：密钥生命周期与锁定策略验证。
 *
 * 区分并验证：
 * - 系统钥匙串暂时不可访问（locked/unavailable/denied）：下一次操作显式失败，
 *   不继续用内存缓存 DEK 静默读写；恢复可用后继续成功。
 * - 应用主动锁定/结束（close/invalidateKeyCache）：丢弃实例内缓存引用，重新打开
 *   必须经过 KeyProvider（钥匙串仍不可用则失败）。
 * - 进程退出：内存密钥随进程消失（以新 provider 实例模拟，无缓存可用）。
 * - 密钥撤销（retire）：已有写实例的下一次写入/读取被守卫拒绝，新实例解密失败。
 *
 * 边界：本测试不声称系统重新锁定后 GC 前内存副本被物理清零；只验证应用层
 * 不再把缓存密钥当作绕过钥匙串状态的凭据。
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-keylife-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function setup() {
  const dataDir = tempDir()
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring('keylife-acct', rootKey)
  const provider = new FileKeyProvider({ dataDir, keyring, namespace: 'keylife' })
  const filePath = join(dataDir, 'sessions', 's1', 'events.append.enc')
  const open = () =>
    EncryptedAppendLog.open({
      filePath,
      sessionId: 's1',
      provider,
      syncMode: 'each',
    })
  return { dataDir, keyring, provider, filePath, open }
}

describe('密钥生命周期与系统锁定策略（第二十一轮）', () => {
  it('FileKeyProvider 不缓存 DEK：锁定后 getKeyById/getOrCreateKey 均显式失败，解锁恢复', () => {
    const { keyring, provider } = setup()
    const key = provider.getOrCreateKey('p-life', { create: true })
    expect(provider.getKeyById(key.kid).key.equals(key.key)).toBe(true)
    for (const mode of ['locked', 'unavailable', 'denied'] as const) {
      keyring.setMode(mode)
      expect(() => provider.getKeyById(key.kid)).toThrow()
      expect(() => provider.getOrCreateKey('p-life', { create: false })).toThrow()
      keyring.setMode('available')
      expect(provider.getKeyById(key.kid).kid).toBe(key.kid)
    }
  })

  it('已缓存 DEK 的追加日志在系统钥匙串锁定后立即拒绝读写，恢复后继续且数据不丢', () => {
    const { keyring, filePath, open } = setup()
    const log = open()
    log.append({ sessionId: 's1', text: 'COMPONENT_KEY_LOCK_1' })
    const sizeBefore = statSync(filePath).size

    keyring.setMode('locked')
    expect(() => log.append({ sessionId: 's1', text: 'MUST_NOT_WRITE' })).toThrow()
    expect(statSync(filePath).size).toBe(sizeBefore)
    expect(() => log.readRange(0, log.info.recordCount).map((r) => r.record)).toThrow()
    // unavailable / denied 同样显式失败
    for (const mode of ['unavailable', 'denied'] as const) {
      keyring.setMode(mode)
      expect(() => log.append({ sessionId: 's1', text: 'MUST_NOT_WRITE' })).toThrow()
      expect(statSync(filePath).size).toBe(sizeBefore)
    }

    keyring.setMode('available')
    log.append({ sessionId: 's1', text: 'COMPONENT_KEY_LOCK_2' })
    const records = log.readRange(0, log.info.recordCount).map((r) => r.record).map((r) => (r as { text?: string }).text)
    expect(records).toEqual(['COMPONENT_KEY_LOCK_1', 'COMPONENT_KEY_LOCK_2'])
    log.close()
  })

  it('应用主动锁定/关闭丢弃缓存引用：重新打开必须重新经过 KeyProvider 与钥匙串状态', () => {
    const { keyring, provider, filePath, open } = setup()
    const log = open()
    log.append({ sessionId: 's1', text: 'APP_LOCK_1' })
    log.invalidateKeyCache()
    log.append({ sessionId: 's1', text: 'APP_LOCK_2' })
    log.close()
    expect(() => log.append({ sessionId: 's1', text: 'CLOSED' })).toThrow()

    keyring.setMode('locked')
    const lockedLog = open()
    expect(() => lockedLog.readRange(0, lockedLog.info.recordCount)).toThrow()
    lockedLog.close()
    // 只读打开后读取时显式失败
    keyring.setMode('available')
    const reader = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider, access: 'read' })
    keyring.setMode('locked')
    expect(() => reader.readRange(0, reader.info.recordCount)).toThrow()
    reader.close()
    keyring.setMode('available')
    const reopened = open()
    expect(
      reopened
        .readRange(0, reopened.info.recordCount)
        .map((r) => (r.record as { text?: string }).text),
    ).toEqual(['APP_LOCK_1', 'APP_LOCK_2'])
    reopened.close()
  })

  it('密钥撤销（retire）：已有写实例下一次写入被拒绝，新实例无法解密被撤销密钥的历史密文', () => {
    const { keyring, provider, open } = setup()
    const log = open()
    log.append({ sessionId: 's1', text: 'REVOKE_1' })
    const descriptor = provider.describe()
    const kid = descriptor.keys.find((k) => k.purpose === 'session-events')?.kid
    expect(kid).toBeTruthy()
    provider.retireKey(kid!)
    expect(() => log.append({ sessionId: 's1', text: 'REVOKE_2' })).toThrow()
    log.close()
    const reopened = open()
    expect(() => reopened.readRange(0, reopened.info.recordCount)).toThrow()
    // 未撤销用途仍可正常工作
    provider.getOrCreateKey('other', { create: true })
    const store = new EncryptedStore({ dir: join(tempDir(), 'x'), provider, purpose: 'other' })
    expect(() => store.writeJson('a.enc', { ok: true })).not.toThrow()
    void keyring
  })

  it('进程退出边界：内存密钥不跨实例共享，新 provider 仍受同一钥匙串与密钥注册表约束', () => {
    const { dataDir, keyring, provider, filePath, open } = setup()
    const log = open()
    log.append({ sessionId: 's1', text: 'EXIT_1' })
    log.close()
    // 模拟进程退出后新的 provider（无任何内存缓存）
    const next = new FileKeyProvider({ dataDir, keyring, namespace: 'keylife' })
    const nextLog = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider: next })
    expect(nextLog.readRange(0, nextLog.info.recordCount).map((r) => r.record).map((r) => (r as { text?: string }).text)).toEqual(['EXIT_1'])
    expect(provider.instanceId).toBe(next.instanceId)
  })
})
