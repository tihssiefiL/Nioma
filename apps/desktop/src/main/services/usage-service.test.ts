import { afterEach, describe, expect, it } from 'vitest'
import type { UsageQuery, UsageSummary } from '@nioma/protocol'
import type { SafeStorageAdapter } from '../storage/credential-store'
import { SearchIndexEngine } from './search-index/engine'
import type { MainToWorker } from './search-index/messages'
import { createWorkerRuntime, type WorkerRuntime } from './search-index/runtime'
import { cleanupHarnesses, createHarness, type TestHarness } from './search-index/test-fixtures'
import type { SearchIndexWorkerPort } from './search-index-service'
import { SearchIndexService } from './search-index-service'
import { aggregateUsage } from './usage-aggregate'
import { UsageService, type UsageIndexSource } from './usage-service'

afterEach(() => {
  cleanupHarnesses()
})

const CHANNELS = [{ id: 'ch-1', label: '渠道一' }]

/** 测试用系统保护：格式不是重点，只要能往返包装密钥即可。 */
function protection(): SafeStorageAdapter {
  const prefix = 'index-key:'
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(prefix + plain, 'utf8'),
    decryptString: (blob) => {
      const text = blob.toString('utf8')
      if (!text.startsWith(prefix)) throw new Error('bad wrapped blob')
      return text.slice(prefix.length)
    },
    getSelectedStorageBackend: () => 'keychain',
  }
}

/** 进程内 worker：用真实引擎驱动 runtime（不启动 Worker 线程）。 */
class InProcessWorker implements SearchIndexWorkerPort {
  readonly posted: MainToWorker[] = []
  terminated = false
  private runtime: WorkerRuntime | null = null
  private readonly messageListeners: Array<(message: unknown) => void> = []

  postMessage(raw: unknown): void {
    const message = raw as MainToWorker
    this.posted.push(message)
    if (this.terminated) return
    if (!this.runtime) {
      this.runtime = createWorkerRuntime({
        createEngine: (init) =>
          new SearchIndexEngine({
            dbPath: init.dbPath,
            sessionsDir: init.sessionsDir,
            ledgerPath: init.ledgerPath,
            key: init.key,
            keyId: init.keyId,
          }),
        post: (message) => {
          for (const listener of [...this.messageListeners]) listener(message)
        },
        schedule: (task) => setImmediate(task),
      })
    }
    this.runtime.handle(message)
  }

  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.push(listener)
  }
  onError(_listener: (error: Error) => void): void {
    // 测试 worker 不注入错误事件。
  }
  onExit(_listener: (code: number) => void): void {
    // 测试 worker 不注入退出事件。
  }
  terminate(): Promise<number> {
    this.terminated = true
    return Promise.resolve(0)
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function createIndexService(h: TestHarness): SearchIndexService {
  return new SearchIndexService({
    protection: protection(),
    platform: 'darwin',
    keyDir: h.dir,
    dbPath: h.dbPath,
    sessionsDir: h.sessionsDir,
    ledgerPath: h.ledgerPath,
    sessionIds: () => h.store.listAllSessions().map((session) => session.id),
    workerPath: '/virtual/search-index-worker.js',
    workerFactory: () => new InProcessWorker(),
    debounceMs: 10,
  })
}

function createUsageService(h: TestHarness, searchIndex?: UsageIndexSource): UsageService {
  return new UsageService({
    ledger: h.ledger,
    sessionsDir: h.sessionsDir,
    store: h.store,
    channels: { list: () => CHANNELS },
    ...(searchIndex ? { searchIndex } : {}),
    log: h.log,
  })
}

/** 一轮带 usage 的会话日志：首次 summary 的 ensureBackfilled 会把它估算进账本。 */
function seedUsage(h: TestHarness): string {
  const session = h.store.createSession({
    projectId: h.project.id,
    title: '用量会话',
    channelId: 'ch-1',
    modelId: 'm-1',
  })
  const at = new Date(2026, 5, 10, 10, 0, 0).getTime()
  h.log.appendTurnStart(session.id, 't1', '你好')
  h.log.appendTurnEnd(session.id, {
    id: 't1',
    text: '好的',
    status: 'done',
    changes: [],
    startedAt: at,
    durationMs: 500,
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, total: 126 },
  })
  return session.id
}

function expectedUsage(h: TestHarness, query: UsageQuery): UsageSummary {
  const channelNames = new Map(CHANNELS.map((channel) => [channel.id, channel.label]))
  const projectNames = new Map(h.store.listProjects().map((project) => [project.id, project.name]))
  return aggregateUsage(h.ledger.readAll(), query, {
    labelFor: (kind, key) => {
      if (kind === 'channel') return channelNames.get(key)
      if (kind === 'project') return projectNames.get(key)
      return undefined
    },
  })
}

describe('UsageService.summary（索引优先 + 回退）', () => {
  it('uses the real index service and matches aggregateUsage(ledger.readAll())', async () => {
    const h = createHarness()
    seedUsage(h)
    const indexService = createIndexService(h)
    indexService.start()
    await waitFor(() => indexService.status().state === 'ready', 5000, 'index ready')

    try {
      const service = createUsageService(h, indexService)
      const query: UsageQuery = { range: 'all', now: new Date(2026, 5, 15, 12).getTime() }
      const summary = await service.summary(query)
      const expected = expectedUsage(h, query)

      expect(summary).toEqual(expected)
      expect(summary.estimatedEntries).toBe(1)
      expect(summary.totals.input).toBe(100)
      await waitFor(() => indexService.status().usage?.entries === 1, 2000, 'usage stats')

      // 再次查询（索引已同步过账本）仍与账本聚合一致。
      expect(await service.summary(query)).toEqual(expected)
    } finally {
      await indexService.stop()
    }
  })

  it('falls back to ledger aggregation when the index returns null, throws, or is absent', async () => {
    const h = createHarness()
    seedUsage(h)
    const query: UsageQuery = { range: 'all', now: new Date(2026, 5, 15, 12).getTime() }

    const nullIndex: UsageIndexSource = { usageSummary: async () => null }
    const withNull = await createUsageService(h, nullIndex).summary(query)
    const expected = expectedUsage(h, query)
    expect(withNull).toEqual(expected)

    const throwing: UsageIndexSource = {
      usageSummary: async () => {
        throw new Error('index down')
      },
    }
    expect(await createUsageService(h, throwing).summary(query)).toEqual(expected)
    expect(await createUsageService(h).summary(query)).toEqual(expected)
  })

  it('passes current channel labels and project names to the index', async () => {
    const h = createHarness()
    seedUsage(h)
    const received: Array<{ query: UsageQuery; labels: unknown }> = []
    const fakeSummary = { generatedAt: 1 } as unknown as UsageSummary
    const index: UsageIndexSource = {
      usageSummary: async (input) => {
        received.push(input)
        return fakeSummary
      },
    }

    const result = await createUsageService(h, index).summary({ range: '7d' })
    expect(result).toBe(fakeSummary)
    expect(received).toEqual([
      {
        query: { range: '7d' },
        labels: {
          channels: [{ id: 'ch-1', label: '渠道一' }],
          projects: [{ id: h.project.id, name: 'Demo' }],
        },
      },
    ])
  })
})
