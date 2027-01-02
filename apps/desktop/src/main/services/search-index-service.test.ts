import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SearchIndexStatus, UsageQuery } from '@nioma/protocol'
import type { SafeStorageAdapter } from '../storage/credential-store'
import { CREDENTIAL_KEY_REGISTRY_FILE } from '../storage/credential-store'
import { INDEX_KEY_ENTRY, SearchIndexKeyStore } from '../storage/search-index-key'
import {
  SearchIndexService,
  searchIndexBatchLimitsFromEnv,
  type SearchIndexServiceOptions,
  type SearchIndexWorkerPort,
} from './search-index-service'
import type { SessionSearchOptions } from './session-search-core'
import { aggregateUsage } from './usage-aggregate'
import type { UsageLedgerEntry } from './usage-ledger'
import {
  SearchIndexEngine,
  SearchIndexEngineError,
  type SearchIndexEngineOptions,
} from './search-index/engine'
import type { MainToWorker, WorkerToMain } from './search-index/messages'
import { createWorkerRuntime, type WorkerRuntime } from './search-index/runtime'
import {
  TEST_KEY,
  TEST_KEY_ID,
  cleanupHarnesses,
  createHarness,
  descriptorsFor,
  scan,
  type TestHarness,
} from './search-index/test-fixtures'

afterEach(() => {
  cleanupHarnesses()
})

interface TestProtection {
  adapter: SafeStorageAdapter
  state: { available: boolean; locked: boolean; backend: string }
}

function createProtection(
  options: { available?: boolean; locked?: boolean; backend?: string } = {},
): TestProtection {
  const systemKey = randomBytes(32)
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

const EMPTY_STATS = { indexedSessions: 0, staleSessions: 0, pendingJobs: 0 }

/** 在进程内用真实引擎驱动 worker runtime（不真起 Worker 线程）。 */
class InProcessWorker implements SearchIndexWorkerPort {
  readonly posted: MainToWorker[] = []
  terminated = false
  engine: SearchIndexEngine | null = null
  private runtime: WorkerRuntime | null = null
  private readonly messageListeners: Array<(message: unknown) => void> = []
  private readonly errorListeners: Array<(error: Error) => void> = []
  private readonly exitListeners: Array<(code: number) => void> = []

  constructor(
    private readonly options: {
      engineOptions?: Partial<SearchIndexEngineOptions>
      schedule?: (task: () => void) => void
    } = {},
  ) {}

  postMessage(raw: unknown): void {
    const message = raw as MainToWorker
    this.posted.push(message)
    if (this.terminated) return
    if (!this.runtime) {
      this.runtime = createWorkerRuntime({
        createEngine: (init) => {
          const engine = new SearchIndexEngine({
            dbPath: init.dbPath,
            sessionsDir: init.sessionsDir,
            ledgerPath: init.ledgerPath,
            key: init.key,
            keyId: init.keyId,
            ...this.options.engineOptions,
          })
          this.engine = engine
          return engine
        },
        post: (message) => {
          for (const listener of [...this.messageListeners]) listener(message)
        },
        schedule: this.options.schedule ?? ((task) => setImmediate(task)),
      })
    }
    this.runtime.handle(message)
  }

  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.push(listener)
  }
  onError(listener: (error: Error) => void): void {
    this.errorListeners.push(listener)
  }
  onExit(listener: (code: number) => void): void {
    this.exitListeners.push(listener)
  }
  terminate(): Promise<number> {
    this.terminated = true
    return Promise.resolve(0)
  }
  crash(): void {
    // 进程内模拟崩溃时显式释放 SQLite 句柄，模拟进程退出。
    this.engine?.close()
    for (const listener of [...this.exitListeners]) listener(1)
  }
}

/** 手动应答的假 worker：用来测超时、重启与错误响应。 */
class ManualWorker implements SearchIndexWorkerPort {
  readonly posted: MainToWorker[] = []
  terminated = false
  private readonly messageListeners: Array<(message: unknown) => void> = []
  private readonly exitListeners: Array<(code: number) => void> = []

  postMessage(raw: unknown): void {
    this.posted.push(raw as MainToWorker)
  }
  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.push(listener)
  }
  onError(): void {
    // 手动测试不注入 error 事件。
  }
  onExit(listener: (code: number) => void): void {
    this.exitListeners.push(listener)
  }
  terminate(): Promise<number> {
    this.terminated = true
    return Promise.resolve(0)
  }
  crash(): void {
    for (const listener of [...this.exitListeners]) listener(1)
  }
  respond(message: WorkerToMain): void {
    for (const listener of [...this.messageListeners]) listener(message)
  }
  find<T extends MainToWorker['type']>(type: T): Extract<MainToWorker, { type: T }> | undefined {
    return this.posted.find((message) => message.type === type) as
      | Extract<MainToWorker, { type: T }>
      | undefined
  }
  findAll<T extends MainToWorker['type']>(type: T): Array<Extract<MainToWorker, { type: T }>> {
    return this.posted.filter((message) => message.type === type) as Array<
      Extract<MainToWorker, { type: T }>
    >
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface SimpleFixture {
  s1: string
  s2: string
}

function buildSimpleFixture(h: TestHarness): SimpleFixture {
  const s1 = h.store.createSession({
    projectId: h.project.id,
    title: '启动会话',
    channelId: 'ch-1',
    modelId: 'm-1',
  }).id
  h.log.appendTurnStart(s1, 't1', '为什么启动这么慢？/Users/nioma/projects/alpha/src/index.ts')
  h.log.appendTurnEnd(s1, { id: 't1', text: '先看 Vite 配置 Startup Timeout', status: 'done', changes: [] })
  h.log.appendTurnStart(s1, 't2', '跑一下测试')
  h.log.appendTurnEnd(s1, {
    id: 't2',
    text: '全部通过',
    status: 'done',
    changes: [],
    steps: [
      {
        id: 'step-1',
        name: 'bash',
        input: {},
        status: 'ok',
        output: 'FAIL src/launch.test.ts > startup timeout in searchSessions(',
      },
    ],
  })
  const s2 = h.store.createSession({
    projectId: h.project.id,
    title: '闲聊',
    channelId: 'ch-2',
    modelId: 'm-2',
    mode: 'chat',
  }).id
  h.log.appendTurnStart(s2, 'c1', '数据库迁移与加密密钥')
  h.log.appendTurnEnd(s2, {
    id: 'c1',
    text: '缓存 与 数据库 迁移说明 "hello" (world)',
    status: 'done',
    changes: [],
  })
  return { s1, s2 }
}

interface ServiceFixture {
  h: TestHarness
  protection: TestProtection
  keyStore: SearchIndexKeyStore
  workers: InProcessWorker[]
  engineOptions?: Partial<SearchIndexEngineOptions>
  /** 第一次 worker 使用不同的 schedule（默认 setImmediate）。 */
  schedule?: (task: () => void) => void
  createService(overrides?: Partial<SearchIndexServiceOptions>): SearchIndexService
}

function createServiceFixture(options: {
  engineOptions?: Partial<SearchIndexEngineOptions>
  schedule?: (task: () => void) => void
} = {}): ServiceFixture {
  const h = createHarness()
  const protection = createProtection()
  const keyStore = new SearchIndexKeyStore({
    dir: h.dir,
    protection: protection.adapter,
    platform: 'darwin',
  })
  const workers: InProcessWorker[] = []
  const fixture: ServiceFixture = {
    h,
    protection,
    keyStore,
    workers,
    ...(options.engineOptions ? { engineOptions: options.engineOptions } : {}),
    ...(options.schedule ? { schedule: options.schedule } : {}),
    createService(overrides = {}) {
      return new SearchIndexService({
        protection: fixture.protection.adapter,
        platform: 'darwin',
        keyDir: h.dir,
        dbPath: h.dbPath,
        sessionsDir: h.sessionsDir,
        ledgerPath: h.ledgerPath,
        sessionIds: () => h.store.listAllSessions().map((session) => session.id),
        workerPath: '/virtual/search-index-worker.js',
        workerFactory: (workerPath) => {
          if (workerPath !== '/virtual/search-index-worker.js') {
            throw new Error(`unexpected worker path: ${workerPath}`)
          }
          const worker = new InProcessWorker({
            ...(fixture.engineOptions ? { engineOptions: fixture.engineOptions } : {}),
            ...(fixture.schedule ? { schedule: fixture.schedule } : {}),
          })
          fixture.workers.push(worker)
          return worker
        },
        debounceMs: 15,
        ...overrides,
      })
    },
  }
  return fixture
}

const LABELS = {
  channels: [{ id: 'ch-1', label: '渠道一' }],
  projects: [] as Array<{ id: string; name: string }>,
}

function seedLedger(h: TestHarness): void {
  const base = {
    sessionId: 's1',
    source: 'user' as const,
    status: 'done' as const,
    at: new Date(2026, 5, 10, 10, 0, 0).getTime(),
    input: 100,
    output: 20,
    cacheRead: 5,
    cacheWrite: 1,
  }
  h.ledger.append({ ...base, turnId: 'u1', channelId: 'ch-1', modelId: 'm1' })
  h.ledger.append({
    ...base,
    turnId: 'u2',
    at: base.at + 3600_000,
    source: 'schedule',
    channelId: 'ch-2',
    input: 200,
    output: 30,
    estimated: true,
  })
}

function expectedUsage(
  entries: UsageLedgerEntry[],
  query: UsageQuery,
  labels: { channels: Array<{ id: string; label: string }>; projects: Array<{ id: string; name: string }> },
) {
  const channels = new Map(labels.channels.map((channel) => [channel.id, channel.label]))
  const projects = new Map(labels.projects.map((project) => [project.id, project.name]))
  return aggregateUsage(entries, query, {
    labelFor: (kind, key) =>
      kind === 'channel' ? channels.get(key) : kind === 'project' ? projects.get(key) : undefined,
  })
}

describe('SearchIndexService · 集成（进程内 worker + 真实引擎）', () => {
  it('indexes via sync and returns results deep-equal to searchSessions', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    const { s1, s2 } = buildSimpleFixture(h)
    const service = fixture.createService()
    const statuses: SearchIndexStatus[] = []
    service.onStatus((status) => statuses.push(status))

    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'initial index',
    )
    await waitFor(() => service.status().pendingJobs === 0, 5000, 'pending jobs zero')
    expect(statuses[0]?.state).toBe('starting')
    expect(statuses.some((status) => status.state === 'ready')).toBe(true)
    expect(service.status().indexedSessions).toBe(2)

    const optionSets: SessionSearchOptions[] = [
      {},
      { limit: 1 },
      { limit: 1, perSessionLimit: 1 },
      { mode: 'chat' },
      { projectId: h.project.id },
      { projectId: 'no-such-project' },
    ]
    const queries = [
      '为什么启动',
      '数据库迁移',
      'startup timeout',
      'searchSessions(',
      '"hello" (world)',
      '/Users/nioma/projects/alpha/src/index.ts',
      '不存在词',
    ]
    for (const options of optionSets) {
      for (const query of queries) {
        const result = await service.search({
          query,
          options,
          sessions: descriptorsFor(h, options),
        })
        expect(result, `query=${query} options=${JSON.stringify(options)}`).toEqual(
          scan(h, query, options),
        )
      }
    }

    // 短查询（<3 码点）与空查询不发 worker，由调用方回退 searchSessions。
    const postedBefore = fixture.workers[0]!.posted.length
    expect(
      await service.search({
        query: '缓存',
        options: {},
        sessions: descriptorsFor(h),
      }),
    ).toBeNull()
    expect(
      await service.search({
        query: '启动',
        options: {},
        sessions: descriptorsFor(h),
      }),
    ).toBeNull()
    expect(
      await service.search({ query: '   ', options: {}, sessions: descriptorsFor(h) }),
    ).toEqual({ hits: [], scanned: 0, skipped: 0, truncated: false })
    expect(fixture.workers[0]!.posted.length).toBe(postedBefore)

    // 用量：与 aggregateUsage(ledger.readAll(), ...) 深等。
    seedLedger(h)
    const query: UsageQuery = { range: 'all', now: new Date(2026, 5, 15, 12).getTime() }
    const summary = await service.usageSummary({ query, labels: LABELS })
    expect(summary).toEqual(expectedUsage(h.ledger.readAll(), query, LABELS))
    expect(service.status().usage?.entries).toBe(2)
    const second = await service.usageSummary({ query, labels: LABELS })
    expect(second).toEqual(summary)

    await service.stop()
    expect(service.status().state).toBe('disabled')
    expect(fixture.workers[0]!.terminated).toBe(true)
    expect(service.status().indexedSessions).toBe(0)
    void s1
    void s2
  })

  it('steps large usage sync in chunks so search interleaves and queued usage queries resolve', async () => {
    const tasks: Array<() => void> = []
    const fixture = createServiceFixture({
      engineOptions: { usageChunkBytes: 1024 },
      schedule: (task) => {
        tasks.push(task)
      },
    })
    const { h } = fixture
    const { s1, s2 } = buildSimpleFixture(h)
    const base = {
      sessionId: s1,
      source: 'user' as const,
      status: 'done' as const,
      at: new Date(2026, 5, 10, 10, 0, 0).getTime(),
      input: 100,
      output: 20,
      cacheRead: 5,
      cacheWrite: 1,
      channelId: 'ch-1',
      modelId: 'm1',
      provider: `prov-${'p'.repeat(120)}`,
    }
    for (let i = 0; i < 24; i += 1) h.ledger.append({ ...base, turnId: `bulk-${i}` })
    const service = fixture.createService()
    service.start()
    await waitFor(() => service.status().state === 'ready', 2000, 'ready')
    const flushQueue = (): void => {
      let guard = 0
      while (tasks.length > 0 && guard < 10_000) {
        guard += 1
        tasks.shift()!()
      }
      expect(guard).toBeLessThan(10_000)
    }
    // 先让会话索引的 drain 任务完成，避免干扰后续断言。
    flushQueue()
    await waitFor(() => service.status().pendingJobs === 0, 2000, 'sessions indexed')
    const worker = fixture.workers[0]!
    const engine = worker.engine!

    const query: UsageQuery = { range: 'all', now: new Date(2026, 5, 15, 12).getTime() }
    const usagePromise = service.usageSummary({ query, labels: LABELS })
    const usagePromise2 = service.usageSummary({ query, labels: LABELS })
    expect(engine.usageSyncPending()).toBe(true)
    // 推进一个分块（一次 step）后同步尚未完成。
    tasks.shift()!()
    expect(engine.counters.usageChunkCommits).toBeGreaterThan(0)
    expect(engine.usageSyncPending()).toBe(true)

    // 同步进行中：搜索请求仍能正常返回与原始扫描一致的结果。
    const searchResult = await service.search({
      query: '数据库',
      options: {},
      sessions: descriptorsFor(h),
    })
    expect(searchResult).toEqual(scan(h, '数据库', {}))

    // 继续推进剩余分块直到完成；排队的两条用量查询都在完成后应答。
    let guard = 0
    while (engine.usageSyncPending() && guard < 10_000) {
      guard += 1
      tasks.shift()!()
    }
    expect(engine.usageSyncPending()).toBe(false)
    const summary = await usagePromise
    const summary2 = await usagePromise2
    expect(summary).toEqual(expectedUsage(h.ledger.readAll(), query, LABELS))
    expect(summary2).toEqual(summary)
    flushQueue()
    await service.stop()
    void s2
  })

  it('disables the index when system protection is unavailable and never creates a plaintext db', async () => {
    const fixture = createServiceFixture()
    fixture.protection.state.backend = 'basic_text'
    fixture.protection.adapter.getSelectedStorageBackend = () => 'basic_text'
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService({ platform: 'linux' })

    service.start()
    expect(service.status().state).toBe('unavailable')
    expect(service.status().reasonCode).toBe('PROTECTION_UNAVAILABLE')
    expect(service.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(fixture.workers.length).toBe(0)
    expect(existsSync(h.dbPath)).toBe(false)
    expect(existsSync(join(h.dir, 'index'))).toBe(false)
    expect(existsSync(join(h.dir, CREDENTIAL_KEY_REGISTRY_FILE))).toBe(false)

    expect(
      await service.search({ query: '数据库迁移', options: {}, sessions: descriptorsFor(h) }),
    ).toBeNull()
    expect(
      await service.usageSummary({
        query: { range: 'all', now: Date.now() },
        labels: LABELS,
      }),
    ).toBeNull()
  })

  it('reports DRIVER_UNAVAILABLE via worker init error without creating db files', async () => {
    const fixture = createServiceFixture({
      engineOptions: {
        driver: () => {
          throw new Error('native module missing')
        },
      },
    })
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService()
    service.start()
    await waitFor(() => service.status().state === 'unavailable', 5000, 'driver unavailable')
    expect(service.status().reasonCode).toBe('DRIVER_UNAVAILABLE')
    expect(service.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(existsSync(h.dbPath)).toBe(false)
    expect(
      await service.search({ query: '数据库迁移', options: {}, sessions: descriptorsFor(h) }),
    ).toBeNull()
    expect(service.status().state).toBe('unavailable')
    await service.stop()
  })

  it('keeps the existing db when the index key is missing, and rebuild() rotates and recovers', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const first = fixture.createService()
    first.start()
    await waitFor(
      () => first.status().state === 'ready' && first.status().indexedSessions === 2,
      5000,
      'first ready',
    )
    await first.stop()
    expect(existsSync(h.dbPath)).toBe(true)
    const dbBefore = readFileSync(h.dbPath)

    // 删除 keys.index：已有密文库 + 密钥缺失。
    const registryPath = join(h.dir, CREDENTIAL_KEY_REGISTRY_FILE)
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      version: number
      keys: Record<string, unknown>
    }
    delete registry.keys[INDEX_KEY_ENTRY]
    writeFileSync(registryPath, JSON.stringify(registry), 'utf8')

    const second = fixture.createService()
    second.start()
    await waitFor(() => second.status().state !== 'starting', 5000, 'key missing state')
    expect(second.status().state).toBe('unavailable')
    expect(second.status().reasonCode).toBe('KEY_MISSING')
    expect(second.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(existsSync(h.dbPath)).toBe(true)
    expect(readFileSync(h.dbPath).equals(dbBefore)).toBe(true)
    expect(
      await second.search({ query: '数据库迁移', options: {}, sessions: descriptorsFor(h) }),
    ).toBeNull()

    // 显式重建：轮换密钥、删旧库、重扫。
    await second.rebuild()
    await waitFor(
      () => second.status().state === 'ready' && second.status().indexedSessions === 2,
      5000,
      'rebuilt ready',
    )
    await waitFor(() => second.status().pendingJobs === 0, 5000, 'rebuilt pending zero')
    const reloadedRegistry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      keys: Record<string, unknown>
    }
    expect(reloadedRegistry.keys[INDEX_KEY_ENTRY]).toBeDefined()
    const result = await second.search({
      query: '数据库迁移',
      options: {},
      sessions: descriptorsFor(h),
    })
    expect(result).toEqual(scan(h, '数据库迁移'))
    expect(result).not.toBeNull()
    await second.stop()
  })

  it('reports KEY_OR_CORRUPT when the key no longer decrypts the db, preserving the file until rebuild()', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const first = fixture.createService()
    first.start()
    await waitFor(
      () => first.status().state === 'ready' && first.status().indexedSessions === 2,
      5000,
      'first ready',
    )
    await first.stop()
    const dbBefore = readFileSync(h.dbPath)

    // 换一把索引密钥（keys.index 存在但和库不匹配）。
    const rotated = fixture.keyStore.create()
    expect(rotated.ok).toBe(true)
    if (!rotated.ok) return

    const second = fixture.createService()
    second.start()
    await waitFor(() => second.status().state !== 'starting', 5000, 'key corrupt state')
    expect(second.status().state).toBe('unavailable')
    expect(second.status().reasonCode).toBe('KEY_OR_CORRUPT')
    expect(second.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(readFileSync(h.dbPath).equals(dbBefore)).toBe(true)
    expect(
      await second.search({ query: '数据库迁移', options: {}, sessions: descriptorsFor(h) }),
    ).toBeNull()

    await second.rebuild()
    await waitFor(
      () => second.status().state === 'ready' && second.status().indexedSessions === 2,
      5000,
      'rebuilt after mismatch',
    )
    await waitFor(() => second.status().pendingJobs === 0, 5000, 'rebuilt pending zero')
    expect(
      await second.search({ query: '数据库迁移', options: {}, sessions: descriptorsFor(h) }),
    ).toEqual(scan(h, '数据库迁移'))
    await second.stop()
  })

  it('restarts the worker after a crash and replays sync', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    const { s1 } = buildSimpleFixture(h)
    const service = fixture.createService({
      restartBaseDelayMs: 5,
      restartMaxDelayMs: 10,
      maxRestartAttempts: 3,
    })
    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'ready',
    )
    await waitFor(() => service.status().pendingJobs === 0, 5000, 'pending zero')
    expect(fixture.workers.length).toBe(1)

    fixture.workers[0]!.crash()
    await waitFor(() => fixture.workers.length === 2, 5000, 'restart worker')
    await waitFor(() => service.status().state === 'ready', 5000, 'ready after restart')
    await waitFor(() => service.status().indexedSessions === 2, 5000, 'stats after restart')

    // 重启后 session_sources 已在库中，索引直接可用。
    const result = await service.search({
      query: '数据库迁移',
      options: {},
      sessions: descriptorsFor(h),
    })
    expect(result).toEqual(scan(h, '数据库迁移'))
    expect(result).not.toBeNull()
    expect(fixture.workers[0]!.terminated).toBe(true)
    expect(service.status().reasonCode).toBeUndefined()
    void s1
    await service.stop()
  })

  it('debounces touch calls, reindexes once, and filters removed sessions immediately', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    const { s1, s2 } = buildSimpleFixture(h)
    const service = fixture.createService({ debounceMs: 25 })
    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'ready',
    )
    await waitFor(() => service.status().pendingJobs === 0, 5000, 'pending zero')

    h.log.appendTurnStart(s1, 't9', '防抖后新增的词 DEBOUNCE_WORD')
    h.log.appendTurnEnd(s1, { id: 't9', text: 'ok', status: 'done', changes: [] })
    service.touch(s1)
    service.touch(s1)
    service.touch(s1)
    const touchMessages = () => fixture.workers[0]!.posted.filter((m) => m.type === 'touch')
    expect(touchMessages().length).toBe(0)

    await waitFor(() => touchMessages().length === 1, 2000, 'single debounced touch')
    expect(touchMessages()[0]!.sessionIds).toEqual([s1])
    await waitFor(
      () =>
        service.status().pendingJobs === 0 &&
        fixture.workers[0]!.engine?.sourceRecord(s1)?.turnCount === 3,
      5000,
      'touch indexed',
    )
    const indexedResult = await service.search({
      query: 'DEBOUNCE_WORD',
      options: {},
      sessions: descriptorsFor(h),
    })
    expect(indexedResult).toEqual(scan(h, 'DEBOUNCE_WORD'))
    expect(indexedResult?.hits).toHaveLength(1)

    // 会话被删除：即使 worker 还没收到 remove、查询用的是删除前的会话快照，
    // 返回前仍按当前成员过滤掉已删会话的命中。
    const snapshotBeforeRemove = descriptorsFor(h, { mode: 'chat' })
    expect(snapshotBeforeRemove.some((item) => item.id === s2)).toBe(true)
    h.store.removeSessions([s2])
    const withStaleSnapshot = await service.search({
      query: '数据库迁移',
      options: { mode: 'chat' },
      sessions: snapshotBeforeRemove,
    })
    expect(withStaleSnapshot).not.toBeNull()
    expect(withStaleSnapshot?.hits.some((hit) => hit.sessionId === s2)).toBe(false)

    const beforeRemove = await service.search({
      query: '数据库迁移',
      options: {},
      sessions: descriptorsFor(h, { mode: 'chat' }),
    })
    // descriptors 已不含 s2：结果自然为空且与扫描一致。
    expect(beforeRemove).toEqual(scan(h, '数据库迁移', { mode: 'chat' }))

    service.remove([s2])
    await waitFor(
      () => fixture.workers[0]!.posted.some((m) => m.type === 'remove'),
      2000,
      'remove message',
    )
    await waitFor(
      () => fixture.workers[0]!.engine?.sourceRecord(s2) === undefined,
      5000,
      'removed rows',
    )

    // 已删除会话的日志仍可能被运行中的轮次/残留队列写入：touch 不得把它重新加回索引。
    const touchesBefore = touchMessages().length
    service.touch(s2)
    await sleep(60)
    expect(touchMessages().length).toBe(touchesBefore)
    expect(fixture.workers[0]!.engine?.sourceRecord(s2)).toBeUndefined()
    await service.stop()
  })

  it('rebuild() rotates the key on a live worker and keeps search results identical', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService()
    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'ready',
    )
    await waitFor(() => service.status().pendingJobs === 0, 5000, 'pending zero')

    const beforeKey = fixture.keyStore.load()
    expect(beforeKey.status).toBe('ok')
    if (beforeKey.status !== 'ok') return
    const oldKey = Buffer.from(beforeKey.key)

    await service.rebuild()
    await waitFor(
      () => service.status().state === 'ready' && service.status().pendingJobs === 0,
      5000,
      'rebuilt',
    )
    const afterKey = fixture.keyStore.load()
    expect(afterKey.status).toBe('ok')
    if (afterKey.status !== 'ok') return
    expect(afterKey.keyId).not.toBe(beforeKey.keyId)
    expect(afterKey.key.equals(oldKey)).toBe(false)

    const result = await service.search({
      query: '数据库迁移',
      options: {},
      sessions: descriptorsFor(h),
    })
    expect(result).toEqual(scan(h, '数据库迁移'))
    expect(result).not.toBeNull()
    await service.stop()

    // 旧密钥打不开新库；新密钥可以。
    expect(() =>
      new SearchIndexEngine({
        dbPath: h.dbPath,
        sessionsDir: h.sessionsDir,
        ledgerPath: h.ledgerPath,
        key: oldKey,
        keyId: beforeKey.keyId,
      }),
    ).toThrowError(SearchIndexEngineError)
    const reopened = new SearchIndexEngine({
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      key: afterKey.key,
      keyId: afterKey.keyId,
    })
    expect(reopened.describe().wasCleanShutdown).toBe(true)
    reopened.close()
  })

  it('rebuild() drops a not-yet-ready worker and does not let its init timeout pollute status', async () => {
    const fixture = createServiceFixture()
    const first = new ManualWorker()
    let created = 0
    const service = fixture.createService({
      initTimeoutMs: 30,
      workerFactory: () => (created++ === 0 ? first : new InProcessWorker()),
    })
    service.start()
    expect(first.find('init')).toBeDefined()
    await service.rebuild()
    expect(first.terminated).toBe(true)
    expect(service.status().state).toBe('ready')
    // 旧 init 的 30ms 超时若未被清理，会在此后把状态改写成 unavailable(INIT_FAILED)。
    await sleep(80)
    expect(service.status().state).toBe('ready')
    await service.stop()
  })

  it('marks clean shutdown on stop()', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService()
    service.start()
    await waitFor(() => service.status().state === 'ready', 5000, 'ready')
    await service.stop()
    const loaded = fixture.keyStore.load()
    expect(loaded.status).toBe('ok')
    if (loaded.status !== 'ok') return
    const engine = new SearchIndexEngine({
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      key: loaded.key,
      keyId: loaded.keyId,
    })
    expect(engine.describe().wasCleanShutdown).toBe(true)
    engine.close()
  })
})

describe('SearchIndexService · 超时与错误回退（脚本化 worker）', () => {
  it('falls back per request on a single timeout; two consecutive timeouts restart and recover', async () => {
    const h = createHarness()
    buildSimpleFixture(h)
    const protection = createProtection()
    const workers: ManualWorker[] = []
    const service = new SearchIndexService({
      protection: protection.adapter,
      platform: 'darwin',
      keyDir: h.dir,
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      sessionIds: () => h.store.listAllSessions().map((session) => session.id),
      workerPath: '/virtual/search-index-worker.js',
      workerFactory: () => {
        const worker = new ManualWorker()
        workers.push(worker)
        return worker
      },
      debounceMs: 10,
      queryTimeoutMs: 30,
      initTimeoutMs: 1000,
      restartBaseDelayMs: 5,
      restartMaxDelayMs: 10,
      maxRestartAttempts: 3,
    })
    service.start()
    await waitFor(() => workers.length === 1 && workers[0]!.find('init') !== undefined, 2000, 'init')

    const init = workers[0]!.find('init')!
    expect(init.dbPath).toBe(h.dbPath)
    expect(init.key).toBeInstanceOf(Uint8Array)
    expect(init.key.length).toBe(32)
    expect(init.keyId.length).toBeGreaterThan(0)
    workers[0]!.respond({ id: init.id, ok: true, result: EMPTY_STATS })
    await waitFor(() => service.status().state === 'ready', 2000, 'ready')
    await waitFor(() => workers[0]!.find('sync') !== undefined, 2000, 'sync after init')
    const sync = workers[0]!.find('sync')!
    expect(sync.sessions.map((session) => session.id)).toEqual(
      h.store.listAllSessions().map((session) => session.id),
    )
    workers[0]!.respond({
      id: sync.id,
      ok: true,
      result: { indexedSessions: 2, staleSessions: 0, pendingJobs: 0 },
    })

    // 单次查询超时：本次返回 null，但 worker 保活、后续查询仍可继续走索引。
    const sessions = descriptorsFor(h)
    const pending = service.search({ query: '数据库迁移', options: {}, sessions })
    await waitFor(() => workers[0]!.find('query') !== undefined, 2000, 'query posted')
    expect(await pending).toBeNull()
    expect(service.status().state).toBe('ready')
    expect(service.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(workers[0]!.terminated).toBe(false)

    // 连续第二次超时才判定 worker 卡死：降级 QUERY_TIMEOUT 并重启。
    const second = service.search({ query: '数据库迁移', options: {}, sessions })
    await waitFor(() => workers[0]!.findAll('query').length === 2, 2000, 'second query posted')
    expect(await second).toBeNull()
    expect(service.status().state).toBe('unavailable')
    expect(service.status().reasonCode).toBe('QUERY_TIMEOUT')
    expect(service.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(workers[0]!.terminated).toBe(true)

    await waitFor(() => workers.length === 2 && workers[1]!.find('init') !== undefined, 3000, 'restart init')
    const init2 = workers[1]!.find('init')!
    workers[1]!.respond({
      id: init2.id,
      ok: true,
      result: { indexedSessions: 2, staleSessions: 0, pendingJobs: 0 },
    })
    await waitFor(() => service.status().state === 'ready', 2000, 'ready after restart')
    await waitFor(() => workers[1]!.find('sync') !== undefined, 2000, 'sync after restart')
    workers[1]!.respond({
      id: workers[1]!.find('sync')!.id,
      ok: true,
      result: { indexedSessions: 2, staleSessions: 0, pendingJobs: 0 },
    })

    const next = service.search({ query: '数据库迁移', options: {}, sessions })
    await waitFor(() => workers[1]!.find('query') !== undefined, 2000, 'second query')
    const queryMessage = workers[1]!.find('query')!
    workers[1]!.respond({
      id: queryMessage.id,
      ok: true,
      result: { hits: [], scanned: 1, skipped: 0, truncated: false },
    })
    expect(await next).toEqual({ hits: [], scanned: 1, skipped: 0, truncated: false })
    await service.stop()
  })

  it('returns null and records USAGE_INDEX_UNAVAILABLE when the worker errors on usageQuery', async () => {
    const h = createHarness()
    buildSimpleFixture(h)
    const protection = createProtection()
    const workers: ManualWorker[] = []
    const service = new SearchIndexService({
      protection: protection.adapter,
      platform: 'darwin',
      keyDir: h.dir,
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      sessionIds: () => h.store.listAllSessions().map((session) => session.id),
      workerPath: '/virtual/search-index-worker.js',
      workerFactory: () => {
        const worker = new ManualWorker()
        workers.push(worker)
        return worker
      },
      usageTimeoutMs: 1000,
    })
    service.start()
    await waitFor(() => workers.length === 1 && workers[0]!.find('init') !== undefined, 2000, 'init')
    const init = workers[0]!.find('init')!
    workers[0]!.respond({ id: init.id, ok: true, result: EMPTY_STATS })
    await waitFor(() => service.status().state === 'ready', 2000, 'ready')
    const sync = workers[0]!.find('sync')
    if (sync) workers[0]!.respond({ id: sync.id, ok: true, result: EMPTY_STATS })

    const promise = service.usageSummary({
      query: { range: 'all', now: Date.now() },
      labels: LABELS,
    })
    await waitFor(() => workers[0]!.find('usageQuery') !== undefined, 2000, 'usage query posted')
    const usage = workers[0]!.find('usageQuery')!
    expect(usage.labels).toEqual(LABELS)
    workers[0]!.respond({
      id: usage.id,
      ok: false,
      errorCode: 'USAGE_INDEX_UNAVAILABLE',
      message: 'ledger io failed',
    })
    expect(await promise).toBeNull()
    expect(service.status().lastErrorCode).toBe('USAGE_INDEX_UNAVAILABLE')
    expect(service.status().state).toBe('ready')
    await service.stop()
  })

  it('reports init timeout as unavailable(INIT_FAILED) and does not hang', async () => {
    const h = createHarness()
    buildSimpleFixture(h)
    const protection = createProtection()
    const workers: ManualWorker[] = []
    const service = new SearchIndexService({
      protection: protection.adapter,
      platform: 'darwin',
      keyDir: h.dir,
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      sessionIds: () => h.store.listAllSessions().map((session) => session.id),
      workerPath: '/virtual/search-index-worker.js',
      workerFactory: () => {
        const worker = new ManualWorker()
        workers.push(worker)
        return worker
      },
      initTimeoutMs: 25,
    })
    service.start()
    await waitFor(() => service.status().state === 'unavailable', 2000, 'init timeout state')
    expect(service.status().reasonCode).toBe('INIT_FAILED')
    expect(service.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')
    expect(workers[0]?.terminated).toBe(true)
    await service.stop()
  })

  it('startOnDemand 未主动启动时不创建 worker，首次搜索才按需拉起并回退本次扫描', async () => {
    const h = createHarness()
    buildSimpleFixture(h)
    const protection = createProtection()
    const workers: ManualWorker[] = []
    const service = new SearchIndexService({
      protection: protection.adapter,
      platform: 'darwin',
      keyDir: h.dir,
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      sessionIds: () => h.store.listAllSessions().map((session) => session.id),
      workerPath: '/virtual/search-index-worker.js',
      workerFactory: () => {
        const worker = new ManualWorker()
        workers.push(worker)
        return worker
      },
      startOnDemand: true,
      batchLimits: { maxSessions: 7, maxTextBytes: 2048, maxDurationMs: 50 },
    })
    expect(workers).toHaveLength(0)

    const fallback = await service.search({ query: '数据库迁移', options: {}, sessions: descriptorsFor(h) })
    expect(fallback).toBeNull()
    await waitFor(() => workers.length === 1 && workers[0]!.find('init') !== undefined, 2000, 'on-demand init')
    const init = workers[0]!.find('init')!
    expect(init.batchLimits).toEqual({ maxSessions: 7, maxTextBytes: 2048, maxDurationMs: 50 })
    workers[0]!.respond({ id: init.id, ok: true, result: EMPTY_STATS })
    await waitFor(() => service.status().state === 'ready', 2000, 'on-demand ready')
    await service.stop()
  })

  it('searchIndexBatchLimitsFromEnv 解析批预算覆盖并拒绝非法值', () => {
    expect(searchIndexBatchLimitsFromEnv({})).toBeUndefined()
    expect(
      searchIndexBatchLimitsFromEnv({
        NIOMA_SEARCH_INDEX_BATCH_SESSIONS: '25',
        NIOMA_SEARCH_INDEX_BATCH_BYTES: '1048576',
        NIOMA_SEARCH_INDEX_BATCH_MS: '40',
      }),
    ).toEqual({ maxSessions: 25, maxTextBytes: 1048576, maxDurationMs: 40 })
    expect(
      searchIndexBatchLimitsFromEnv({
        NIOMA_SEARCH_INDEX_BATCH_SESSIONS: '0',
        NIOMA_SEARCH_INDEX_BATCH_BYTES: 'abc',
        NIOMA_SEARCH_INDEX_BATCH_MS: '-5',
      }),
    ).toBeUndefined()
  })

  it('空闲超时后关闭 worker 释放内存，下次查询按需重新拉起', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService({ idleTimeoutMs: 40 })
    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'initial index before idle',
    )
    expect(fixture.workers).toHaveLength(1)
    await waitFor(() => service.status().state === 'disabled', 3000, 'idle stop')
    expect(service.status().indexedSessions).toBe(0)

    // 空闲关闭后的下一次查询自动重新拉起 worker（本次仍回退扫描返回 null）。
    const fallback = await service.search({
      query: '数据库迁移',
      options: {},
      sessions: descriptorsFor(h),
    })
    expect(fallback).toBeNull()
    await waitFor(() => fixture.workers.length === 2, 3000, 'restart on demand after idle')
    await waitFor(() => service.status().state === 'ready', 3000, 'ready after idle restart')
    await service.stop()
  })

  it('idleTimeoutMs=0 时空闲不关闭 worker（回退常驻）', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService({ idleTimeoutMs: 0 })
    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'initial index',
    )
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(service.status().state).toBe('ready')
    expect(fixture.workers).toHaveLength(1)
    await service.stop()
  })

  it('maps a worker crash to WORKER_EXITED and restarts with sync replay', async () => {
    const h = createHarness()
    buildSimpleFixture(h)
    const protection = createProtection()
    const workers: ManualWorker[] = []
    const service = new SearchIndexService({
      protection: protection.adapter,
      platform: 'darwin',
      keyDir: h.dir,
      dbPath: h.dbPath,
      sessionsDir: h.sessionsDir,
      ledgerPath: h.ledgerPath,
      sessionIds: () => h.store.listAllSessions().map((session) => session.id),
      workerPath: '/virtual/search-index-worker.js',
      workerFactory: () => {
        const worker = new ManualWorker()
        workers.push(worker)
        return worker
      },
      restartBaseDelayMs: 5,
      restartMaxDelayMs: 10,
      maxRestartAttempts: 2,
    })
    service.start()
    await waitFor(() => workers.length === 1 && workers[0]!.find('init') !== undefined, 2000, 'init')
    workers[0]!.crash()
    expect(service.status().state).toBe('unavailable')
    expect(service.status().reasonCode).toBe('WORKER_EXITED')
    expect(service.status().lastErrorCode).toBe('INDEX_UNAVAILABLE')

    await waitFor(() => workers.length === 2 && workers[1]!.find('init') !== undefined, 2000, 'restart')
    const init2 = workers[1]!.find('init')!
    workers[1]!.respond({ id: init2.id, ok: true, result: EMPTY_STATS })
    await waitFor(() => service.status().state === 'ready', 2000, 'ready after restart')
    await waitFor(() => workers[1]!.find('sync') !== undefined, 2000, 'sync replay after restart')
    expect(workers[1]!.find('sync')!.sessions.length).toBe(2)
    await service.stop()
  })
})

describe('SearchIndexService.diagnostics（纯数字诊断）', () => {
  it('返回状态、worker 活动标记与索引库文件大小，不打开数据库', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService()
    expect(service.diagnostics()).toMatchObject({ state: 'disabled', active: false, indexedSessions: 0 })
    service.start()
    await waitFor(
      () => service.status().state === 'ready' && service.status().indexedSessions === 2,
      5000,
      'index ready for diagnostics',
    )
    const diag = service.diagnostics()
    expect(diag).toMatchObject({ state: 'ready', active: true, indexedSessions: 2, pendingJobs: 0 })
    expect(diag.dbBytes).toBeGreaterThan(0)
    await service.stop()
  })
})

describe('SearchIndexService.collectWorkerDiagnostics', () => {
  it('worker 已启动时返回 isolate 堆/内存自报；未启动返回 undefined', async () => {
    const fixture = createServiceFixture()
    const { h } = fixture
    buildSimpleFixture(h)
    const service = fixture.createService()
    expect(await service.collectWorkerDiagnostics()).toBeUndefined()
    service.start()
    await waitFor(() => service.status().state === 'ready', 5000, 'worker ready')
    const diag = await service.collectWorkerDiagnostics()
    expect(diag).toBeDefined()
    expect(diag!.heapUsed).toBeGreaterThan(0)
    expect(diag!.heapTotal).toBeGreaterThanOrEqual(diag!.heapUsed)
    expect(diag!.rss).toBeGreaterThan(0)
    expect(diag!.sqlitePages).toBeGreaterThan(0)
    expect(diag!.sqlitePageSize).toBeGreaterThan(0)
    await service.stop()
    expect(await service.collectWorkerDiagnostics()).toBeUndefined()
  })
})
