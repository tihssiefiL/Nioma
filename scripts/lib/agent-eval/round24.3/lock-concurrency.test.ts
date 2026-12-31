/**
 * Round 24.2.3 并发安全锁：真实子进程并发测试。
 *
 * 覆盖：
 * 1) 同 runId 同路径并发启动；
 * 2) 同 runId 不同路径 / 不同 CWD 并发启动（规范化绑定唯一）；
 * 3) 不同 runId 正常并发；
 * 4) 创建锁过程中另一进程启动（无半写入锁窗口）；
 * 5) 多进程同时回收遗留锁；
 * 6) 锁损坏、空文件及 PID 失效；
 * 7) 持锁进程异常退出；
 * 8) 非持有者尝试释放锁。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, parseRealEvalConfig } from './config'
import {
  acquireRunLock,
  inspectRunLock,
  releaseRunLock,
  resolveRunStatePaths,
  type RunStatePaths,
} from './checkpoint'

const here = dirname(fileURLToPath(import.meta.url))
const WORKER = join(here, 'lock-worker.ts')
const HOOK = join(here, 'ts-resolve-hook.mjs')
// Windows 上 Node 的 --import 只接受 file:// URL，不接受裸盘符路径。
const HOOK_URL = pathToFileURL(HOOK).href
const repoRoot = resolve(here, '../../../..')

const tmpDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r243-lock-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function pathsFor(stateDir: string, runId: string): RunStatePaths {
  return resolveRunStatePaths(stateDir, runId)
}

interface WorkerEvent {
  ok?: boolean
  event?: string
  pid?: number
  token?: string
  error?: string
  paths?: RunStatePaths
  cwd?: string
  lock?: { state?: string; pid?: number; token?: string; reason?: string }
}

interface WorkerResult {
  code: number | null
  events: WorkerEvent[]
  stderr: string
}

function runWorker(
  payload: Record<string, unknown>,
  options: { cwd?: string } = {},
): Promise<WorkerResult> {
  const isBun = typeof (process.versions as Record<string, string | undefined>).bun === 'string'
  const args = isBun
    ? [WORKER, JSON.stringify(payload)]
    : ['--import', HOOK_URL, WORKER, JSON.stringify(payload)]
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd ?? repoRoot,
      env: { ...process.env, NIOMA_EVAL_STATE_DIR: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', rejectPromise)
    child.on('close', (code) => {
      const events = stdout
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          try {
            return JSON.parse(line) as WorkerEvent
          } catch {
            return { error: line } as WorkerEvent
          }
        })
      resolvePromise({ code, events, stderr })
    })
  })
}

function acquiredEvents(result: WorkerResult): WorkerEvent[] {
  return result.events.filter((event) => event.ok === true && event.event === 'acquired')
}

function failureMessages(results: WorkerResult[]): string[] {
  return results.flatMap((result) =>
    result.events.filter((event) => event.ok === false).map((event) => event.error ?? ''),
  )
}

function writeLock(paths: RunStatePaths, payload: Record<string, unknown>): void {
  mkdirSync(paths.runDir, { recursive: true })
  writeFileSync(paths.lockPath, JSON.stringify(payload), 'utf8')
}

function deadLockPayload(
  paths: RunStatePaths,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    runId: paths.runId,
    token: 'dead-token',
    pid: 999999,
    host: hostname(),
    stateDir: paths.stateDir,
    acquiredAt: new Date().toISOString(),
    ...overrides,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 10))
  }
}

describe('Round 24.2.3 并发安全排他锁（真实子进程）', () => {
  it('同 runId 同路径并发启动：恰好一个进程持锁，其余被拒绝且不重复消费预算', async () => {
    const stateDir = tempDir()
    const runId = 'same-run-same-path'
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        runWorker({ mode: 'acquire-once', stateDir, runId, holdMs: 400 }),
      ),
    )
    const acquired = results.flatMap(acquiredEvents)
    expect(acquired).toHaveLength(1)
    const failures = failureMessages(results)
    expect(failures).toHaveLength(4)
    for (const message of failures) {
      expect(message).toMatch(/已有进程持锁|禁止并发/)
    }
    // 所有进程都正常结束，锁最终被持有者释放
    expect(results.every((result) => result.code === 0)).toBe(true)
    expect(existsSync(pathsFor(stateDir, runId).lockPath)).toBe(false)
  })

  it('同 runId 不同路径 / 不同 CWD：规范化绑定唯一，更换 checkpoint 路径不能重新获取预算', async () => {
    const stateDir = tempDir()
    const runId = 'same-run-diff-path'
    const paths = pathsFor(stateDir, runId)

    // 不同工作目录解析同一 stateDir → 相同规范化路径
    const fromRepo = await runWorker({ mode: 'resolve-paths', stateDir, runId }, { cwd: repoRoot })
    const fromTmp = await runWorker({ mode: 'resolve-paths', stateDir, runId }, { cwd: stateDir })
    const resolvedRepo = fromRepo.events.find((event) => event.event === 'resolved')
    const resolvedTmp = fromTmp.events.find((event) => event.event === 'resolved')
    expect(resolvedRepo?.paths?.checkpointPath).toBe(paths.checkpointPath)
    expect(resolvedTmp?.paths?.checkpointPath).toBe(paths.checkpointPath)
    expect(resolvedRepo?.paths?.lockPath).toBe(paths.lockPath)
    expect(resolvedTmp?.paths?.lockPath).toBe(paths.lockPath)
    expect(resolvedRepo?.cwd).not.toBe(resolvedTmp?.cwd)

    // 自定义 checkpoint 路径（绝对或相对）必须被拒绝
    const otherDir = tempDir()
    expect(() =>
      parseRealEvalConfig(
        [
          '--state-dir',
          stateDir,
          '--run-id',
          runId,
          '--checkpoint',
          join(otherDir, 'checkpoint.json'),
        ],
        {},
      ),
    ).toThrow(ConfigError)
    expect(() =>
      parseRealEvalConfig(
        ['--state-dir', stateDir, '--run-id', runId, '--checkpoint', './elsewhere/checkpoint.json'],
        {},
      ),
    ).toThrow(/绑定|不允许多次|规范化|更换 checkpoint/)
    // 指向同一 checkpoint 的路径别名（./ 与 .. 段）应通过
    const alias = join(paths.runDir, '.', 'sub', '..', 'checkpoint.json')
    const parsedAlias = parseRealEvalConfig(
      ['--state-dir', stateDir, '--run-id', runId, '--checkpoint', alias],
      {},
    )
    expect(parsedAlias.config.checkpointPath).toBe(paths.checkpointPath)

    // 两个不同 CWD 的子进程用同一 runId 并发争抢：只有一个成功
    const raced = await Promise.all([
      runWorker({ mode: 'acquire-once', stateDir, runId, holdMs: 120 }, { cwd: repoRoot }),
      runWorker({ mode: 'acquire-once', stateDir, runId, holdMs: 120 }, { cwd: stateDir }),
    ])
    expect(raced.flatMap(acquiredEvents)).toHaveLength(1)
    expect(failureMessages(raced)[0]).toMatch(/已有进程持锁|禁止并发/)
  })

  it('不同 runId 正常并发：互不阻塞且锁路径隔离', async () => {
    const stateDir = tempDir()
    const results = await Promise.all([
      runWorker({ mode: 'acquire-once', stateDir, runId: 'run-a', holdMs: 120 }),
      runWorker({ mode: 'acquire-once', stateDir, runId: 'run-b', holdMs: 120 }),
    ])
    expect(results.flatMap(acquiredEvents)).toHaveLength(2)
    expect(failureMessages(results)).toHaveLength(0)
  })

  it('创建锁过程中另一进程启动：原子出现、无半写入窗口，观察到的锁状态只能是 absent/held', async () => {
    const stateDir = tempDir()
    const runId = 'create-race'
    const paths = pathsFor(stateDir, runId)
    const observed = new Set<string>()
    let polling = true
    const poller = (async () => {
      while (polling) {
        observed.add(inspectRunLock(paths).state)
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 2))
      }
    })()
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        new Promise<WorkerResult>((resolvePromise) => {
          setTimeout(() => {
            void runWorker({ mode: 'acquire-once', stateDir, runId, holdMs: 400 }).then(
              resolvePromise,
            )
          }, index * 4)
        }),
      ),
    )
    polling = false
    await poller
    expect(results.flatMap(acquiredEvents)).toHaveLength(1)
    expect(failureMessages(results).every((message) => /已有进程持锁|禁止并发/.test(message))).toBe(
      true,
    )
    expect(observed.has('unverifiable')).toBe(false)
    expect(observed.has('stale')).toBe(false)
    for (const state of observed) {
      expect(['absent', 'held']).toContain(state)
    }
  })

  it('多进程同时回收同一遗留锁：仅一个成功回收并持锁，其他等待后安全拒绝', async () => {
    const stateDir = tempDir()
    const runId = 'reclaim-race'
    const paths = pathsFor(stateDir, runId)
    writeLock(paths, deadLockPayload(paths))
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        runWorker({ mode: 'acquire-once', stateDir, runId, holdMs: 400 }),
      ),
    )
    expect(results.flatMap(acquiredEvents)).toHaveLength(1)
    const failures = failureMessages(results)
    expect(failures).toHaveLength(5)
    for (const message of failures) {
      expect(message).toMatch(/已有进程持锁|禁止并发/)
    }
    expect(existsSync(paths.reclaimGuardPath)).toBe(false)
    expect(existsSync(paths.lockPath)).toBe(false)
  })

  it('锁损坏 / 空文件 / PID 字段非法：无法确认失效时安全拒绝并保留现场；PID 失效可回收', async () => {
    const stateDir = tempDir()
    const runId = 'corrupt-lock'
    const paths = pathsFor(stateDir, runId)

    // 损坏 JSON
    mkdirSync(paths.runDir, { recursive: true })
    writeFileSync(paths.lockPath, '{not-json', 'utf8')
    await expect(acquireRunLock(paths, { maxAttempts: 1 })).rejects.toThrow(/无法确认|人工恢复/)
    expect(readFileSync(paths.lockPath, 'utf8')).toBe('{not-json')

    // 空文件
    writeFileSync(paths.lockPath, '', 'utf8')
    await expect(acquireRunLock(paths, { maxAttempts: 1 })).rejects.toThrow(/锁文件为空|人工恢复/)
    expect(readFileSync(paths.lockPath, 'utf8')).toBe('')

    // pid 字段非法
    writeLock(paths, deadLockPayload(paths, { pid: 'abc' }))
    await expect(acquireRunLock(paths, { maxAttempts: 1 })).rejects.toThrow(/pid 非法|人工恢复/)
    expect(JSON.parse(readFileSync(paths.lockPath, 'utf8')).pid).toBe('abc')

    // 其他主机持有的锁：无法确认存活，拒绝自动回收
    writeLock(paths, deadLockPayload(paths, { host: 'other-host.invalid' }))
    await expect(acquireRunLock(paths, { maxAttempts: 1 })).rejects.toThrow(/其他主机|人工恢复/)

    // PID 失效（同主机、格式合法、进程不存在）：可安全回收
    writeLock(paths, deadLockPayload(paths, { pid: 999999 }))
    const result = await runWorker({ mode: 'acquire-once', stateDir, runId, holdMs: 30 })
    expect(acquiredEvents(result)).toHaveLength(1)
    expect(existsSync(paths.lockPath)).toBe(false)
  })

  it('持锁进程异常退出：锁文件残留但 PID 已退出，后续进程安全回收', async () => {
    const stateDir = tempDir()
    const runId = 'crash-holder'
    const paths = pathsFor(stateDir, runId)
    const crashed = await runWorker({ mode: 'crash-hold', stateDir, runId })
    expect(crashed.code).toBe(7)
    const acquired = acquiredEvents(crashed)[0]
    expect(acquired?.pid).toBeTypeOf('number')
    expect(existsSync(paths.lockPath)).toBe(true)
    const inspected = inspectRunLock(paths)
    expect(inspected.state).toBe('stale')

    const lock = await acquireRunLock(paths)
    expect(lock.token).not.toBe(acquired?.token)
    releaseRunLock(lock)
    expect(existsSync(paths.lockPath)).toBe(false)
  })

  it('非持有者尝试释放锁：无法删除他人锁，持有者仍可正常释放', async () => {
    const stateDir = tempDir()
    const runId = 'non-holder-release'
    const paths = pathsFor(stateDir, runId)
    const holder = runWorker({ mode: 'acquire-hold', stateDir, runId, holdMs: 600 })
    await waitFor(() => existsSync(paths.lockPath))
    const holderToken = JSON.parse(readFileSync(paths.lockPath, 'utf8')).token as string
    const forged = await runWorker({ mode: 'release-forged', stateDir, runId })
    const forgedEvent = forged.events.find((event) => event.event === 'release-attempted')
    expect(forgedEvent?.ok).toBe(true)
    expect(forgedEvent?.lock?.state).toBe('held')
    expect(forgedEvent?.lock?.token).toBe(holderToken)
    expect(existsSync(paths.lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(paths.lockPath, 'utf8')).token).toBe(holderToken)

    const holderResult = await holder
    expect(acquiredEvents(holderResult)).toHaveLength(1)
    expect(existsSync(paths.lockPath)).toBe(false)
  })
})
