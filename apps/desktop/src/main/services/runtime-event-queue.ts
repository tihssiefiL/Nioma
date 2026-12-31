import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { appendFile, chmod, mkdir, open, stat, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type { RuntimeEvent, RuntimeEventQueueStats } from '@nioma/protocol'

/**
 * 主进程 → 渲染层的运行时事件队列（有界、不静默丢事件、可确认交付）。
 *
 * 设计要点（第十四 / 十五轮）：
 * - 按 sessionId 分流：同一会话内的事件保持严格顺序；不同会话的增量各自有
 *   「队尾增量」可继续合并，因此多会话交替输出不会把队列挤满。
 * - 仅合并语义安全的相邻增量：run.delta 按 (runId, type=text|thinking) 合并，
 *   shell.output 按 (runId, commandId) 合并；run.usage 只保留最新累计快照。
 *   tool / 审批 / 错误 / 取消 / 终态等关键事件不可合并。
 * - 每条事件入队时分配一个**队列内部全局单调序号**（order，跨会话、跨 run、
 *   独立于 RuntimeEvent.seq），落盘行携带该序号与进程 bootId。磁盘失败退回
 *   内存溢出时同样带序号，drain/poll 把磁盘与内存结果按序号归并，因此
 *   「磁盘失败 → 恢复 → 再失败」不会出现顺序反转（第十五轮核心修复）。
 * - 双重上限（事件数 + 字节数），高水位触发溢出到低水位。溢出优先写盘；
 *   磁盘不可写、读失败或超过磁盘/内存上限时按明确策略降级：先降级可合并的
 *   delta / snapshot，关键事件保留到硬上限；极端情况丢关键事件会显式计数并
 *   置 degraded 诊断，绝不静默丢失。
 * - 磁盘 spool 分块读取（64KB），读取失败时阻塞本轮后续事件交付而不是跳过
 *   失败文件把更晚的内存事件提前交付；文件权限 0600、目录 0700。
 * - 跨进程重启：spool 行带 bootId，新进程仅清理旧进程遗留（不误投递）；
 *   同进程重建队列仍可读回（窗口重开/恢复）。
 * - poll(ack) 消费确认：取出的批次保存在 inflight，渲染层确认后才释放；
 *   确认前重试返回同一批次（同一 batchId）；页面生命周期（clientId）变化时
 *   旧 inflight 作废并计数，旧确认不会误清理新生命周期事件。
 * - 一致性边界（第十六轮）：每次 poll/drain 开始时先取「水位」（当前全局序号）
 *   并把活动队列（entries / memorySpill / 待写缓冲）整体切换为快照，之后生产的
 *   事件进入全新的活动队列，只能被后续 poll 取走。spool 文件操作（追加、读取、
 *   截断）经同一条串行链排队；读取只消费水位以内的前缀行，水位之后的记录留在
 *   文件中。因此消费期间继续生产不会让较晚事件越过较早事件，也不会出现
 *   「异步写盘未完成时读空」造成的顺序反转。
 * - 批次确认记录有界：nextBatchId 单调递增，确认/作废只推进单调游标并保留
 *   最近少量批次号用于诊断与幂等，不再无界累积已确认批次集合。
 */

export type RuntimeEventReliability = 'critical' | 'delta' | 'snapshot'

/**
 * 按事件类型给出可靠性等级。新增协议事件时在这里归类；未识别事件按
 * critical 处理（宁可多占内存/落盘，也绝不静默丢弃）。
 */
export function runtimeEventReliability(event: RuntimeEvent): RuntimeEventReliability {
  switch (event.type) {
    case 'run.delta':
    case 'shell.output':
      return 'delta'
    case 'run.usage':
      return 'snapshot'
    default:
      return 'critical'
  }
}

/** 语义合并键：只有键相同且位于该会话队尾的条目才可合并。 */
function mergeKey(event: RuntimeEvent): string | null {
  if (event.type === 'run.delta') {
    return `delta:${event.runId}:${event.delta.type}`
  }
  if (event.type === 'shell.output') {
    return `shell:${event.runId}:${event.commandId ?? ''}`
  }
  if (event.type === 'run.usage') {
    return `usage:${event.runId}`
  }
  return null
}

interface Entry {
  order: number
  sessionId: string
  key: string
  critical: boolean
  bytes: number
  event: RuntimeEvent
}

interface OrderedEvent {
  order: number
  event: RuntimeEvent
  bytes: number
}

export interface RuntimeEventQueueOptions {
  /** 内存中最多保留的条目数（高水位）。 */
  limit?: number
  /** 内存中最多保留的近似字节数（高水位）。 */
  byteLimit?: number
  /**
   * 溢出落盘文件路径。生产主进程传入 userData 下的文件；未提供时使用内存
   * 数组承接溢出（仍不丢事件，只是失去「内存有界」的保证，仅供测试）。
   */
  spoolPath?: string | null
  /** 溢出写盘方式：'sync' 兼容测试；'async' 生产（聚合并异步写，避免大量同步 I/O）。 */
  writeMode?: 'sync' | 'async'
  /** 内存溢出缓冲硬上限（字节），超过后按可靠性降级。 */
  maxMemorySpillBytes?: number
  /** 磁盘 spool 文件硬上限（字节），超过后新溢出转内存缓冲。 */
  maxSpoolBytes?: number
  /** 进程启动标识：区分同进程重建队列与跨进程遗留 spool。 */
  bootId?: string
  /**
   * 加密实验模式下的 spool 编解码。提供后每行以加密信封落盘（t=2），
   * 加密失败只退回有界内存溢出，绝不写入明文 spool，也不接受明文行。
   */
  spoolCipher?: RuntimeEventSpoolCipher | null
}

export interface RuntimeEventSpoolCipher {
  encryptRecord(plaintext: string, context: { bootId: string; order: number }): unknown
  decryptRecord(payload: unknown, context: { bootId: string; order: number }): string
}

export interface RuntimeEventPollResult {
  batchId: number
  events: RuntimeEvent[]
  replay?: boolean
  blocked?: boolean
  /** 来自已被替换的旧渲染生命周期的迟到请求：已忽略，不触碰当前 inflight。 */
  staleClient?: boolean
}

/** 单条增量最大字符数：超出时切成多个同键增量，保证单条目体量可控。 */
const MAX_DELTA_CHARS = 256 * 1024
/** 异步写盘时内存中待写行的软上限：达到后立即触发一次写盘。 */
const PENDING_WRITE_SOFT_LIMIT = 256 * 1024
/** 磁盘读取块大小。 */
const READ_CHUNK_BYTES = 64 * 1024
/** 同进程内队列实例共享的全局单调序号：重建队列时新事件仍排在旧事件之后。 */
let globalOrder = 1
/** 同进程内默认 bootId：跨进程（模块重新加载）会得到不同随机值。 */
export const RUNTIME_EVENT_SPOOL_BOOT_ID = randomUUID()
/** 无序号旧格式 spool 行的基准序号（排在正常序号之前，保持文件内顺序）。 */
const LEGACY_ORDER_BASE = -1_000_000_000
/** 已确认批次号的有界保留数量（只用于诊断与幂等；分配本身单调递增）。 */
const MAX_RETAINED_BATCH_IDS = 128

function eventText(event: RuntimeEvent): string | null {
  if (event.type === 'run.delta') return event.delta.text
  if (event.type === 'shell.output') return event.chunk
  return null
}

function withText(event: RuntimeEvent, text: string): RuntimeEvent {
  if (event.type === 'run.delta') {
    return { ...event, delta: { type: event.delta.type, text } }
  }
  if (event.type === 'shell.output') {
    return { ...event, chunk: text }
  }
  return event
}

function estimateBytes(event: RuntimeEvent): number {
  const text = eventText(event)
  if (text !== null) return Buffer.byteLength(text, 'utf8') + 128
  return Buffer.byteLength(JSON.stringify(event), 'utf8') + 64
}

interface ParsedSpool {
  events: OrderedEvent[]
  /** 读取失败（不是文件不存在）：本次不允许交付后续事件。 */
  blocked: boolean
  consumedBytes: number
  totalBytes: number
}

interface ParsedBlock {
  events: OrderedEvent[]
  consumedBytes: number
  blocked: boolean
}

interface PendingLine {
  line: string
  bytes: number
  order: number
  event: RuntimeEvent
}

/**
 * 一次 poll/drain 的一致性边界：水位以内、已从活动队列切出的数据。
 * 快照之后新生产的事件留在新的活动队列中，只能被后续 poll 取走。
 */
interface QueueSnapshot {
  watermark: number
  entries: Entry[]
  memorySpill: OrderedEvent[]
  pendingLines: PendingLine[]
}

export class RuntimeEventQueue {
  private entries: Entry[] = []
  private readonly lastBySession = new Map<string, Entry>()
  private memorySpill: OrderedEvent[] = []
  private memorySpillBytes = 0
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly lowEntries: number
  private readonly lowBytes: number
  private readonly spoolPath: string | null
  private readonly spoolCipher: RuntimeEventSpoolCipher | null
  private readonly writeMode: 'sync' | 'async'
  private readonly maxMemorySpillBytes: number
  private readonly maxSpoolBytes: number
  private readonly bootId: string
  private spoolTouched = false
  /** 近似维护 spool 文件是否存在的状态，避免每次 push 都 existsSync。 */
  private spoolFilePresent = false
  private totalBytes = 0

  /** 异步模式下待写入 spool 的行。 */
  private pendingLines: PendingLine[] = []
  private pendingBytes = 0
  /** 串行化 spool 文件的追加、读取与截断，避免读写互相踩踏。 */
  private spoolChain: Promise<void> = Promise.resolve()
  private flushScheduled = false
  /** pollAsync / drainAsync 串行队列：主进程同时到达多个 poll 时按到达顺序处理。 */
  private pollChain: Promise<void> = Promise.resolve()
  private disposed = false
  /** 已从 spool 消费的字节偏移（unlink 失败/分段读取时避免重复投递）。 */
  private spoolOffset = 0
  /** 当前 spool 文件已写入的近似字节数（磁盘上限）。 */
  private diskBytes = 0

  /** 已交付未确认批次（ack/cursor 协议）。 */
  private inflight: { id: number; clientId: string | null; events: RuntimeEvent[] } | null = null
  private nextBatchId = 1
  private lastAckId = 0
  private lastCompletedBatchId = 0
  private completedBatchCount = 0
  private recentCompletedBatchIds: number[] = []
  private recentCompletedSet = new Set<number>()
  /** 当前活跃的渲染层生命周期 id（页面刷新/新页面第一次无 ack 轮询时切换）。 */
  private activeClientId: string | null = null

  private stats: RuntimeEventQueueStats = {
    inputEvents: 0,
    inputBytes: 0,
    outputEvents: 0,
    deliveredBytes: 0,
    mergedEvents: 0,
    replacedSnapshots: 0,
    spilledEvents: 0,
    droppedEvents: 0,
    criticalInput: 0,
    criticalOutput: 0,
    criticalSpilled: 0,
    criticalDropped: 0,
    peakEntries: 0,
    peakBytes: 0,
    pendingEntries: 0,
    pendingBytes: 0,
    spoolEvents: 0,
    drainCalls: 0,
    totalDrained: 0,
    maxDrainBatch: 0,
    inflightEvents: 0,
    ackedEvents: 0,
    replayedBatches: 0,
    staleInflightDiscarded: 0,
    spoolReadFailures: 0,
    spoolWriteFailures: 0,
    corruptSpoolLines: 0,
    incompleteSpoolLines: 0,
    staleSpoolEvents: 0,
    diskCapReached: false,
    degradedDroppedEvents: 0,
    memorySpillBytes: 0,
    degraded: false,
    degradedReason: '',
  }

  constructor(options: RuntimeEventQueueOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.limit ?? 2000))
    this.maxBytes = Math.max(1024, Math.floor(options.byteLimit ?? 4 * 1024 * 1024))
    // 高水位触发、低水位停止：避免每来一条都触发一次落盘。
    this.lowEntries = Math.max(1, Math.floor(this.maxEntries * 0.75))
    this.lowBytes = Math.max(1024, Math.floor(this.maxBytes * 0.75))
    this.spoolPath = options.spoolPath ?? null
    this.spoolCipher = options.spoolCipher ?? null
    this.writeMode = options.writeMode ?? 'sync'
    this.maxMemorySpillBytes = Math.max(16 * 1024, Math.floor(options.maxMemorySpillBytes ?? 8 * 1024 * 1024))
    this.maxSpoolBytes = Math.max(512, Math.floor(options.maxSpoolBytes ?? 64 * 1024 * 1024))
    this.bootId = options.bootId ?? RUNTIME_EVENT_SPOOL_BOOT_ID
    this.spoolFilePresent = Boolean(this.spoolPath && existsSync(this.spoolPath))
  }

  push(event: RuntimeEvent): void {
    if (this.disposed) return
    const reliability = runtimeEventReliability(event)
    this.stats.inputEvents += 1
    this.stats.inputBytes += estimateBytes(event)
    if (reliability === 'critical') this.stats.criticalInput += 1

    const key = mergeKey(event)
    const last = this.lastBySession.get(event.sessionId)

    if (key !== null && last && last.key === key) {
      if (reliability === 'snapshot') {
        // 最新累计快照覆盖旧快照，保留原位置不改变顺序。
        this.totalBytes -= last.bytes
        last.event = event
        last.bytes = estimateBytes(event)
        this.totalBytes += last.bytes
        this.stats.replacedSnapshots += 1
        this.afterPush()
        return
      }
      const previous = eventText(last.event) ?? ''
      const incoming = eventText(event) ?? ''
      // 合并后体量过大则另起条目（pushEntry 会切分超大增量），避免单条无限增长。
      if (previous.length + incoming.length <= MAX_DELTA_CHARS * 2) {
        const mergedText = previous + incoming
        this.totalBytes -= last.bytes
        if (event.type === 'run.delta') {
          // 合并保留最新 seq；delta.type 与 runId 由 key 保证一致；order 保留原位。
          last.event = { ...event, delta: { type: event.delta.type, text: mergedText } }
        } else if (event.type === 'shell.output') {
          last.event = { ...event, chunk: mergedText }
        }
        last.bytes = Buffer.byteLength(mergedText, 'utf8') + 128
        this.totalBytes += last.bytes
        this.stats.mergedEvents += 1
        this.afterPush()
        return
      }
    }

    this.pushEntry(event, key ?? `event:${this.stats.inputEvents}`, reliability === 'critical')
    this.afterPush()
  }

  private pushEntry(event: RuntimeEvent, key: string, critical: boolean): void {
    const text = eventText(event)
    if (text !== null && text.length > MAX_DELTA_CHARS) {
      for (let offset = 0; offset < text.length; offset += MAX_DELTA_CHARS) {
        const chunk = withText(event, text.slice(offset, offset + MAX_DELTA_CHARS))
        this.pushEntry(chunk, key, critical)
      }
      return
    }
    const order = globalOrder++
    const entry: Entry = {
      order,
      sessionId: event.sessionId,
      key,
      critical,
      bytes: estimateBytes(event),
      event,
    }
    this.entries.push(entry)
    this.lastBySession.set(event.sessionId, entry)
    this.totalBytes += entry.bytes
  }

  private afterPush(): void {
    if (this.entries.length > this.maxEntries || this.totalBytes > this.maxBytes) {
      this.spillToLowWater()
    }
    // 记录溢出处理后的实际内存峰值：始终 ≤ 配置上限。
    if (this.stats.peakEntries < this.entries.length) this.stats.peakEntries = this.entries.length
    if (this.stats.peakBytes < this.totalBytes) this.stats.peakBytes = this.totalBytes
    this.stats.pendingEntries = this.entries.length
    this.stats.pendingBytes = this.totalBytes
    this.stats.spoolEvents = this.spoolCountApprox()
    this.stats.memorySpillBytes = this.memorySpillBytes
  }

  /**
   * 溢出处理：按全局顺序把最旧条目写进 spool，直到回落到低水位。
   * 每条溢出事件携带入队时分配的 order；磁盘失败改存内存时同样带 order，
   * 两类存储可随时按 order 归并出正确全局顺序。
   */
  private spillToLowWater(): void {
    while (
      this.entries.length > 0 &&
      (this.entries.length > this.lowEntries || this.totalBytes > this.lowBytes)
    ) {
      const entry = this.entries.shift()!
      this.totalBytes -= entry.bytes
      if (this.lastBySession.get(entry.sessionId) === entry) {
        this.lastBySession.delete(entry.sessionId)
      }
      this.spillEvent(entry.order, entry.event, entry.critical)
      this.stats.spilledEvents += 1
      if (entry.critical) this.stats.criticalSpilled += 1
    }
  }

  private serializeLine(order: number, event: RuntimeEvent): string {
    // 每行带协议版本、进程 bootId 与队列全局序号，便于跨进程清理与有序归并。
    if (this.spoolCipher) {
      // t=2：事件正文只以加密信封出现；外层仅含非敏感 bootId/序号/信封元数据。
      const envelope = this.spoolCipher.encryptRecord(JSON.stringify(event), {
        bootId: this.bootId,
        order,
      })
      return `${JSON.stringify({ t: 2, b: this.bootId, o: order, env: envelope })}\n`
    }
    return `${JSON.stringify({ t: 1, b: this.bootId, o: order, e: event })}\n`
  }

  private spillEvent(order: number, event: RuntimeEvent, critical: boolean): void {
    const bytes = estimateBytes(event)
    if (!this.spoolPath) {
      this.pushMemorySpill(order, event, bytes, critical)
      return
    }
    let line: string
    try {
      line = this.serializeLine(order, event)
    } catch {
      // 加密失败（密钥不可用/锁定/包装失败）：退回有界内存溢出，绝不写明文行。
      this.stats.spoolWriteFailures += 1
      this.pushMemorySpill(order, event, bytes, critical)
      return
    }
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (this.diskBytes + lineBytes > this.maxSpoolBytes) {
      // 磁盘超过硬上限：明确降级到有界内存缓冲。
      this.stats.diskCapReached = true
      this.pushMemorySpill(order, event, bytes, critical)
      return
    }
    if (this.writeMode === 'async') {
      this.pendingLines.push({ line, bytes: lineBytes, order, event })
      this.pendingBytes += lineBytes
      // 聚合同一轮事件循环里的突发写入，在微任务/后续轮次异步落盘；
      // 不依赖 Renderer 轮询触发，消费者暂停时事件也能及时进入磁盘 spool。
      this.scheduleFlush()
      if (this.pendingBytes > this.maxMemorySpillBytes) {
        // 写盘长期跟不上：把最旧的待写行转入有界内存溢出缓冲。
        this.pendingOverflowToMemory()
      }
      return
    }
    try {
      this.ensureSpoolDir()
      appendFileSync(this.spoolPath, line, { encoding: 'utf8', mode: 0o600 })
      this.spoolTouched = true
      this.spoolFilePresent = true
      this.diskBytes += lineBytes
      this.restrictFileMode()
    } catch {
      // 磁盘不可写时退回内存 spool，绝不静默丢弃。
      this.stats.spoolWriteFailures += 1
      this.pushMemorySpill(order, event, bytes, critical)
    }
  }

  private scheduleFlush(): void {
    if (this.disposed || this.flushScheduled || this.pendingLines.length === 0) return
    this.flushScheduled = true
    void this.enqueueSpoolOp(async () => {
      this.flushScheduled = false
      await this.flushAsync()
    }).catch(() => undefined)
  }

  /** 把一次 spool 文件操作排进串行链；前一个操作结束后才开始。 */
  private enqueueSpoolOp<T>(op: () => Promise<T>): Promise<T> {
    const run = this.spoolChain.then(op, op)
    this.spoolChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 把异步写队列里最旧的一批转到内存溢出缓冲，保持整体内存有界。 */
  private pendingOverflowToMemory(): void {
    while (this.pendingBytes > this.maxMemorySpillBytes / 2 && this.pendingLines.length > 0) {
      const item = this.pendingLines.shift()!
      this.pendingBytes -= item.bytes
      this.pushMemorySpill(
        item.order,
        item.event,
        estimateBytes(item.event),
        runtimeEventReliability(item.event) === 'critical',
      )
    }
  }

  private async flushAsync(): Promise<void> {
    if (!this.spoolPath || this.disposed || this.pendingLines.length === 0) return
    const batch = this.pendingLines
    this.pendingLines = []
    this.pendingBytes = 0
    try {
      await mkdir(dirname(this.spoolPath), { recursive: true, mode: 0o700 })
      const payload = batch.map((item) => item.line).join('')
      await appendFile(this.spoolPath, payload, { encoding: 'utf8', mode: 0o600 })
      this.spoolTouched = true
      this.spoolFilePresent = true
      this.diskBytes += Buffer.byteLength(payload, 'utf8')
      await this.restrictFileModeAsync()
    } catch {
      this.stats.spoolWriteFailures += 1
      // 整批退回内存（保留原顺序），绝不丢事件。
      for (const item of batch) {
        this.pushMemorySpill(
          item.order,
          item.event,
          estimateBytes(item.event),
          runtimeEventReliability(item.event) === 'critical',
        )
      }
    }
  }

  private ensureSpoolDir(): void {
    if (!this.spoolPath) return
    const dir = dirname(this.spoolPath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  private restrictFileMode(): void {
    if (!this.spoolPath) return
    try {
      chmodSync(this.spoolPath, 0o600)
    } catch {
      /* 权限收紧失败不改变数据语义 */
    }
  }

  private async restrictFileModeAsync(): Promise<void> {
    if (!this.spoolPath) return
    try {
      await chmod(this.spoolPath, 0o600)
    } catch {
      /* 同上 */
    }
  }

  private pushMemorySpill(
    order: number,
    event: RuntimeEvent,
    bytes: number,
    critical: boolean = runtimeEventReliability(event) === 'critical',
  ): void {
    this.memorySpill.push({ order, event, bytes })
    this.memorySpillBytes += bytes
    this.enforceMemorySpillBound(critical)
  }

  /** 内存溢出缓冲达到上限：先降级可合并事件，极端情况才丢关键事件并显式诊断。 */
  private enforceMemorySpillBound(newCritical: boolean): void {
    if (this.memorySpillBytes <= this.maxMemorySpillBytes) return
    this.markDegraded('memory-spill-limit')
    // 第一轮：丢弃最旧的非关键（delta / snapshot），保留关键事件。
    for (let i = 0; i < this.memorySpill.length && this.memorySpillBytes > this.maxMemorySpillBytes; ) {
      const item = this.memorySpill[i]!
      if (runtimeEventReliability(item.event) === 'critical') {
        i += 1
        continue
      }
      this.memorySpill.splice(i, 1)
      this.memorySpillBytes -= item.bytes
      this.stats.degradedDroppedEvents += 1
    }
    // 第二轮：关键事件自身超过硬上限（极端情况）——丢最旧关键事件并如实计数。
    if (this.memorySpillBytes > this.maxMemorySpillBytes * 2) {
      while (this.memorySpill.length > 0 && this.memorySpillBytes > this.maxMemorySpillBytes) {
        const item = this.memorySpill.shift()!
        this.memorySpillBytes -= item.bytes
        if (runtimeEventReliability(item.event) === 'critical') {
          this.stats.droppedEvents += 1
          this.stats.criticalDropped += 1
          this.markDegraded('critical-spill-limit')
        } else {
          this.stats.degradedDroppedEvents += 1
        }
      }
    }
    if (newCritical && this.memorySpillBytes > this.maxMemorySpillBytes * 2) {
      this.markDegraded('critical-spill-limit')
    }
  }

  private markDegraded(reason: string): void {
    this.stats.degraded = true
    if (!this.stats.degradedReason) this.stats.degradedReason = reason
  }

  private spoolCountApprox(): number {
    return this.memorySpill.length + this.pendingLines.length + (this.spoolFilePresent ? 1 : 0)
  }

  // -------------------------------------------------------------------------
  // Spool 读取（分块 + 水位前缀消费 + 按序号归并）
  // -------------------------------------------------------------------------

  /**
   * 解析一段 spool 文本。watermark 非空时只消费序号 ≤ watermark 的前缀行；
   * 遇到水位之后的记录立即停止，其后的字节原样保留给后续 poll。
   */
  private parseSpoolBlock(
    text: string,
    baseOffset: number,
    watermark: number | null,
  ): ParsedBlock {
    const events: OrderedEvent[] = []
    let consumedBytes = baseOffset
    let legacyIndex = 0
    const lines = text.split('\n')
    if (!text.endsWith('\n')) {
      lines.pop()
      this.stats.incompleteSpoolLines += 1
    }
    const limit = watermark ?? Number.POSITIVE_INFINITY
    const failClosed = (): ParsedBlock => {
      // 加密模式下任何无法解密/格式不符的行都不消费、不交付后续事件：
      // 保留原文件等待密钥恢复或人工诊断，避免把关键事件静默丢弃。
      return { events: [], consumedBytes: baseOffset, blocked: true }
    }
    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1
      if (line.trim() === '') {
        consumedBytes += lineBytes
        continue
      }
      let parsed: Record<string, unknown> | null = null
      try {
        const json = JSON.parse(line) as unknown
        if (json && typeof json === 'object') parsed = json as Record<string, unknown>
      } catch {
        parsed = null
      }
      if (parsed === null) {
        if (this.spoolCipher) {
          this.stats.corruptSpoolLines += 1
          return failClosed()
        }
        this.stats.corruptSpoolLines += 1
        consumedBytes += lineBytes
        continue
      }
      if (parsed.t === 2) {
        // 加密 spool 行：外层只信任 bootId/序号，正文由信封认证加密保护。
        if (!this.spoolCipher) {
          this.stats.corruptSpoolLines += 1
          consumedBytes += lineBytes
          continue
        }
        if (typeof parsed.b !== 'string' || typeof parsed.o !== 'number') {
          this.stats.corruptSpoolLines += 1
          return failClosed()
        }
        if (parsed.b !== this.bootId) {
          // 旧进程遗留：无需解密即可安全清理，不误投递到新实例。
          this.stats.staleSpoolEvents += 1
          consumedBytes += lineBytes
          continue
        }
        if (parsed.o > limit) {
          // 水位之后的事件（本次 poll 开始后才写入磁盘）：保留给后续 poll。
          break
        }
        try {
          const plaintext = this.spoolCipher.decryptRecord(parsed.env, {
            bootId: parsed.b,
            order: parsed.o,
          })
          const event = JSON.parse(plaintext) as RuntimeEvent
          if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
            this.stats.corruptSpoolLines += 1
            return failClosed()
          }
          events.push({ order: parsed.o, event, bytes: estimateBytes(event) })
        } catch {
          // 密钥不可用、密文被篡改或明文损坏：阻塞交付且不消费该行。
          this.stats.corruptSpoolLines += 1
          this.stats.spoolReadFailures += 1
          return failClosed()
        }
        consumedBytes += lineBytes
        continue
      }
      if (this.spoolCipher) {
        // 加密模式下拒绝明文/旧格式行，绝不把明文事件当正常事件交付。
        this.stats.corruptSpoolLines += 1
        return failClosed()
      }
      if (
        parsed.t === 1 &&
        typeof parsed.o === 'number' &&
        typeof parsed.b === 'string' &&
        parsed.e &&
        typeof parsed.e === 'object'
      ) {
        if (parsed.b !== this.bootId) {
          // 旧进程遗留事件：不误投递到新实例，安全清理并计数。
          this.stats.staleSpoolEvents += 1
          consumedBytes += lineBytes
          continue
        }
        if (parsed.o > limit) {
          // 水位之后的事件（本次 poll 开始后才写入磁盘）：保留给后续 poll。
          break
        }
        const event = parsed.e as RuntimeEvent
        events.push({ order: parsed.o, event, bytes: estimateBytes(event) })
        consumedBytes += lineBytes
        continue
      }
      if (parsed.kind === 'event' && typeof parsed.type === 'string') {
        // 兼容旧格式（无序号）：按文件内顺序排在最前。
        const event = parsed as unknown as RuntimeEvent
        events.push({
          order: LEGACY_ORDER_BASE + legacyIndex++,
          event,
          bytes: estimateBytes(event),
        })
        consumedBytes += lineBytes
        continue
      }
      this.stats.corruptSpoolLines += 1
      consumedBytes += lineBytes
    }
    return { events, consumedBytes, blocked: false }
  }

  private readSpoolSync(watermark: number | null = null): ParsedSpool {
    const empty: ParsedSpool = { events: [], blocked: false, consumedBytes: 0, totalBytes: 0 }
    if (!this.spoolPath || !existsSync(this.spoolPath)) {
      this.spoolOffset = 0
      this.diskBytes = 0
      return empty
    }
    let fd: number | null = null
    try {
      const info = statSync(this.spoolPath)
      if (!info.isFile()) throw new Error('spool 路径不是普通文件')
      const size = info.size
      if (size <= this.spoolOffset) {
        this.cleanupSpoolFile()
        return empty
      }
      fd = openSync(this.spoolPath, 'r')
      const chunks: Buffer[] = []
      const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
      let position = this.spoolOffset
      let totalRead = 0
      while (position < size) {
        const read = readSync(fd, chunk, 0, Math.min(READ_CHUNK_BYTES, size - position), position)
        if (read <= 0) break
        chunks.push(Buffer.from(chunk.subarray(0, read)))
        position += read
        totalRead += read
      }
      closeSync(fd)
      fd = null
      const text = Buffer.concat(chunks).toString('utf8')
      const parsed = this.parseSpoolBlock(text, this.spoolOffset, watermark)
      if (parsed.blocked) {
        return { ...empty, blocked: true }
      }
      // 完整读取并解析后才更新偏移/尝试压缩；读取异常不会提前消费。
      this.spoolOffset = parsed.consumedBytes
      this.finishSpoolReadSync(size)
      return {
        events: parsed.events,
        blocked: false,
        consumedBytes: parsed.consumedBytes,
        totalBytes: totalRead,
      }
    } catch {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      this.stats.spoolReadFailures += 1
      return { ...empty, blocked: true }
    }
  }

  private async readSpoolAsync(watermark: number | null = null): Promise<ParsedSpool> {
    const empty: ParsedSpool = { events: [], blocked: false, consumedBytes: 0, totalBytes: 0 }
    if (!this.spoolPath) return empty
    try {
      const info = await stat(this.spoolPath)
      if (!info.isFile()) throw new Error('spool 路径不是普通文件')
      if (info.size <= this.spoolOffset) {
        await this.cleanupSpoolFileAsync()
        return empty
      }
      const handle = await open(this.spoolPath, 'r')
      let parsed: ParsedBlock
      let totalRead = 0
      try {
        const chunks: Buffer[] = []
        let position = this.spoolOffset
        while (position < info.size) {
          const size = Math.min(READ_CHUNK_BYTES, info.size - position)
          const buffer = Buffer.allocUnsafe(size)
          const { bytesRead } = await handle.read(buffer, 0, size, position)
          if (bytesRead <= 0) break
          chunks.push(buffer.subarray(0, bytesRead))
          position += bytesRead
          totalRead += bytesRead
        }
        const text = Buffer.concat(chunks).toString('utf8')
        parsed = this.parseSpoolBlock(text, this.spoolOffset, watermark)
      } finally {
        await handle.close()
      }
      if (parsed.blocked) {
        return { ...empty, blocked: true }
      }
      this.spoolOffset = parsed.consumedBytes
      await this.finishSpoolReadAsync(info.size)
      return {
        events: parsed.events,
        blocked: false,
        consumedBytes: parsed.consumedBytes,
        totalBytes: totalRead,
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT') {
        this.spoolOffset = 0
        this.diskBytes = 0
        return empty
      }
      this.stats.spoolReadFailures += 1
      return { ...empty, blocked: true }
    }
  }

  private cleanupSpoolFile(): void {
    if (!this.spoolPath) return
    try {
      unlinkSync(this.spoolPath)
      this.spoolOffset = 0
      this.diskBytes = 0
      this.spoolTouched = false
      this.spoolFilePresent = false
    } catch {
      /* 下一次读取按偏移跳过已消费内容 */
    }
  }

  private async cleanupSpoolFileAsync(): Promise<void> {
    if (!this.spoolPath) return
    try {
      await unlink(this.spoolPath)
      this.spoolOffset = 0
      this.diskBytes = 0
      this.spoolTouched = false
      this.spoolFilePresent = false
    } catch {
      /* 同上 */
    }
  }

  /** 读取后压缩 spool：全部消费则删除；只消费部分时把未消费尾部写回文件。 */
  private finishSpoolReadSync(size: number): void {
    if (!this.spoolPath) return
    if (this.spoolOffset >= size) {
      this.cleanupSpoolFile()
      return
    }
    if (this.spoolOffset === 0) return
    try {
      const content = readFileSync(this.spoolPath)
      writeFileSync(this.spoolPath, content.subarray(this.spoolOffset), { mode: 0o600 })
      this.diskBytes = content.length - this.spoolOffset
      this.spoolOffset = 0
    } catch {
      this.diskBytes = Math.max(0, size - this.spoolOffset)
    }
  }

  private async finishSpoolReadAsync(size: number): Promise<void> {
    if (!this.spoolPath) return
    if (this.spoolOffset >= size) {
      await this.cleanupSpoolFileAsync()
      return
    }
    if (this.spoolOffset === 0) return
    try {
      const handle = await open(this.spoolPath, 'r')
      let content: Buffer
      try {
        const buffer = Buffer.allocUnsafe(size - this.spoolOffset)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.spoolOffset)
        content = Buffer.from(buffer.subarray(0, bytesRead))
      } finally {
        await handle.close()
      }
      await writeFile(this.spoolPath, content, { mode: 0o600 })
      this.diskBytes = content.length
      this.spoolOffset = 0
    } catch {
      this.diskBytes = Math.max(0, size - this.spoolOffset)
    }
  }

  /** 清理跨进程遗留 spool（启动时调用；同 bootId 的事件保留待投递）。 */
  purgeStaleSpool(): void {
    if (!this.spoolPath || !existsSync(this.spoolPath)) return
    const result = this.readSpoolSync(null)
    if (!result.blocked) {
      for (const item of result.events) {
        this.memorySpill.push(item)
        this.memorySpillBytes += item.bytes
      }
      this.enforceMemorySpillBound(false)
    }
  }

  // -------------------------------------------------------------------------
  // 一致性快照（水位隔离）
  // -------------------------------------------------------------------------

  /** 同步建立水位并切走当前活动数据；之后入队的事件只能被后续 poll 取走。 */
  private beginSnapshot(): QueueSnapshot {
    const snapshot: QueueSnapshot = {
      watermark: globalOrder - 1,
      entries: this.entries,
      memorySpill: this.memorySpill,
      pendingLines: this.pendingLines,
    }
    this.entries = []
    this.lastBySession.clear()
    this.totalBytes = 0
    this.memorySpill = []
    this.memorySpillBytes = 0
    this.pendingLines = []
    this.pendingBytes = 0
    return snapshot
  }

  /** 读取失败时把快照原样放回（快照条目在时间上更早，放回队首保持全局顺序）。 */
  private restoreSnapshot(snapshot: QueueSnapshot): void {
    if (snapshot.entries.length > 0) {
      this.entries = [...snapshot.entries, ...this.entries]
      for (const entry of snapshot.entries) this.totalBytes += entry.bytes
      this.lastBySession.clear()
      for (const entry of this.entries) this.lastBySession.set(entry.sessionId, entry)
    }
    if (snapshot.memorySpill.length > 0) {
      this.memorySpill = [...snapshot.memorySpill, ...this.memorySpill]
      for (const item of snapshot.memorySpill) this.memorySpillBytes += item.bytes
    }
    if (snapshot.pendingLines.length > 0) {
      this.pendingLines = [...snapshot.pendingLines, ...this.pendingLines]
      for (const item of snapshot.pendingLines) this.pendingBytes += item.bytes
    }
  }

  /** 快照内各来源（磁盘前缀、内存回退、活动队列、待写缓冲）按全局序号归并。 */
  private buildBatch(snapshot: QueueSnapshot, spoolEvents: OrderedEvent[]): RuntimeEvent[] {
    const combined: OrderedEvent[] = [...spoolEvents, ...snapshot.memorySpill]
    for (const entry of snapshot.entries) {
      combined.push({ order: entry.order, event: entry.event, bytes: entry.bytes })
    }
    for (const line of snapshot.pendingLines) {
      combined.push({ order: line.order, event: line.event, bytes: estimateBytes(line.event) })
    }
    combined.sort((a, b) => a.order - b.order)
    return combined.map((item) => item.event)
  }

  private collectSync(): { events: RuntimeEvent[]; blocked: boolean } {
    const snapshot = this.beginSnapshot()
    const parsed = this.readSpoolSync(snapshot.watermark)
    if (parsed.blocked) {
      this.restoreSnapshot(snapshot)
      return { events: [], blocked: true }
    }
    return { events: this.buildBatch(snapshot, parsed.events), blocked: false }
  }

  private async collectAsync(): Promise<{ events: RuntimeEvent[]; blocked: boolean }> {
    const snapshot = this.beginSnapshot()
    if (this.writeMode === 'sync') {
      const parsed = this.readSpoolSync(snapshot.watermark)
      if (parsed.blocked) {
        this.restoreSnapshot(snapshot)
        return { events: [], blocked: true }
      }
      return { events: this.buildBatch(snapshot, parsed.events), blocked: false }
    }
    // 排在前面的写盘操作会先执行完；本次 poll 只消费水位以内的磁盘前缀。
    // 快照中的待写缓冲直接从内存交付，不必等待也不触发新的磁盘写入。
    const parsed = await this.enqueueSpoolOp(() => this.readSpoolAsync(snapshot.watermark))
    if (parsed.blocked) {
      this.restoreSnapshot(snapshot)
      return { events: [], blocked: true }
    }
    // 快照建立时仍在写盘的批次可能随后失败并退回活动缓冲。
    // 读盘已等待前序写入，只归并本次水位内的回退事件，避免后来的事件先交付。
    if (this.memorySpill.length > 0) {
      this.memorySpill = this.memorySpill.filter(item => {
        if (item.order > snapshot.watermark) return true
        snapshot.memorySpill.push(item)
        this.memorySpillBytes -= item.bytes
        return false
      })
    }
    return { events: this.buildBatch(snapshot, parsed.events), blocked: false }
  }

  private accountDrained(drained: RuntimeEvent[]): void {
    this.stats.outputEvents += drained.length
    for (const event of drained) {
      this.stats.deliveredBytes += estimateBytes(event)
      if (runtimeEventReliability(event) === 'critical') this.stats.criticalOutput += 1
    }
    this.stats.totalDrained += drained.length
    if (drained.length > this.stats.maxDrainBatch) this.stats.maxDrainBatch = drained.length
    this.stats.pendingEntries = this.entries.length
    this.stats.pendingBytes = this.totalBytes
    this.stats.spoolEvents = this.spoolCountApprox()
    this.stats.memorySpillBytes = this.memorySpillBytes
  }

  /** 兼容旧调用：取走全部待交付事件（立即消费，无 inflight 保留）。 */
  drain(): RuntimeEvent[] {
    this.stats.drainCalls += 1
    const { events: drained } = this.collectSync()
    this.accountDrained(drained)
    return drained
  }

  async drainAsync(): Promise<RuntimeEvent[]> {
    return this.runPollExclusive(async () => {
      this.stats.drainCalls += 1
      const { events: drained } = await this.collectAsync()
      this.accountDrained(drained)
      return drained
    })
  }

  /** 串行化异步消费：多个 pollAsync/drainAsync 同时到达时按到达顺序逐个执行。 */
  private runPollExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.pollChain.then(task, task)
    this.pollChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 处理生命周期切换与 ack。返回需要重放的 inflight；null 表示可以继续取新事件。
   */
  /**
   * 生命周期处理。新页面第一次轮询（不带 ack）才切换活跃 clientId 并作废旧
   * inflight；已切换后，旧页面迟到的确认（带 ack）只被忽略，绝不能清掉新页面
   * 尚未确认的事件。
   */
  private acceptClient(
    ackBatchId: number | undefined,
    clientId: string | undefined,
  ): { stale: boolean; discardsInflight: boolean } {
    if (clientId === undefined) return { stale: false, discardsInflight: false }
    if (this.activeClientId === null || this.activeClientId === clientId) {
      this.activeClientId = clientId
      return { stale: false, discardsInflight: false }
    }
    if (ackBatchId !== undefined) {
      // 旧生命周期的迟到确认/重试：忽略，不触碰当前 inflight。
      return { stale: true, discardsInflight: false }
    }
    // 新生命周期首次（无 ack）轮询：旧 inflight 作废（新页面靠日志 + run.snapshot 恢复）。
    const discardsInflight = this.inflight !== null
    this.activeClientId = clientId
    return { stale: false, discardsInflight }
  }

  /**
   * 记录一个已完成（确认或作废）的批次：单调游标 + 有界近期环。
   * 内存占用与运行时长无关；重复记录同一批次不增加计数。
   */
  private markBatchCompleted(id: number): void {
    if (id > this.lastCompletedBatchId) this.lastCompletedBatchId = id
    this.completedBatchCount += 1
    if (this.recentCompletedSet.has(id)) return
    this.recentCompletedSet.add(id)
    this.recentCompletedBatchIds.push(id)
    while (this.recentCompletedBatchIds.length > MAX_RETAINED_BATCH_IDS) {
      const evicted = this.recentCompletedBatchIds.shift()
      if (evicted !== undefined) this.recentCompletedSet.delete(evicted)
    }
  }

  private settleAck(ackBatchId: number | undefined, clientId: string | undefined): RuntimeEvent[] | null {
    if (this.inflight && ackBatchId === this.inflight.id) {
      // 只接受当前活跃生命周期（或未携带 clientId 的兼容调用）的确认。
      const sameClient =
        clientId === undefined ||
        this.inflight.clientId === null ||
        this.inflight.clientId === clientId
      if (sameClient) {
        this.stats.ackedEvents += this.inflight.events.length
        this.lastAckId = this.inflight.id
        this.markBatchCompleted(this.inflight.id)
        this.inflight = null
      }
    }
    if (this.inflight) {
      this.stats.replayedBatches += 1
      this.stats.inflightEvents = this.inflight.events.length
      return this.inflight.events
    }
    return null
  }

  private finishPoll(
    drained: { events: RuntimeEvent[]; blocked: boolean },
    ackBatchId: number | undefined,
    clientId: string | undefined,
    clientState?: { stale: boolean; discardsInflight: boolean },
  ): RuntimeEventPollResult {
    if (clientState?.stale) {
      return { batchId: this.lastAckId, events: [], staleClient: true }
    }
    if (clientState?.discardsInflight && this.inflight) {
      this.stats.staleInflightDiscarded += this.inflight.events.length
      this.markBatchCompleted(this.inflight.id)
      this.inflight = null
    }
    const replay = this.settleAck(ackBatchId, clientId)
    if (replay) {
      return { batchId: this.inflight?.id ?? this.lastAckId, events: replay, replay: true }
    }
    if (drained.blocked) {
      // 磁盘读取失败：不把内存中更晚的事件越过失败文件提前交付。
      this.stats.pendingEntries = this.entries.length
      this.stats.spoolEvents = this.spoolCountApprox()
      return { batchId: this.lastAckId, events: [], blocked: true }
    }
    const events = drained.events
    this.stats.drainCalls += 1
    this.accountDrained(events)
    if (events.length === 0) {
      this.stats.inflightEvents = 0
      return { batchId: this.lastAckId, events: [] }
    }
    // batchId 单调递增分配：已确认/作废的批次号只保存在有界近期记录里，
    // 不会与新分配的批次号碰撞，也不再无限累积历史集合。
    const id = this.nextBatchId++
    this.inflight = { id, clientId: clientId ?? null, events }
    this.stats.inflightEvents = events.length
    return { batchId: id, events }
  }

  /**
   * 当前 inflight 是否会在本次请求里被释放（ack 命中或 clientId 切换）。
   * 不会释放时不读取新事件，直接重放同一批次并形成背压。
   */
  private inflightWillRelease(
    ackBatchId: number | undefined,
    clientId: string | undefined,
    clientState: { stale: boolean; discardsInflight: boolean },
  ): boolean {
    if (clientState.stale) return false
    if (clientState.discardsInflight) return true
    if (!this.inflight) return true
    if (
      ackBatchId === this.inflight.id &&
      (clientId === undefined || this.inflight.clientId === null || this.inflight.clientId === clientId)
    ) {
      return true
    }
    return false
  }

  poll(ackBatchId?: number, clientId?: string): RuntimeEventPollResult {
    if (this.disposed) return { batchId: this.lastAckId, events: [] }
    const clientState = this.acceptClient(ackBatchId, clientId)
    if (!this.inflightWillRelease(ackBatchId, clientId, clientState)) {
      return this.finishPoll({ events: [], blocked: false }, ackBatchId, clientId, clientState)
    }
    return this.finishPoll(this.collectSync(), ackBatchId, clientId, clientState)
  }

  pollAsync(ackBatchId?: number, clientId?: string): Promise<RuntimeEventPollResult> {
    if (this.disposed) return Promise.resolve({ batchId: this.lastAckId, events: [] })
    // 串行执行：鉴权/生命周期判断与取数、批次分配在同一临界区内完成，
    // 多个并发 pollAsync 不会互相覆盖 inflight 或交付乱序。
    return this.runPollExclusive(async () => {
      if (this.disposed) return { batchId: this.lastAckId, events: [] }
      const clientState = this.acceptClient(ackBatchId, clientId)
      if (!this.inflightWillRelease(ackBatchId, clientId, clientState)) {
        return this.finishPoll({ events: [], blocked: false }, ackBatchId, clientId, clientState)
      }
      const drained = await this.collectAsync()
      return this.finishPoll(drained, ackBatchId, clientId, clientState)
    })
  }

  /** 批次确认状态诊断：用于验证确认记录有界与旧确认幂等。 */
  ackState(): {
    completedBatchCount: number
    retainedBatchIds: number
    lastAckId: number
    lastCompletedBatchId: number
    nextBatchId: number
    inflightBatchId: number | null
  } {
    return {
      completedBatchCount: this.completedBatchCount,
      retainedBatchIds: this.recentCompletedBatchIds.length,
      lastAckId: this.lastAckId,
      lastCompletedBatchId: this.lastCompletedBatchId,
      nextBatchId: this.nextBatchId,
      inflightBatchId: this.inflight?.id ?? null,
    }
  }

  /**
   * 正常退出收尾：停止接受新事件，等待已开始的 spool 操作结束，丢弃未落盘的
   * 待写缓冲并清理本进程的 spool 文件，保证退出后不遗留半截明文事件文件。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.pollChain.catch(() => undefined)
    await this.spoolChain.catch(() => undefined)
    this.flushScheduled = false
    this.pendingLines = []
    this.pendingBytes = 0
    this.entries = []
    this.lastBySession.clear()
    this.totalBytes = 0
    this.memorySpill = []
    this.memorySpillBytes = 0
    this.inflight = null
    if (this.spoolPath) {
      try {
        if (existsSync(this.spoolPath)) unlinkSync(this.spoolPath)
        this.spoolFilePresent = false
      } catch {
        /* 退出清理失败不改变数据语义，下次启动 purgeStaleSpool 继续清理 */
      }
    }
    this.spoolOffset = 0
    this.diskBytes = 0
    this.spoolTouched = false
  }

  size(): number {
    return this.entries.length
  }

  /** 包括溢出 spool 与 inflight 在内，待消费事件总数（近似：spool 文件至少 1）。 */
  pendingCount(): number {
    return (
      this.entries.length +
      this.memorySpill.length +
      this.pendingLines.length +
      (this.inflight?.events.length ?? 0) +
      (this.spoolPath && existsSync(this.spoolPath) ? 1 : 0)
    )
  }

  /** 真实丢失（正常路径恒为 0；只有 spool 损坏/硬上限降级才会增加）。 */
  droppedCount(): number {
    return this.stats.droppedEvents + this.stats.degradedDroppedEvents
  }

  statsSnapshot(): RuntimeEventQueueStats {
    this.stats.pendingEntries = this.entries.length
    this.stats.pendingBytes = this.totalBytes
    this.stats.spoolEvents = this.spoolCountApprox()
    this.stats.memorySpillBytes = this.memorySpillBytes
    this.stats.inflightEvents = this.inflight?.events.length ?? 0
    return { ...this.stats }
  }
}
