import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RuntimeEvent, RuntimeEventQueueStats } from '@nioma/protocol'

/**
 * 主进程 → 渲染层的运行时事件队列（有界、不静默丢事件）。
 *
 * 设计要点（第十四轮）：
 * - 按 sessionId 分流：同一会话内的事件保持严格顺序；不同会话的增量各自有
 *   「队尾增量」可继续合并，因此多会话交替输出不会把队列挤满。
 * - 仅合并语义安全的相邻增量：run.delta 按 (runId, type=text|thinking) 合并，
 *   shell.output 按 (runId, commandId) 合并；run.usage 只保留最新累计快照。
 *   工具、审批、错误、取消、终态、文件修改、上下文压缩、委派等事件都是
 *   不可合并的关键边界，后到的增量不会越过它们往前合并。
 * - 双重上限（事件数 + 字节数），使用高水位/低水位滞回。超过上限时**不丢弃**，
 *   而是把最旧的条目按全局顺序落盘（spool）；读取时先读 spool 再读内存，
 *   等价于从未溢出。内存中任何时刻不超过配置上限（超大单条会按字符切分）。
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
  sessionId: string
  key: string
  critical: boolean
  bytes: number
  event: RuntimeEvent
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
}

/** 单条增量最大字符数：超出时切成多个同键增量，保证单条目体量可控。 */
const MAX_DELTA_CHARS = 256 * 1024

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

export class RuntimeEventQueue {
  private entries: Entry[] = []
  private readonly lastBySession = new Map<string, Entry>()
  private readonly memorySpill: RuntimeEvent[] = []
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly lowEntries: number
  private readonly lowBytes: number
  private readonly spoolPath: string | null
  private spoolTouched = false
  private totalBytes = 0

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
  }

  constructor(options: RuntimeEventQueueOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.limit ?? 2000))
    this.maxBytes = Math.max(1024, Math.floor(options.byteLimit ?? 4 * 1024 * 1024))
    // 高水位触发、低水位停止：避免每来一条都触发一次落盘。
    this.lowEntries = Math.max(1, Math.floor(this.maxEntries * 0.75))
    this.lowBytes = Math.max(1024, Math.floor(this.maxBytes * 0.75))
    this.spoolPath = options.spoolPath ?? null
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
          // 合并保留最新的 seq；delta.type 与 runId 由 key 保证一致。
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
    const entry: Entry = {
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
    this.stats.spoolEvents = this.memorySpill.length + (this.spoolTouched ? 1 : 0)
  }

  /**
   * 溢出处理：按全局顺序把最旧条目写进 spool，直到回落到低水位。
   * 不丢事件：drain 时先回放 spool，再回放内存条目。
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
      this.spillEvent(entry.event)
      this.stats.spilledEvents += 1
      if (entry.critical) this.stats.criticalSpilled += 1
    }
  }

  private spillEvent(event: RuntimeEvent): void {
    if (!this.spoolPath) {
      this.memorySpill.push(event)
      return
    }
    try {
      if (!this.spoolTouched) {
        mkdirSync(dirname(this.spoolPath), { recursive: true })
        this.spoolTouched = true
      }
      appendFileSync(this.spoolPath, `${JSON.stringify(event)}\n`, 'utf8')
    } catch {
      // 磁盘不可写时退回内存 spool，绝不静默丢弃。
      this.memorySpill.push(event)
    }
  }

  private takeSpool(): RuntimeEvent[] {
    const events: RuntimeEvent[] = []
    if (this.spoolPath && existsSync(this.spoolPath)) {
      try {
        const content = readFileSync(this.spoolPath, 'utf8')
        unlinkSync(this.spoolPath)
        this.spoolTouched = false
        for (const line of content.split('\n')) {
          if (!line.trim()) continue
          try {
            events.push(JSON.parse(line) as RuntimeEvent)
          } catch {
            // 不完整/损坏行（例如进程在写入中被杀）：记录为丢失并继续。
            this.stats.droppedEvents += 1
          }
        }
      } catch {
        // 读取失败时保留文件，下次 drain 再试（避免静默丢失）。
      }
    }
    if (this.memorySpill.length > 0) {
      events.push(...this.memorySpill.splice(0))
    }
    return events
  }

  drain(): RuntimeEvent[] {
    this.stats.drainCalls += 1
    const drained = this.takeSpool()
    for (const entry of this.entries) drained.push(entry.event)
    this.entries = []
    this.lastBySession.clear()
    this.totalBytes = 0
    this.stats.outputEvents += drained.length
    for (const event of drained) {
      if (runtimeEventReliability(event) === 'critical') this.stats.criticalOutput += 1
    }
    this.stats.totalDrained += drained.length
    if (drained.length > this.stats.maxDrainBatch) this.stats.maxDrainBatch = drained.length
    this.stats.pendingEntries = 0
    this.stats.pendingBytes = 0
    this.stats.spoolEvents = 0
    return drained
  }

  size(): number {
    return this.entries.length
  }

  /** 包括溢出 spool 在内，待消费事件总数（近似：spool 文件至少 1）。 */
  pendingCount(): number {
    return this.entries.length + this.memorySpill.length + (this.spoolPath && existsSync(this.spoolPath) ? 1 : 0)
  }

  /** 真实丢失（正常路径恒为 0；只有 spool 文件损坏才会增加）。 */
  droppedCount(): number {
    return this.stats.droppedEvents
  }

  statsSnapshot(): RuntimeEventQueueStats {
    this.stats.pendingEntries = this.entries.length
    this.stats.pendingBytes = this.totalBytes
    this.stats.spoolEvents = this.memorySpill.length + (this.spoolPath && existsSync(this.spoolPath) ? 1 : 0)
    return { ...this.stats }
  }
}
