import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  IrohIdentityLockedError,
  acquireIrohIdentityLock,
  endpointIdOfSecret,
} from './iroh-identity-lock'
import { RemoteConfigStore } from './remote-config-store'

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('iroh identity lock', () => {
  it('derives a stable 64-hex endpoint id from the 32-byte seed', () => {
    const secret = Buffer.alloc(32, 3)
    const id = endpointIdOfSecret(secret)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(endpointIdOfSecret(secret)).toBe(id)
    expect(endpointIdOfSecret(Buffer.alloc(32, 4))).not.toBe(id)
    expect(() => endpointIdOfSecret(Buffer.alloc(16, 1))).toThrow()
  })

  it('lets only one live process hold an identity and releases on demand', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-identity-lock-'))
    const endpointId = endpointIdOfSecret(Buffer.alloc(32, 5))
    const first = acquireIrohIdentityLock(endpointId, { dir })
    // 另一个进程（当前测试进程视为存活持有者）不能再获取同一身份。
    expect(() => acquireIrohIdentityLock(endpointId, { dir, pid: process.pid + 1 })).toThrow(
      IrohIdentityLockedError,
    )
    // 错误信息包含持有者 PID 与处理办法。
    try {
      acquireIrohIdentityLock(endpointId, { dir, pid: process.pid + 1 })
    } catch (error) {
      expect(error).toBeInstanceOf(IrohIdentityLockedError)
      expect((error as IrohIdentityLockedError).pid).toBe(process.pid)
      expect((error as Error).message).toContain('另一个 Nioma 实例')
    }
    first.release()
    const again = acquireIrohIdentityLock(endpointId, { dir, pid: process.pid + 1 })
    again.release()
  })

  it('cleans up a stale lock left by a dead process and tolerates a corrupt lock file', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-identity-lock-'))
    const endpointId = endpointIdOfSecret(Buffer.alloc(32, 6))
    const file = join(dir, `iroh-${endpointId.slice(0, 32)}.lock`)
    writeFileSync(file, JSON.stringify({ pid: 2_000_000_000, endpointId }))
    const lock = acquireIrohIdentityLock(endpointId, { dir })
    expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(process.pid)
    lock.release()
    writeFileSync(file, 'not-json')
    const next = acquireIrohIdentityLock(endpointId, { dir })
    next.release()
  })

  it('keeps different identities independent', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-identity-lock-'))
    const a = acquireIrohIdentityLock(endpointIdOfSecret(Buffer.alloc(32, 7)), { dir })
    const b = acquireIrohIdentityLock(endpointIdOfSecret(Buffer.alloc(32, 8)), { dir })
    a.release()
    b.release()
  })
})

describe('remote config store cross-process refresh', () => {
  it('reloads when another instance (same config dir) pairs or revokes a device', async () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-config-refresh-'))
    const file = join(dir, 'remote-config.json')
    const a = new RemoteConfigStore(file)
    const b = new RemoteConfigStore(file)
    a.saveConfig({ enabled: true })
    expect(b.getConfig().enabled).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 10))
    a.addDevice({
      id: 'rd-1',
      name: '手机 A',
      publicKey: 'pk',
      fingerprint: 'fp',
      createdAt: 1,
    })
    expect(b.getDevice('rd-1')?.name).toBe('手机 A')
    expect(b.listDevices()).toHaveLength(1)

    await new Promise((resolve) => setTimeout(resolve, 10))
    b.revokeDevice('rd-1')
    expect(a.listDevices()).toHaveLength(0)
    expect(a.getDevice('rd-1')).toBeUndefined()
  })
})
