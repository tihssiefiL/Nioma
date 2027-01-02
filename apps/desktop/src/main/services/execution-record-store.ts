import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { brotliCompress, brotliDecompress, constants as zlibConstants } from 'node:zlib'
import { promisify } from 'node:util'
import type {
  ExecutionRecordInfo,
  ExecutionRecordListItem,
  ExecutionTimeline,
  PromptSourceBreakdown,
  TimelineEventSection,
  TimelineEventSummary,
  TimelineOmissionReason,
  TimelineRequestMeta,
  TimelineRunSummary,
} from '@nioma/protocol'
import { writeJsonFileAtomic } from '../storage/safe-file'
import {
  ExecutionRecordCrypto,
  ProtectedDataError,
  ProtectionUnavailableError,
} from './execution-record-crypto'

const brotliCompressAsync = promisify(brotliCompress)
const brotliDecompressAsync = promisify(brotliDecompress)

export const EXECUTION_RECORD_SCHEMA_VERSION = 1 as const

export type StoredSection = Omit<TimelineEventSection, 'text'> & {
  text?: string
  blobHash?: string
  bytes?: number
}

export type StoredDetail =
  | { kind: 'sections'; sections: StoredSection[] }
  | {
      kind: 'request'
      requestId: number
      view: 'request' | 'sources' | 'thinking' | 'response'
    }

export interface StoredEventRecord {
  summary: TimelineEventSummary
  detail?: StoredDetail
  detailOmittedReason?: TimelineOmissionReason
}

export interface StoredPayload {
  layout: 'split' | 'raw'
  /** 明文总字节数（序列化后 JSON 的 UTF-8 长度）。 */
  bytes: number
  /** layout=raw 时的唯一内容块。 */
  hash?: string
  /** layout=split 时的基础字段（去掉 messages/tools/system 后的对象）。 */
  baseHash?: string
  messageHashes?: string[]
  toolsHash?: string
  systemHash?: string
}

export interface StoredResponse {
  hash: string
  bytes: number
  truncated?: boolean
}

export interface StoredRequestRecord {
  meta: TimelineRequestMeta
  sources?: PromptSourceBreakdown
  payload?: StoredPayload
  response?: StoredResponse
  payloadState: 'recorded' | 'omitted'
  responseState: 'recorded' | 'omitted'
  payloadOmittedReason?: TimelineOmissionReason
  responseOmittedReason?: TimelineOmissionReason
  bodyBytes: number
}

export interface RunManifest {
  schemaVersion: typeof EXECUTION_RECORD_SCHEMA_VERSION
  sessionId: string
  runId: string
  projectId?: string
  startedAt: number
  finishedAt?: number
  status: ExecutionTimeline['status']
  model?: { provider: string; modelId: string; channelLabel?: string }
  inputPreview?: string
  summary: TimelineRunSummary
  truncated?: boolean
  updatedAt: number
  recovered?: boolean
  recordMeta: ExecutionRecordInfo
  events: StoredEventRecord[]
  requests: StoredRequestRecord[]
}

export interface StoredIndexEntry extends ExecutionRecordListItem {
  blobRefs: string[]
  fileBytes: number
  fileMtimeMs?: number
  encrypted: boolean
}

interface StoreMeta {
  schemaVersion: number
  createdAt: number
  updatedAt: number
}

interface StoredEnvelope {
  v: number
  encrypted: boolean
  data: string
}

interface Tombstone {
  reason: TimelineOmissionReason
  at: number
}

export interface ExecutionRecordStoreOptions {
  dir: string
  crypto: ExecutionRecordCrypto
  now?: () => number
  /**
   * 惰性初始化：启动只加载轻量索引，完整磁盘校验延后到首次查询/管理操作。
   * 缺省开启；`NIOMA_LAZY_EXECUTION_RECORDS=off` 回退为启动即全量扫描。
   */
  lazyInit?: boolean
}

export interface BlobPutResult {
  hash: string
  plainBytes: number
  storedBytes: number
  deduped: boolean
}

function safeSegment(value: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(value)) return value
  return `h-${createHash('sha256').update(value).digest('hex').slice(0, 32)}`
}

function tombstoneKey(sessionId: string, runId: string): string {
  return `${sessionId}\u0000${runId}`
}

function toErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function emptyRecordMeta(): ExecutionRecordInfo {
  return {
    version: EXECUTION_RECORD_SCHEMA_VERSION,
    protectedAtRest: false,
    requestBodies: 'not_recorded',
    responseBodies: 'not_recorded',
    toolDetails: 'not_recorded',
    redactionEnabled: true,
  }
}

/** v0 旧版清单（预发布开发数据）迁移到 v1。 */
export function migrateLegacyManifest(raw: unknown): RunManifest | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  if (record.schemaVersion === EXECUTION_RECORD_SCHEMA_VERSION) {
    return record as unknown as RunManifest
  }
  // 只接受明确更旧的版本，未知的新版本不能降级覆盖。
  if (typeof record.schemaVersion === 'number' && record.schemaVersion > EXECUTION_RECORD_SCHEMA_VERSION) {
    return null
  }
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  const runId = typeof record.runId === 'string' ? record.runId : ''
  if (!sessionId || !runId) return null
  const startedAt = typeof record.startedAt === 'number' ? record.startedAt : 0
  const summary = (typeof record.summary === 'object' && record.summary !== null
    ? record.summary
    : {
        totalDurationMs: 0,
        modelRequests: 0,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
        cost: null,
        status: 'done',
        startedAt,
      }) as TimelineRunSummary
  const rawEvents = Array.isArray(record.events) ? record.events : []
  const events: StoredEventRecord[] = []
  for (const item of rawEvents) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const summaryRecord =
      typeof entry.summary === 'object' && entry.summary !== null
        ? (entry.summary as TimelineEventSummary)
        : null
    if (!summaryRecord) continue
    // 旧版直接存 sections；新结构统一为 { kind: 'sections', sections }。
    const legacySections = Array.isArray(entry.sections)
      ? (entry.sections as TimelineEventSection[])
      : undefined
    const detail: StoredDetail | undefined = legacySections
      ? {
          kind: 'sections',
          sections: legacySections.map((section) => ({ ...section })),
        }
      : undefined
    events.push({
      summary: { ...summaryRecord, hasDetail: Boolean(summaryRecord.hasDetail || detail) },
      ...(detail ? { detail } : {}),
    })
  }
  const rawRequests = Array.isArray(record.requests) ? record.requests : []
  const requests: StoredRequestRecord[] = []
  for (const item of rawRequests) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const meta = entry.meta as TimelineRequestMeta | undefined
    if (!meta || typeof meta !== 'object') continue
    requests.push({
      meta,
      payloadState: entry.payload ? 'recorded' : 'omitted',
      responseState: entry.response ? 'recorded' : 'omitted',
      bodyBytes: 0,
    })
  }
  return {
    schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
    sessionId,
    runId,
    startedAt,
    ...(typeof record.finishedAt === 'number' ? { finishedAt: record.finishedAt } : {}),
    status: (record.status as RunManifest['status']) ?? 'done',
    ...(record.model ? { model: record.model as RunManifest['model'] } : {}),
    ...(typeof record.inputPreview === 'string' ? { inputPreview: record.inputPreview } : {}),
    summary,
    ...(record.truncated === true ? { truncated: true } : {}),
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : startedAt,
    ...(record.recovered === true ? { recovered: true } : {}),
    recordMeta: {
      ...emptyRecordMeta(),
      ...(typeof record.recordMeta === 'object' && record.recordMeta !== null
        ? (record.recordMeta as Partial<ExecutionRecordInfo>)
        : {}),
      version: EXECUTION_RECORD_SCHEMA_VERSION,
    },
    events,
    requests,
  }
}

/** 收集清单引用到的全部正文 Blob 哈希。 */
export function collectManifestBlobs(manifest: RunManifest): string[] {
  const hashes = new Set<string>()
  for (const event of manifest.events) {
    if (!event.detail || event.detail.kind !== 'sections') continue
    for (const section of event.detail.sections) {
      if (section.blobHash) hashes.add(section.blobHash)
    }
  }
  for (const request of manifest.requests) {
    const payload = request.payload
    if (payload) {
      if (payload.hash) hashes.add(payload.hash)
      if (payload.baseHash) hashes.add(payload.baseHash)
      if (payload.toolsHash) hashes.add(payload.toolsHash)
      if (payload.systemHash) hashes.add(payload.systemHash)
      for (const hash of payload.messageHashes ?? []) hashes.add(hash)
    }
    if (request.response) hashes.add(request.response.hash)
  }
  return [...hashes]
}

function indexEntryOf(
  manifest: RunManifest,
  blobRefs: string[],
  fileBytes: number,
  encrypted: boolean,
  fileMtimeMs?: number,
): StoredIndexEntry {
  return {
    sessionId: manifest.sessionId,
    runId: manifest.runId,
    ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
    startedAt: manifest.startedAt,
    ...(manifest.finishedAt !== undefined ? { finishedAt: manifest.finishedAt } : {}),
    status: manifest.status,
    ...(manifest.finishedAt !== undefined
      ? { durationMs: Math.max(0, manifest.finishedAt - manifest.startedAt) }
      : {}),
    modelRequests: manifest.summary.modelRequests,
    toolCalls: manifest.summary.toolCalls,
    totalTokens: manifest.summary.totalTokens,
    ...(manifest.summary.cost ? { cost: manifest.summary.cost } : {}),
    sizeBytes: fileBytes,
    hasDetails: manifest.requests.some(
      (request) => request.payload || request.response,
    ) || manifest.events.some((event) => event.detail?.kind === 'sections' && event.detail.sections.length > 0),
    ...(manifest.recovered ? { recovered: true } : {}),
    record: manifest.recordMeta,
    blobRefs,
    fileBytes,
    ...(fileMtimeMs !== undefined ? { fileMtimeMs } : {}),
    encrypted,
  }
}

/**
 * 执行记录磁盘存储。
 *
 * - `runs/<session>/<run>.json`：加密压缩后的执行清单（元数据 + 事件摘要 + 详情引用）
 * - `blobs/<sha256>.bin`：按内容寻址的加密压缩正文块（请求分片、响应、大段详情）
 * - `index.json`：只含统计元数据与 Blob 引用列表，供分页与容量/生命周期管理
 * - `tombstones.json`：删除/过期/淘汰原因，用于明确告知历史缺失原因
 *
 * 正文与元数据分离：列表与时间线加载只读索引/清单，正文按请求按需解密读取。
 */
const RECONCILE_BATCH_SIZE = 4

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function parseStoredIndexEntry(value: unknown): StoredIndexEntry | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  if (typeof entry.sessionId !== 'string' || !entry.sessionId) return undefined
  if (typeof entry.runId !== 'string' || !entry.runId) return undefined
  if (typeof entry.startedAt !== 'number' || !Number.isFinite(entry.startedAt)) return undefined
  if (typeof entry.status !== 'string') return undefined
  if (typeof entry.fileBytes !== 'number' || !Number.isFinite(entry.fileBytes)) return undefined
  if (
    entry.fileMtimeMs !== undefined &&
    (typeof entry.fileMtimeMs !== 'number' || !Number.isFinite(entry.fileMtimeMs))
  ) return undefined
  if (!Array.isArray(entry.blobRefs) || !entry.blobRefs.every((hash) => typeof hash === 'string')) return undefined
  return entry as unknown as StoredIndexEntry
}

export class ExecutionRecordStore {
  readonly dir: string
  private readonly crypto: ExecutionRecordCrypto
  private readonly now: () => number
  private readonly lazyInit: boolean
  private initPromise: Promise<void> | null = null
  private reconcilePromise: Promise<void> | null = null
  /** 磁盘扫描已对账完成（启动惰性模式下初始为 false）。 */
  private reconciled = false
  /** 索引文件是否成功加载（用于首次对账的增量校验）。 */
  private indexLoadedFromDisk = false
  /** 正在扫描磁盘：此期间的写入记入 overlay，扫描结束后重新合并。 */
  private reconciling = false
  private reconcileOverlay = new Map<string, StoredIndexEntry | null>()
  private index = new Map<string, StoredIndexEntry>()
  private manifests = new Map<string, RunManifest>()
  private tombstones = new Map<string, Tombstone>()
  private blobMeta = new Map<string, { storedBytes: number }>()
  private blobRefs = new Map<string, number>()
  private schemaVersion: number = EXECUTION_RECORD_SCHEMA_VERSION
  private readOnly = false
  private lastError: string | undefined

  constructor(options: ExecutionRecordStoreOptions) {
    this.dir = options.dir
    this.crypto = options.crypto
    this.now = options.now ?? Date.now
    this.lazyInit = options.lazyInit ?? process.env.NIOMA_LAZY_EXECUTION_RECORDS !== 'off'
  }

  getCrypto(): ExecutionRecordCrypto {
    return this.crypto
  }

  async init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.initialize()
    return this.initPromise
  }

  /** 磁盘对账是否已经完成（惰性启动后的首次查询会自动触发一次）。 */
  isReady(): boolean {
    return this.reconciled || this.readOnly
  }

  /**
   * 惰性模式下由首次查询/删除/维护触发一次分批磁盘对账；可重复调用，只会执行一次。
   * 已就绪、只读降级或正在对账时复用同一流程。
   */
  async ensureReady(): Promise<void> {
    await this.init()
    if (this.reconciled || this.readOnly) return
    if (!this.reconcilePromise) {
      this.reconcilePromise = (async () => {
        if (await this.validateIndexAgainstDisk()) {
          this.reconciled = true
          return
        }
        await this.reconcileFromDisk()
      })().finally(() => {
        this.reconcilePromise = null
      })
    }
    await this.reconcilePromise
  }

  /**
   * 增量校验：磁盘清单文件集合、大小与 mtime 是否全部与已加载索引一致。
   * 全部一致可跳过整份读取/解密；任何缺失、新增、变更或旧索引缺 mtime 都回退完整对账。
   */
  private async validateIndexAgainstDisk(): Promise<boolean> {
    if (!this.indexLoadedFromDisk) return false
    const runsRoot = join(this.dir, 'runs')
    let sessionDirs: Array<{ name: string; isDirectory(): boolean }>
    try {
      sessionDirs = await readdir(runsRoot, { withFileTypes: true })
    } catch {
      return false
    }
    const expected = new Map<string, StoredIndexEntry>()
    for (const entry of this.index.values()) {
      // 上次未正常结束的 running 记录必须在首次查询时执行恢复改写，不能走快速校验。
      if (entry.status === 'running') return false
      expected.set(`${safeSegment(entry.sessionId)}/${safeSegment(entry.runId)}.json`, entry)
    }
    const tasks: Array<{ fullPath: string; entry: StoredIndexEntry }> = []
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue
      let files: string[]
      try {
        files = (await readdir(join(runsRoot, sessionDir.name))).filter((name) => name.endsWith('.json'))
      } catch {
        return false
      }
      for (const file of files) {
        const entry = expected.get(`${sessionDir.name}/${file}`)
        if (!entry || entry.fileMtimeMs === undefined) return false
        tasks.push({ fullPath: join(runsRoot, sessionDir.name, file), entry })
      }
    }
    if (tasks.length !== expected.size) return false
    // 批量并发 stat，避免 2000 条记录逐个串行等待 I/O。
    const BATCH = 32
    for (let i = 0; i < tasks.length; i += BATCH) {
      const ok = await Promise.all(
        tasks.slice(i, i + BATCH).map(async ({ fullPath, entry }) => {
          try {
            const info = await stat(fullPath)
            return info.size === entry.fileBytes && info.mtimeMs === entry.fileMtimeMs
          } catch {
            return false
          }
        }),
      )
      if (ok.some((value) => !value)) return false
    }
    return true
  }

  private runPath(sessionId: string, runId: string): string {
    return join(this.dir, 'runs', safeSegment(sessionId), `${safeSegment(runId)}.json`)
  }

  private blobPath(hash: string): string {
    return join(this.dir, 'blobs', `${hash}.bin`)
  }

  private get indexFile(): string {
    return join(this.dir, 'index.json')
  }

  private get tombstonesFile(): string {
    return join(this.dir, 'tombstones.json')
  }

  private get metaFile(): string {
    return join(this.dir, 'meta.json')
  }

  private keyOf(sessionId: string, runId: string): string {
    return tombstoneKey(sessionId, runId)
  }

  private async initialize(): Promise<void> {
    for (const dir of [
      this.dir,
      join(this.dir, 'runs'),
      join(this.dir, 'blobs'),
      join(this.dir, 'corrupt'),
    ]) {
      await mkdir(dir, { recursive: true })
    }
    await this.loadMeta()
    await this.loadTombstones()
    await this.loadBlobsMeta()
    if (this.readOnly) {
      this.reconciled = true
      return
    }
    if (!this.lazyInit) {
      await this.reconcileFromDisk()
      return
    }
    await this.loadIndex()
  }

  /** 惰性启动只读取轻量 index.json；版本不匹配或结构异常时留空，待首次对账重建。 */
  private async loadIndex(): Promise<void> {
    this.indexLoadedFromDisk = false
    if (!existsSync(this.indexFile)) return
    try {
      const raw = JSON.parse(await readFile(this.indexFile, 'utf8')) as {
        schemaVersion?: unknown
        items?: unknown
      }
      if (raw.schemaVersion !== EXECUTION_RECORD_SCHEMA_VERSION) return
      if (typeof raw.items !== 'object' || raw.items === null || Array.isArray(raw.items)) return
      const entries = Object.entries(raw.items as Record<string, unknown>)
      const loaded = new Map<string, StoredIndexEntry>()
      for (const [key, value] of entries) {
        const entry = parseStoredIndexEntry(value)
        if (!entry || this.keyOf(entry.sessionId, entry.runId) !== key) return
        loaded.set(key, entry)
      }
      this.index = loaded
      this.indexLoadedFromDisk = true
    } catch (error) {
      this.lastError = `读取执行记录索引失败：${toErrorText(error)}`
      this.index.clear()
    }
  }

  private async loadMeta(): Promise<void> {
    try {
      if (!existsSync(this.metaFile)) {
        const meta: StoreMeta = {
          schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
          createdAt: this.now(),
          updatedAt: this.now(),
        }
        await writeJsonFileAtomicAsync(this.metaFile, meta)
        this.schemaVersion = meta.schemaVersion
        return
      }
      const raw = JSON.parse(await readFile(this.metaFile, 'utf8')) as Partial<StoreMeta> & {
        version?: number
      }
      const version =
        typeof raw.schemaVersion === 'number'
          ? raw.schemaVersion
          : typeof raw.version === 'number'
            ? raw.version
            : 0
      if (version > EXECUTION_RECORD_SCHEMA_VERSION) {
        // 未知的新版本只读降级，不能用旧代码写坏新数据。
        this.readOnly = true
        this.schemaVersion = version
        this.lastError = '执行记录数据版本高于当前应用支持的版本，已进入只读降级。'
        return
      }
      if (version < EXECUTION_RECORD_SCHEMA_VERSION) {
        const upgraded: StoreMeta = {
          schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
          createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : this.now(),
          updatedAt: this.now(),
        }
        // 迁移前保留旧 meta 备份；旧版索引/清单由 reconcile 逐项规范化。
        try {
          await writeFile(`${this.metaFile}.v${version}.bak`, JSON.stringify(raw, null, 2))
        } catch {
          // 备份失败不阻塞迁移。
        }
        await writeJsonFileAtomicAsync(this.metaFile, upgraded)
        this.schemaVersion = EXECUTION_RECORD_SCHEMA_VERSION
        return
      }
      this.schemaVersion = version
    } catch (error) {
      this.lastError = `读取执行记录存储版本失败：${toErrorText(error)}`
      this.schemaVersion = EXECUTION_RECORD_SCHEMA_VERSION
    }
  }

  private async loadTombstones(): Promise<void> {
    try {
      if (!existsSync(this.tombstonesFile)) return
      const raw = JSON.parse(await readFile(this.tombstonesFile, 'utf8')) as {
        items?: Record<string, Tombstone>
      }
      const items = raw.items ?? {}
      for (const [key, value] of Object.entries(items)) {
        if (value && typeof value.reason === 'string' && typeof value.at === 'number') {
          this.tombstones.set(key, { reason: value.reason, at: value.at })
        }
      }
    } catch (error) {
      this.lastError = `读取执行记录清理原因失败：${toErrorText(error)}`
    }
  }

  private async loadBlobsMeta(): Promise<void> {
    try {
      const names = await readdir(join(this.dir, 'blobs'))
      for (const name of names) {
        if (!name.endsWith('.bin')) continue
        const hash = name.slice(0, -4)
        try {
          const info = await stat(join(this.dir, 'blobs', name))
          this.blobMeta.set(hash, { storedBytes: info.size })
        } catch {
          // 并发删除等忽略。
        }
      }
    } catch {
      // 目录可能刚创建。
    }
  }

  private async reconcileFile(
    task: { fullPath: string; sessionDir: string; file: string },
    found: Map<string, StoredIndexEntry>,
  ): Promise<void> {
    const { fullPath, sessionDir, file } = task
    try {
      const buffer = await readFile(fullPath)
      let fileBytes = buffer.length
      const parsed = JSON.parse(buffer.toString('utf8')) as Partial<StoredEnvelope>
      let manifestRaw: unknown
      let encrypted = false
      if (parsed && typeof parsed.v === 'number' && typeof parsed.encrypted === 'boolean') {
        encrypted = parsed.encrypted
        if (encrypted) {
          if (typeof parsed.data !== 'string') throw new Error('密文清单缺少内容')
          const compressed = await this.crypto.decrypt(Buffer.from(parsed.data, 'base64'))
          const json = await brotliDecompressAsync(compressed)
          manifestRaw = JSON.parse(json.toString('utf8'))
        } else {
          manifestRaw = parsed.data
        }
      } else {
        // 无信封的早期数据按明文旧版处理。
        manifestRaw = parsed
      }
      const manifest = migrateLegacyManifest(manifestRaw)
      if (!manifest) throw new Error('清单结构无法识别或版本过新')
      const key = this.keyOf(manifest.sessionId, manifest.runId)
      // 异常退出恢复：仍在运行中的记录改为失败并标明恢复点。
      if (manifest.status === 'running') {
        const at = Math.max(manifest.updatedAt, this.now())
        const recoveredEvent: StoredEventRecord = {
          summary: {
            id: `evt-${manifest.runId.slice(0, 8)}-recovered`,
            kind: 'error',
            label: '异常退出恢复',
            startedAt: at,
            endedAt: at,
            durationMs: 0,
            status: 'error',
            summary: '应用异常退出，已恢复到最近保存点',
            hasDetail: false,
          },
        }
        // 避免重复 id。
        if (!manifest.events.some((event) => event.summary.id === recoveredEvent.summary.id)) {
          manifest.events.push(recoveredEvent)
        }
        manifest.status = 'failed'
        manifest.finishedAt = at
        manifest.recovered = true
        manifest.summary = {
          ...manifest.summary,
          status: 'failed',
          finishedAt: at,
          totalDurationMs: Math.max(0, at - manifest.startedAt),
        }
        manifest.recordMeta = { ...manifest.recordMeta, recovered: true }
        manifest.updatedAt = at
        const rewritten = await this.writeManifestEnvelope(manifest)
        await writeFile(fullPath, rewritten.buffer)
        fileBytes = rewritten.buffer.length
      } else {
        manifest.updatedAt = Math.max(manifest.updatedAt, 0)
      }
      const blobRefs = collectManifestBlobs(manifest)
      const info = await stat(fullPath)
      const entry = indexEntryOf(manifest, blobRefs, info.size, encrypted, info.mtimeMs)
      found.set(key, entry)
    } catch (error) {
      // 系统保护暂时不可用/密钥锁定时保留文件原样，不误当损坏删除。
      if (error instanceof ProtectionUnavailableError) {
        this.lastError = '系统安全存储暂不可用，部分执行记录正文暂时无法读取'
        return
      }
      // 损坏清单不拖垮启动：移到 corrupt/ 并留下缺失原因。
      this.lastError = `发现损坏的执行记录清单：${toErrorText(error)}`
      try {
        await mkdir(join(this.dir, 'corrupt'), { recursive: true })
        await rename(fullPath, join(this.dir, 'corrupt', `${file}.${Date.now()}.bad`))
      } catch {
        // ignore
      }
      const parts = file.replace(/\.json$/, '').split('-')
      this.tombstones.set(tombstoneKey(`unknown:${sessionDir}`, parts.join('-')), {
        reason: error instanceof ProtectedDataError ? 'protected_locked' : 'corrupt',
        at: this.now(),
      })
    }
  }

  private async reconcileFromDisk(): Promise<void> {
    this.reconciling = true
    this.reconcileOverlay.clear()
    try {
      // 只保留索引项，不暂存完整清单，降低扫描期峰值。
      const found = new Map<string, StoredIndexEntry>()
      const runsRoot = join(this.dir, 'runs')
      // 遍历 runs/<session>/*.json；目录层级固定两层，避免递归误读其它文件。
      let sessionDirs: string[] = []
      try {
        sessionDirs = (await readdir(runsRoot, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        sessionDirs = []
      }
      const tasks: Array<{ fullPath: string; sessionDir: string; file: string }> = []
      for (const sessionDir of sessionDirs) {
        let files: string[] = []
        try {
          files = (await readdir(join(runsRoot, sessionDir))).filter((name) => name.endsWith('.json'))
        } catch {
          files = []
        }
        for (const file of files) {
          tasks.push({ fullPath: join(runsRoot, sessionDir, file), sessionDir, file })
        }
        // 每列完一个会话目录让出事件循环，避免大量同步操作占满主线程。
        await yieldToEventLoop()
      }
      // 按批限制并发（2–4）并在批间让出事件循环，避免一次性读取/解密重叠。
      for (let i = 0; i < tasks.length; i += RECONCILE_BATCH_SIZE) {
        const batch = tasks.slice(i, i + RECONCILE_BATCH_SIZE)
        await Promise.all(batch.map((task) => this.reconcileFile(task, found)))
        await yieldToEventLoop()
      }

      // 扫描期间并发写入/删除的条目通过 overlay 保留最新内存态。
      const nextIndex = new Map(found)
      for (const [key, entry] of this.reconcileOverlay) {
        if (entry) nextIndex.set(key, entry)
        else nextIndex.delete(key)
      }
      this.index = nextIndex
      this.blobRefs.clear()
      for (const entry of this.index.values()) {
        for (const hash of entry.blobRefs) {
          this.blobRefs.set(hash, (this.blobRefs.get(hash) ?? 0) + 1)
        }
      }
      // 清理没有任何清单引用的孤儿 Blob（仅在全量对账结束后执行）。
      for (const hash of [...this.blobMeta.keys()]) {
        if ((this.blobRefs.get(hash) ?? 0) <= 0) {
          try {
            await rm(this.blobPath(hash), { force: true })
          } catch {
            // ignore
          }
          this.blobMeta.delete(hash)
        }
      }
      // 迁移后的清单/索引回写。
      await this.persistIndex()
      await this.persistTombstones()
      this.reconciled = true
    } finally {
      this.reconciling = false
      this.reconcileOverlay.clear()
    }
  }

  /** 诊断用纯数字快照（不触发磁盘扫描/解密）。 */
  diagnostics(): {
    indexedRecords: number
    cachedManifests: number
    blobs: number
    blobBytes: number
    reconciled: boolean
  } {
    let blobBytes = 0
    for (const meta of this.blobMeta.values()) blobBytes += meta.storedBytes
    return {
      indexedRecords: this.index.size,
      cachedManifests: this.manifests.size,
      blobs: this.blobMeta.size,
      blobBytes,
      reconciled: this.reconciled || this.readOnly,
    }
  }

  /** 只读降级状态。 */
  isReadOnly(): boolean {
    return this.readOnly
  }

  getLastError(): string | undefined {
    return this.lastError
  }

  getSchemaVersion(): number {
    return this.schemaVersion
  }

  getProtectionState() {
    return this.crypto.probe()
  }

  private async writeManifestEnvelope(
    manifest: RunManifest,
  ): Promise<{ buffer: Buffer; encrypted: boolean }> {
    const protection = this.crypto.probe()
    const json = Buffer.from(JSON.stringify(manifest), 'utf8')
    if (protection.available) {
      const compressed = await brotliCompressAsync(json, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      })
      const encrypted = await this.crypto.encrypt(compressed)
      const envelope: StoredEnvelope = {
        v: EXECUTION_RECORD_SCHEMA_VERSION,
        encrypted: true,
        data: encrypted.toString('base64'),
      }
      return { buffer: Buffer.from(JSON.stringify(envelope), 'utf8'), encrypted: true }
    }
    // 没有系统保护时只允许写入已剥离详细内容的元数据清单（调用方负责剥离）。
    const envelope: StoredEnvelope = {
      v: EXECUTION_RECORD_SCHEMA_VERSION,
      encrypted: false,
      data: json.toString('utf8'),
    }
    return { buffer: Buffer.from(JSON.stringify(envelope), 'utf8'), encrypted: false }
  }

  async readManifest(sessionId: string, runId: string): Promise<RunManifest | null> {
    await this.init()
    const key = this.keyOf(sessionId, runId)
    const cached = this.manifests.get(key)
    if (cached) return cached
    const path = this.runPath(sessionId, runId)
    if (!existsSync(path)) return null
    try {
      const buffer = await readFile(path)
      const parsed = JSON.parse(buffer.toString('utf8')) as Partial<StoredEnvelope>
      let manifestRaw: unknown
      if (parsed && typeof parsed.v === 'number' && typeof parsed.encrypted === 'boolean') {
        if (parsed.encrypted) {
          if (typeof parsed.data !== 'string') throw new Error('密文清单缺少内容')
          const compressed = await this.crypto.decrypt(Buffer.from(parsed.data, 'base64'))
          manifestRaw = JSON.parse((await brotliDecompressAsync(compressed)).toString('utf8'))
        } else {
          manifestRaw = parsed.data
        }
      } else {
        manifestRaw = parsed
      }
      const manifest = migrateLegacyManifest(manifestRaw)
      if (!manifest) return null
      this.manifests.set(key, manifest)
      return manifest
    } catch (error) {
      this.lastError = `读取执行记录失败：${toErrorText(error)}`
      throw error
    }
  }

  /** 写入清单并维护索引、Blob 引用计数；返回落盘字节数。 */
  async saveManifest(manifest: RunManifest, options: { persistIndex?: boolean } = {}): Promise<number> {
    await this.init()
    if (this.readOnly) throw new Error('执行记录存储处于只读降级状态')
    const key = this.keyOf(manifest.sessionId, manifest.runId)
    const oldEntry = this.index.get(key)
    const oldRefs = new Set(oldEntry?.blobRefs ?? [])
    const newRefs = new Set(collectManifestBlobs(manifest))
    // 未开启系统保护时，落盘前剥离一切明细，只留脱敏元数据。
    let toWrite = manifest
    if (!this.crypto.probe().available) {
      toWrite = stripManifestDetails(manifest)
      for (const hash of newRefs) {
        await rm(this.blobPath(hash), { force: true }).catch(() => undefined)
        this.blobMeta.delete(hash)
      }
      newRefs.clear()
    }
    const path = this.runPath(manifest.sessionId, manifest.runId)
    await mkdir(dirname(path), { recursive: true })
    const { buffer, encrypted } = await this.writeManifestEnvelope(toWrite)
    const tempPath = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(tempPath, buffer)
    await rename(tempPath, path)
    this.manifests.set(key, toWrite)
    const info = await stat(path)
    const entry = indexEntryOf(toWrite, [...newRefs], info.size, encrypted, info.mtimeMs)
    this.index.set(key, entry)
    if (this.reconciling) this.reconcileOverlay.set(key, entry)
    // 引用计数变化：旧引用移除、新引用增加；归零后删除 Blob 文件。
    for (const hash of oldRefs) {
      if (!newRefs.has(hash)) this.releaseBlobRef(hash)
    }
    for (const hash of newRefs) {
      if (!oldRefs.has(hash)) this.addBlobRef(hash)
    }
    if (options.persistIndex !== false) await this.persistIndex()
    return buffer.length
  }

  private addBlobRef(hash: string): void {
    this.blobRefs.set(hash, (this.blobRefs.get(hash) ?? 0) + 1)
  }

  private releaseBlobRef(hash: string): void {
    const next = (this.blobRefs.get(hash) ?? 0) - 1
    if (next <= 0) {
      this.blobRefs.delete(hash)
      // 尚未完成磁盘对账时引用集合不完整，不能按内存计数删除 Blob；留给对账统一清理。
      if (!this.reconciled) return
      this.blobMeta.delete(hash)
      void rm(this.blobPath(hash), { force: true }).catch(() => undefined)
    } else {
      this.blobRefs.set(hash, next)
    }
  }

  async persistIndex(): Promise<void> {
    const items = Object.fromEntries(
      [...this.index.entries()].map(([key, entry]) => [key, entry]),
    )
    const payload = {
      schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
      updatedAt: this.now(),
      items,
    }
    await writeJsonFileAtomicAsync(this.indexFile, payload)
  }

  private async persistTombstones(): Promise<void> {
    const items = Object.fromEntries(this.tombstones.entries())
    await writeJsonFileAtomicAsync(this.tombstonesFile, {
      schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
      updatedAt: this.now(),
      items,
    })
  }

  /** 按内容寻址写入 Blob（Brotli 压缩 + AES-256-GCM 加密）。 */
  async putBlob(text: string): Promise<BlobPutResult> {
    await this.init()
    if (this.readOnly) throw new Error('执行记录存储处于只读降级状态')
    if (!this.crypto.probe().available) throw new ProtectionUnavailableError()
    const plain = Buffer.from(text, 'utf8')
    const hash = createHash('sha256').update(plain).digest('hex')
    const path = this.blobPath(hash)
    if (existsSync(path)) {
      const info = await stat(path)
      this.blobMeta.set(hash, { storedBytes: info.size })
      return { hash, plainBytes: plain.length, storedBytes: info.size, deduped: true }
    }
    const compressed = await brotliCompressAsync(plain, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    })
    const encrypted = await this.crypto.encrypt(compressed)
    await mkdir(join(this.dir, 'blobs'), { recursive: true })
    const tempPath = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(tempPath, encrypted)
    await rename(tempPath, path)
    this.blobMeta.set(hash, { storedBytes: encrypted.length })
    return { hash, plainBytes: plain.length, storedBytes: encrypted.length, deduped: false }
  }

  async getBlob(hash: string): Promise<string> {
    await this.init()
    const path = this.blobPath(hash)
    if (!existsSync(path)) throw new Error('正文内容块不存在')
    const encrypted = await readFile(path)
    const compressed = await this.crypto.decrypt(encrypted)
    return (await brotliDecompressAsync(compressed)).toString('utf8')
  }

  async deleteRun(
    sessionId: string,
    runId: string,
    reason: TimelineOmissionReason,
  ): Promise<boolean> {
    await this.ensureReady()
    const key = this.keyOf(sessionId, runId)
    const entry = this.index.get(key)
    const cached = this.manifests.get(key)
    const path = this.runPath(sessionId, runId)
    let removed = false
    if (existsSync(path)) {
      try {
        await rm(path, { force: true })
        removed = true
      } catch {
        // 删除失败交给上层报告。
      }
    }
    if (entry) {
      for (const hash of entry.blobRefs) this.releaseBlobRef(hash)
      this.index.delete(key)
      removed = true
    }
    if (cached) {
      this.manifests.delete(key)
      removed = true
    }
    if (removed) {
      if (this.reconciling) this.reconcileOverlay.set(key, null)
      this.tombstones.set(key, { reason, at: this.now() })
      await this.persistIndex()
      await this.persistTombstones()
    }
    return removed
  }

  async removeTombstone(sessionId: string, runId: string): Promise<void> {
    const key = this.keyOf(sessionId, runId)
    if (this.tombstones.delete(key)) await this.persistTombstones()
  }

  async recordTombstone(sessionId: string, runId: string, reason: TimelineOmissionReason): Promise<void> {
    this.tombstones.set(this.keyOf(sessionId, runId), { reason, at: this.now() })
    await this.persistTombstones()
  }

  getTombstone(sessionId: string, runId: string): { reason: TimelineOmissionReason; at: number } | undefined {
    return this.tombstones.get(this.keyOf(sessionId, runId))
  }

  listIndex(): StoredIndexEntry[] {
    return [...this.index.values()]
  }

  getIndexEntry(sessionId: string, runId: string): StoredIndexEntry | undefined {
    return this.index.get(this.keyOf(sessionId, runId))
  }

  getManifestCached(sessionId: string, runId: string): RunManifest | undefined {
    return this.manifests.get(this.keyOf(sessionId, runId))
  }

  cachedManifests(): RunManifest[] {
    return [...this.manifests.values()]
  }

  setManifestCached(manifest: RunManifest): void {
    this.manifests.set(this.keyOf(manifest.sessionId, manifest.runId), manifest)
  }

  /** 清理所有 Blob（保留元数据清单，随后由服务重写清单以移除引用）。 */
  async dropUnreferencedBlobs(): Promise<void> {
    if (!this.isReady()) return
    for (const hash of [...this.blobMeta.keys()]) {
      if ((this.blobRefs.get(hash) ?? 0) <= 0) {
        await rm(this.blobPath(hash), { force: true }).catch(() => undefined)
        this.blobMeta.delete(hash)
      }
    }
  }

  /** 清除指定清单的全部 Blob 引用（用于「清除正文」）。 */
  async clearAllBlobRefs(): Promise<void> {
    await this.ensureReady()
    const hashes = [...this.blobMeta.keys()]
    this.blobRefs.clear()
    this.blobMeta.clear()
    for (const hash of hashes) {
      await rm(this.blobPath(hash), { force: true }).catch(() => undefined)
    }
  }

  /** 删除所有执行记录（保留设置与密钥但清理记录目录）。 */
  async clearAllRecords(): Promise<number> {
    await this.ensureReady()
    const count = this.index.size
    const keys = [...this.index.keys()]
    for (const key of keys) {
      const entry = this.index.get(key)!
      await rm(this.runPath(entry.sessionId, entry.runId), { force: true }).catch(() => undefined)
      this.tombstones.set(key, { reason: 'cleared', at: this.now() })
    }
    this.index.clear()
    this.manifests.clear()
    this.blobRefs.clear()
    for (const hash of [...this.blobMeta.keys()]) {
      await rm(this.blobPath(hash), { force: true }).catch(() => undefined)
    }
    this.blobMeta.clear()
    await this.persistIndex()
    await this.persistTombstones()
    return count
  }

  /** 清理过期 tombstone，避免无限增长。 */
  async pruneTombstones(maxEntries = 3000): Promise<void> {
    if (this.tombstones.size <= maxEntries) return
    const sorted = [...this.tombstones.entries()].sort((a, b) => a[1].at - b[1].at)
    const removeCount = this.tombstones.size - maxEntries
    for (let i = 0; i < removeCount; i += 1) {
      const item = sorted[i]
      if (item) this.tombstones.delete(item[0])
    }
    await this.persistTombstones()
  }

  /** 磁盘占用：索引中清单字节 + Blob 实际落盘字节。 */
  bytesUsed(): number {
    let total = 0
    for (const entry of this.index.values()) total += entry.fileBytes
    for (const meta of this.blobMeta.values()) total += meta.storedBytes
    return total
  }

  bodyBytes(): number {
    let total = 0
    for (const meta of this.blobMeta.values()) total += meta.storedBytes
    return total
  }

  bodyBlobCount(): number {
    return this.blobMeta.size
  }

  oldestAt(): number | null {
    let oldest: number | null = null
    for (const entry of this.index.values()) {
      if (oldest === null || entry.startedAt < oldest) oldest = entry.startedAt
    }
    return oldest
  }

  async pruneOrphanBlobs(): Promise<void> {
    if (!this.isReady()) return
    for (const hash of [...this.blobMeta.keys()]) {
      if ((this.blobRefs.get(hash) ?? 0) <= 0) {
        await rm(this.blobPath(hash), { force: true }).catch(() => undefined)
        this.blobMeta.delete(hash)
      }
    }
  }

  /** 测试/维护：同步落盘辅助，避免进程异常退出丢索引。 */
  flushSync(): void {
    if (this.readOnly) return
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(
        this.indexFile,
        `${JSON.stringify({
          schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
          updatedAt: this.now(),
          items: Object.fromEntries(this.index.entries()),
        })}\n`,
      )
    } catch {
      // ignore
    }
  }

  /** 测试检查用：删除整个目录。 */
  static removeDirSync(dir: string): void {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
}

async function writeJsonFileAtomicAsync(path: string, value: unknown): Promise<void> {
  // 使用与现有 JSON 存储一致的原子写语义；同步写体积很小（索引/墓碑/密钥）。
  writeJsonFileAtomic(path, value)
}

/** 无系统保护时剥离所有详细内容，仅保留脱敏后的统计元数据。 */
export function stripManifestDetails(manifest: RunManifest): RunManifest {
  return {
    ...manifest,
    recordMeta: {
      ...manifest.recordMeta,
      protectedAtRest: false,
      requestBodies: manifest.recordMeta.requestBodies === 'recorded' ? 'unavailable' : manifest.recordMeta.requestBodies,
      responseBodies: manifest.recordMeta.responseBodies === 'recorded' ? 'unavailable' : manifest.recordMeta.responseBodies,
      toolDetails: manifest.recordMeta.toolDetails === 'recorded' ? 'unavailable' : manifest.recordMeta.toolDetails,
      note: manifest.recordMeta.note ?? '系统安全存储不可用，详细正文未保存',
    },
    events: manifest.events.map((event) => ({
      summary: {
        ...event.summary,
        hasDetail: false,
        ...(event.detail ? { detailOmittedReason: 'protected_unavailable' as TimelineOmissionReason } : {}),
      },
      ...(event.detail ? { detailOmittedReason: 'protected_unavailable' as TimelineOmissionReason } : {}),
    })),
    requests: manifest.requests.map((request) => ({
      meta: {
        ...request.meta,
        hasPayload: false,
        ...(request.payload || request.meta.hasPayload
          ? { payloadOmittedReason: 'protected_unavailable' as TimelineOmissionReason }
          : {}),
        ...(request.response || request.meta.responseRecorded
          ? { responseOmittedReason: 'protected_unavailable' as TimelineOmissionReason }
          : {}),
        responseRecorded: false,
      },
      ...(request.sources ? { sources: request.sources } : {}),
      payloadState: 'omitted' as const,
      responseState: 'omitted' as const,
      ...(request.payload ? { payloadOmittedReason: 'protected_unavailable' as TimelineOmissionReason } : request.payloadOmittedReason ? { payloadOmittedReason: request.payloadOmittedReason } : {}),
      ...(request.response ? { responseOmittedReason: 'protected_unavailable' as TimelineOmissionReason } : request.responseOmittedReason ? { responseOmittedReason: request.responseOmittedReason } : {}),
      bodyBytes: 0,
    })),
  }
}

export { safeSegment }
