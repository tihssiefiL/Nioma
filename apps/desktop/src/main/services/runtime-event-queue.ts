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

interface PendingLine {
  line: string
  bytes: number
  order: number
  event: RuntimeEvent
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
  private readonly writeMode: 'sync' | 'async'
  private readonly maxMemorySpillBytes: number
  private readonly maxSpoolBytes: number
  private readonly bootId: string
  private spoolTouched = false
  private totalBytes = 0

  /** 异步模式下待写入 spool 的行。 */
  private pendingLines: PendingLine[] = []
  private pendingBytes = 0
  private flushChain: Promise<void> = Promise.resolve()
  private flushScheduled = false
  /** 已从 spool 消费的字节偏移（unlink 失败/分段读取时避免重复投递）。 */
  private spoolOffset = 0
  /** 当前 spool 文件已写入的近似字节数（磁盘上限）。 */
  private diskBytes = 0

  /** 已交付未确认批次（ack/cursor 协议）。 */
  private inflight: { id: number; clientId: string | null; events: RuntimeEvent[] } | null = null
  private nextBatchId = 1
  private lastAckId = 0
  private completedBatchIds = new Set<number>()
  /** 当前活跃的渲染层生命周期 id（页面刷新/新页面第一次无 ack 轮询时切换）。 */
  private activeClientId: string | null = null

  private stats: RuntimeEventQueueStats = {
    inputEvents: 0,
    outputEvents: 0,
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
    this.writeMode = options.writeMode ?? 'sync'
    this.maxMemorySpillBytes = Math.max(16 * 1024, Math.floor(options.maxMemorySpillBytes ?? 8 * 1024 * 1024))
    this.maxSpoolBytes = Math.max(512, Math.floor(options.maxSpoolBytes ?? 64 * 1024 * 1024))
    this.bootId = options.bootId ?? RUNTIME_EVENT_SPOOL_BOOT_ID
  }

  push(event: RuntimeEvent): void {
    const reliability = runtimeEventReliability(event)
    this.stats.inputEvents += 1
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
    return `${JSON.stringify({ t: 1, b: this.bootId, o: order, e: event })}\n`
  }

  private spillEvent(order: number, event: RuntimeEvent, critical: boolean): void {
    const bytes = estimateBytes(event)
    if (!this.spoolPath) {
      this.pushMemorySpill(order, event, bytes, critical)
      return
    }
    const line = this.serializeLine(order, event)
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
      this.diskBytes += lineBytes
      this.restrictFileMode()
    } catch {
      // 磁盘不可写时退回内存 spool，绝不静默丢弃。
      this.stats.spoolWriteFailures += 1
      this.pushMemorySpill(order, event, bytes, critical)
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.pendingLines.length === 0) return
    this.flushScheduled = true
    this.flushChain = this.flushChain.then(async () => {
      this.flushScheduled = false
      await this.flushAsync()
    })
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
    if (!this.spoolPath || this.pendingLines.length === 0) return
    const batch = this.pendingLines
    this.pendingLines = []
    this.pendingBytes = 0
    try {
      await mkdir(dirname(this.spoolPath), { recursive: true, mode: 0o700 })
      const payload = batch.map((item) => item.line).join('')
      await appendFile(this.spoolPath, payload, { encoding: 'utf8', mode: 0o600 })
      this.spoolTouched = true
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

  /** 同步把待写队列刷到磁盘（drain/poll 前调用，保证顺序与完整性）。 */
  private flushSync(): void {
    if (!this.spoolPath) return
    const batch = this.pendingLines
    if (batch.length === 0) return
    this.pendingLines = []
    this.pendingBytes = 0
    try {
      this.ensureSpoolDir()
      const payload = batch.map((item) => item.line).join('')
      appendFileSync(this.spoolPath, payload, { encoding: 'utf8', mode: 0o600 })
      this.spoolTouched = true
      this.diskBytes += Buffer.byteLength(payload, 'utf8')
      this.restrictFileMode()
    } catch {
      this.stats.spoolWriteFailures += 1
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
    return (
      this.memorySpill.length +
      this.pendingLines.length +
      (this.spoolPath && existsSync(this.spoolPath) ? 1 : 0)
    )
  }

  // -------------------------------------------------------------------------
  // Spool 读取（分块 + 按序号归并）
  // -------------------------------------------------------------------------

  private parseSpoolLines(lines: string[], incompleteTail: boolean, baseOffset: number): {
    events: OrderedEvent[]
    consumedBytes: number
  } {
    const events: OrderedEvent[] = []
    let consumedBytes = baseOffset
    let legacyIndex = 0
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1
      if (line.trim() === '') {
        consumedBytes += lineBytes
        continue
      }
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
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
          const event = parsed.e as RuntimeEvent
          events.push({ order: parsed.o, event, bytes: estimateBytes(event) })
        } else if (parsed.kind === 'event' && typeof parsed.type === 'string') {
          // 兼容旧格式（无序号）：按文件内顺序排在最前。
          const event = parsed as unknown as RuntimeEvent
          events.push({
            order: LEGACY_ORDER_BASE + legacyIndex++,
            event,
            bytes: estimateBytes(event),
          })
        } else {
          this.stats.corruptSpoolLines += 1
        }
      } catch {
        if (i === lines.length - 1 && incompleteTail) {
          this.stats.incompleteSpoolLines += 1
        } else {
          this.stats.corruptSpoolLines += 1
        }
      }
      consumedBytes += lineBytes
    }
    return { events, consumedBytes }
  }

  private readSpoolSync(): ParsedSpool {
    const empty: ParsedSpool = { events: [], blocked: false, consumedBytes: 0, totalBytes: 0 }
    if (!this.spoolPath || !existsSync(this.spoolPath)) {
      this.spoolOffset = 0
      this.diskBytes = 0
      return empty
    }
    let fd: number | null = null
    try {
      const size = statSync(this.spoolPath).size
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
      const incompleteTail = !text.endsWith('\n')
      const lines = text.split('\n')
      if (incompleteTail) lines.pop()
      const parsed = this.parseSpoolLines(lines, incompleteTail, this.spoolOffset)
      // 完整读取并解析后才更新偏移/尝试删除；读取异常不会提前消费。
      this.spoolOffset = parsed.consumedBytes
      this.finishSpoolRead(size)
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

  private async readSpoolAsync(): Promise<ParsedSpool> {
    const empty: ParsedSpool = { events: [], blocked: false, consumedBytes: 0, totalBytes: 0 }
    if (!this.spoolPath) return empty
    try {
      const info = await stat(this.spoolPath)
      if (info.size <= this.spoolOffset) {
        await this.cleanupSpoolFileAsync()
        return empty
      }
      const handle = await open(this.spoolPath, 'r')
      try {
        const chunks: Buffer[] = []
        let position = this.spoolOffset
        let totalRead = 0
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
        const incompleteTail = !text.endsWith('\n')
        const lines = text.split('\n')
        if (incompleteTail) lines.pop()
        const parsed = this.parseSpoolLines(lines, incompleteTail, this.spoolOffset)
        this.spoolOffset = parsed.consumedBytes
        await this.finishSpoolReadAsync(info.size)
        return {
          events: parsed.events,
          blocked: false,
          consumedBytes: parsed.consumedBytes,
          totalBytes: totalRead,
        }
      } finally {
        await handle.close()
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
    } catch {
      /* 同上 */
    }
  }

  private finishSpoolRead(size: number): void {
    if (!this.spoolPath) return
    if (this.spoolOffset >= size) {
      this.cleanupSpoolFile()
    } else {
      // 只消费了部分：截断已消费内容；失败则保留偏移避免重复投递。
      try {
        const content = readFileSync(this.spoolPath)
        writeFileSync(this.spoolPath, content.subarray(this.spoolOffset), { mode: 0o600 })
        this.diskBytes = content.length - this.spoolOffset
        this.spoolOffset = 0
      } catch {
        this.diskBytes = Math.max(0, size - this.spoolOffset)
      }
    }
  }

  private async finishSpoolReadAsync(size: number): Promise<void> {
    if (!this.spoolPath) return
    if (this.spoolOffset >= size) {
      await this.cleanupSpoolFileAsync()
    } else {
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
  }

  /** 清理跨进程遗留 spool（启动时调用；同 bootId 的事件保留待投递）。 */
  purgeStaleSpool(): void {
    if (!this.spoolPath || !existsSync(this.spoolPath)) return
    const result = this.readSpoolSync()
    if (!result.blocked) {
      for (const item of result.events) {
        this.memorySpill.push(item)
        this.memorySpillBytes += item.bytes
      }
      this.enforceMemorySpillBound(false)
    }
  }

  private collectSync(): { events: RuntimeEvent[]; blocked: boolean } {
    this.flushSync()
    const parsed = this.readSpoolSync()
    if (parsed.blocked) return { events: [], blocked: true }
    return { events: this.mergeOrdered(parsed), blocked: false }
  }

  private async collectAsync(): Promise<{ events: RuntimeEvent[]; blocked: boolean }> {
    if (this.writeMode === 'async') {
      await this.flushChain
      await this.flushAsync()
    } else {
      this.flushSync()
    }
    const parsed = await this.readSpoolAsync()
    if (parsed.blocked) return { events: [], blocked: true }
    return { events: this.mergeOrdered(parsed), blocked: false }
  }

  private mergeOrdered(parsed: ParsedSpool): RuntimeEvent[] {
    const combined: OrderedEvent[] = [...parsed.events, ...this.memorySpill]
    for (const entry of this.entries) {
      combined.push({ order: entry.order, event: entry.event, bytes: entry.bytes })
    }
    // 全局序号归并：磁盘失败/恢复、内存回退交替后仍等价于入队顺序。
    combined.sort((a, b) => a.order - b.order)
    this.memorySpill = []
    this.memorySpillBytes = 0
    this.entries = []
    this.lastBySession.clear()
    this.totalBytes = 0
    return combined.map((item) => item.event)
  }

  private accountDrained(drained: RuntimeEvent[]): void {
    this.stats.outputEvents += drained.length
    for (const event of drained) {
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
    this.stats.drainCalls += 1
    const { events: drained } = await this.collectAsync()
    this.accountDrained(drained)
    return drained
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
        this.completedBatchIds.add(this.inflight.id)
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
      this.completedBatchIds.add(this.inflight.id)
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
    // 跳过已确认的 batchId（防御异常重放导致重复序号）。
    let id = this.nextBatchId++
    while (this.completedBatchIds.has(id)) id = this.nextBatchId++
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
    const clientState = this.acceptClient(ackBatchId, clientId)
    if (!this.inflightWillRelease(ackBatchId, clientId, clientState)) {
      return this.finishPoll({ events: [], blocked: false }, ackBatchId, clientId, clientState)
    }
    const drained = clientState.discardsInflight ? this.collectSync() : this.collectSync()
    return this.finishPoll(drained, ackBatchId, clientId, clientState)
  }

  async pollAsync(ackBatchId?: number, clientId?: string): Promise<RuntimeEventPollResult> {
    const clientState = this.acceptClient(ackBatchId, clientId)
    if (!this.inflightWillRelease(ackBatchId, clientId, clientState)) {
      return this.finishPoll({ events: [], blocked: false }, ackBatchId, clientId, clientState)
    }
    return this.finishPoll(await this.collectAsync(), ackBatchId, clientId, clientState)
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
