import { setFixtureMode } from './test-permissions'
import { spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  STARTUP_MUTEX_DIR,
  requestSerializedSingleInstanceLock,
} from './single-instance'

const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) {
    // 权限类故障注入后恢复可清理状态。
    try {
      setFixtureMode(dir, 0o755)
    } catch {
      // 目录可能已被清理。
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-single-instance-unit-'))
  created.push(dir)
  return dir
}

const SINGLE_INSTANCE_MODULE_URL = pathToFileURL(
  resolve('apps/desktop/src/main/single-instance.ts'),
).href

/**
 * 独立子进程执行被测函数：可能无限循环的同步代码用外部超时保护，
 * 避免整个 Vitest 进程被卡死。
 */
const CHILD_RUNNER = `
import { existsSync, writeFileSync } from 'node:fs'
const { requestSerializedSingleInstanceLock } = await import(process.env.NIOMA_SI_MODULE)
const dir = process.env.NIOMA_SI_DIR
const timeoutMs = Number(process.env.NIOMA_SI_TIMEOUT ?? '50')
const scenario = process.env.NIOMA_SI_SCENARIO ?? 'basic'
let called = 0
let probeCalls = 0
const app = {
  requestSingleInstanceLock: () => {
    called += 1
    if (scenario === 'concurrent') {
      const marker = process.env.NIOMA_SI_MARKER
      if (existsSync(marker)) return false
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      try {
        writeFileSync(marker, process.env.NIOMA_SI_ID ?? String(process.pid), { flag: 'wx' })
        return true
      } catch {
        return false
      }
    }
    return true
  },
}
const options = { timeoutMs }
if (scenario === 'lstat-fail') {
  options.hooks = {
    lstatLock: () => {
      probeCalls += 1
      const error = new Error('EIO: persistent lstat failure')
      error.code = 'EIO'
      throw error
    },
  }
}
const started = performance.now()
try {
  const got = requestSerializedSingleInstanceLock(app, dir, options)
  console.log(JSON.stringify({ outcome: 'returned', got, called, probeCalls, elapsedMs: performance.now() - started }))
} catch (error) {
  console.log(JSON.stringify({ outcome: 'threw', message: String(error && error.message ? error.message : error), called, probeCalls, elapsedMs: performance.now() - started }))
}
`

interface ChildOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  elapsedMs: number
  timedOut: boolean
}

interface ChildReport {
  outcome: 'returned' | 'threw'
  got?: boolean
  called: number
  probeCalls: number
  elapsedMs: number
  message?: string
}

function runSerializedChild(
  env: Record<string, string>,
  externalTimeoutMs = 900,
): Promise<ChildOutcome> {
  return new Promise((resolvePromise) => {
    const started = performance.now()
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD_RUNNER], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, externalTimeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({
        code,
        signal,
        stdout,
        stderr,
        elapsedMs: performance.now() - started,
        timedOut,
      })
    })
  })
}

function parseChildReport(outcome: ChildOutcome): ChildReport {
  const line = outcome.stdout
    .split('\n')
    .map((item) => item.trim())
    .filter((item) => item.startsWith('{'))
    .at(-1)
  expect(line, `子进程未输出结果（timedOut=${outcome.timedOut}, stderr=${outcome.stderr}）`).toBeTruthy()
  return JSON.parse(line!) as ChildReport
}

function childEnv(
  dir: string,
  scenario: string,
  timeoutMs: number,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    NIOMA_SI_MODULE: SINGLE_INSTANCE_MODULE_URL,
    NIOMA_SI_DIR: dir,
    NIOMA_SI_SCENARIO: scenario,
    NIOMA_SI_TIMEOUT: String(timeoutMs),
    ...extra,
  }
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

  it('遗留锁目录（无 owner.pid 且已超过陈旧阈值）可回收', () => {
    const userData = tempUserData()
    const lockDir = join(userData, STARTUP_MUTEX_DIR)
    mkdirSync(lockDir)
    const past = new Date(Date.now() - 10_000)
    utimesSync(lockDir, past, past)
    const got = requestSerializedSingleInstanceLock(
      { requestSingleInstanceLock: () => true },
      userData,
      { timeoutMs: 300 },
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

  it('锁路径为普通文件：安全失败，不删除或覆盖该文件，不调用 Electron 锁', () => {
    const userData = tempUserData()
    const lockPath = join(userData, STARTUP_MUTEX_DIR)
    writeFileSync(lockPath, 'not a lock directory')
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
        { timeoutMs: 50 },
      ),
    ).toThrow(/不是目录/)
    expect(called).toBe(false)
    expect(readFileSync(lockPath, 'utf8')).toBe('not a lock directory')
  })

  it('锁路径为失效符号链接：子进程在外部超时前由内部安全失败，不跟随也不删除链接与目标', async () => {
    const userData = tempUserData()
    const lockPath = join(userData, STARTUP_MUTEX_DIR)
    const missingTarget = join(userData, 'missing-target')
    symlinkSync(missingTarget, lockPath, 'dir')

    const outcome = await runSerializedChild(childEnv(userData, 'basic', 50), 900)
    expect(outcome.timedOut).toBe(false)
    const report = parseChildReport(outcome)
    expect(report.outcome).toBe('threw')
    expect(report.message).toContain('符号链接')
    expect(report.called).toBe(0)
    expect(report.elapsedMs).toBeLessThan(900)
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true)
    expect(existsSync(missingTarget)).toBe(false)
    expect(readdirSync(userData)).toEqual([STARTUP_MUTEX_DIR])
  })

  it('锁路径持续无法检查（lstat 持续失败）：内部超时生效，不无限重试，不调用 Electron 锁', async () => {
    const userData = tempUserData()
    mkdirSync(join(userData, STARTUP_MUTEX_DIR))

    const outcome = await runSerializedChild(childEnv(userData, 'lstat-fail', 50), 900)
    expect(outcome.timedOut).toBe(false)
    const report = parseChildReport(outcome)
    expect(report.outcome).toBe('threw')
    expect(report.message).toContain('等待单实例启动互斥超时')
    expect(report.called).toBe(0)
    // 确实经历多次退避重试，且由内部截止时间结束而不是外部杀进程。
    expect(report.probeCalls).toBeGreaterThan(1)
    expect(report.elapsedMs).toBeGreaterThanOrEqual(35)
    expect(report.elapsedMs).toBeLessThan(900)
    // 锁目录原样保留，未被误删。
    expect(existsSync(join(userData, STARTUP_MUTEX_DIR))).toBe(true)
  })

  it('遗留锁目录无法删除（锁目录自身只读，删除 owner.pid 即失败）：内部超时生效，保留现场，不调用 Electron 锁', async () => {
    const userData = tempUserData()
    const lockDir = join(userData, STARTUP_MUTEX_DIR)
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'owner.pid'), '2147483647', 'utf8')
    // 锁目录自身只读：递归删除在移除 owner.pid 时立即失败，锁目录仍然原样存在。
    if (process.platform === 'win32') setFixtureMode(join(lockDir, 'owner.pid'), 0o400)
    setFixtureMode(lockDir, 0o555)
    try {
      const outcome = await runSerializedChild(childEnv(userData, 'basic', 50), 900)
      expect(outcome.timedOut).toBe(false)
      const report = parseChildReport(outcome)
      expect(report.outcome).toBe('threw')
      expect(report.message).toContain('等待单实例启动互斥超时')
      expect(report.called).toBe(0)
      expect(report.elapsedMs).toBeGreaterThanOrEqual(35)
      expect(report.elapsedMs).toBeLessThan(900)
      // 无法删除时保留现场，不静默跳过互斥。
      expect(existsSync(lockDir)).toBe(true)
      expect(readFileSync(join(lockDir, 'owner.pid'), 'utf8')).toBe('2147483647')
    } finally {
      setFixtureMode(lockDir, 0o755)
      if (process.platform === 'win32') setFixtureMode(join(lockDir, 'owner.pid'), 0o600)
    }
  })

  it('活跃进程持有互斥时多次重试仍遵守超时：子进程内部抛错且不误删持有者锁', async () => {
    const userData = tempUserData()
    const lockDir = join(userData, STARTUP_MUTEX_DIR)
    mkdirSync(lockDir)
    // 父进程（当前测试进程）存活，子进程不得回收该锁。
    writeFileSync(join(lockDir, 'owner.pid'), String(process.pid), 'utf8')
    const ownerBefore = readFileSync(join(lockDir, 'owner.pid'), 'utf8')

    const outcome = await runSerializedChild(childEnv(userData, 'basic', 60), 900)
    expect(outcome.timedOut).toBe(false)
    const report = parseChildReport(outcome)
    expect(report.outcome).toBe('threw')
    expect(report.message).toContain('等待单实例启动互斥超时')
    expect(report.called).toBe(0)
    expect(report.elapsedMs).toBeGreaterThanOrEqual(45)
    expect(report.elapsedMs).toBeLessThan(900)
    expect(readFileSync(join(lockDir, 'owner.pid'), 'utf8')).toBe(ownerBefore)
    expect(existsSync(lockDir)).toBe(true)
  })

  it('正常并发启动：互斥串行化后只有一个业务写入者获得锁', async () => {
    const userData = tempUserData()
    const marker = join(userData, 'winner.marker')
    const children = Array.from({ length: 6 }, (_, index) =>
      runSerializedChild(
        childEnv(userData, 'concurrent', 3000, {
          NIOMA_SI_MARKER: marker,
          NIOMA_SI_ID: `child-${index}`,
        }),
        6000,
      ),
    )
    const outcomes = await Promise.all(children)
    const reports = outcomes.map((outcome) => {
      expect(outcome.timedOut).toBe(false)
      return parseChildReport(outcome)
    })
    expect(reports.every((report) => report.outcome === 'returned')).toBe(true)
    expect(reports.every((report) => report.called === 1)).toBe(true)
    expect(reports.filter((report) => report.got === true)).toHaveLength(1)
    expect(existsSync(marker)).toBe(true)
    expect(existsSync(join(userData, STARTUP_MUTEX_DIR))).toBe(false)
  })
})
