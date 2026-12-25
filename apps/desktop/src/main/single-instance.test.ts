import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  STARTUP_MUTEX_DIR,
  requestSerializedSingleInstanceLock,
} from './single-instance'

const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-single-instance-unit-'))
  created.push(dir)
  return dir
}

describe('requestSerializedSingleInstanceLock', () => {
  it('调用 Electron 单实例锁期间持有串行互斥目录，返回后清理', () => {
    const userData = tempUserData()
    let sawMutex = false
    let sawOwner = ''
    const got = requestSerializedSingleInstanceLock(
      {
        requestSingleInstanceLock: () => {
          sawMutex = existsSync(join(userData, STARTUP_MUTEX_DIR))
          sawOwner = readFileSync(join(userData, STARTUP_MUTEX_DIR, 'owner.pid'), 'utf8')
          return true
        },
      },
      userData,
    )
    expect(got).toBe(true)
    expect(sawMutex).toBe(true)
    expect(sawOwner).toBe(String(process.pid))
    expect(existsSync(join(userData, STARTUP_MUTEX_DIR))).toBe(false)
  })

  it('Electron 返回 false 时同样释放互斥目录并返回 false', () => {
    const userData = tempUserData()
    const got = requestSerializedSingleInstanceLock(
      { requestSingleInstanceLock: () => false },
      userData,
    )
    expect(got).toBe(false)
    expect(existsSync(join(userData, STARTUP_MUTEX_DIR))).toBe(false)
  })

  it('持有者进程已死：清理失效互斥并继续，不被遗留锁永久阻塞', () => {
    const userData = tempUserData()
    const lockDir = join(userData, STARTUP_MUTEX_DIR)
    mkdirSync(lockDir)
    // 极大 PID 在当前系统不存在（ESRCH）。
    writeFileSync(join(lockDir, 'owner.pid'), '2147483647', 'utf8')
    const got = requestSerializedSingleInstanceLock(
      { requestSingleInstanceLock: () => true },
      userData,
    )
    expect(got).toBe(true)
    expect(existsSync(lockDir)).toBe(false)
  })

  it('持有者为存活进程：等待超时显式抛错，不静默退回新锁作用域', () => {
    const userData = tempUserData()
    const lockDir = join(userData, STARTUP_MUTEX_DIR)
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'owner.pid'), String(process.pid), 'utf8')
    let called = false
    expect(() =>
      requestSerializedSingleInstanceLock(
        {
          requestSingleInstanceLock: () => {
            called = true
            return true
          },
        },
        userData,
        { timeoutMs: 40 },
      ),
    ).toThrow(/等待单实例启动互斥超时/)
    expect(called).toBe(false)
  })
})
