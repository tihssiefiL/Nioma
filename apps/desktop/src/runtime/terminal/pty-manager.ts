/**
 * 终端宿主里的 PTY 实例管理：创建、输出分片编号、背压与可验证的回收。
 *
 * 这个模块不认识 node-pty：原生模块由 `terminal.ts` 入口惰性加载后注入
 * （见 `PtySpawner`）。这样单测可以用假 PTY 驱动状态机，Linux 上即便没有
 * 可加载的原生模块也能跑测试。
 *
 * 输出流控参考 xterm.js 的流控指南：
 * - 每标签的序号从 1 开始独立递增；
 * - 单次合并输出 8 ms 或 32 KiB，先到即发；
 * - 已发未确认字节超过高水位就 pause()，确认降到低水位再 resume()；
 * - 未发 + 未确认超过硬上限时停止该标签，发 error 事件说明原因。
 *
 * 回收语义（第二阶段）：
 * - 主动关闭、硬上限、宿主 shutdown 共用同一条回收路径：先标记 closing、
 *   拒绝输入、保留退出监听，再请求结束，并等待真实退出确认；
 * - 同一 ID 的关闭只有一项进行中的工作，重复 close 返回同一个 Promise；
 * - kill 抛错或退出事件迟到时，直到宽限时间结束仍无法确认就返回
 *   `released: false`（TERMINAL_CLEANUP_TIMEOUT），实例保留可重试；
 * - 同一实例只结算一次事件；清理失败不能伪装成自然退出。
 */
import {
  TERMINAL_LIMITS,
  type TerminalCloseResult,
  type TerminalEvent,
  type TerminalSpawnInput,
} from '@nioma/protocol'

/** node-pty `IPty` 中终端宿主实际用到的部分。 */
export interface PtyHandle {
  readonly pid: number
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
  write(data: string): void
  resize(cols: number, rows: number): void
  pause(): void
  resume(): void
  kill(signal?: string): void
}

export type PtySpawner = (input: TerminalSpawnInput) => PtyHandle

export interface PtyManagerOptions {
  emit: (event: TerminalEvent) => void
  spawn: PtySpawner
  /** 以下阈值默认取协议里的初值，测试可缩短。 */
  flushMs?: number
  flushBytes?: number
  highWaterBytes?: number
  lowWaterBytes?: number
  hardLimitBytes?: number
  closeGraceMs?: number
}

interface PendingChunk {
  seq: number
  bytes: number
}

interface Entry {
  id: string
  pty: PtyHandle
  dataDisposable: { dispose(): void }
  exitDisposable: { dispose(): void }
  /** 最后发出的序号，从 0 开始。 */
  seq: number
  lastAckedSeq: number
  /** 已发未确认的分块，按序号递增。 */
  unacked: PendingChunk[]
  unackedBytes: number
  /** 尚未合并发送的输出。 */
  buffer: string[]
  bufferBytes: number
  flushTimer: ReturnType<typeof setTimeout> | null
  paused: boolean
  /** 已进入回收流程：停止接收输入，等待真实退出。 */
  closing: boolean
  /** 结算事件（exit / error）已经发出（同一实例只发一次）。 */
  settledEvent: boolean
  /** 已收到真实退出事件。 */
  exited: boolean
  exitCode: number | null
  exitSignal?: number
  /** 等待真实退出的回收方（关闭流程、shutdown）。 */
  exitWaiters: Array<() => void>
  /** 同一 ID 正在进行的关闭工作。 */
  closePromise: Promise<TerminalCloseResult> | null
}

export interface PtyWriteResult {
  accepted: boolean
  reason?: 'TERMINAL_CLOSED' | 'TERMINAL_INPUT_LIMIT'
}

/** 按 UTF-8 字节长度计数：序号经协议传输的是字符串，但限额按字节定义。 */
function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export class PtyManager {
  private readonly entries = new Map<string, Entry>()
  private readonly emit: (event: TerminalEvent) => void
  private readonly spawner: PtySpawner
  private readonly flushMs: number
  private readonly flushBytes: number
  private readonly highWaterBytes: number
  private readonly lowWaterBytes: number
  private readonly hardLimitBytes: number
  private readonly closeGraceMs: number

  constructor(options: PtyManagerOptions) {
    this.emit = options.emit
    this.spawner = options.spawn
    this.flushMs = options.flushMs ?? TERMINAL_LIMITS.outputFlushMs
    this.flushBytes = options.flushBytes ?? TERMINAL_LIMITS.outputFlushBytes
    this.highWaterBytes = options.highWaterBytes ?? TERMINAL_LIMITS.highWaterBytes
    this.lowWaterBytes = options.lowWaterBytes ?? TERMINAL_LIMITS.lowWaterBytes
    this.hardLimitBytes = options.hardLimitBytes ?? TERMINAL_LIMITS.hardLimitBytes
    this.closeGraceMs = options.closeGraceMs ?? TERMINAL_LIMITS.closeGraceMs
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  /** 存活（未确认结束）的标签数。 */
  size(): number {
    return this.entries.size
  }

  /**
   * 创建 PTY。调用方保证同一 id 只会成功一次；已存在时返回 null。
   * 创建失败直接抛出，由入口转换成结构化错误响应。
   */
  spawn(input: TerminalSpawnInput): { pid: number } | null {
    if (this.entries.has(input.id)) return null

    const pty = this.spawner(input)
    const entry: Entry = {
      id: input.id,
      pty,
      dataDisposable: { dispose: () => undefined },
      exitDisposable: { dispose: () => undefined },
      seq: 0,
      lastAckedSeq: 0,
      unacked: [],
      unackedBytes: 0,
      buffer: [],
      bufferBytes: 0,
      flushTimer: null,
      paused: false,
      closing: false,
      settledEvent: false,
      exited: false,
      exitCode: null,
      exitWaiters: [],
      closePromise: null,
    }
    this.entries.set(input.id, entry)

    // 先监听再认为已就绪：首个输出与快速退出都可能紧随 spawn 发生。
    entry.dataDisposable = pty.onData((data) => this.handleData(entry, data))
    entry.exitDisposable = pty.onExit((event) => this.handleExit(entry, event))

    this.emit({ kind: 'started', id: input.id })
    return { pid: pty.pid }
  }

  write(id: string, data: string): PtyWriteResult {
    const entry = this.entries.get(id)
    if (!entry || entry.closing || entry.settledEvent) {
      return { accepted: false, reason: 'TERMINAL_CLOSED' }
    }
    if (utf8Bytes(data) > TERMINAL_LIMITS.pendingInputBytes) {
      return { accepted: false, reason: 'TERMINAL_INPUT_LIMIT' }
    }
    try {
      entry.pty.write(data)
      return { accepted: true }
    } catch {
      return { accepted: false, reason: 'TERMINAL_CLOSED' }
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    const entry = this.entries.get(id)
    if (!entry || entry.closing || entry.settledEvent) return false
    try {
      entry.pty.resize(cols, rows)
      return true
    } catch {
      return false
    }
  }

  /** 累计确认：ack(seq) 确认该标签 <= seq 的全部数据。重复确认幂等。 */
  ack(id: string, seq: number): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    if (!Number.isInteger(seq) || seq < 0 || seq > entry.seq) return false
    if (seq <= entry.lastAckedSeq) return true

    entry.lastAckedSeq = seq
    while (entry.unacked.length > 0 && entry.unacked[0]!.seq <= seq) {
      const chunk = entry.unacked.shift()!
      entry.unackedBytes -= chunk.bytes
    }
    if (entry.unackedBytes < 0) entry.unackedBytes = 0

    if (entry.paused && entry.unackedBytes < this.lowWaterBytes) {
      entry.paused = false
      try {
        entry.pty.resume()
      } catch {
        // 实例可能在同一刻退出；退出处理会负责结算。
      }
    }
    return true
  }

  /**
   * 关闭一个标签：标记 closing、停止输入、请求结束并等待真实退出确认。
   * 同一 ID 同时只有一项关闭工作；超时保留实例以便重试。
   */
  close(id: string): Promise<TerminalCloseResult> {
    const entry = this.entries.get(id)
    if (!entry) return Promise.resolve({ released: true })
    if (entry.closePromise) return entry.closePromise

    entry.closing = true
    const promise = this.reclaim(entry).finally(() => {
      if (entry.closePromise === promise) entry.closePromise = null
    })
    entry.closePromise = promise
    return promise
  }

  /** 宿主关停：并行回收全部实例，不逐个累加等待时间。 */
  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.close(id).catch(() => undefined)))
  }

  private reclaim(entry: Entry): Promise<TerminalCloseResult> {
    if (entry.exited) {
      this.finishExit(entry)
      return Promise.resolve({ released: true })
    }

    try {
      entry.pty.kill()
    } catch {
      // kill 可能因实例已自然退出而抛错；下面检查真实退出状态。
    }

    if (entry.exited) {
      this.finishExit(entry)
      return Promise.resolve({ released: true })
    }

    return new Promise<TerminalCloseResult>((resolve) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const waiter = (): void => {
        if (done) return
        done = true
        if (timer !== null) clearTimeout(timer)
        this.removeWaiter(entry, waiter)
        resolve({ released: true })
      }
      entry.exitWaiters.push(waiter)
      if (entry.exited) {
        waiter()
        return
      }
      timer = setTimeout(() => {
        if (done) return
        done = true
        this.removeWaiter(entry, waiter)
        resolve({ released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' })
      }, this.closeGraceMs)
      // 计时器不应阻止宿主进程退出（它在 utilityProcess 里独立运行）。
      timer.unref?.()
    })
  }

  private removeWaiter(entry: Entry, waiter: () => void): void {
    const index = entry.exitWaiters.indexOf(waiter)
    if (index >= 0) entry.exitWaiters.splice(index, 1)
  }

  private handleData(entry: Entry, data: string): void {
    if (entry.closing || entry.settledEvent || data.length === 0) return
    entry.buffer.push(data)
    entry.bufferBytes += utf8Bytes(data)

    const totalPending = entry.unackedBytes + entry.bufferBytes
    if (totalPending > this.hardLimitBytes) {
      // 硬上限：停止该标签并明确说明输出中断，而不是无限排队。
      this.fail(entry, 'TERMINAL_OUTPUT_LIMIT')
      return
    }

    if (entry.bufferBytes >= this.flushBytes) {
      this.flush(entry)
    } else if (entry.flushTimer === null) {
      entry.flushTimer = setTimeout(() => {
        entry.flushTimer = null
        this.flush(entry)
      }, this.flushMs)
    }
  }

  private flush(entry: Entry): void {
    if (entry.flushTimer !== null) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    if (entry.settledEvent || entry.bufferBytes === 0) return

    const data = entry.buffer.join('')
    entry.buffer = []
    entry.bufferBytes = 0

    const seq = entry.seq + 1
    entry.seq = seq
    const bytes = utf8Bytes(data)
    entry.unacked.push({ seq, bytes })
    entry.unackedBytes += bytes

    this.emit({ kind: 'data', id: entry.id, seq, data })

    if (!entry.paused && entry.unackedBytes > this.highWaterBytes) {
      entry.paused = true
      try {
        entry.pty.pause()
      } catch {
        // 暂停失败不阻断数据交付；硬上限仍会兜底。
      }
    }
  }

  private handleExit(entry: Entry, event: { exitCode: number; signal?: number }): void {
    if (entry.exited) return
    entry.exited = true
    entry.exitCode = event.exitCode ?? null
    if (event.signal) entry.exitSignal = event.signal

    // 自然退出要先 flush 尾部，再报告退出；渲染层用 lastSeq 先消化最后一块再显示退出。
    if (!entry.settledEvent) {
      this.flush(entry)
      entry.settledEvent = true
      this.emit({
        kind: 'exit',
        id: entry.id,
        lastSeq: entry.seq,
        code: entry.exitCode,
        ...(entry.exitSignal ? { signal: entry.exitSignal } : {}),
      })
    }
    this.finishExit(entry)
  }

  private fail(entry: Entry, code: 'TERMINAL_OUTPUT_LIMIT'): void {
    if (entry.settledEvent) return
    // 被中止的标签不再等待渲染层确认：已发数据保留在屏幕上，事件标记尾部可能缺失。
    entry.settledEvent = true
    if (entry.flushTimer !== null) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    entry.buffer = []
    entry.bufferBytes = 0
    this.emit({
      kind: 'error',
      id: entry.id,
      lastSeq: entry.seq,
      code,
      truncated: true,
    })
    // 与用户关闭共用同一条回收路径：标记 closing、kill、等待真实退出。
    void this.close(entry.id).catch(() => undefined)
  }

  /** 真实退出已确认：唤醒回收方、释放监听器与计时器并从表里移除。 */
  private finishExit(entry: Entry): void {
    if (entry.flushTimer !== null) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    entry.buffer = []
    entry.bufferBytes = 0
    entry.unacked = []
    entry.unackedBytes = 0
    entry.dataDisposable.dispose()
    entry.exitDisposable.dispose()
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    const waiters = entry.exitWaiters.splice(0)
    for (const waiter of waiters) waiter()
  }
}
