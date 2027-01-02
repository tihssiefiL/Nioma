import { existsSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  describeError,
  type SearchIndexReasonCode,
  type SearchIndexStats,
  type SearchIndexStatus,
  type SessionSearchResult,
  type UsageQuery,
  type UsageSummary,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import type { SafeStorageAdapter } from '../storage/credential-store'
import {
  SearchIndexKeyStore,
  type SearchIndexKeyMaterial,
} from '../storage/search-index-key'
import {
  isWorkerResponse,
  isWorkerDiagnostics,
  isWorkerStatusMessage,
  type MainToWorker,
  type QueryOptions,
  type UsageLabels,
  type WorkerResponse,
} from './search-index/messages'
import type { SessionDescriptor } from './session-search-core'

export type { SessionDescriptor } from './session-search-core'
export type { UsageLabels } from './search-index/messages'

/**
 * 主进程侧的搜索索引服务（P1）。
 *
 * 职责边界：
 * - 只发消息、不 import 数据库驱动、不打开索引库；worker 独占连接与密钥。
 * - 所有失败（密钥/驱动不可用、worker 退出、查询超时、错误响应）都返回
 *   null 或状态对象，调用方按既有路径回退（`searchSessions` / 读账本聚合）。
 * - `touch` 防抖合并（默认 500 ms）；worker 崩溃后按退避重启并重发 `sync`。
 * - 索引密钥来自独立的 `SearchIndexKeyStore`（safeStorage 包装，`keys.index`），
 *   主进程只在发送 init/rebuild 消息时短暂持有密钥字节，发送后立即清零。
 */

export interface SearchIndexSearchInput {
  query: string
  options: {
    projectId?: string
    mode?: 'agent' | 'chat'
    limit?: number
    perSessionLimit?: number
  }
  /** 已过滤、已排序的会话快照（顺序沿用 `listAllSessions()` + 过滤 + updatedAt 降序）。 */
  sessions: readonly SessionDescriptor[]
}

export interface SearchIndexUsageInput {
  query: UsageQuery
  labels: UsageLabels
}

/** 主进程看到的 worker 端口（node:worker_threads.Worker 的结构适配，便于注入）。 */
export interface SearchIndexWorkerPort {
  postMessage(message: unknown): void
  onMessage(listener: (message: unknown) => void): void
  onError(listener: (error: Error) => void): void
  onExit(listener: (code: number) => void): void
  terminate(): void | Promise<unknown>
}

export type SearchIndexWorkerFactory = (workerPath: string) => SearchIndexWorkerPort

export interface SearchIndexServiceOptions {
  /** 系统保护适配器（主进程传 electronSafeStorage；测试注入假的 protects）。 */
  protection: SafeStorageAdapter
  /** `secret-keys.json` 所在目录；默认 getConfigDir()。 */
  keyDir?: string
  platform?: NodeJS.Platform
  /** 加密索引库路径；默认 `<configDir>/index/index.db`。 */
  dbPath?: string
  sessionsDir?: string
  ledgerPath?: string
  /** 当前 store 成员快照（`listAllSessions().map(s => s.id)`），sync 与命中过滤用。 */
  sessionIds?: () => readonly string[]
  /** 加密实验会话来源（第十九轮）：worker 只读读取加密日志，不碰明文目录。 */
  sessionSource?: { kind: 'encrypted-append'; rootDir: string }
  /** worker 入口路径；默认 `join(__dirname, 'search-index-worker.js')`。 */
  workerPath?: string
  workerFactory?: SearchIndexWorkerFactory
  /** touch 防抖窗口，默认 500 ms。 */
  debounceMs?: number
  queryTimeoutMs?: number
  usageTimeoutMs?: number
  initTimeoutMs?: number
  rebuildTimeoutMs?: number
  shutdownTimeoutMs?: number
  syncTimeoutMs?: number
  restartBaseDelayMs?: number
  restartMaxDelayMs?: number
  maxRestartAttempts?: number
  now?: () => number
  keyStore?: SearchIndexKeyStore
  /** 可选：覆盖 worker 引擎默认批预算（会话数 / 文本字节 / 单批耗时）。 */
  batchLimits?: { maxSessions?: number; maxTextBytes?: number; maxDurationMs?: number }
  /**
   * 按需启动：未启动时收到 search/usageSummary 自动拉起 worker（首次仍回退扫描/账本）。
   * 用于把索引启动从启动窗口移出，只在用户用到搜索/用量时承担成本。
   */
  startOnDemand?: boolean
  /**
   * 空闲关闭 worker 的时间（毫秒）；0 表示禁用（常驻）。
   * 缺省读 NIOMA_SEARCH_INDEX_IDLE_TIMEOUT_MS，未设置则为 5 分钟。
   */
  idleTimeoutMs?: number
}

/** 从环境变量读取批预算覆盖（NIOMA_SEARCH_INDEX_BATCH_SESSIONS / _BYTES / _MS）。 */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000

function searchIndexIdleTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NIOMA_SEARCH_INDEX_IDLE_TIMEOUT_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_TIMEOUT_MS
  const value = Number(raw)
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : DEFAULT_IDLE_TIMEOUT_MS
}

export function searchIndexBatchLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { maxSessions?: number; maxTextBytes?: number; maxDurationMs?: number } | undefined {
  const limits: { maxSessions?: number; maxTextBytes?: number; maxDurationMs?: number } = {}
  const parse = (raw: string | undefined): number | undefined => {
    if (raw === undefined || raw.trim() === '') return undefined
    const value = Number(raw)
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
  }
  const maxSessions = parse(env.NIOMA_SEARCH_INDEX_BATCH_SESSIONS)
  const maxTextBytes = parse(env.NIOMA_SEARCH_INDEX_BATCH_BYTES)
  const maxDurationMs = parse(env.NIOMA_SEARCH_INDEX_BATCH_MS)
  if (maxSessions !== undefined) limits.maxSessions = maxSessions
  if (maxTextBytes !== undefined) limits.maxTextBytes = maxTextBytes
  if (maxDurationMs !== undefined) limits.maxDurationMs = maxDurationMs
  return Object.keys(limits).length > 0 ? limits : undefined
}

interface PendingRequest {
  resolve: (message: WorkerResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

const INACTIVE_STATUS: SearchIndexStatus = {
  state: 'disabled',
  indexedSessions: 0,
  staleSessions: 0,
  pendingJobs: 0,
}

function isSearchIndexStats(value: unknown): value is SearchIndexStats {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { indexedSessions?: unknown }).indexedSessions === 'number' &&
    typeof (value as { staleSessions?: unknown }).staleSessions === 'number' &&
    typeof (value as { pendingJobs?: unknown }).pendingJobs === 'number'
  )
}

function isSessionSearchResult(value: unknown): value is SessionSearchResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { hits?: unknown }).hits) &&
    typeof (value as { scanned?: unknown }).scanned === 'number' &&
    typeof (value as { skipped?: unknown }).skipped === 'number' &&
    typeof (value as { truncated?: unknown }).truncated === 'boolean'
  )
}

function isUsageSummary(value: unknown): value is UsageSummary {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { days?: unknown }).days) &&
    Array.isArray((value as { models?: unknown }).models) &&
    typeof (value as { totals?: unknown }).totals === 'object'
  )
}

function defaultWorkerFactory(workerPath: string): SearchIndexWorkerPort {
  // 可选：限制 worker isolate 堆上限（MiB），用于压低索引构建峰值；默认不限制。
  const rawHeap = process.env.NIOMA_SEARCH_INDEX_WORKER_HEAP_MB
  const heapMb = rawHeap !== undefined && rawHeap.trim() !== '' ? Number(rawHeap) : NaN
  const worker = Number.isFinite(heapMb) && heapMb >= 32
    ? new Worker(workerPath, { resourceLimits: { maxOldGenerationSizeMb: Math.floor(heapMb) } })
    : new Worker(workerPath)
  return {
    postMessage: (message) => worker.postMessage(message),
    onMessage: (listener) => {
      worker.on('message', (message) => listener(message))
    },
    onError: (listener) => {
      worker.on('error', (error) => listener(error))
    },
    onExit: (listener) => {
      worker.on('exit', (code) => listener(code))
    },
    terminate: () => worker.terminate(),
  }
}

export class SearchIndexService {
  private readonly options: SearchIndexServiceOptions
  private readonly keyStore: SearchIndexKeyStore
  private readonly dbPath: string
  private readonly sessionsDir: string
  private readonly ledgerPath: string
  private readonly workerPath: string
  private readonly workerFactory: SearchIndexWorkerFactory
  private readonly debounceMs: number
  private readonly queryTimeoutMs: number
  private readonly usageTimeoutMs: number
  private readonly initTimeoutMs: number
  private readonly rebuildTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly syncTimeoutMs: number
  private readonly restartBaseDelayMs: number
  private readonly restartMaxDelayMs: number
  private readonly maxRestartAttempts: number
  private readonly idleTimeoutMs: number
  private readonly diagnosticsTimeoutMs: number
  private readonly sessionSource: { kind: 'encrypted-append'; rootDir: string } | undefined

  private currentStatus: SearchIndexStatus = { ...INACTIVE_STATUS }
  private lastEmitted = ''
  private readonly listeners = new Set<(status: SearchIndexStatus) => void>()

  private active = false
  private worker: SearchIndexWorkerPort | null = null
  private workerReady = false
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingRequest>()

  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private restartAttempts = 0
  /** 连续查询超时次数：单次慢查询仅本次回退，连续 2 次才重启 worker。 */
  private consecutiveQueryTimeouts = 0

  private touchTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pendingTouches = new Set<string>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  /** 空闲关闭后再次查询时自动拉起 worker（即使 startOnDemand 关闭）。 */
  private idleStopped = false

  /** 主进程已知的会话成员集合（来自 sync / remove / touch）。 */
  private members = new Set<string>()
  private membersKnown = false

  constructor(options: SearchIndexServiceOptions) {
    this.options = options
    this.keyStore =
      options.keyStore ??
      new SearchIndexKeyStore({
        dir: options.keyDir ?? getConfigDir(),
        protection: options.protection,
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.now ? { now: options.now } : {}),
      })
    this.dbPath = options.dbPath ?? join(getConfigDir(), 'index', 'index.db')
    this.sessionsDir = options.sessionsDir ?? join(getConfigDir(), 'sessions')
    this.ledgerPath = options.ledgerPath ?? join(getConfigDir(), 'usage-ledger.jsonl')
    this.workerPath = options.workerPath ?? join(__dirname, 'search-index-worker.js')
    this.workerFactory = options.workerFactory ?? defaultWorkerFactory
    this.debounceMs = options.debounceMs ?? 500
    this.queryTimeoutMs = options.queryTimeoutMs ?? 2000
    // 首次同步超大用量账本（如 129 MiB）在后台逐块完成，默认给足时间避免
    // 退回到主进程同步 readAll 阻塞界面；期间搜索请求在分块之间正常响应。
    this.usageTimeoutMs = options.usageTimeoutMs ?? 15000
    this.initTimeoutMs = options.initTimeoutMs ?? 15000
    this.rebuildTimeoutMs = options.rebuildTimeoutMs ?? 15000
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 1500
    this.syncTimeoutMs = options.syncTimeoutMs ?? 5000
    this.restartBaseDelayMs = options.restartBaseDelayMs ?? 500
    this.restartMaxDelayMs = options.restartMaxDelayMs ?? 30000
    this.maxRestartAttempts = options.maxRestartAttempts ?? 5
    this.idleTimeoutMs = options.idleTimeoutMs ?? searchIndexIdleTimeoutFromEnv()
    this.diagnosticsTimeoutMs = 300
    this.sessionSource = options.sessionSource
  }

  // ------------------------------------------------------------- lifecycle

  /** 密钥可用后调用：打开索引库、同步成员并开始后台重建。 */
  start(): void {
    if (
      this.active &&
      (this.worker !== null || this.currentStatus.state === 'starting' || this.currentStatus.state === 'ready')
    ) {
      return
    }
    this.active = true
    this.idleStopped = false
    this.restartAttempts = 0
    this.consecutiveQueryTimeouts = 0
    this.clearRestartTimer()
    this.setState({ state: 'starting', reasonCode: undefined, lastErrorCode: undefined })
    void this.launchWorker().catch(() => {
      if (!this.active || this.workerReady) return
      this.setState({
        state: 'unavailable',
        reasonCode: 'INIT_FAILED',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
    })
  }

  /** 应用退出前调用：worker 置 last_clean_shutdown=1、关连接并退出。 */
  async stop(): Promise<void> {
    this.active = false
    this.consecutiveQueryTimeouts = 0
    this.clearIdleTimer()
    this.clearRestartTimer()
    if (this.touchTimer) {
      clearTimeout(this.touchTimer)
      this.touchTimer = null
    }
    this.pendingTouches.clear()

    const worker = this.worker
    if (worker) {
      if (this.workerReady) {
        await this.requestRaw((id) => ({ id, type: 'shutdown' }), this.shutdownTimeoutMs)
      }
      if (this.worker === worker) {
        this.worker = null
        this.workerReady = false
        try {
          await worker.terminate()
        } catch {
          // ignore
        }
      }
    }
    this.clearPendingRequests()
    this.workerReady = false
    this.commitStatus({ ...INACTIVE_STATUS, state: 'disabled' })
  }

  // ------------------------------------------------------------- mutation

  /** 日志/轮次变化（防抖合并后通知 worker 增量索引）。 */
  touch(sessionId: string): void {
    // 已删除会话的日志仍可能被运行中的轮次/残留队列写入：不能借 touch 重新加入成员
    //（否则会把已删内容重新索引回派生库，直到下一次 sync 才清掉）。
    if (this.options.sessionIds && !this.options.sessionIds().includes(sessionId)) return
    // worker 尚未启动或已空闲关闭时也记录变更，下次启动后由 afterReady 补发。
    this.pendingTouches.add(sessionId)
    if (this.membersKnown) this.members.add(sessionId)
    if (!this.active) return
    this.scheduleIdleStop()
    if (this.touchTimer) clearTimeout(this.touchTimer)
    this.touchTimer = setTimeout(() => {
      this.touchTimer = null
      this.flushPendingTouches()
    }, this.debounceMs)
  }

  /** 会话被删除 / 项目移除：立刻清行并更新成员集（不等防抖）。 */
  remove(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return
    const removed = new Set(sessionIds)
    for (const id of removed) {
      this.members.delete(id)
      this.pendingTouches.delete(id)
    }
    if (!this.active || !this.workerReady || !this.worker) return
    this.scheduleIdleStop()
    void this.requestRaw(
      (id) => ({ id, type: 'remove', sessionIds: [...removed] }),
      this.syncTimeoutMs,
    ).then((response) => {
      if (response && response.ok) this.applyStats(response.result)
    })
  }

  /**
   * 全量成员同步。不传参时用构造时注入的 `sessionIds` provider；
   * worker 未就绪时只记录成员，就绪后自动补发。
   */
  sync(sessions?: ReadonlyArray<{ id: string }>): void {
    let ids: string[] | null = null
    if (sessions) ids = sessions.map((session) => session.id)
    else if (this.options.sessionIds) ids = [...this.options.sessionIds()]
    if (ids) {
      this.members = new Set(ids)
      this.membersKnown = true
    }
    if (!this.active || !this.workerReady || !this.worker) return
    this.scheduleIdleStop()
    const target = ids ?? (this.membersKnown ? [...this.members] : null)
    if (target) this.sendSync(target)
  }

  // ---------------------------------------------------------------- query

  /** 索引可用时返回与 `searchSessions` 深等的结果；不可用/失败/短查询返回 null。 */
  async search(input: SearchIndexSearchInput): Promise<SessionSearchResult | null> {
    if (!this.active && (this.options.startOnDemand || this.idleStopped)) this.start()
    const needle = input.query.trim().toLowerCase()
    if (!needle) return { hits: [], scanned: 0, skipped: 0, truncated: false }
    // trigram 无法表示 <3 码点的子串：整次回退来源扫描。
    if ([...needle].length < 3) return null
    if (!this.active || !this.workerReady || !this.worker) return null
    this.scheduleIdleStop()

    const options: QueryOptions = {}
    if (input.options.limit !== undefined) options.limit = input.options.limit
    if (input.options.perSessionLimit !== undefined) {
      options.perSessionLimit = input.options.perSessionLimit
    }
    const response = await this.requestRaw(
      (id) => ({
        id,
        type: 'query',
        query: input.query,
        options,
        sessions: [...input.sessions],
      }),
      this.queryTimeoutMs,
      () => this.handleQueryTimeout(),
    )
    if (!response) return null
    this.consecutiveQueryTimeouts = 0
    if (!response.ok) {
      this.setState({ lastErrorCode: response.errorCode })
      return null
    }
    if (!isSessionSearchResult(response.result)) return null
    const result = response.result

    // 返回前按当前 store 成员过滤一次：查询期间被删的会话不再出现。
    const live = this.currentMemberFilter()
    if (!live) return result
    return { ...result, hits: result.hits.filter((hit) => live.has(hit.sessionId)) }
  }

  /** 用量索引路径：成功返回与 `aggregateUsage(ledger.readAll(), ...)` 深等的汇总。 */
  async usageSummary(input: SearchIndexUsageInput): Promise<UsageSummary | null> {
    if (!this.active && (this.options.startOnDemand || this.idleStopped)) this.start()
    if (!this.active || !this.workerReady || !this.worker) return null
    this.scheduleIdleStop()
    const response = await this.requestRaw(
      (id) => ({
        id,
        type: 'usageQuery',
        query: input.query,
        labels: input.labels,
      }),
      this.usageTimeoutMs,
      () => {
        this.setState({ lastErrorCode: 'USAGE_INDEX_UNAVAILABLE' })
      },
    )
    if (!response || !response.ok) {
      this.setState({ lastErrorCode: 'USAGE_INDEX_UNAVAILABLE' })
      return null
    }
    if (!isUsageSummary(response.result)) return null
    return response.result
  }

  // -------------------------------------------------------------- status

  status(): SearchIndexStatus {
    return this.getStatusSnapshot()
  }

  /** 向 worker 线程请求自报内存（短超时，失败/未启动返回 undefined）。 */
  async collectWorkerDiagnostics(): Promise<import('./search-index/messages').WorkerDiagnostics | undefined> {
    if (!this.active || !this.workerReady || !this.worker) return undefined
    try {
      const response = await this.requestRaw((id) => ({ id, type: 'diagnostics' }), this.diagnosticsTimeoutMs)
      if (!response || !response.ok || !isWorkerDiagnostics(response.result)) return undefined
      return response.result
    } catch {
      return undefined
    }
  }

  /** 诊断用纯数字快照：状态、worker 是否活动与索引库文件大小（不打开 DB）。 */
  diagnostics(): import('@nioma/protocol').DiagnosticsSearchIndex {
    const status = this.getStatusSnapshot()
    let dbBytes: number | undefined
    try {
      const info = statSync(this.dbPath)
      if (info.isFile()) dbBytes = info.size
    } catch {
      // 库文件尚未创建或已清理。
    }
    return {
      state: status.state,
      indexedSessions: status.indexedSessions,
      staleSessions: status.staleSessions,
      pendingJobs: status.pendingJobs,
      active: this.active,
      ...(dbBytes !== undefined ? { dbBytes } : {}),
    }
  }

  onStatus(listener: (status: SearchIndexStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  // ------------------------------------------------------------- rebuild

  /**
   * 显式重建：轮换索引密钥并删除旧密文库后重扫。
   *
   * 这是唯一允许在「已有库但密钥缺失/不匹配」时轮换密钥的入口；普通启动
   * 遇到这些情况只会标记 unavailable 并保留原文件。
   */
  async rebuild(): Promise<void> {
    const availability = await this.keyStore.availabilityAsync({ refresh: true })
    if (!availability.available) {
      this.setState({
        state: 'unavailable',
        reasonCode: 'PROTECTION_UNAVAILABLE',
        lastErrorCode: 'INDEX_REBUILD_FAILED',
      })
      throw new Error(describeError('INDEX_REBUILD_FAILED', '系统保护不可用'))
    }
    const rotated = await this.keyStore.createAsync()
    if (!rotated.ok) {
      this.setState({
        state: 'unavailable',
        reasonCode: 'REBUILD_FAILED',
        lastErrorCode: 'INDEX_REBUILD_FAILED',
      })
      throw new Error(describeError('INDEX_REBUILD_FAILED', rotated.detail))
    }

    this.active = true
    this.restartAttempts = 0
    this.clearRestartTimer()

    const material: SearchIndexKeyMaterial = {
      key: rotated.key,
      keyId: rotated.keyId,
      keyVersion: rotated.keyVersion,
    }

    // 初始化中/重启退避中的旧 worker 不可用：先丢弃它（终止线程并清掉 pending，
    // 防止它残留的 init 超时回调污染后续状态）。
    if (this.worker && !this.workerReady) this.dropActiveWorker()

    if (this.worker && this.workerReady) {
      const keyBytes = new Uint8Array(material.key)
      material.key.fill(0)
      const pendingRebuild = this.requestRaw(
        (id) => ({ id, type: 'rebuild', key: keyBytes, keyId: material.keyId }),
        this.rebuildTimeoutMs,
      )
      // postMessage 会同步 structured-clone 消息体；主进程侧副本立刻清零。
      keyBytes.fill(0)
      const response = await pendingRebuild
      if (!response || !response.ok) {
        this.dropActiveWorker()
        this.setState({
          state: 'unavailable',
          reasonCode: 'REBUILD_FAILED',
          lastErrorCode: 'INDEX_REBUILD_FAILED',
        })
        this.scheduleRestart()
        throw new Error(describeError('INDEX_REBUILD_FAILED', response && !response.ok ? response.message : undefined))
      }
      this.setState({ state: 'ready', reasonCode: undefined, lastErrorCode: undefined })
      this.applyStats(response.result)
      this.afterReady()
      this.scheduleIdleStop()
      return
    }

    // 没有可用 worker（此前的密钥/驱动失败）：此时没有打开的连接，直接清掉派生文件。
    this.removeDbFiles()
    this.setState({ state: 'starting', reasonCode: undefined, lastErrorCode: undefined })
    const ok = await this.spawnAndInit(material)
    if (!ok) {
      this.setState({ lastErrorCode: 'INDEX_REBUILD_FAILED' })
      throw new Error(describeError('INDEX_REBUILD_FAILED'))
    }
    if (this.options.sessionIds) this.sync()
  }

  // --------------------------------------------------------- worker logic

  private async launchWorker(): Promise<boolean> {
    const asyncProtection = this.keyStore.supportsAsyncProtection()
    const availability = asyncProtection
      ? await this.keyStore.availabilityAsync()
      : this.keyStore.availability()
    if (!availability.available) {
      this.setState({
        state: 'unavailable',
        reasonCode: 'PROTECTION_UNAVAILABLE',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
      return false
    }
    const loaded = asyncProtection
      ? await this.keyStore.loadAsync()
      : this.keyStore.load()
    let material: SearchIndexKeyMaterial
    if (loaded.status === 'ok') {
      material = { key: loaded.key, keyId: loaded.keyId, keyVersion: loaded.keyVersion }
    } else if (loaded.status === 'missing') {
      if (existsSync(this.dbPath)) {
        // 已有密文库但密钥缺失：保留原文件，不自动生成新密钥覆盖。
        this.setState({
          state: 'unavailable',
          reasonCode: 'KEY_MISSING',
          lastErrorCode: 'INDEX_UNAVAILABLE',
        })
        return false
      }
      const created = asyncProtection
        ? await this.keyStore.createAsync()
        : this.keyStore.create()
      if (!created.ok) {
        this.setState({
          state: 'unavailable',
          reasonCode: created.reason === 'unavailable' ? 'PROTECTION_UNAVAILABLE' : 'KEY_MISSING',
          lastErrorCode: 'INDEX_UNAVAILABLE',
        })
        return false
      }
      material = { key: created.key, keyId: created.keyId, keyVersion: created.keyVersion }
    } else if (loaded.status === 'unavailable') {
      this.setState({
        state: 'unavailable',
        reasonCode: 'PROTECTION_UNAVAILABLE',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
      return false
    } else {
      // unreadable：条目损坏或系统保护解不开，不覆盖原条目。
      this.setState({
        state: 'unavailable',
        reasonCode: 'KEY_MISSING',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
      return false
    }
    return this.spawnAndInit(material)
  }

  private spawnAndInit(material: SearchIndexKeyMaterial): Promise<boolean> {
    if (!this.active) {
      material.key.fill(0)
      return Promise.resolve(false)
    }
    // 正常情况下调用方已保证没有旧 worker；防御性丢弃残留实例，避免覆盖后泄漏线程与旧请求。
    if (this.worker) this.dropActiveWorker()
    let worker: SearchIndexWorkerPort
    try {
      worker = this.workerFactory(this.workerPath)
    } catch (error) {
      material.key.fill(0)
      this.setState({
        state: 'unavailable',
        reasonCode: 'INIT_FAILED',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
      return Promise.resolve(false)
    }
    this.worker = worker
    this.workerReady = false
    this.attachWorker(worker)

    const keyBytes = new Uint8Array(material.key)
    material.key.fill(0)
    const pending = this.requestRaw(
      (id) => ({
        id,
        type: 'init',
        dbPath: this.dbPath,
        key: keyBytes,
        keyId: material.keyId,
        sessionsDir: this.sessionsDir,
        ledgerPath: this.ledgerPath,
        ...(this.options.batchLimits ? { batchLimits: this.options.batchLimits } : {}),
        ...(this.sessionSource ? { sessionSource: this.sessionSource } : {}),
      }),
      this.initTimeoutMs,
      () => {
        // 只有仍是当前 worker 时才处理超时：已被 rebuild/替换的旧 worker 不得污染状态。
        if (this.worker !== worker) return
        this.dropActiveWorker()
        this.setState({
          state: 'unavailable',
          reasonCode: 'INIT_FAILED',
          lastErrorCode: 'INDEX_UNAVAILABLE',
        })
      },
    )
    keyBytes.fill(0)
    return pending.then((response) => {
      if (this.worker !== worker) return false
      if (!response) {
        // postMessage 同步失败（worker 端口已不可用）：清理并报 INIT_FAILED，不能停在 starting。
        this.dropWorker(worker)
        this.setState({
          state: 'unavailable',
          reasonCode: 'INIT_FAILED',
          lastErrorCode: 'INDEX_UNAVAILABLE',
        })
        return false
      }
      if (!response.ok) {
        this.dropWorker(worker)
        const code = response.errorCode
        const reason: SearchIndexReasonCode =
          code === 'DRIVER_UNAVAILABLE'
            ? 'DRIVER_UNAVAILABLE'
            : code === 'KEY_OR_CORRUPT' || code === 'KEY_MISMATCH'
              ? 'KEY_OR_CORRUPT'
              : 'INIT_FAILED'
        this.setState({
          state: 'unavailable',
          reasonCode: reason,
          lastErrorCode: 'INDEX_UNAVAILABLE',
        })
        return false
      }
      this.workerReady = true
      this.restartAttempts = 0
      this.consecutiveQueryTimeouts = 0
      this.setState({ state: 'ready', reasonCode: undefined, lastErrorCode: undefined })
      this.applyStats(response.result)
      this.afterReady()
      this.scheduleIdleStop()
      return true
    })
  }

  private afterReady(): void {
    if (!this.active || !this.workerReady) return
    const ids = this.membersKnown
      ? [...this.members]
      : this.options.sessionIds
        ? [...this.options.sessionIds()]
        : null
    if (ids) {
      if (!this.membersKnown) {
        this.members = new Set(ids)
        this.membersKnown = true
      }
      this.sendSync(ids)
    }
    this.flushPendingTouches()
  }

  private sendSync(ids: string[]): void {
    void this.requestRaw(
      (id) => ({ id, type: 'sync', sessions: ids.map((sessionId) => ({ id: sessionId })) }),
      this.syncTimeoutMs,
    ).then((response) => {
      if (response && response.ok) this.applyStats(response.result)
    })
  }

  private flushPendingTouches(): void {
    if (!this.active || !this.workerReady || !this.worker) return
    if (this.pendingTouches.size === 0) return
    const ids = [...this.pendingTouches]
    this.pendingTouches.clear()
    void this.requestRaw(
      (id) => ({ id, type: 'touch', sessionIds: ids }),
      this.syncTimeoutMs,
    ).then((response) => {
      if (response && response.ok) this.applyStats(response.result)
    })
  }

  /** 重置空闲关闭计时；禁用（<=0）或未运行时清理计时器。 */
  private scheduleIdleStop(): void {
    this.clearIdleTimer()
    if (this.idleTimeoutMs <= 0 || !this.active || !this.worker) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (!this.active || !this.worker) return
      if (!this.workerReady || this.pending.size > 0 || this.currentStatus.pendingJobs > 0) {
        this.scheduleIdleStop()
        return
      }
      // 空闲关闭：释放 worker 线程与 SQLite 连接内存；下次查询按需重新拉起。
      this.idleStopped = true
      void this.stop().catch(() => undefined)
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private attachWorker(worker: SearchIndexWorkerPort): void {
    worker.onMessage((message) => this.onWorkerMessage(worker, message))
    worker.onError(() => this.onWorkerFailure(worker, 'WORKER_EXITED'))
    worker.onExit(() => this.onWorkerFailure(worker, 'WORKER_EXITED'))
  }

  private onWorkerMessage(worker: SearchIndexWorkerPort, raw: unknown): void {
    if (this.worker !== worker) return
    if (isWorkerStatusMessage(raw)) {
      if (!this.workerReady) return
      this.applyStats(raw.stats)
      if (raw.lastErrorCode !== undefined) this.setState({ lastErrorCode: raw.lastErrorCode })
      // 后台建索引推送说明 worker 仍在工作，重置空闲计时。
      this.scheduleIdleStop()
      return
    }
    if (!isWorkerResponse(raw)) return
    const entry = this.pending.get(raw.id)
    if (!entry) return
    this.pending.delete(raw.id)
    clearTimeout(entry.timer)
    entry.resolve(raw)
  }

  private onWorkerFailure(worker: SearchIndexWorkerPort, reason: SearchIndexReasonCode): void {
    if (this.worker !== worker) return
    this.clearIdleTimer()
    this.worker = null
    this.workerReady = false
    this.clearPendingRequests()
    try {
      void worker.terminate()
    } catch {
      // ignore
    }
    if (!this.active) return
    this.setState({
      state: 'unavailable',
      reasonCode: reason,
      lastErrorCode: 'INDEX_UNAVAILABLE',
    })
    this.scheduleRestart()
  }

  private handleQueryTimeout(): void {
    if (!this.active) return
    this.consecutiveQueryTimeouts += 1
    if (this.consecutiveQueryTimeouts < 2) {
      // 单次慢查询只让本次请求回退扫描：不丢弃 worker，也不让后续查询一起退化。
      // 真实大库冷查询可能超过默认 2s；只有连续两次超时才认为 worker 卡死并重启。
      this.setState({ lastErrorCode: 'INDEX_UNAVAILABLE' })
      return
    }
    this.consecutiveQueryTimeouts = 0
    this.dropActiveWorker()
    this.setState({
      state: 'unavailable',
      reasonCode: 'QUERY_TIMEOUT',
      lastErrorCode: 'INDEX_UNAVAILABLE',
    })
    this.scheduleRestart()
  }

  private scheduleRestart(): void {
    if (!this.active || this.restartTimer) return
    if (this.restartAttempts >= this.maxRestartAttempts) return
    const attempt = this.restartAttempts
    this.restartAttempts += 1
    const delay = Math.min(this.restartMaxDelayMs, this.restartBaseDelayMs * 2 ** attempt)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.active) return
      void this.restartWorker().catch(() => {
        if (!this.active) return
        this.setState({
          state: 'unavailable',
          reasonCode: 'INIT_FAILED',
          lastErrorCode: 'INDEX_UNAVAILABLE',
        })
      })
    }, delay)
  }

  private async restartWorker(): Promise<void> {
    if (!this.active) return
    const availability = await this.keyStore.availabilityAsync()
    if (!availability.available) {
      this.setState({
        state: 'unavailable',
        reasonCode: 'PROTECTION_UNAVAILABLE',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
      return
    }
    const loaded = await this.keyStore.loadAsync()
    if (loaded.status !== 'ok') {
      this.setState({
        state: 'unavailable',
        reasonCode: 'KEY_MISSING',
        lastErrorCode: 'INDEX_UNAVAILABLE',
      })
      return
    }
    await this.spawnAndInit({ key: loaded.key, keyId: loaded.keyId, keyVersion: loaded.keyVersion })
  }

  // ------------------------------------------------------------- requests

  private requestRaw(
    build: (id: number) => MainToWorker,
    timeoutMs: number,
    onTimeout?: () => void,
  ): Promise<WorkerResponse | null> {
    const worker = this.worker
    if (!worker) return Promise.resolve(null)
    const id = this.nextRequestId
    this.nextRequestId += 1
    return new Promise<WorkerResponse | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        resolve(null)
        onTimeout?.()
      }, Math.max(1, timeoutMs))
      this.pending.set(id, { resolve, timer })
      try {
        worker.postMessage(build(id))
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(null)
      }
    })
  }

  private clearPendingRequests(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.resolve(null)
    }
    this.pending.clear()
  }

  private dropActiveWorker(): void {
    const worker = this.worker
    this.worker = null
    this.workerReady = false
    this.clearPendingRequests()
    if (worker) {
      try {
        void worker.terminate()
      } catch {
        // ignore
      }
    }
  }

  private dropWorker(worker: SearchIndexWorkerPort): void {
    if (this.worker === worker) {
      this.worker = null
      this.workerReady = false
    }
    this.clearPendingRequests()
    try {
      void worker.terminate()
    } catch {
      // ignore
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private removeDbFiles(): void {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${this.dbPath}${suffix}`, { force: true })
      } catch {
        // ignore
      }
    }
  }

  private currentMemberFilter(): Set<string> | null {
    if (this.options.sessionIds) return new Set(this.options.sessionIds())
    return this.membersKnown ? this.members : null
  }

  // -------------------------------------------------------------- status IO

  private applyStats(result: unknown): void {
    if (!isSearchIndexStats(result)) return
    const next: SearchIndexStatus = {
      ...this.currentStatus,
      indexedSessions: result.indexedSessions,
      staleSessions: result.staleSessions,
      pendingJobs: result.pendingJobs,
    }
    if (result.lastIndexedAt !== undefined) next.lastIndexedAt = result.lastIndexedAt
    else delete next.lastIndexedAt
    if (result.usage) next.usage = { ...result.usage }
    else delete next.usage
    this.commitStatus(next)
  }

  private setState(patch: Partial<SearchIndexStatus>): void {
    this.commitStatus({ ...this.currentStatus, ...patch })
  }

  private commitStatus(next: SearchIndexStatus): void {
    const normalized: SearchIndexStatus = {
      state: next.state,
      indexedSessions: next.indexedSessions,
      staleSessions: next.staleSessions,
      pendingJobs: next.pendingJobs,
    }
    if (next.reasonCode !== undefined) normalized.reasonCode = next.reasonCode
    if (next.lastIndexedAt !== undefined) normalized.lastIndexedAt = next.lastIndexedAt
    if (next.lastErrorCode !== undefined) normalized.lastErrorCode = next.lastErrorCode
    if (next.usage !== undefined) normalized.usage = { ...next.usage }
    this.currentStatus = normalized
    const serialized = JSON.stringify(normalized)
    if (serialized === this.lastEmitted) return
    this.lastEmitted = serialized
    const snapshot = this.getStatusSnapshot()
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch {
        // 订阅者异常不影响索引路径。
      }
    }
  }

  private getStatusSnapshot(): SearchIndexStatus {
    const status = this.currentStatus
    const snapshot: SearchIndexStatus = {
      state: status.state,
      indexedSessions: status.indexedSessions,
      staleSessions: status.staleSessions,
      pendingJobs: status.pendingJobs,
    }
    if (status.reasonCode !== undefined) snapshot.reasonCode = status.reasonCode
    if (status.lastIndexedAt !== undefined) snapshot.lastIndexedAt = status.lastIndexedAt
    if (status.lastErrorCode !== undefined) snapshot.lastErrorCode = status.lastErrorCode
    if (status.usage !== undefined) snapshot.usage = { ...status.usage }
    return snapshot
  }
}
