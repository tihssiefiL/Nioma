/**
 * 终端宿主里的 PTY 实例管理：创建、输出分片编号、背压与回收。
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
 */
import { TERMINAL_LIMITS, type TerminalEvent, type TerminalSpawnInput } from '@nioma/protocol'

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
  settled: boolean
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

  constructor(options: PtyManagerOptions) {
    this.emit = options.emit
    this.spawner = options.spawn
    this.flushMs = options.flushMs ?? TERMINAL_LIMITS.outputFlushMs
    this.flushBytes = options.flushBytes ?? TERMINAL_LIMITS.outputFlushBytes
    this.highWaterBytes = options.highWaterBytes ?? TERMINAL_LIMITS.highWaterBytes
    this.lowWaterBytes = options.lowWaterBytes ?? TERMINAL_LIMITS.lowWaterBytes
    this.hardLimitBytes = options.hardLimitBytes ?? TERMINAL_LIMITS.hardLimitBytes
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  /** 存活（未结算）的标签数。 */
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
      settled: false,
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
    if (!entry || entry.settled) return { accepted: false, reason: 'TERMINAL_CLOSED' }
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
    if (!entry || entry.settled) return false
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

  /** 用户主动关闭：结束 PTY 并结算该标签（只结算一次）。 */
  close(id: string): { released: boolean } {
    const entry = this.entries.get(id)
    if (!entry) return { released: true }
    this.settle(entry, { kind: 'exit', id, lastSeq: entry.seq, code: null })
    try {
      entry.pty.kill()
    } catch {
      // 已自然退出的实例 kill 会抛错，结算已经在上面完成。
    }
    return { released: true }
  }

  /** 宿主关停：结束全部实例，不逐个等待。 */
  closeAll(): void {
    for (const id of [...this.entries.keys()]) this.close(id)
  }

  private handleData(entry: Entry, data: string): void {
    if (entry.settled || data.length === 0) return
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
    if (entry.settled || entry.bufferBytes === 0) return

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
    if (entry.settled) return
    // 先把尾部数据发完，再报告退出；渲染层用 lastSeq 先消化最后一块再显示退出信息。
    this.flush(entry)
    this.settle(entry, {
      kind: 'exit',
      id: entry.id,
      lastSeq: entry.seq,
      code: event.exitCode ?? null,
      ...(event.signal ? { signal: event.signal } : {}),
    })
  }

  private fail(entry: Entry, code: 'TERMINAL_OUTPUT_LIMIT'): void {
    if (entry.settled) return
    // 被中止的标签不再等待渲染层确认：已发数据保留在屏幕上，事件标记尾部可能缺失。
    this.settle(entry, {
      kind: 'error',
      id: entry.id,
      lastSeq: entry.seq,
      code,
      truncated: true,
    })
    try {
      entry.pty.kill()
    } catch {
      // ignore
    }
  }

  private settle(entry: Entry, event: TerminalEvent): void {
    if (entry.settled) return
    entry.settled = true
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
    this.entries.delete(entry.id)
    this.emit(event)
  }
}
