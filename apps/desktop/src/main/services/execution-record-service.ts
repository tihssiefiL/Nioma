import { join } from 'node:path'
import type { SafeStorageAdapter } from '../storage/credential-store'
import { getConfigDir } from '../config-paths'
import {
  capText,
  prettyJson,
  redactSensitiveText,
  serializeRedacted,
} from '@nioma/protocol'
import type {
  ExecutionCapturePolicy,
  ExecutionRecordExportOptions,
  ExecutionRecordExportResult,
  ExecutionRecordListItem,
  ExecutionRecordListResult,
  ExecutionRecordQuery,
  ExecutionRecordSettings,
  ExecutionRecordStats,
  ExecutionRecordStatus,
  ExecutionTimeline,
  PromptSourceBreakdown,
  TimelineEventDetail,
  TimelineEventSection,
  TimelineOmissionReason,
  TimelineRequestDetail,
  TimelineRequestDiff,
  TimelineRequestMeta,
  TimelineRequestView,
  TimelineRunDelta,
  TimelineStoredDetail,
} from '@nioma/protocol'
import { ExecutionRecordCrypto, ProtectedDataError, ProtectionUnavailableError } from './execution-record-crypto'
import { ExecutionRecordSettingsStore } from './execution-record-settings'
import {
  EXECUTION_RECORD_SCHEMA_VERSION,
  ExecutionRecordStore,
  collectManifestBlobs,
  type RunManifest,
  type StoredDetail,
  type StoredEventRecord,
  type StoredPayload,
  type StoredRequestRecord,
  type StoredSection,
} from './execution-record-store'
import {
  buildRequestDiff,
  promptBlocks,
} from './execution-timeline-analysis'

export interface ExecutionRecordLimits {
  /** 单次模型请求正文原始 JSON 上限（字节）。 */
  maxRequestBytes: number
  /** 单次模型响应正文上限（字节）。 */
  maxResponseBytes: number
  /** 事件详情单段内联阈值，超过则独立压缩加密为 Blob。 */
  maxSectionInlineBytes: number
  /** 单轮记录正文总上限（字节）。 */
  maxRunBodyBytes: number
  /** 有界增量队列上限。 */
  maxQueue: number
  /** 运行中检查点批量落盘间隔。 */
  flushDelayMs: number
  /** 结束时尽快落盘延迟。 */
  finishedFlushDelayMs: number
}

const DEFAULT_LIMITS: ExecutionRecordLimits = {
  maxRequestBytes: 16 * 1024 * 1024,
  maxResponseBytes: 4 * 1024 * 1024,
  maxSectionInlineBytes: 4096,
  maxRunBodyBytes: 128 * 1024 * 1024,
  maxQueue: 4096,
  flushDelayMs: 500,
  finishedFlushDelayMs: 60,
}

export interface ExecutionRecordServiceOptions {
  dir?: string
  protection: SafeStorageAdapter
  devMode?: boolean
  now?: () => number
  limits?: Partial<ExecutionRecordLimits>
  projectIdOf?: (sessionId: string) => string | undefined
  sessionExists?: (sessionId: string) => boolean
  onPolicyChanged?: (policy: ExecutionCapturePolicy) => void
  autoMaintenance?: boolean
  maintenanceIntervalMs?: number
  /** 惰性执行记录初始化（缺省按环境变量开启）；测试可显式关闭。 */
  lazyInit?: boolean
  /** 惰性模式下启动后自动补做磁盘对账的延迟；负数表示禁用自动补做。 */
  deferredReconcileDelayMs?: number
}

interface OmissionResult {
  ok: false
  reason: TimelineOmissionReason
}

type BlobPutOutcome = { ok: true; hash: string; bytes: number; storedBytes: number } | OmissionResult

interface MaintenanceResult {
  expired: number
  evicted: number
  freedBytes: number
  lastCleanupAt: number
  lastError?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sourceText(sources: PromptSourceBreakdown): string {
  const labels: Record<string, string> = {
    nioma_base: 'Nioma 系统基础提示词',
    project_rules: 'AGENTS.md 等项目规则',
    user_instructions: '用户自定义指令',
    memory: '长期记忆',
    project_context: '项目上下文',
    skills: '技能指令',
    mcp_tools: 'MCP 与工具定义',
    plugin: '插件注入内容',
    expert_advice: '专家或顾问建议',
    history: '历史对话',
    tool_results: '工具返回结果',
    user_input: '当前用户输入',
    unknown: '未知来源',
  }
  const lines = sources.entries.map(
    (entry) =>
      `${labels[entry.category] ?? entry.category} · ${entry.label}：${entry.chars} 字符 / ≈${entry.estimatedTokens} Token / ${(entry.share * 100).toFixed(1)}%`,
  )
  if (sources.exactPromptTokens !== undefined) {
    lines.push('', `渠道上报输入 Token（含缓存写入/读取）：${sources.exactPromptTokens}`)
  }
  return lines.join('\n')
}

function omissionText(reason: TimelineOmissionReason): string {
  switch (reason) {
    case 'request_body_disabled':
      return '未开启「保存模型请求正文」，该请求正文未被记录。'
    case 'response_body_disabled':
      return '未开启「保存模型响应正文」，模型回复与思考内容未被记录。'
    case 'tool_details_disabled':
      return '未开启「保存工具详细输入输出」，工具参数与结果未被记录。'
    case 'purged':
      return '已保存的详细正文已被清除，仅保留统计信息。'
    case 'expired':
      return '该执行记录已超过保留时间并被清理。'
    case 'deleted':
      return '该执行记录已被删除。'
    case 'cleared':
      return '执行记录已被清空。'
    case 'evicted':
      return '该执行记录因超过存储空间上限被优先清理。'
    case 'storage_limit':
      return '超过最大存储空间限制，该部分正文未被保存。'
    case 'size_limit':
      return '内容超过单条记录上限，该部分正文未被保存。'
    case 'protected_unavailable':
      return '系统安全存储不可用，详细正文未被保存（不会退回明文存储）。'
    case 'protected_locked':
      return '系统安全存储暂时无法解锁，详细正文暂时无法读取。'
    case 'corrupt':
      return '执行记录内容已损坏，无法读取。'
    case 'missing':
      return '对应的正文内容块不存在，可能已被清理。'
    case 'store_unavailable':
      return '执行记录存储暂时不可用。'
    case 'store_incompatible':
      return '执行记录存储版本高于当前应用支持的版本，已只读降级。'
    case 'not_recorded':
    default:
      return '该轮执行详情未被记录（未开启执行记录，或属于功能启用前的历史轮次）。'
  }
}

function cacheHitRate(meta: TimelineRequestMeta): number | null {
  const usage = meta.usage
  if (!usage) return null
  const denom = usage.input + usage.cacheRead + usage.cacheWrite
  return denom > 0 ? usage.cacheRead / denom : null
}

function payloadBlobList(payload: StoredPayload): string[] {
  const hashes: string[] = []
  if (payload.hash) hashes.push(payload.hash)
  if (payload.baseHash) hashes.push(payload.baseHash)
  if (payload.toolsHash) hashes.push(payload.toolsHash)
  if (payload.systemHash) hashes.push(payload.systemHash)
  for (const hash of payload.messageHashes ?? []) hashes.push(hash)
  return hashes
}

/**
 * 「执行记录」服务：增量接收运行时采集、最小化过滤、加密持久化、查询、
 * 生命周期清理、隐私保护与导出。所有异常都被隔离，存储故障不会导致对话失败。
 */
export class ExecutionRecordService {
  readonly dir: string
  private readonly store: ExecutionRecordStore
  private readonly settingsStore: ExecutionRecordSettingsStore
  private readonly crypto: ExecutionRecordCrypto
  private readonly now: () => number
  private readonly limits: ExecutionRecordLimits
  private readonly projectIdOf?: (sessionId: string) => string | undefined
  private readonly sessionExists?: (sessionId: string) => boolean
  private readonly onPolicyChanged?: (policy: ExecutionCapturePolicy) => void
  private readonly autoMaintenance: boolean
  private readonly maintenanceIntervalMs: number
  private readonly deferredReconcileDelayMs: number

  private queue: TimelineRunDelta[] = []
  private flushChain: Promise<void> = Promise.resolve()
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined
  private deferredReconcileTimer: ReturnType<typeof setTimeout> | undefined
  private dirty = new Set<string>()
  private activeKeys = new Set<string>()
  private finishedDirty = false
  private suppressedRuns = new Set<string>()
  private droppedDeltas = 0
  private lastError: string | undefined
  private lastCleanupAt: number | undefined
  private disposed = false
  private initPromise: Promise<void> | null = null

  constructor(options: ExecutionRecordServiceOptions) {
    this.dir = options.dir ?? join(getConfigDir(), 'execution-records')
    this.now = options.now ?? Date.now
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) }
    this.projectIdOf = options.projectIdOf
    this.sessionExists = options.sessionExists
    this.onPolicyChanged = options.onPolicyChanged
    this.autoMaintenance = options.autoMaintenance !== false
    this.maintenanceIntervalMs = options.maintenanceIntervalMs ?? 60_000
    this.deferredReconcileDelayMs = options.deferredReconcileDelayMs ?? 90_000
    this.crypto = new ExecutionRecordCrypto(this.dir, options.protection, this.now)
    this.store = new ExecutionRecordStore({
      dir: this.dir,
      crypto: this.crypto,
      now: this.now,
      ...(options.lazyInit !== undefined ? { lazyInit: options.lazyInit } : {}),
    })
    this.settingsStore = new ExecutionRecordSettingsStore({
      path: join(this.dir, 'settings.json'),
      ...(options.devMode !== undefined ? { devMode: options.devMode } : {}),
    })
  }

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.crypto.initialize()
        await this.store.init()
        if (this.autoMaintenance) {
          this.maintenanceTimer = setInterval(() => {
            // 惰性启动时尚未对账，定时维护跳过，避免在启动窗口触发全量扫描。
            if (!this.store.isReady()) return
            void this.runMaintenance().catch((error: unknown) => {
              this.lastError = `自动清理失败：${error instanceof Error ? error.message : String(error)}`
            })
          }, this.maintenanceIntervalMs)
          this.maintenanceTimer.unref?.()
          if (this.store.isReady()) {
            void this.runMaintenance().catch(() => undefined)
          } else {
            this.scheduleDeferredReconcile()
          }
        }
      })()
    }
    return this.initPromise
  }

  /** 延迟补做磁盘对账与维护，避免在启动观测窗口内出现全量扫描峰值。 */
  private scheduleDeferredReconcile(): void {
    if (this.deferredReconcileDelayMs < 0) return
    this.deferredReconcileTimer = setTimeout(() => {
      this.deferredReconcileTimer = undefined
      if (this.disposed) return
      void this.store
        .ensureReady()
        .then(() => this.runMaintenance())
        .catch(() => undefined)
    }, this.deferredReconcileDelayMs)
    this.deferredReconcileTimer.unref?.()
  }

  /**
   * 查询/管理入口：先落盘当前增量，再确保惰性执行记录对账完成。
   * 启动期不会走到这里；首次打开执行记录面板/查询时才触发一次分批磁盘校验。
   */
  private async prepareQuery(): Promise<void> {
    await this.flushPending(false)
    await this.store.ensureReady()
  }

  /** 诊断用纯数字快照（不触发惰性磁盘对账）。 */
  diagnostics(): ReturnType<ExecutionRecordStore['diagnostics']> {
    return this.store.diagnostics()
  }

  getProtectionState() {
    return this.crypto.probe()
  }

  getSettings(): ExecutionRecordSettings {
    return this.settingsStore.get()
  }

  /** 提供给运行时 startRun 的有效采集策略。系统保护不可用时关闭详细采集。 */
  capturePolicy(): ExecutionCapturePolicy {
    const policy = this.settingsStore.capturePolicy()
    if (!this.crypto.probe().available) {
      return { ...policy, requestBodies: false, responseBodies: false, toolDetails: false }
    }
    return policy
  }

  async setSettings(
    patch: Partial<ExecutionRecordSettings>,
    purgeBodies = false,
  ): Promise<ExecutionRecordSettings> {
    await this.init()
    const next = this.settingsStore.set(patch)
    if (purgeBodies) await this.clearBodies()
    try {
      this.onPolicyChanged?.(this.capturePolicy())
    } catch {
      // 通知运行时失败不改变已保存设置；下一轮会读取新策略。
    }
    return next
  }

  private keyOf(sessionId: string, runId: string): string {
    return `${sessionId}\u0000${runId}`
  }

  private redact(text: string): string {
    return redactSensitiveText(text, '', this.settingsStore.get().redactSensitive !== false)
  }

  /** 高频入口：只入有界队列，绝不阻塞运行时/模型流式输出。 */
  ingest(delta: TimelineRunDelta): void {
    if (this.disposed) return
    if (!this.settingsStore.get().recordTimeline) return
    if (delta.header.status === 'running' && delta.events?.length === 0 && delta.requests?.length === 0 && !delta.finished) {
      // 仍然允许纯 header 更新（如第一次开始）。
    }
    if (this.queue.length >= this.limits.maxQueue) {
      // 淘汰最旧的非结束增量，保证结束标记与最新状态能进入队列。
      const index = this.queue.findIndex((item) => !item.finished)
      if (index >= 0) {
        this.queue.splice(index, 1)
        this.droppedDeltas += 1
      } else if (this.queue.length > 0) {
        this.queue.shift()
        this.droppedDeltas += 1
      }
    }
    this.queue.push(delta)
    this.scheduleFlush(delta.finished ? this.limits.finishedFlushDelayMs : this.limits.flushDelayMs)
  }

  private scheduleFlush(delayMs: number): void {
    if (this.disposed) return
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flushPending(true).catch((error: unknown) => {
        this.lastError = `执行记录落盘失败：${error instanceof Error ? error.message : String(error)}`
      })
    }, delayMs)
    this.flushTimer.unref?.()
  }

  /** 处理队列中的增量；查询前调用（persist=false）可立刻看到运行中状态。 */
  async flushPending(persist = true): Promise<void> {
    await this.init()
    const task = async (): Promise<void> => {
      const batch = this.queue.splice(0, this.queue.length)
      for (const delta of batch) {
        try {
          await this.applyDelta(delta)
        } catch (error) {
          this.lastError = `处理执行记录增量失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
      if (persist || this.finishedDirty) {
        await this.persistDirty()
      }
    }
    this.flushChain = this.flushChain.then(task, task)
    return this.flushChain
  }

  private async persistDirty(): Promise<void> {
    const keys = [...this.dirty]
    this.dirty.clear()
    const persistFinished = this.finishedDirty
    this.finishedDirty = false
    if (keys.length === 0 && !persistFinished) return
    for (const key of keys) {
      const separator = key.indexOf('\u0000')
      const sessionId = key.slice(0, separator)
      const runId = key.slice(separator + 1)
      const manifest = this.store.getManifestCached(sessionId, runId)
      if (!manifest) continue
      manifest.updatedAt = this.now()
      try {
        await this.store.saveManifest(manifest, { persistIndex: false })
      } catch (error) {
        this.lastError = `写入执行记录失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
    try {
      await this.store.persistIndex()
    } catch (error) {
      this.lastError = `写入执行记录索引失败：${error instanceof Error ? error.message : String(error)}`
    }
    if (
      this.store.isReady() &&
      (persistFinished || this.store.bytesUsed() > this.settingsStore.get().maxStorageBytes)
    ) {
      await this.enforceStorageLimitInternal().catch((error: unknown) => {
        this.lastError = `清理超出容量的执行记录失败：${error instanceof Error ? error.message : String(error)}`
      })
    }
  }

  private async applyDelta(delta: TimelineRunDelta): Promise<void> {
    const key = this.keyOf(delta.sessionId, delta.runId)
    if (this.suppressedRuns.has(key)) {
      if (delta.finished || delta.header.status !== 'running') this.suppressedRuns.delete(key)
      return
    }
    if (this.sessionExists && !this.sessionExists(delta.sessionId)) return
    if (!this.settingsStore.get().recordTimeline) return
    let manifest = this.store.getManifestCached(delta.sessionId, delta.runId)
    if (!manifest) {
      try {
        manifest = (await this.store.readManifest(delta.sessionId, delta.runId)) ?? undefined
      } catch {
        manifest = undefined
      }
    }
    if (!manifest) {
      const projectId = this.projectIdOf?.(delta.sessionId)
      manifest = {
        schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
        sessionId: delta.sessionId,
        runId: delta.runId,
        ...(projectId ? { projectId } : {}),
        startedAt: delta.header.startedAt,
        status: delta.header.status,
        updatedAt: this.now(),
        recordMeta: {
          version: EXECUTION_RECORD_SCHEMA_VERSION,
          protectedAtRest: this.crypto.probe().available,
          requestBodies: delta.header.record.requestBodies,
          responseBodies: delta.header.record.responseBodies,
          toolDetails: delta.header.record.toolDetails,
          redactionEnabled: delta.header.record.redactionEnabled,
        },
        summary: delta.header.summary,
        events: [],
        requests: [],
      }
    }
    manifest.startedAt = delta.header.startedAt
    manifest.status = delta.header.status
    if (delta.header.finishedAt !== undefined) manifest.finishedAt = delta.header.finishedAt
    if (delta.header.model) manifest.model = delta.header.model
    if (delta.header.inputPreview !== undefined) {
      manifest.inputPreview = this.redact(delta.header.inputPreview)
    }
    manifest.summary = delta.header.summary
    if (delta.header.truncated) manifest.truncated = true
    manifest.updatedAt = this.now()
    manifest.recordMeta = {
      ...manifest.recordMeta,
      ...delta.header.record,
      version: EXECUTION_RECORD_SCHEMA_VERSION,
      protectedAtRest: this.crypto.probe().available,
      ...(this.crypto.probe().available
        ? {}
        : { note: '系统安全存储不可用，详细正文不会被保存（不会退回明文存储）' }),
    }
    if (manifest.projectId === undefined) {
      const projectId = this.projectIdOf?.(delta.sessionId)
      if (projectId) manifest.projectId = projectId
    }

    if (delta.removedEventIds && delta.removedEventIds.length > 0) {
      const removed = new Set(delta.removedEventIds)
      manifest.events = manifest.events.filter((event) => !removed.has(event.summary.id))
    }
    for (const eventDelta of delta.events ?? []) {
      const prepared = await this.prepareEvent(eventDelta)
      const index = manifest.events.findIndex((item) => item.summary.id === prepared.summary.id)
      if (index >= 0) manifest.events[index] = prepared
      else manifest.events.push(prepared)
    }
    for (const requestDelta of delta.requests ?? []) {
      await this.applyRequest(manifest, requestDelta)
    }
    manifest.events.sort((a, b) => a.summary.startedAt - b.summary.startedAt)
    manifest.requests.sort((a, b) => a.meta.id - b.meta.id)
    this.store.setManifestCached(manifest)
    this.dirty.add(key)
    if (delta.finished || delta.header.status !== 'running') {
      this.activeKeys.delete(key)
      this.finishedDirty = true
    } else {
      this.activeKeys.add(key)
    }
  }

  private async putBodyText(text: string, maxBytes: number, excludeKey?: string): Promise<BlobPutOutcome> {
    if (!this.crypto.probe().available) return { ok: false, reason: 'protected_unavailable' }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > maxBytes) return { ok: false, reason: 'size_limit' }
    const maxStorage = this.settingsStore.get().maxStorageBytes
    if (this.store.isReady() && this.store.bytesUsed() + bytes > maxStorage) {
      await this.enforceStorageLimitInternal()
    }
    if (this.store.bytesUsed() + bytes > maxStorage && !this.finishedDirty) {
      // 仍超限且没有等待落盘后淘汰的已完成记录（例如单个运行中任务自身写满）：
      // 拒绝继续保存正文并标明原因，不打断正在运行的任务。
      void excludeKey
      return { ok: false, reason: 'storage_limit' }
    }
    try {
      const result = await this.store.putBlob(text)
      return { ok: true, hash: result.hash, bytes: result.plainBytes, storedBytes: result.storedBytes }
    } catch (error) {
      if (error instanceof ProtectionUnavailableError) return { ok: false, reason: 'protected_unavailable' }
      return { ok: false, reason: 'corrupt' }
    }
  }

  private async prepareEvent(eventDelta: TimelineRunDelta['events'] extends Array<infer T> | undefined ? T : never): Promise<StoredEventRecord> {
    const summary = { ...eventDelta.summary }
    summary.summary = this.redact(summary.summary)
    const omitted =
      eventDelta.detailOmittedReason ??
      eventDelta.summary.detailOmittedReason
    let detail: StoredDetail | undefined
    if (eventDelta.detail?.kind === 'request') {
      detail = {
        kind: 'request',
        requestId: eventDelta.detail.requestId,
        view: eventDelta.detail.view,
      }
    } else if (eventDelta.detail?.kind === 'sections') {
      const sections: StoredSection[] = []
      let failure: TimelineOmissionReason | undefined
      for (const section of eventDelta.detail.sections) {
        const text = this.redact(section.text)
        if (text.length > this.limits.maxSectionInlineBytes) {
          const stored = await this.putBodyText(text, this.limits.maxSectionInlineBytes * 16)
          if (!stored.ok) {
            failure = stored.reason
            break
          }
          sections.push({
            label: section.label,
            ...(section.language ? { language: section.language } : {}),
            blobHash: stored.hash,
            bytes: stored.bytes,
            ...(section.truncated ? { truncated: true } : {}),
          })
        } else {
          sections.push({ ...section, text })
        }
      }
      if (!failure) detail = { kind: 'sections', sections }
      else summary.hasDetail = false
      if (failure) {
        summary.hasDetail = false
        summary.detailOmittedReason = failure
        return { summary, detailOmittedReason: failure }
      }
    }
    if (detail) {
      summary.hasDetail = true
      delete summary.detailOmittedReason
    } else {
      summary.hasDetail = false
      if (omitted) {
        summary.detailOmittedReason = omitted
        return { summary, detailOmittedReason: omitted }
      }
    }
    return {
      summary,
      ...(detail ? { detail } : {}),
      ...(!detail && omitted ? { detailOmittedReason: omitted } : {}),
    }
  }

  private async applyRequest(manifest: RunManifest, delta: NonNullable<TimelineRunDelta['requests']>[number]): Promise<void> {
    const existing = manifest.requests.find((item) => item.meta.id === delta.meta.id)
    // 主进程侧再次脱敏与清洗：不信任任何单点过滤，写入磁盘前完成最后一道保护。
    const safeMeta: TimelineRequestMeta = { ...delta.meta }
    if (safeMeta.error) safeMeta.error = this.redact(safeMeta.error)
    if (safeMeta.responseSummary) safeMeta.responseSummary = this.redact(safeMeta.responseSummary)
    try {
      const serialized = serializeRedacted(
        safeMeta.params,
        '',
        this.settingsStore.get().redactSensitive !== false,
      )
      safeMeta.params = JSON.parse(serialized) as Record<string, unknown>
    } catch {
      safeMeta.params = {}
    }
    const record: StoredRequestRecord =
      existing ??
      {
        meta: safeMeta,
        payloadState: 'omitted',
        responseState: 'omitted',
        bodyBytes: 0,
      }
    const merged: TimelineRequestMeta = { ...record.meta, ...safeMeta }
    if (delta.sources) record.sources = delta.sources

    if (delta.payloadJson !== undefined) {
      const existingBodyBytes = manifest.requests.reduce(
        (sum, item) => sum + (item.meta.id === delta.meta.id ? 0 : item.bodyBytes),
        0,
      )
      const stored = await this.storeRequestPayload(delta.payloadJson, existingBodyBytes)
      if (stored.ok) {
        record.payload = stored.payload
        record.payloadState = 'recorded'
        record.payloadOmittedReason = undefined
        record.meta.hasPayload = true
        record.meta.payloadBytes = stored.payload.bytes
        delete record.meta.payloadOmittedReason
      } else {
        record.payload = undefined
        record.payloadState = 'omitted'
        record.payloadOmittedReason = stored.reason
        record.meta.hasPayload = false
        record.meta.payloadOmittedReason = stored.reason
      }
    }

    if (delta.responseJson !== undefined) {
      const stored = await this.storeResponsePayload(delta.responseJson, delta.responseTruncated === true)
      if (stored.ok) {
        record.response = stored.response
        record.responseState = 'recorded'
        record.responseOmittedReason = undefined
        delete record.meta.responseOmittedReason
        record.meta.responseRecorded = true
      } else {
        record.response = undefined
        record.responseState = 'omitted'
        record.responseOmittedReason = stored.reason
        record.meta.responseRecorded = false
        record.meta.responseOmittedReason = stored.reason
      }
    }

    // 运行时明确告知未保存原因（例如正文开关关闭、安全存储不可用）。
    const metaPayloadReason = merged.payloadOmittedReason
    if (!record.payload) {
      const reason =
        record.payloadOmittedReason ??
        (typeof metaPayloadReason === 'string'
          ? (metaPayloadReason as TimelineOmissionReason)
          : undefined) ??
        (merged.hasPayload ? 'missing' : 'request_body_disabled')
      record.payloadState = 'omitted'
      record.payloadOmittedReason = reason
      record.meta.hasPayload = false
      record.meta.payloadOmittedReason = reason
    } else {
      record.meta.hasPayload = true
      record.meta.payloadBytes = record.payload.bytes
    }
    if (!record.response) {
      const reason =
        record.responseOmittedReason ??
        merged.responseOmittedReason ??
        undefined
      if (reason) {
        record.responseState = 'omitted'
        record.responseOmittedReason = reason
        record.meta.responseRecorded = false
        record.meta.responseOmittedReason = reason
      } else if (merged.status !== 'pending' && merged.status !== 'ok') {
        record.meta.responseRecorded = false
      }
    } else {
      record.meta.responseRecorded = true
    }
    record.meta = merged
    if (record.payload) {
      record.meta.hasPayload = true
      record.meta.payloadBytes = record.payload.bytes
      delete record.meta.payloadOmittedReason
    }
    if (record.response) {
      record.meta.responseRecorded = true
      delete record.meta.responseOmittedReason
    }
    record.bodyBytes = (record.payload?.bytes ?? 0) + (record.response?.bytes ?? 0)
    if (existing) {
      const index = manifest.requests.indexOf(existing)
      if (index >= 0) manifest.requests[index] = record
    } else {
      manifest.requests.push(record)
    }
  }

  private async storeRequestPayload(
    payloadJson: string,
    existingBodyBytes = 0,
  ): Promise<{ ok: true; payload: StoredPayload } | OmissionResult> {
    if (!this.crypto.probe().available) return { ok: false, reason: 'protected_unavailable' }
    let text: string
    try {
      const parsed: unknown = JSON.parse(payloadJson)
      text = serializeRedacted(parsed, '', this.settingsStore.get().redactSensitive !== false)
    } catch {
      text = this.redact(payloadJson)
    }
    const totalBytes = Buffer.byteLength(text, 'utf8')
    if (totalBytes > this.limits.maxRequestBytes) return { ok: false, reason: 'size_limit' }
    if (existingBodyBytes + totalBytes > this.limits.maxRunBodyBytes) {
      return { ok: false, reason: 'size_limit' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!isRecord(parsed)) {
      const stored = await this.putBodyText(text, this.limits.maxRequestBytes)
      if (!stored.ok) return { ok: false, reason: stored.reason }
      return {
        ok: true,
        payload: { layout: 'raw', bytes: totalBytes, hash: stored.hash },
      }
    }
    const base: Record<string, unknown> = { ...parsed }
    const messageHashes: string[] = []
    let toolsHash: string | undefined
    let systemHash: string | undefined
    let baseHash: string | undefined
    if (Array.isArray(base.messages)) {
      const messages = base.messages
      delete base.messages
      for (const message of messages) {
        const stored = await this.putBodyText(JSON.stringify(message), this.limits.maxRequestBytes)
        if (!stored.ok) return { ok: false, reason: stored.reason }
        messageHashes.push(stored.hash)
      }
    }
    if (base.tools !== undefined) {
      const tools = base.tools
      delete base.tools
      const stored = await this.putBodyText(JSON.stringify(tools), this.limits.maxRequestBytes)
      if (!stored.ok) return { ok: false, reason: stored.reason }
      toolsHash = stored.hash
    }
    if (base.system !== undefined) {
      const system = base.system
      delete base.system
      const stored = await this.putBodyText(JSON.stringify(system), this.limits.maxRequestBytes)
      if (!stored.ok) return { ok: false, reason: stored.reason }
      systemHash = stored.hash
    }
    const hasContent = messageHashes.length > 0 || toolsHash !== undefined || systemHash !== undefined
    if (hasContent) {
      const stored = await this.putBodyText(JSON.stringify(base), this.limits.maxRequestBytes)
      if (!stored.ok) return { ok: false, reason: stored.reason }
      baseHash = stored.hash
    } else {
      // 没有任何可拆分的消息字段：整段按 raw 存储。
      const stored = await this.putBodyText(text, this.limits.maxRequestBytes)
      if (!stored.ok) return { ok: false, reason: stored.reason }
      return { ok: true, payload: { layout: 'raw', bytes: totalBytes, hash: stored.hash } }
    }
    return {
      ok: true,
      payload: {
        layout: 'split',
        bytes: totalBytes,
        baseHash,
        messageHashes,
        ...(toolsHash ? { toolsHash } : {}),
        ...(systemHash ? { systemHash } : {}),
      },
    }
  }

  private async storeResponsePayload(
    responseJson: string,
    truncated: boolean,
  ): Promise<{ ok: true; response: { hash: string; bytes: number; truncated?: boolean } } | OmissionResult> {
    if (!this.crypto.probe().available) return { ok: false, reason: 'protected_unavailable' }
    let text: string
    try {
      const parsed: unknown = JSON.parse(responseJson)
      text = serializeRedacted(parsed, '', this.settingsStore.get().redactSensitive !== false)
    } catch {
      text = this.redact(responseJson)
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.limits.maxResponseBytes) return { ok: false, reason: 'size_limit' }
    const stored = await this.putBodyText(text, this.limits.maxResponseBytes)
    if (!stored.ok) return { ok: false, reason: stored.reason }
    return { ok: true, response: { hash: stored.hash, bytes, ...(truncated ? { truncated: true } : {}) } }
  }

  private async findManifest(sessionId: string, runId?: string): Promise<RunManifest | null> {
    if (runId) {
      const cached = this.store.getManifestCached(sessionId, runId)
      if (cached) return cached
      try {
        return await this.store.readManifest(sessionId, runId)
      } catch {
        return null
      }
    }
    const candidates = this.store
      .cachedManifests()
      .filter((manifest) => manifest.sessionId === sessionId)
    for (const entry of this.store.listIndex().filter((item) => item.sessionId === sessionId)) {
      if (candidates.some((item) => item.runId === entry.runId)) continue
      try {
        const manifest = await this.store.readManifest(entry.sessionId, entry.runId)
        if (manifest) candidates.push(manifest)
      } catch {
        // 损坏记录跳过，选择次新的记录。
      }
    }
    if (candidates.length === 0) return null
    candidates.sort((a, b) => b.startedAt - a.startedAt)
    return candidates[0] ?? null
  }

  private requestOverview(manifest: RunManifest, request: StoredRequestRecord): ExecutionTimeline['requests'][number] {
    const meta = request.meta
    return {
      id: meta.id,
      at: meta.at,
      status: meta.status,
      provider: meta.provider,
      modelId: meta.modelId,
      ...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
      ...(meta.firstTokenMs !== undefined ? { firstTokenMs: meta.firstTokenMs } : {}),
      ...(meta.usage ? { totalTokens: meta.usage.total } : {}),
      hasPayload: Boolean(request.payload),
    }
  }

  async getSnapshot(input: {
    sessionId: string
    runId?: string
    eventOffset?: number
    eventLimit?: number
  }): Promise<ExecutionTimeline | null> {
    await this.prepareQuery()
    const manifest = await this.findManifest(input.sessionId, input.runId)
    if (!manifest) return null
    const allEvents = manifest.events.map((event) => ({ ...event.summary }))
    const offset = Math.max(0, Math.floor(input.eventOffset ?? 0))
    const limit = Math.min(1000, Math.max(1, Math.floor(input.eventLimit ?? 400)))
    const page = allEvents.slice(offset, offset + limit)
    const now = this.now()
    const liveDuration =
      manifest.finishedAt !== undefined
        ? Math.max(0, manifest.finishedAt - manifest.startedAt)
        : Math.max(0, now - manifest.startedAt)
    return {
      sessionId: manifest.sessionId,
      runId: manifest.runId,
      status: manifest.status,
      startedAt: manifest.startedAt,
      ...(manifest.finishedAt !== undefined ? { finishedAt: manifest.finishedAt } : {}),
      durationMs: liveDuration,
      ...(manifest.model ? { model: manifest.model } : {}),
      ...(manifest.inputPreview ? { inputPreview: manifest.inputPreview } : {}),
      summary: {
        ...manifest.summary,
        ...(manifest.finishedAt === undefined ? { totalDurationMs: liveDuration } : {}),
      },
      events: page,
      requests: manifest.requests.map((request) => this.requestOverview(manifest, request)),
      ...(manifest.truncated ? { truncated: true } : {}),
      updatedAt: manifest.updatedAt,
      record: {
        ...manifest.recordMeta,
        version: EXECUTION_RECORD_SCHEMA_VERSION,
        protectedAtRest: manifest.recordMeta.protectedAtRest && this.crypto.probe().available,
      },
      eventsTotal: allEvents.length,
      eventsOffset: offset,
      eventsLimit: limit,
      eventsHasMore: offset + page.length < allEvents.length,
    }
  }

  async getStatus(sessionId: string, runId: string): Promise<ExecutionRecordStatus> {
    await this.prepareQuery()
    if (this.store.isReadOnly()) {
      return { sessionId, runId, exists: false, reason: 'store_incompatible' }
    }
    const manifest = await this.findManifest(sessionId, runId)
    if (manifest) return { sessionId, runId, exists: true }
    const tomb = this.store.getTombstone(sessionId, runId)
    if (tomb) return { sessionId, runId, exists: false, reason: tomb.reason, at: tomb.at }
    return { sessionId, runId, exists: false, reason: 'not_recorded' }
  }

  private async loadBlobText(hash: string): Promise<{ ok: true; text: string } | OmissionResult> {
    try {
      return { ok: true, text: await this.store.getBlob(hash) }
    } catch (error) {
      if (error instanceof ProtectionUnavailableError) return { ok: false, reason: 'protected_unavailable' }
      if (error instanceof ProtectedDataError) return { ok: false, reason: 'protected_locked' }
      const message = error instanceof Error ? error.message : ''
      return { ok: false, reason: message.includes('不存在') ? 'missing' : 'corrupt' }
    }
  }

  private async reconstructPayload(request: StoredRequestRecord): Promise<{ ok: true; json: string; parsed: unknown } | OmissionResult> {
    const reason =
      request.payloadOmittedReason ??
      (typeof request.meta.payloadOmittedReason === 'string'
        ? (request.meta.payloadOmittedReason as TimelineOmissionReason)
        : undefined) ??
      (request.payloadState === 'omitted' ? 'request_body_disabled' : 'missing')
    if (!request.payload) return { ok: false, reason }
    const payload = request.payload
    if (payload.layout === 'raw') {
      if (!payload.hash) return { ok: false, reason: 'corrupt' }
      const loaded = await this.loadBlobText(payload.hash)
      if (!loaded.ok) return loaded
      try {
        return { ok: true, json: loaded.text, parsed: JSON.parse(loaded.text) }
      } catch {
        return { ok: true, json: loaded.text, parsed: loaded.text }
      }
    }
    try {
      const baseLoaded = payload.baseHash
        ? await this.loadBlobText(payload.baseHash)
        : { ok: true as const, text: '{}' }
      if (!baseLoaded.ok) return baseLoaded
      const base = JSON.parse(baseLoaded.text) as Record<string, unknown>
      if (payload.systemHash) {
        const loaded = await this.loadBlobText(payload.systemHash)
        if (!loaded.ok) return loaded
        base.system = JSON.parse(loaded.text)
      }
      if (payload.toolsHash) {
        const loaded = await this.loadBlobText(payload.toolsHash)
        if (!loaded.ok) return loaded
        base.tools = JSON.parse(loaded.text)
      }
      if (payload.messageHashes && payload.messageHashes.length > 0) {
        const messages: unknown[] = []
        for (const hash of payload.messageHashes) {
          const loaded = await this.loadBlobText(hash)
          if (!loaded.ok) return loaded
          messages.push(JSON.parse(loaded.text))
        }
        base.messages = messages
      }
      return { ok: true, json: JSON.stringify(base), parsed: base }
    } catch {
      return { ok: false, reason: 'corrupt' }
    }
  }

  private requestMetaForQuery(request: StoredRequestRecord): TimelineRequestMeta {
    const meta: TimelineRequestMeta = { ...request.meta }
    if (request.payload) {
      meta.hasPayload = true
      meta.payloadBytes = request.payload.bytes
      delete meta.payloadOmittedReason
    } else {
      meta.hasPayload = false
      const reason =
        request.payloadOmittedReason ??
        (typeof meta.payloadOmittedReason === 'string'
          ? (meta.payloadOmittedReason as TimelineOmissionReason)
          : undefined) ??
        'request_body_disabled'
      meta.payloadOmittedReason = reason
    }
    if (request.response) {
      meta.responseRecorded = true
      delete meta.responseOmittedReason
    } else {
      meta.responseRecorded = false
      const reason =
        request.responseOmittedReason ??
        (meta.responseOmittedReason as TimelineOmissionReason | undefined)
      if (reason) meta.responseOmittedReason = reason
    }
    return meta
  }

  private requestPayloadReason(request: StoredRequestRecord): TimelineOmissionReason {
    if (request.payload) return 'not_recorded'
    return (
      request.payloadOmittedReason ??
      (typeof request.meta.payloadOmittedReason === 'string'
        ? (request.meta.payloadOmittedReason as TimelineOmissionReason)
        : undefined) ??
      'request_body_disabled'
    )
  }

  private requestResponseReason(request: StoredRequestRecord): TimelineOmissionReason {
    if (request.response) return 'not_recorded'
    return request.responseOmittedReason ?? request.meta.responseOmittedReason ?? 'response_body_disabled'
  }

  async getRequestDetail(input: {
    sessionId: string
    runId: string
    requestId: number
    view?: TimelineRequestView
  }): Promise<TimelineRequestDetail | null> {
    await this.prepareQuery()
    const manifest = await this.findManifest(input.sessionId, input.runId)
    if (!manifest) return null
    const request = manifest.requests.find((item) => item.meta.id === input.requestId)
    if (!request) return null
    const view: TimelineRequestView = input.view ?? 'messages'
    const meta = this.requestMetaForQuery(request)
    const base: TimelineRequestDetail = { meta, view }
    if (view === 'meta') return base

    if (view === 'sources') {
      if (!request.sources) {
        return { ...base, omittedReason: this.requestPayloadReason(request) }
      }
      return {
        ...base,
        sources: request.sources,
        text: sourceText(request.sources),
      }
    }
    if (view === 'response') {
      if (!request.response) {
        return { ...base, omittedReason: this.requestResponseReason(request) }
      }
      const loaded = await this.loadBlobText(request.response.hash)
      if (!loaded.ok) return { ...base, omittedReason: loaded.reason }
      const limited = capText(prettyJson(loaded.text), 512 * 1024)
      return {
        ...base,
        text: limited.text,
        ...(limited.truncated || request.response.truncated ? { truncated: true } : {}),
      }
    }
    if (view === 'params') {
      const limited = capText(JSON.stringify(meta.params, null, 2), 512 * 1024)
      return { ...base, text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }
    }
    const reconstructed = await this.reconstructPayload(request)
    if (!reconstructed.ok) {
      return { ...base, omittedReason: reconstructed.reason }
    }
    if (view === 'raw') {
      const pretty = reconstructed.json.length <= 300 * 1024 ? prettyJson(reconstructed.json) : reconstructed.json
      const limited = capText(pretty, 512 * 1024)
      return { ...base, text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }
    }
    if (view === 'tools') {
      const record = isRecord(reconstructed.parsed) ? reconstructed.parsed : {}
      const tools = Array.isArray(record.tools) ? record.tools : []
      const limited = capText(JSON.stringify(tools, null, 2), 512 * 1024)
      return { ...base, text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }
    }
    let blocks: ReturnType<typeof promptBlocks> = []
    try {
      blocks = promptBlocks(reconstructed.parsed)
    } catch {
      blocks = []
    }
    let remaining = 512 * 1024
    let truncated = false
    const capped: typeof blocks = []
    for (const block of blocks) {
      if (remaining <= 0) {
        truncated = true
        break
      }
      const clipped = capText(block.text, Math.min(remaining, 64 * 1024))
      remaining -= clipped.text.length
      if (clipped.truncated) truncated = true
      capped.push({ label: block.label, text: clipped.text })
    }
    return {
      ...base,
      blocks: capped,
      text: capped.map((block) => `【${block.label}】\n${block.text}`).join('\n\n'),
      ...(truncated ? { truncated: true } : {}),
    }
  }

  async getEventDetail(input: {
    sessionId: string
    runId: string
    eventId: string
  }): Promise<TimelineEventDetail | null> {
    await this.prepareQuery()
    const manifest = await this.findManifest(input.sessionId, input.runId)
    if (!manifest) return null
    const stored = manifest.events.find((event) => event.summary.id === input.eventId)
    if (!stored) return null
    const base: TimelineEventDetail = {
      event: { ...stored.summary },
      sections: [],
      ...(stored.summary.requestId !== undefined ? { requestId: stored.summary.requestId } : {}),
    }
    const omitted = stored.detailOmittedReason ?? stored.summary.detailOmittedReason
    if (!stored.detail) {
      return omitted ? { ...base, omittedReason: omitted } : base
    }
    if (stored.detail.kind === 'sections') {
      const sections: TimelineEventSection[] = []
      for (const section of stored.detail.sections) {
        if (section.blobHash) {
          const loaded = await this.loadBlobText(section.blobHash)
          if (!loaded.ok) return { ...base, omittedReason: loaded.reason }
          sections.push({
            label: section.label,
            text: loaded.text,
            ...(section.language ? { language: section.language } : {}),
            ...(section.truncated ? { truncated: true } : {}),
          })
        } else {
          sections.push({
            label: section.label,
            text: section.text ?? '',
            ...(section.language ? { language: section.language } : {}),
            ...(section.truncated ? { truncated: true } : {}),
          })
        }
      }
      return { ...base, sections }
    }
    return this.resolveRequestLinkedEvent(base, manifest, stored.detail)
  }

  private async resolveRequestLinkedEvent(
    base: TimelineEventDetail,
    manifest: RunManifest,
    detail: Extract<StoredDetail, { kind: 'request' }>,
  ): Promise<TimelineEventDetail> {
    const request = manifest.requests.find((item) => item.meta.id === detail.requestId)
    if (!request) return { ...base, omittedReason: 'missing' }
    if (detail.view === 'sources') {
      if (!request.sources) {
        return { ...base, requestId: request.meta.id, omittedReason: this.requestPayloadReason(request) }
      }
      const sections: TimelineEventSection[] = [
        { label: '提示词来源分布', text: sourceText(request.sources) },
        { label: '统计说明', text: request.sources.note },
      ]
      return { ...base, requestId: request.meta.id, sections }
    }
    if (detail.view === 'response' || detail.view === 'thinking') {
      if (!request.response) {
        return {
          ...base,
          requestId: request.meta.id,
          omittedReason: this.requestResponseReason(request),
        }
      }
      const loaded = await this.loadBlobText(request.response.hash)
      if (!loaded.ok) return { ...base, requestId: request.meta.id, omittedReason: loaded.reason }
      if (detail.view === 'response') {
        const limited = capText(prettyJson(loaded.text), 64 * 1024)
        return {
          ...base,
          requestId: request.meta.id,
          sections: [
            {
              label: '模型响应',
              text: limited.text,
              language: 'json',
              ...(limited.truncated || request.response.truncated ? { truncated: true } : {}),
            },
          ],
        }
      }
      let thinking = ''
      try {
        const parsed = JSON.parse(loaded.text) as { thinking?: unknown }
        thinking = typeof parsed.thinking === 'string' ? parsed.thinking : ''
      } catch {
        thinking = ''
      }
      const limited = capText(thinking || '（渠道未提供可展示的思考内容）', 64 * 1024)
      return {
        ...base,
        requestId: request.meta.id,
        sections: [
          {
            label: '思考内容',
            text: limited.text,
            ...(limited.truncated ? { truncated: true } : {}),
          },
        ],
      }
    }
    const meta = request.meta
    const sections: TimelineEventSection[] = [
      {
        label: '请求概要',
        text: JSON.stringify(
          {
            id: meta.id,
            provider: meta.provider,
            modelId: meta.modelId,
            at: new Date(meta.at).toISOString(),
            status: meta.status,
            durationMs: meta.durationMs,
            firstTokenMs: meta.firstTokenMs,
            generationMs: meta.generationMs,
            outputTokensPerSecond: meta.outputTokensPerSecond,
            usage: meta.usage,
            context: meta.context,
            cost: meta.cost,
            attempts: meta.attempts,
          },
          null,
          2,
        ),
        language: 'json',
      },
      {
        label: '请求参数',
        text: JSON.stringify(meta.params, null, 2),
        language: 'json',
      },
    ]
    return { ...base, requestId: meta.id, sections }
  }

  async getDiff(input: {
    sessionId: string
    runId: string
    fromRequestId: number
    toRequestId: number
  }): Promise<TimelineRequestDiff> {
    await this.prepareQuery()
    const manifest = await this.findManifest(input.sessionId, input.runId)
    if (!manifest) throw new Error('未找到本轮执行记录')
    const before = manifest.requests.find((item) => item.meta.id === input.fromRequestId)
    const after = manifest.requests.find((item) => item.meta.id === input.toRequestId)
    if (!before || !after) throw new Error('未找到要对比的模型请求')
    const beforePayload = await this.reconstructPayload(before)
    if (!beforePayload.ok) {
      throw new Error(`对比失败：${omissionText(beforePayload.reason)}`)
    }
    const afterPayload = await this.reconstructPayload(after)
    if (!afterPayload.ok) {
      throw new Error(`对比失败：${omissionText(afterPayload.reason)}`)
    }
    return buildRequestDiff(
      input.fromRequestId,
      input.toRequestId,
      beforePayload.parsed,
      afterPayload.parsed,
      {
        contextTokens: before.meta.context?.tokens ?? null,
        cacheHitRate: cacheHitRate(before.meta),
      },
      {
        contextTokens: after.meta.context?.tokens ?? null,
        cacheHitRate: cacheHitRate(after.meta),
      },
    )
  }

  async list(query: ExecutionRecordQuery = {}): Promise<ExecutionRecordListResult> {
    await this.prepareQuery()
    const offset = Math.max(0, Math.floor(query.offset ?? 0))
    const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)))
    const entries = this.store
      .listIndex()
      .filter((entry) => {
        if (query.sessionId && entry.sessionId !== query.sessionId) return false
        if (query.projectId && entry.projectId !== query.projectId) return false
        return true
      })
      .sort((a, b) => b.startedAt - a.startedAt)
    const items: ExecutionRecordListItem[] = entries.slice(offset, offset + limit).map((entry) => ({
      sessionId: entry.sessionId,
      runId: entry.runId,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      startedAt: entry.startedAt,
      ...(entry.finishedAt !== undefined ? { finishedAt: entry.finishedAt } : {}),
      status: entry.status,
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      modelRequests: entry.modelRequests,
      toolCalls: entry.toolCalls,
      totalTokens: entry.totalTokens,
      ...(entry.cost ? { cost: entry.cost } : {}),
      sizeBytes: entry.sizeBytes,
      hasDetails: entry.hasDetails,
      ...(entry.recovered ? { recovered: true } : {}),
      ...(entry.record ? { record: entry.record } : {}),
    }))
    return {
      items,
      total: entries.length,
      offset,
      limit,
      hasMore: offset + items.length < entries.length,
    }
  }

  async getStats(): Promise<ExecutionRecordStats> {
    await this.prepareQuery()
    const settings = this.settingsStore.get()
    const protection = this.crypto.probe()
    return {
      bytesUsed: this.store.bytesUsed(),
      recordCount: this.store.listIndex().length,
      oldestAt: this.store.oldestAt(),
      bodyBlobCount: this.store.bodyBlobCount(),
      bodyBytes: this.store.bodyBytes(),
      maxStorageBytes: settings.maxStorageBytes,
      retentionDays: settings.retentionDays,
      protection,
      schemaVersion: this.store.getSchemaVersion(),
      ...(this.store.isReadOnly() ? { readOnly: true } : {}),
      ...(this.lastCleanupAt !== undefined ? { lastCleanupAt: this.lastCleanupAt } : {}),
      ...(this.lastError ?? this.store.getLastError()
        ? { lastError: this.lastError ?? this.store.getLastError() }
        : {}),
    }
  }

  private async cleanupExpiredInternal(): Promise<{ removed: number; freedBytes: number }> {
    const retention = this.settingsStore.get().retentionDays
    if (retention === null) return { removed: 0, freedBytes: 0 }
    const cutoff = this.now() - retention * 24 * 60 * 60 * 1000
    let removed = 0
    let freed = 0
    const entries = this.store
      .listIndex()
      .filter((entry) => entry.startedAt < cutoff && entry.status !== 'running')
      .sort((a, b) => a.startedAt - b.startedAt)
    for (const entry of entries) {
      const key = this.keyOf(entry.sessionId, entry.runId)
      if (this.activeKeys.has(key)) continue
      const size = entry.sizeBytes + this.store.bodyBytes()
      const deleted = await this.store.deleteRun(entry.sessionId, entry.runId, 'expired')
      if (deleted) {
        removed += 1
        freed += size
      }
    }
    if (removed > 0) await this.store.pruneOrphanBlobs()
    if (removed > 0) this.store.flushSync()
    return { removed, freedBytes: Math.max(0, freed) }
  }

  private async enforceStorageLimitInternal(): Promise<{ evicted: number; freedBytes: number }> {
    const max = this.settingsStore.get().maxStorageBytes
    let evicted = 0
    let freed = 0
    while (this.store.bytesUsed() > max) {
      const candidates = this.store
        .listIndex()
        .filter((entry) => entry.status !== 'running' && !this.activeKeys.has(this.keyOf(entry.sessionId, entry.runId)))
        .sort((a, b) => a.startedAt - b.startedAt)
      const victim = candidates[0]
      if (!victim) break
      const before = this.store.bytesUsed()
      const deleted = await this.store.deleteRun(victim.sessionId, victim.runId, 'evicted')
      if (!deleted) break
      evicted += 1
      freed += Math.max(0, before - this.store.bytesUsed())
    }
    if (evicted > 0) {
      await this.store.pruneOrphanBlobs()
      this.store.flushSync()
    }
    return { evicted, freedBytes: freed }
  }

  /** 清理过期记录并执行容量上限淘汰。 */
  async runMaintenance(): Promise<MaintenanceResult> {
    await this.prepareQuery()
    const expired = await this.cleanupExpiredInternal()
    const evicted = await this.enforceStorageLimitInternal()
    await this.store.pruneTombstones()
    this.lastCleanupAt = this.now()
    const result: MaintenanceResult = {
      expired: expired.removed,
      evicted: evicted.evicted,
      freedBytes: expired.freedBytes + evicted.freedBytes,
      lastCleanupAt: this.lastCleanupAt,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    }
    return result
  }

  async cleanupExpired(): Promise<MaintenanceResult> {
    return this.runMaintenance()
  }

  /** 只清详细正文，保留统计信息与事件摘要。 */
  async clearBodies(): Promise<{ cleared: number; freedBytes: number }> {
    await this.prepareQuery()
    const before = this.store.bodyBytes()
    let cleared = 0
    const manifests = new Map<string, RunManifest>()
    for (const manifest of this.store.cachedManifests()) {
      manifests.set(this.keyOf(manifest.sessionId, manifest.runId), manifest)
    }
    for (const entry of this.store.listIndex()) {
      const key = this.keyOf(entry.sessionId, entry.runId)
      if (manifests.has(key)) continue
      try {
        const manifest = await this.store.readManifest(entry.sessionId, entry.runId)
        if (manifest) manifests.set(key, manifest)
      } catch {
        // 损坏清单跳过，其 Blob 引用仍会随全局清空被清理。
      }
    }
    for (const manifest of manifests.values()) {
      let touched = false
      for (const event of manifest.events) {
        if (event.detail || event.summary.hasDetail || event.summary.detailOmittedReason === undefined) {
          if (event.detail || event.summary.hasDetail) {
            if (event.summary.hasDetail) {
              event.summary = {
                ...event.summary,
                hasDetail: false,
                detailOmittedReason: 'purged',
              }
              touched = true
            }
            delete event.detail
            if (!event.detailOmittedReason) event.detailOmittedReason = 'purged'
            cleared += 1
          }
        }
      }
      for (const request of manifest.requests) {
        if (request.payload || request.response || request.sources) {
          request.payload = undefined
          request.response = undefined
          delete request.sources
          request.payloadState = 'omitted'
          request.responseState = 'omitted'
          request.payloadOmittedReason = 'purged'
          request.responseOmittedReason = 'purged'
          request.meta = {
            ...request.meta,
            hasPayload: false,
            payloadOmittedReason: 'purged',
            responseRecorded: false,
            responseOmittedReason: 'purged',
          }
          request.bodyBytes = 0
          cleared += 1
          touched = true
        }
      }
      if (touched || Object.values(manifest.recordMeta).includes('recorded')) {
        manifest.recordMeta = {
          ...manifest.recordMeta,
          requestBodies: manifest.recordMeta.requestBodies === 'recorded' ? 'purged' : manifest.recordMeta.requestBodies,
          responseBodies: manifest.recordMeta.responseBodies === 'recorded' ? 'purged' : manifest.recordMeta.responseBodies,
          toolDetails: manifest.recordMeta.toolDetails === 'recorded' ? 'purged' : manifest.recordMeta.toolDetails,
          note: '详细正文已清除，仅保留统计信息',
        }
        manifest.updatedAt = this.now()
        await this.store.saveManifest(manifest, { persistIndex: false })
      }
    }
    await this.store.clearAllBlobRefs()
    await this.store.persistIndex()
    const after = this.store.bodyBytes()
    return { cleared, freedBytes: Math.max(0, before - after) }
  }

  /** 清空全部执行记录（保留设置与密钥）。 */
  async clearAll(): Promise<{ removed: number }> {
    await this.prepareQuery()
    for (const key of this.activeKeys) this.suppressedRuns.add(key)
    this.queue = []
    this.dirty.clear()
    this.finishedDirty = false
    const removed = await this.store.clearAllRecords()
    this.activeKeys.clear()
    return { removed }
  }

  /** 删除单轮记录。 */
  async deleteRun(sessionId: string, runId: string): Promise<boolean> {
    await this.prepareQuery()
    const key = this.keyOf(sessionId, runId)
    if (this.activeKeys.has(key)) this.suppressedRuns.add(key)
    this.dirty.delete(key)
    const deleted = await this.store.deleteRun(sessionId, runId, 'deleted')
    if (deleted) this.store.flushSync()
    return deleted
  }

  /** 会话删除联动：同步删除对应轮次记录。 */
  async removeSessions(sessionIds: string[]): Promise<number> {
    await this.prepareQuery()
    const ids = new Set(sessionIds)
    let removed = 0
    for (const key of this.activeKeys) {
      const separator = key.indexOf('\u0000')
      const sessionId = key.slice(0, separator)
      if (ids.has(sessionId)) this.suppressedRuns.add(key)
    }
    const targets = new Map<string, { sessionId: string; runId: string }>()
    for (const entry of this.store.listIndex()) {
      if (ids.has(entry.sessionId)) {
        targets.set(`${entry.sessionId}\u0000${entry.runId}`, {
          sessionId: entry.sessionId,
          runId: entry.runId,
        })
      }
    }
    // 运行中尚未落盘索引的缓存清单也需要删除。
    for (const manifest of this.store.cachedManifests()) {
      if (ids.has(manifest.sessionId)) {
        targets.set(`${manifest.sessionId}\u0000${manifest.runId}`, {
          sessionId: manifest.sessionId,
          runId: manifest.runId,
        })
      }
    }
    for (const key of targets.keys()) this.dirty.delete(key)
    for (const target of targets.values()) {
      if (await this.store.deleteRun(target.sessionId, target.runId, 'deleted')) removed += 1
    }
    if (removed > 0) this.store.flushSync()
    return removed
  }

  async removeProject(projectId: string, sessionIds: string[] = []): Promise<number> {
    await this.prepareQuery()
    const ids = new Set(sessionIds)
    let removed = 0
    const targets = new Map<string, { sessionId: string; runId: string }>()
    for (const entry of this.store.listIndex()) {
      if (entry.projectId === projectId || ids.has(entry.sessionId)) {
        targets.set(this.keyOf(entry.sessionId, entry.runId), {
          sessionId: entry.sessionId,
          runId: entry.runId,
        })
      }
    }
    for (const manifest of this.store.cachedManifests()) {
      if (manifest.projectId === projectId || ids.has(manifest.sessionId)) {
        targets.set(this.keyOf(manifest.sessionId, manifest.runId), {
          sessionId: manifest.sessionId,
          runId: manifest.runId,
        })
      }
    }
    for (const key of targets.keys()) this.dirty.delete(key)
    for (const target of targets.values()) {
      if (await this.store.deleteRun(target.sessionId, target.runId, 'deleted')) removed += 1
    }
    for (const key of this.activeKeys) {
      const separator = key.indexOf('\u0000')
      const sessionId = key.slice(0, separator)
      if (ids.has(sessionId)) this.suppressedRuns.add(key)
    }
    if (removed > 0) this.store.flushSync()
    return removed
  }

  /** 用户主动导出脱敏报告；默认不包含正文。 */
  async exportReport(
    sessionId: string,
    runId: string,
    options: ExecutionRecordExportOptions,
  ): Promise<ExecutionRecordExportResult> {
    await this.prepareQuery()
    const manifest = await this.findManifest(sessionId, runId)
    if (!manifest) {
      const status = await this.getStatus(sessionId, runId)
      throw new Error(omissionText(status.reason ?? 'not_recorded'))
    }
    const includeDetails = options.includeDetails === true
    const report: Record<string, unknown> = {
      schemaVersion: 1,
      exportedAt: new Date(this.now()).toISOString(),
      privacy: {
        redacted: true,
        includesDetails: includeDetails,
        note:
          '导出内容已脱敏；未开启详细正文或正文已清理时，缺失部分会明确标注原因而不是伪造。',
      },
      sessionId: manifest.sessionId,
      runId: manifest.runId,
      ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
      startedAt: manifest.startedAt,
      ...(manifest.finishedAt !== undefined ? { finishedAt: manifest.finishedAt } : {}),
      status: manifest.status,
      summary: manifest.summary,
      record: manifest.recordMeta,
      events: manifest.events.map((event) => ({
        id: event.summary.id,
        kind: event.summary.kind,
        label: event.summary.label,
        startedAt: event.summary.startedAt,
        ...(event.summary.endedAt !== undefined ? { endedAt: event.summary.endedAt } : {}),
        ...(event.summary.durationMs !== undefined ? { durationMs: event.summary.durationMs } : {}),
        status: event.summary.status,
        summary: event.summary.summary,
        ...(event.summary.detailOmittedReason
          ? {
              detailOmittedReason: event.summary.detailOmittedReason,
              detailOmittedText: omissionText(event.summary.detailOmittedReason),
            }
          : {}),
      })),
      requests: [],
    }
    const requestReports: Array<Record<string, unknown>> = []
    for (const request of manifest.requests) {
      const meta = this.requestMetaForQuery(request)
      const entry: Record<string, unknown> = {
        id: meta.id,
        provider: meta.provider,
        modelId: meta.modelId,
        at: meta.at,
        status: meta.status,
        durationMs: meta.durationMs ?? null,
        usage: meta.usage ?? null,
        cost: meta.cost ?? null,
        requestBody: request.payload
          ? { recorded: true, bytes: request.payload.bytes }
          : {
              recorded: false,
              reason: this.requestPayloadReason(request),
              explanation: omissionText(this.requestPayloadReason(request)),
            },
        responseBody: request.response
          ? { recorded: true, bytes: request.response.bytes }
          : {
              recorded: false,
              reason: this.requestResponseReason(request),
              explanation: omissionText(this.requestResponseReason(request)),
            },
      }
      if (includeDetails) {
        if (request.payload) {
          const detail = await this.getRequestDetail({
            sessionId,
            runId,
            requestId: request.meta.id,
            view: 'raw',
          })
          entry.requestDetail = detail?.text ?? null
          if (detail?.omittedReason) entry.requestOmittedReason = omissionText(detail.omittedReason)
        }
        if (request.response) {
          const detail = await this.getRequestDetail({
            sessionId,
            runId,
            requestId: request.meta.id,
            view: 'response',
          })
          entry.responseDetail = detail?.text ?? null
          if (detail?.omittedReason) entry.responseOmittedReason = omissionText(detail.omittedReason)
        }
        if (request.sources) entry.promptSources = request.sources
      }
      requestReports.push(entry)
    }
    report.requests = requestReports
    if (includeDetails) {
      const details: Record<string, unknown> = {}
      for (const event of manifest.events) {
        if (!event.detail) continue
        const detail = await this.getEventDetail({ sessionId, runId, eventId: event.summary.id })
        if (detail) {
          details[event.summary.id] = {
            sections: detail.sections,
            ...(detail.omittedReason ? { omittedReason: omissionText(detail.omittedReason) } : {}),
          }
        }
      }
      report.eventDetails = details
    }
    const safeObject = JSON.parse(
      serializeRedacted(report, '', true),
    ) as Record<string, unknown>
    if (options.format === 'json') {
      const content = redactSensitiveText(JSON.stringify(safeObject, null, 2), '', true)
      return {
        filename: `execution-${sessionId.slice(0, 8)}-${runId.slice(0, 8)}.json`,
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
      }
    }
    const lines: string[] = []
    lines.push('# 执行记录导出')
    lines.push('')
    lines.push('> 导出内容已脱敏；缺失的详细正文会明确说明原因，不会通过当前配置重新拼装历史请求。')
    lines.push('')
    lines.push(`- 会话：${manifest.sessionId}`)
    lines.push(`- 轮次：${manifest.runId}`)
    lines.push(`- 状态：${manifest.status}`)
    lines.push(`- 开始：${new Date(manifest.startedAt).toISOString()}`)
    if (manifest.finishedAt) lines.push(`- 结束：${new Date(manifest.finishedAt).toISOString()}`)
    lines.push(`- 模型请求：${manifest.summary.modelRequests} 次`)
    lines.push(`- 工具调用：${manifest.summary.toolCalls} 次`)
    lines.push(`- 总 Token：${manifest.summary.totalTokens}`)
    lines.push('')
    lines.push('## 执行步骤')
    lines.push('')
    for (const event of manifest.events) {
      const duration = event.summary.durationMs != null ? ` · ${event.summary.durationMs}ms` : ''
      lines.push(
        `- [${event.summary.status}] ${event.summary.label}：${event.summary.summary}${duration}`,
      )
      if (event.summary.detailOmittedReason) {
        lines.push(`  - 详情：${omissionText(event.summary.detailOmittedReason)}`)
      }
    }
    lines.push('')
    lines.push('## 模型请求')
    lines.push('')
    for (const request of manifest.requests) {
      const meta = this.requestMetaForQuery(request)
      lines.push(`### 第 ${meta.id} 次请求 · ${meta.modelId} · ${meta.status}`)
      lines.push('')
      lines.push(
        `- 耗时：${meta.durationMs ?? '—'}ms · Token：${meta.usage?.total ?? '—'} · 费用：${
          meta.cost ? `${meta.cost.amount} ${meta.cost.currency}` : '—'
        }`,
      )
      if (!request.payload) {
        lines.push(`- 请求正文：${omissionText(this.requestPayloadReason(request))}`)
      }
      if (!request.response) {
        lines.push(`- 响应正文：${omissionText(this.requestResponseReason(request))}`)
      }
      if (includeDetails) {
        if (request.payload) {
          const detail = await this.getRequestDetail({
            sessionId,
            runId,
            requestId: request.meta.id,
            view: 'raw',
          })
          lines.push('', '```json', detail?.text ?? '', '```')
        }
        if (request.response) {
          const detail = await this.getRequestDetail({
            sessionId,
            runId,
            requestId: request.meta.id,
            view: 'response',
          })
          lines.push('', '```json', detail?.text ?? '', '```')
        }
        if (request.sources) {
          lines.push('', '提示词来源：', '', sourceText(request.sources))
        }
      }
      lines.push('')
    }
    if (includeDetails) {
      lines.push('## 事件详情')
      lines.push('')
      for (const event of manifest.events) {
        if (!event.detail) continue
        const detail = await this.getEventDetail({ sessionId, runId, eventId: event.summary.id })
        if (!detail) continue
        lines.push(`### ${event.summary.label}（${event.summary.id}）`)
        if (detail.omittedReason) lines.push(omissionText(detail.omittedReason))
        for (const section of detail.sections) {
          lines.push('', `**${section.label}**`, '', section.text)
        }
        lines.push('')
      }
    }
    const content = redactSensitiveText(lines.join('\n'), '', true)
    return {
      filename: `execution-${sessionId.slice(0, 8)}-${runId.slice(0, 8)}.md`,
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
    }
  }

  /** 应用退出前落盘；之后不再接受新增量。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = undefined
    }
    if (this.deferredReconcileTimer) {
      clearTimeout(this.deferredReconcileTimer)
      this.deferredReconcileTimer = undefined
    }
    try {
      await this.flushPending(true)
    } catch {
      // 退出阶段忽略。
    }
  }
}

export { omissionText, payloadBlobList }
