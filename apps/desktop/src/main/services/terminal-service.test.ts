import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalEvent, TerminalRuntimeMethod, TerminalRuntimePayloadMap } from '@nioma/protocol'
import type { TerminalProfileEnvironment } from './terminal-profiles'
import {
  TerminalService,
  TerminalServiceError,
  type TerminalRuntime,
  type TerminalServiceOptions,
} from './terminal-service'

class FakeRuntime implements TerminalRuntime {
  running = false
  started = 0
  stopped = 0
  requests: Array<{ method: TerminalRuntimeMethod; payload: unknown; timeoutMs?: number }> = []
  startError: Error | null = null
  requestError: Error | null = null
  /** start() 的等待闸门：模拟握手尚未完成。 */
  startGate: Promise<void> | null = null
  /** 按方法覆盖响应：返回 undefined 表示走默认逻辑。 */
  respond: Partial<
    Record<TerminalRuntimeMethod, (payload: any) => Promise<unknown> | unknown>
  > = {}
  private eventHandler: ((event: TerminalEvent) => void) | null = null
  private exitHandler: ((code: number) => void) | null = null

  isRunning(): boolean {
    return this.running
  }

  async start(): Promise<void> {
    this.started += 1
    if (this.startGate) await this.startGate
    if (this.startError) throw this.startError
    this.running = true
  }

  async stop(): Promise<void> {
    this.stopped += 1
    this.running = false
  }

  async request<M extends TerminalRuntimeMethod>(
    method: M,
    payload: TerminalRuntimePayloadMap[M],
    timeoutMs?: number,
  ): Promise<unknown> {
    this.requests.push({ method, payload, timeoutMs })
    const responder = this.respond[method]
    if (responder) {
      const custom = await responder(payload)
      if (custom !== undefined) return custom
    }
    if (method === 'spawn' && this.requestError) throw this.requestError
    if (method === 'spawn') return { accepted: true, pid: 1000 }
    if (method === 'close') return { released: true }
    return { accepted: true }
  }

  onEvent(handler: (event: TerminalEvent) => void): void {
    this.eventHandler = handler
  }

  onExit(handler: (code: number) => void): void {
    this.exitHandler = handler
  }

  emit(event: TerminalEvent): void {
    this.eventHandler?.(event)
  }

  emitExit(code: number): void {
    this.exitHandler?.(code)
  }
}

const OWNER = 7
const ENV: TerminalProfileEnvironment = {
  platform: 'darwin',
  accountShell: '/bin/zsh',
  isExecutable: () => true,
  systemRoot: 'C:\\Windows',
  programFiles: 'C:\\Program Files',
}

let root = ''
let outside = ''
let runtime: FakeRuntime
let delivered: Array<{ ownerId: number; event: TerminalEvent }>
let service: TerminalService

function createService(overrides: Partial<TerminalServiceOptions> = {}): TerminalService {
  return new TerminalService({
    store: {
      getProject: (id) =>
        id === 'p1'
          ? { id: 'p1', name: '项目一', root }
          : ['p2', 'p3', 'p4'].includes(id)
            ? { id, name: `项目-${id}`, root: outside }
            : undefined,
    },
    runtime,
    deliver: (ownerId, event) => delivered.push({ ownerId, event }),
    profilesEnv: ENV,
    snapshotEnv: () => ({ TERM: 'xterm-256color', PATH: '/usr/bin:/bin' }),
    now: () => 1_700_000_000_000,
    ...overrides,
  })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nioma-terminal-root-'))
  outside = mkdtempSync(join(tmpdir(), 'nioma-terminal-outside-'))
  mkdirSync(join(root, '子 目录(1)'))
  writeFileSync(join(root, 'README.md'), 'hi')
  runtime = new FakeRuntime()
  delivered = []
  service = createService()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
  vi.useRealTimers()
})

function expectServiceError(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error('expected a TerminalServiceError')
  } catch (error) {
    expect(error).toBeInstanceOf(TerminalServiceError)
    expect((error as TerminalServiceError).code).toBe(code)
  }
}

async function expectServiceErrorAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn()
    throw new Error('expected a TerminalServiceError')
  } catch (error) {
    expect(error).toBeInstanceOf(TerminalServiceError)
    expect((error as TerminalServiceError).code).toBe(code)
  }
}

async function spawnRunning(overrides: { requestId?: string; cwdRel?: string; projectId?: string; ownerId?: number } = {}) {
  const ownerId = overrides.ownerId ?? OWNER
  const created = service.create(ownerId, {
    requestId: overrides.requestId ?? `req-${Math.random()}`,
    projectId: overrides.projectId ?? 'p1',
    profileId: 'login',
    ...(overrides.cwdRel === undefined ? {} : { cwdRel: overrides.cwdRel }),
  })
  await service.start(ownerId, { id: created.id, cols: 80, rows: 24 })
  runtime.emit({ kind: 'started', id: created.id })
  return created
}

describe('TerminalService · create', () => {
  it('reserves a terminal with the project root as default cwd', () => {
    const info = service.create(OWNER, {
      requestId: 'req-1',
      projectId: 'p1',
      profileId: 'login',
    })
    expect(info).toMatchObject({
      projectId: 'p1',
      profileId: 'login',
      cwdRel: '',
      state: 'reserved',
      createdAt: 1_700_000_000_000,
    })
    expect(info.id).toBeTruthy()
    expect(service.list(OWNER, 'p1')).toEqual([info])
    expect(service.list(OWNER, 'p2')).toEqual([])
    expect(service.list(999, 'p1')).toEqual([])
  })

  it('accepts a nested relative directory with spaces and CJK characters', () => {
    const info = service.create(OWNER, {
      requestId: 'req-1',
      projectId: 'p1',
      profileId: 'zsh',
      cwdRel: '子 目录(1)',
    })
    expect(info.cwdRel).toBe('子 目录(1)')
  })

  it('rejects traversal, absolute paths and non-directories', () => {
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r1', projectId: 'p1', profileId: 'login', cwdRel: '../' }),
      'TERMINAL_CWD_INVALID',
    )
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r2', projectId: 'p1', profileId: 'login', cwdRel: '/etc' }),
      'TERMINAL_CWD_INVALID',
    )
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r3', projectId: 'p1', profileId: 'login', cwdRel: 'C:\\Windows' }),
      'TERMINAL_CWD_INVALID',
    )
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r4', projectId: 'p1', profileId: 'login', cwdRel: 'README.md' }),
      'TERMINAL_CWD_INVALID',
    )
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r5', projectId: 'p1', profileId: 'login', cwdRel: 'missing' }),
      'TERMINAL_CWD_INVALID',
    )
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r6', projectId: 'gone', profileId: 'login' }),
      'TERMINAL_CWD_INVALID',
    )
  })

  it('rejects a symlink that escapes the project root', () => {
    symlinkSync(outside, join(root, 'escape'))
    expectServiceError(
      () => service.create(OWNER, { requestId: 'r1', projectId: 'p1', profileId: 'login', cwdRel: 'escape' }),
      'PATH_OUTSIDE_GRANT',
    )
  })

  it('deduplicates by requestId and rejects conflicting parameters', () => {
    const first = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'zsh' })
    const retry = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'zsh' })
    expect(retry).toEqual(first)
    expect(service.list(OWNER, 'p1')).toHaveLength(1)
    expect(() =>
      service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'bash' }),
    ).toThrow(/不同/)
  })

  it('enforces per-project and per-window quotas', () => {
    for (let i = 0; i < 12; i += 1) {
      service.create(OWNER, { requestId: `req-${i}`, projectId: 'p1', profileId: 'login' })
    }
    // 每项目 12 个：同一项目第 13 个被拒绝，另一个项目仍有配额
    expectServiceError(
      () => service.create(OWNER, { requestId: 'over-project', projectId: 'p1', profileId: 'login' }),
      'TERMINAL_LIMIT_REACHED',
    )
    const p2 = service.create(OWNER, { requestId: 'req-p2', projectId: 'p2', profileId: 'login' })
    expect(p2.projectId).toBe('p2')

    // 每窗口 24 个：另一个窗口在 p3、p4 各开 12 个后，到 p2 被全窗口上限拦住
    for (let i = 0; i < 12; i += 1) {
      service.create(OTHER_OWNER, { requestId: `other-${i}`, projectId: 'p3', profileId: 'login' })
      service.create(OTHER_OWNER, { requestId: `other-p4-${i}`, projectId: 'p4', profileId: 'login' })
    }
    expectServiceError(
      () => service.create(OTHER_OWNER, { requestId: 'over-window', projectId: 'p2', profileId: 'login' }),
      'TERMINAL_LIMIT_REACHED',
    )
  })

  it('reads updated quotas on creation without evicting existing tabs', () => {
    let limits = { perProject: 1, perWindow: 3 }
    const svc = createService({ getTabLimits: () => limits })
    const create = (requestId: string, projectId = 'p1') =>
      svc.create(OWNER, { requestId, projectId, profileId: 'login' })
    create('one')
    expect(() => create('two')).toThrow('项目上限为 1 个')
    limits = { perProject: 2, perWindow: 2 }
    create('two')
    expect(() => create('three', 'p2')).toThrow('窗口上限为 2 个')
    limits = { perProject: 1, perWindow: 2 }
    expect(() => create('three')).toThrow('项目上限为 1 个')
    expect(svc.list(OWNER, 'p1')).toHaveLength(2)
  })

  it('releases a reservation that never starts', () => {
    vi.useFakeTimers()
    const svc = createService({ reserveTtlMs: 10_000 })
    svc.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    vi.advanceTimersByTime(10_001)
    expect(svc.list(OWNER, 'p1')).toHaveLength(0)
  })
})

const OTHER_OWNER = 8

describe('TerminalService · start', () => {
  it('spawns once with resolved shell, cwd and env, then becomes running on started', async () => {
    const info = await spawnRunning({ cwdRel: '子 目录(1)' })
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('running')

    const spawnRequest = runtime.requests.find((request) => request.method === 'spawn')
    expect(spawnRequest?.payload).toEqual({
      id: info.id,
      file: '/bin/zsh',
      args: ['-l'],
      cwd: realpathSync.native(join(root, '子 目录(1)')),
      env: { TERM: 'xterm-256color', PATH: '/usr/bin:/bin' },
      cols: 80,
      rows: 24,
    })

    // 重复 start 不重复 spawn
    await service.start(OWNER, { id: info.id, cols: 100, rows: 30 })
    expect(runtime.requests.filter((request) => request.method === 'spawn')).toHaveLength(1)
    expect(runtime.started).toBe(1)
  })

  it('rejects invalid dimensions and terminals owned by someone else', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    await expect(service.start(OWNER, { id: info.id, cols: 1, rows: 24 })).rejects.toThrow(/终端尺寸/)
    await expectServiceErrorAsync(
      () => service.start(OTHER_OWNER, { id: info.id, cols: 80, rows: 24 }),
      'TERMINAL_CLOSED',
    )
    expect(runtime.started).toBe(0)
  })

  it('fails with TERMINAL_UNAVAILABLE when the host cannot start', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    runtime.startError = new Error('native module missing')
    await expectServiceErrorAsync(
      () => service.start(OWNER, { id: info.id, cols: 80, rows: 24 }),
      'TERMINAL_UNAVAILABLE',
    )
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('failed')
  })

  it('marks the terminal failed when spawn is rejected', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    runtime.requestError = Object.assign(new Error('spawn failed'), { code: 'TERMINAL_START_FAILED' })
    await expectServiceErrorAsync(
      () => service.start(OWNER, { id: info.id, cols: 80, rows: 24 }),
      'TERMINAL_START_FAILED',
    )
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('failed')
  })
})

describe('TerminalService · runtime operations', () => {
  it('forwards events only to the owner and updates state', async () => {
    const info = await spawnRunning()
    delivered.length = 0
    runtime.emit({ kind: 'data', id: info.id, seq: 1, data: 'hello' })
    expect(delivered).toEqual([
      { ownerId: OWNER, event: { kind: 'data', id: info.id, seq: 1, data: 'hello' } },
    ])
    // 未知标签的事件不投递
    runtime.emit({ kind: 'data', id: 'unknown', seq: 1, data: 'x' })
    expect(delivered).toHaveLength(1)

    runtime.emit({ kind: 'exit', id: info.id, lastSeq: 1, code: 0 })
    expect(delivered.at(-1)).toEqual({
      ownerId: OWNER,
      event: { kind: 'exit', id: info.id, lastSeq: 1, code: 0 },
    })
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('exited')
  })

  it('writes input, enforces chunk limits and rejects non-running terminals', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    await expectServiceErrorAsync(
      () => service.write(OWNER, info.id, 'x'),
      'TERMINAL_CLOSED',
    )

    runtime.emit({ kind: 'started', id: info.id })
    await service.start(OWNER, { id: info.id, cols: 80, rows: 24 })
    runtime.emit({ kind: 'started', id: info.id })

    await expect(service.write(OWNER, info.id, 'echo hi\r')).resolves.toEqual({ accepted: true })
    expect(runtime.requests.map((request) => request.method)).toContain('write')

    await expectServiceErrorAsync(
      () => service.write(OWNER, info.id, 'x'.repeat(16 * 1024 + 1)),
      'TERMINAL_INPUT_LIMIT',
    )
    await expectServiceErrorAsync(
      () => service.write(OTHER_OWNER, info.id, 'x'),
      'TERMINAL_CLOSED',
    )
  })

  it('forwards resize and ack one-way with basic validation', async () => {
    const info = await spawnRunning()
    service.resize(OWNER, info.id, 120, 40)
    service.resize(OWNER, info.id, 0, 40)
    service.resize(OTHER_OWNER, info.id, 120, 40)
    service.ack(OWNER, info.id, 1)
    service.ack(OWNER, info.id, Number.NaN)

    const methods = runtime.requests.map((request) => request.method)
    expect(methods.filter((method) => method === 'resize')).toHaveLength(1)
    expect(methods.filter((method) => method === 'ack')).toHaveLength(1)
  })

  it('closes active terminals through the host and read-only ones locally', async () => {
    const info = await spawnRunning()
    runtime.emit({ kind: 'exit', id: info.id, lastSeq: 0, code: 0 })
    await expect(service.close(OWNER, info.id)).resolves.toEqual({ released: true })
    expect(service.list(OWNER, 'p1')).toHaveLength(0)
    // 已退出标签不再询问宿主
    expect(runtime.requests.filter((request) => request.method === 'close')).toHaveLength(0)

    const active = await spawnRunning({ requestId: 'req-active' })
    await expect(service.close(OWNER, active.id)).resolves.toEqual({ released: true })
    expect(runtime.requests.filter((request) => request.method === 'close')).toHaveLength(1)
    // 幂等
    await expect(service.close(OWNER, active.id)).resolves.toEqual({ released: true })
  })

  it('keeps the record and reports released=false when close times out', async () => {
    const info = await spawnRunning()
    const originalRequest = runtime.request.bind(runtime)
    runtime.request = async () => {
      throw new Error('close timed out')
    }
    await expect(service.close(OWNER, info.id)).resolves.toEqual({
      released: false,
      reason: 'TERMINAL_CLEANUP_TIMEOUT',
    })
    expect(service.list(OWNER, 'p1')).toHaveLength(1)
    expect(service.list(OWNER, 'p1')[0]?.reason).toBe('TERMINAL_CLEANUP_TIMEOUT')
    runtime.request = originalRequest
  })
})

describe('TerminalService · close priority and late start (R4/R5)', () => {
  it('cancels a start that is waiting for the host handshake (R4)', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    let releaseHandshake!: () => void
    runtime.startGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve
    })
    const startPromise = service.start(OWNER, { id: info.id, cols: 80, rows: 24 })
    // 握手尚未完成时关闭：close 等待启动结果，但不再发送 spawn
    const closePromise = service.close(OWNER, info.id)
    releaseHandshake()
    await expect(startPromise).resolves.toEqual({ accepted: false })
    await expect(closePromise).resolves.toEqual({ released: true })
    expect(runtime.requests.filter((request) => request.method === 'spawn')).toHaveLength(0)
    expect(service.list(OWNER, 'p1')).toHaveLength(0)
  })

  it('waits for an in-flight spawn and compensates when the PTY was created', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    let resolveSpawn!: (value: unknown) => void
    runtime.respond.spawn = () =>
      new Promise((resolve) => {
        resolveSpawn = resolve
      })
    const startPromise = service.start(OWNER, { id: info.id, cols: 80, rows: 24 })
    await vi.waitFor(() => expect(resolveSpawn).toBeTypeOf('function'))
    const closePromise = service.close(OWNER, info.id)
    // 关闭等待期间的迟到 started 不把状态改回 running
    resolveSpawn({ accepted: true, pid: 42 })
    await expect(startPromise).resolves.toEqual({ accepted: false })
    runtime.emit({ kind: 'started', id: info.id })
    await expect(closePromise).resolves.toEqual({ released: true })
    expect(runtime.requests.filter((request) => request.method === 'close')).toHaveLength(1)
    expect(service.list(OWNER, 'p1')).toHaveLength(0)
  })

  it('shares one in-flight start between concurrent requests', async () => {
    const info = service.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    let release!: () => void
    runtime.respond.spawn = () =>
      new Promise((resolve) => {
        release = () => resolve({ accepted: true, pid: 1 })
      })
    const first = service.start(OWNER, { id: info.id, cols: 80, rows: 24 })
    const second = service.start(OWNER, { id: info.id, cols: 80, rows: 24 })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    await expect(Promise.all([first, second])).resolves.toEqual([
      { accepted: true },
      { accepted: true },
    ])
    expect(runtime.requests.filter((request) => request.method === 'spawn')).toHaveLength(1)
  })

  it('keeps the terminal confirmed once only and never revives a closing record', async () => {
    const info = await spawnRunning()
    runtime.respond.close = () => ({ released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' })
    const first = await service.close(OWNER, info.id)
    expect(first).toEqual({ released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' })
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('closing')

    // 重复关闭共享进行中的工作，不重复请求宿主
    const before = runtime.requests.filter((request) => request.method === 'close').length
    const [a, b] = await Promise.all([service.close(OWNER, info.id), service.close(OWNER, info.id)])
    expect(a).toEqual({ released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' })
    expect(b).toEqual(a)
    expect(runtime.requests.filter((request) => request.method === 'close').length).toBe(before + 1)

    // 迟到的 started 不能把 closing 转回 running；exit 结算这次关闭
    runtime.emit({ kind: 'started', id: info.id })
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('closing')
    runtime.emit({ kind: 'exit', id: info.id, lastSeq: 0, code: 0 })
    expect(service.list(OWNER, 'p1')).toHaveLength(0)
  })

  it('retries a close against a fresh host when the previous one disappeared', async () => {
    const info = await spawnRunning()
    runtime.running = false
    const first = await service.close(OWNER, info.id)
    expect(first).toEqual({ released: false, reason: 'TERMINAL_RUNTIME_EXITED' })
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('closing')

    const retry = await service.close(OWNER, info.id)
    expect(retry).toEqual({ released: true })
    expect(runtime.started).toBeGreaterThanOrEqual(2)
    expect(service.list(OWNER, 'p1')).toHaveLength(0)
  })

  it('freezes project scope and lists tasks needing confirmation', async () => {
    const info = await spawnRunning()
    service.freeze('project:p1')
    expect(() =>
      service.create(OWNER, { requestId: 'req-2', projectId: 'p1', profileId: 'login' }),
    ).toThrow(/清理/)
    const tasks = service.scopeTasks({ projectId: 'p1' })
    expect(tasks.map((task) => task.id)).toEqual([info.id])
    expect(service.scopeTasks({ projectId: 'p2' })).toEqual([])
    service.unfreeze('project:p1')
    const closed = await service.closeScope({ projectId: 'p1' })
    expect(closed.released).toBe(1)
    expect(closed.failed).toEqual([])
    expect(service.list(OWNER, 'p1')).toHaveLength(0)
  })
})

describe('TerminalService · runtime exit and idle host', () => {
  it('emits TERMINAL_RUNTIME_EXITED for active terminals when the host dies', async () => {
    const info = await spawnRunning()
    runtime.emit({ kind: 'data', id: info.id, seq: 3, data: 'abc' })
    runtime.running = false
    runtime.emitExit(1)

    expect(delivered.at(-1)).toEqual({
      ownerId: OWNER,
      event: {
        kind: 'error',
        id: info.id,
        lastSeq: 3,
        code: 'TERMINAL_RUNTIME_EXITED',
        truncated: false,
      },
    })
    expect(service.list(OWNER, 'p1')[0]?.state).toBe('failed')
  })

  it('stops the idle host after the last active terminal ends', async () => {
    vi.useFakeTimers()
    const svc = createService({ idleHostMs: 30_000 })
    const info = svc.create(OWNER, { requestId: 'req-1', projectId: 'p1', profileId: 'login' })
    await svc.start(OWNER, { id: info.id, cols: 80, rows: 24 })
    runtime.emit({ kind: 'started', id: info.id })
    expect(runtime.running).toBe(true)

    runtime.emit({ kind: 'exit', id: info.id, lastSeq: 0, code: 0 })
    vi.advanceTimersByTime(29_999)
    expect(runtime.stopped).toBe(0)
    vi.advanceTimersByTime(2)
    expect(runtime.stopped).toBe(1)

    // 新建终端会取消空闲回收
    const info2 = svc.create(OWNER, { requestId: 'req-2', projectId: 'p1', profileId: 'login' })
    await svc.start(OWNER, { id: info2.id, cols: 80, rows: 24 })
    expect(runtime.stopped).toBe(1)
  })

  it('releases every terminal of a page through releaseOwner', async () => {
    const a = await spawnRunning({ requestId: 'req-a' })
    const b = await spawnRunning({ requestId: 'req-b' })
    service.releaseOwner(OWNER)
    await vi.waitFor(() => expect(service.list(OWNER, 'p1')).toHaveLength(0))
    expect([a.id, b.id].every((id) => typeof id === 'string')).toBe(true)
  })
})
