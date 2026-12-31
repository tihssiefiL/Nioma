import { setFixtureMode } from '../../test-permissions'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EncryptedAppendLog } from './encrypted-append-store'
import { EncryptedSessionLogStorage, SessionStorageError } from './encrypted-session-log-storage'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import { fixturePath, spawnFixture } from './fixture-runtime'

/**
 * G1–G15：会话存在性标记与初始化一致性（第十九轮 P0-2）。
 *
 * 核心不变量：
 * - 标记写入失败时 appendEvent 不得报告成功，也不留下日志；
 * - 标记/pending/日志之间任意中断可恢复，但绝不把已有会话误判为空/fresh；
 * - 已提交记录不被回滚；激活失败后不复用未完成实例；
 * - 标记丢失时还有注册表与会话元数据作为第二存在性证据。
 */

const tempDirs: string[] = []
const chmodRestores: Array<() => void> = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-marker-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const restore of chmodRestores.splice(0).reverse()) {
    try {
      restore()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const KEYRING_ACCOUNT = 'marker-acct'
const NAMESPACE = 'marker-child'

interface Fx {
  dir: string
  rootDir: string
  dataDir: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  open: (options?: { knownSession?: (id: string) => boolean }) => {
    storage: EncryptedSessionLogStorage
    provider: FileKeyProvider
  }
}

function fixture(): Fx {
  const dir = tempDir()
  const rootDir = join(dir, 'sessions')
  const dataDir = join(dir, 'keys')
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring(KEYRING_ACCOUNT, rootKey)
  return {
    dir,
    rootDir,
    dataDir,
    rootKey,
    keyring,
    open: (options = {}) => {
      const provider = new FileKeyProvider({ dataDir, keyring, namespace: NAMESPACE })
      const storage = new EncryptedSessionLogStorage({
        rootDir,
        provider,
        ...(options.knownSession ? { knownSession: options.knownSession } : {}),
      })
      return { storage, provider }
    },
  }
}

function markerDir(fx: Fx): string {
  return join(fx.rootDir, '.session-generations')
}
function markerPath(fx: Fx, sessionId = 's1'): string {
  return join(markerDir(fx), `${encodeURIComponent(sessionId)}.json`)
}
function registryPath(fx: Fx): string {
  return join(fx.rootDir, '.session-generations', 'registry.jsonl')
}
function logPath(fx: Fx, sessionId = 's1'): string {
  return join(fx.rootDir, sessionId, 'events.append.enc')
}
function writePendingMarker(fx: Fx, sessionId = 's1'): void {
  mkdirSync(markerDir(fx), { recursive: true, mode: 0o700 })
  writeFileSync(
    markerPath(fx, sessionId),
    `${JSON.stringify({
      format: 'nioma-session-generation',
      version: 2,
      sessionId,
      state: 'pending',
      createdAt: Date.now(),
    })}\n`,
    'utf8',
  )
}

function errorCodeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof SessionStorageError) return error.code
    return `non-session:${(error as Error).message}`
  }
  return 'NO_ERROR'
}

describe('G1–G4 标记目录/写入/原子替换失败', () => {
  it('G1 标记目录不可创建：append 明确失败、不创建日志；恢复权限后可重试', () => {
    const fx = fixture()
    const { storage } = fx.open()
    mkdirSync(fx.rootDir, { recursive: true })
    setFixtureMode(fx.rootDir, 0o500)
    chmodRestores.push(() => setFixtureMode(fx.rootDir, 0o700))
    expect(errorCodeOf(() => storage.appendEvent('s1', { type: 'message/user', text: 'G1' }))).toBe(
      'SESSION_MARKER_WRITE_FAILED',
    )
    expect(existsSync(logPath(fx))).toBe(false)
    storage.close()
    setFixtureMode(fx.rootDir, 0o700)
    const retry = fx.open()
    retry.storage.appendEvent('s1', { type: 'message/user', text: 'G1' })
    expect(retry.storage.readText('s1')).toContain('G1')
    retry.storage.close()
  })

  it('G2 标记目录被普通文件占用：append 失败、read 不返回 null/fresh', () => {
    const fx = fixture()
    mkdirSync(fx.rootDir, { recursive: true })
    writeFileSync(markerDir(fx), 'occupied', 'utf8')
    const { storage } = fx.open()
    expect(errorCodeOf(() => storage.appendEvent('s1', { type: 'message/user', text: 'G2' }))).toBe(
      'SESSION_MARKER_UNAVAILABLE',
    )
    expect(errorCodeOf(() => storage.readText('s1'))).toBe('SESSION_MARKER_UNAVAILABLE')
    expect(storage.getSessionHealth('s1').state).toBe('unavailable')
    expect(existsSync(logPath(fx))).toBe(false)
    storage.close()
  })

  it('G3 标记写入失败：append 不成功、没有日志文件；连续重试仍失败直到条件恢复', () => {
    const fx = fixture()
    mkdirSync(markerDir(fx), { recursive: true })
    setFixtureMode(markerDir(fx), 0o500)
    chmodRestores.push(() => setFixtureMode(markerDir(fx), 0o700))
    const { storage } = fx.open()
    for (let i = 0; i < 3; i += 1) {
      expect(errorCodeOf(() => storage.appendEvent('s1', { type: 'message/user', text: 'G3' }))).toBe(
        'SESSION_MARKER_WRITE_FAILED',
      )
      expect(storage.getDiagnostics().openWriteLogs).toBe(0)
      expect(existsSync(logPath(fx))).toBe(false)
    }
    storage.close()
    setFixtureMode(markerDir(fx), 0o700)
    const retry = fx.open()
    retry.storage.appendEvent('s1', { type: 'message/user', text: 'G3' })
    expect(retry.storage.readText('s1')).toContain('G3')
    retry.storage.close()
  })

  it('G4 标记原子替换（激活）失败：已提交记录不回滚、不复用未完成实例、重试可修复', () => {
    const fx = fixture()
    const first = fx.open()
    // 先创建密钥（注册表写入不受后续目录权限影响）。
    first.provider.getOrCreateKey('session-events', { create: true })
    writePendingMarker(fx)
    setFixtureMode(markerDir(fx), 0o500)
    chmodRestores.push(() => setFixtureMode(markerDir(fx), 0o700))
    first.storage.appendEvent('s1', { type: 'message/user', text: 'G4_COMMITTED' })
    expect(existsSync(logPath(fx))).toBe(true)
    const diagnostics = first.storage.getDiagnostics()
    expect(diagnostics.pendingActivations).toBe(1)
    expect(diagnostics.markerErrors.length).toBeGreaterThan(0)
    expect(diagnostics.openWriteLogs).toBe(0)
    // 记录已提交且可读（不是空会话），标记仍为 pending。
    expect(first.storage.readText('s1')).toContain('G4_COMMITTED')
    first.storage.close()
    setFixtureMode(markerDir(fx), 0o700)
    const retry = fx.open()
    retry.storage.appendEvent('s1', { type: 'message/user', text: 'G4_SECOND' })
    const marker = JSON.parse(readFileSync(markerPath(fx), 'utf8'))
    expect(marker.state).toBe('active')
    expect(retry.storage.readText('s1')).toContain('G4_COMMITTED')
    expect(retry.storage.readText('s1')).toContain('G4_SECOND')
    retry.storage.close()
  })
})

describe('G5–G9 初始化中断、部分成功与证据缺失', () => {
  it('G5 日志创建完成后进程退出（未激活标记）：不视为 fresh/空，重试可完成', () => {
    const fx = fixture()
    const { provider } = fx.open()
    writePendingMarker(fx)
    const raw = EncryptedAppendLog.open({
      filePath: logPath(fx),
      sessionId: 's1',
      provider,
      create: true,
    })
    raw.close()
    const reopened = fx.open()
    expect(errorCodeOf(() => reopened.storage.readText('s1'))).toBe('SESSION_INIT_INCOMPLETE')
    expect(reopened.storage.getSessionHealth('s1').state).toBe('incomplete')
    reopened.storage.appendEvent('s1', { type: 'message/user', text: 'G5_RETRY' })
    expect(reopened.storage.readText('s1')).toContain('G5_RETRY')
    expect(JSON.parse(readFileSync(markerPath(fx), 'utf8')).state).toBe('active')
    reopened.storage.close()
  })

  it('G6 标记创建完成后进程退出（无日志、无目录）：不是 fresh，append 重试完成初始化', () => {
    const fx = fixture()
    writePendingMarker(fx)
    const opened = fx.open()
    expect(errorCodeOf(() => opened.storage.readText('s1'))).toBe('SESSION_INIT_INCOMPLETE')
    expect(opened.storage.readTextResult('s1').state).toBe('incomplete')
    opened.storage.appendEvent('s1', { type: 'message/user', text: 'G6_RECOVER' })
    expect(opened.storage.readText('s1')).toContain('G6_RECOVER')
    expect(JSON.parse(readFileSync(markerPath(fx), 'utf8')).state).toBe('active')
    opened.storage.close()
  })

  it('G7 标记与日志均存在（active）：正常读取与追加', () => {
    const fx = fixture()
    const { storage } = fx.open()
    storage.appendEvent('s1', { type: 'message/user', text: 'G7_FIRST' })
    expect(JSON.parse(readFileSync(markerPath(fx), 'utf8')).state).toBe('active')
    storage.appendEvent('s1', { type: 'message/user', text: 'G7_SECOND' })
    const reopened = fx.open()
    const text = reopened.storage.readText('s1')
    expect(text).toContain('G7_FIRST')
    expect(text).toContain('G7_SECOND')
    reopened.storage.close()
    storage.close()
  })

  it('G8 标记存在、日志丢失：明确 missing，拒绝自动重建空日志', () => {
    const fx = fixture()
    const { storage } = fx.open()
    storage.appendEvent('s1', { type: 'message/user', text: 'G8_DATA' })
    storage.close()
    // 仅删日志文件
    unlinkSync(logPath(fx))
    const missingFile = fx.open()
    expect(errorCodeOf(() => missingFile.storage.readText('s1'))).toBe('SESSION_LOG_MISSING')
    expect(errorCodeOf(() => missingFile.storage.appendEvent('s1', { type: 'x' }))).toBe(
      'SESSION_LOG_MISSING',
    )
    expect(existsSync(logPath(fx))).toBe(false)
    missingFile.storage.close()
    // 删除整个会话目录（标记仍在）
    rmSync(join(fx.rootDir, 's1'), { recursive: true, force: true })
    const missingDir = fx.open()
    expect(errorCodeOf(() => missingDir.storage.readText('s1'))).toBe('SESSION_LOG_MISSING')
    expect(errorCodeOf(() => missingDir.storage.appendEvent('s1', { type: 'x' }))).toBe(
      'SESSION_LOG_MISSING',
    )
    missingDir.storage.close()
  })

  it('G9 日志存在、标记丢失：仍能读取且不视为 fresh；追加可自愈标记', () => {
    const fx = fixture()
    const first = fx.open()
    first.storage.appendEvent('s1', { type: 'message/user', text: 'G9_DATA' })
    first.storage.close()
    unlinkSync(markerPath(fx))
    unlinkSync(registryPath(fx))
    const reopened = fx.open()
    const health = reopened.storage.getSessionHealth('s1')
    expect(health.state).toBe('available')
    expect(reopened.storage.readText('s1')).toContain('G9_DATA')
    reopened.storage.appendEvent('s1', { type: 'message/user', text: 'G9_MORE' })
    const marker = JSON.parse(readFileSync(markerPath(fx), 'utf8'))
    expect(marker.state).toBe('active')
    expect(reopened.storage.readText('s1')).toContain('G9_MORE')
    reopened.storage.close()
  })
})

describe('G10–G13 第二存在性证据、损坏、不一致与恢复', () => {
  it('G10 标记和日志均丢失但会话元数据仍存在：判定 missing，绝不当作空会话', () => {
    const fx = fixture()
    let metadataExists = false
    const first = fx.open({ knownSession: (id) => metadataExists && id === 's1' })
    first.storage.appendEvent('s1', { type: 'message/user', text: 'G10_DATA' })
    first.storage.close()
    rmSync(join(fx.rootDir, 's1'), { recursive: true, force: true })
    unlinkSync(markerPath(fx))
    unlinkSync(registryPath(fx))
    metadataExists = true
    const reopened = fx.open({ knownSession: (id) => metadataExists && id === 's1' })
    expect(errorCodeOf(() => reopened.storage.readText('s1'))).toBe('SESSION_LOG_MISSING')
    expect(errorCodeOf(() => reopened.storage.appendEvent('s1', { type: 'x' }))).toBe(
      'SESSION_LOG_MISSING',
    )
    expect(reopened.storage.getSessionHealth('s1').state).toBe('missing')
    reopened.storage.close()
  })

  it('G11 标记内容损坏：报告 corrupted，拒绝读取和写入，不当作新会话', () => {
    const fx = fixture()
    mkdirSync(markerDir(fx), { recursive: true })
    writeFileSync(markerPath(fx), '{not-json', 'utf8')
    const { storage } = fx.open()
    expect(errorCodeOf(() => storage.readText('s1'))).toBe('SESSION_MARKER_CORRUPT')
    expect(errorCodeOf(() => storage.appendEvent('s1', { type: 'x' }))).toBe('SESSION_MARKER_CORRUPT')
    expect(existsSync(logPath(fx))).toBe(false)
    expect(storage.getSessionHealth('s1').state).toBe('corrupted')
    storage.close()
  })

  it('G12 标记与 sessionId 不一致：报告 corrupted/mismatch，拒绝写入', () => {
    const fx = fixture()
    mkdirSync(markerDir(fx), { recursive: true })
    writeFileSync(
      markerPath(fx, 's1'),
      `${JSON.stringify({
        format: 'nioma-session-generation',
        version: 2,
        sessionId: 'other-session',
        state: 'active',
        createdAt: Date.now(),
      })}\n`,
      'utf8',
    )
    const { storage } = fx.open()
    expect(errorCodeOf(() => storage.readText('s1'))).toBe('SESSION_MARKER_CORRUPT')
    expect(errorCodeOf(() => storage.appendEvent('s1', { type: 'x' }))).toBe('SESSION_MARKER_CORRUPT')
    expect(existsSync(logPath(fx))).toBe(false)
    storage.close()
  })

  it('G13 恢复后再次追加：中断初始化恢复后连续追加与重开读取一致', () => {
    const fx = fixture()
    writePendingMarker(fx)
    const first = fx.open()
    first.storage.appendEvent('s1', { type: 'message/user', text: 'G13_A' })
    first.storage.close()
    const second = fx.open()
    second.storage.appendEvent('s1', { type: 'message/user', text: 'G13_B' })
    second.storage.close()
    const third = fx.open()
    const text = third.storage.readText('s1')
    expect(text).toContain('G13_A')
    expect(text).toContain('G13_B')
    expect(JSON.parse(readFileSync(markerPath(fx), 'utf8')).state).toBe('active')
    third.storage.close()
  })
})

describe('G14–G15 多进程首次创建与初始化失败重试', () => {
  it('G14 多进程同时首次创建会话：不损坏、不误判，重试后两边记录都在', { timeout: 45_000 }, async () => {
    const fx = fixture()
    mkdirSync(fx.dir, { recursive: true })
    const readyA = join(fx.dir, 'ready-a')
    const readyB = join(fx.dir, 'ready-b')
    const start = join(fx.dir, 'start')
    const args = (record: string, readyFile: string): Record<string, unknown> => ({
      rootDir: fx.rootDir,
      dataDir: fx.dataDir,
      keyringAccount: KEYRING_ACCOUNT,
      rootKeyHex: fx.rootKey.toString('hex'),
      sessionId: 's1',
      record: { type: 'message/user', text: record },
      barrier: { readyFile, startFile: start },
    })
    // 共享协议使用无扩展名的导入。只打包一次，两个进程仍由原运行时独立执行。
    const entry = join(tempDir(), 'marker-child.cjs')
    execFileSync(process.env.NIOMA_BUN_BINARY || 'bun', [
      'build', fixturePath('marker-child.ts'), '--target=node', '--format=cjs', '--outfile', entry,
    ], { timeout: 10_000 })
    const collect = (fixtureArgs: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const { child } = spawnFixture(entry, [fixtureArgs])
      return new Promise((resolve, reject) => {
        let stdout = ''
        let stderr = ''
        child.stdout?.on('data', (chunk) => {
          stdout += String(chunk)
        })
        child.stderr?.on('data', (chunk) => {
          stderr += String(chunk)
        })
        child.on('error', reject)
        child.on('close', (code) => {
          try {
            resolve(JSON.parse(stdout) as Record<string, unknown>)
          } catch {
            reject(new Error(`子进程输出不可解析 code=${String(code)} stderr=${stderr.slice(-1000)}`))
          }
        })
      })
    }
    let exitedEarly = false
    const startChild = (record: string, ready: string) =>
      collect(args(record, ready)).finally(() => { exitedEarly = true })
    const children = Promise.allSettled([startChild('G14_A', readyA), startChild('G14_B', readyB)])
    // 启动失败时立即解除屏障，等两个子进程都关闭后再清理测试目录。
    const deadline = Date.now() + 20_000
    while (!exitedEarly && (!existsSync(readyA) || !existsSync(readyB)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const bothReady = !exitedEarly && existsSync(readyA) && existsSync(readyB)
    writeFileSync(start, 'go')
    const [a, b] = await children
    if (a.status === 'rejected') throw a.reason
    if (b.status === 'rejected') throw b.reason
    expect(bothReady, '两个子进程必须同时到达屏障').toBe(true)
    const outA = a.value
    const outB = b.value
    const failures = [outA, outB].filter((out) => out.ok !== true)
    // 失败只能是明确的可重试竞争（日志写锁 LOCKED 或密钥注册表忙 KEY_UNAVAILABLE），
    // 不允许出现数据损坏或静默成功。
    for (const failure of failures) {
      expect(['LOCKED', 'KEY_UNAVAILABLE']).toContain((failure.error as { code?: string }).code)
    }
    // 对失败方重试追加。
    const { storage } = fx.open()
    if (outA.ok !== true) storage.appendEvent('s1', { type: 'message/user', text: 'G14_A' })
    if (outB.ok !== true) storage.appendEvent('s1', { type: 'message/user', text: 'G14_B' })
    const text = storage.readText('s1')
    expect(text).toContain('G14_A')
    expect(text).toContain('G14_B')
    expect(JSON.parse(readFileSync(markerPath(fx), 'utf8')).state).toBe('active')
    storage.close()
  })

  it('G15 初始化失败后重复尝试：不缓存失败实例，条件恢复后可继续且无半截文件', () => {
    const fx = fixture()
    mkdirSync(fx.rootDir, { recursive: true })
    writeFileSync(markerDir(fx), 'occupied', 'utf8')
    const { storage } = fx.open()
    for (let i = 0; i < 4; i += 1) {
      expect(errorCodeOf(() => storage.appendEvent('s1', { type: 'x' }))).toBe(
        'SESSION_MARKER_UNAVAILABLE',
      )
      const diag = storage.getDiagnostics()
      expect(diag.openWriteLogs).toBe(0)
      expect(diag.pendingActivations).toBe(0)
    }
    expect(existsSync(logPath(fx))).toBe(false)
    storage.close()
    unlinkSync(markerDir(fx))
    const retry = fx.open()
    retry.storage.appendEvent('s1', { type: 'message/user', text: 'G15_OK' })
    expect(retry.storage.readText('s1')).toContain('G15_OK')
    expect(JSON.parse(readFileSync(markerPath(fx), 'utf8')).state).toBe('active')
    retry.storage.close()
  })
})
