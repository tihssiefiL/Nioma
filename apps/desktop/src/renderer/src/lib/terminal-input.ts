/**
 * 每标签串行写入队列：按 UTF-8 字节分片、限制待写总量、失败不重发。
 *
 * 设计约定（实施文档 6.2）：
 * - 每片不超过 16 KiB，按完整字符（码点）切分，不切断代理对；
 * - 待写总量上限 128 KiB（含当前请求）；整批先检查，避免只写入开头；
 * - 写入被拒绝或超时：停止该批后续片段并通知上层检查当前命令，禁止自动重发；
 * - 清理待发送内容不影响新标签；后台协议应答与用户键盘输入分开处理。
 */

export interface TerminalInputWriteResult {
  accepted: boolean
  reason?: string
}

export type TerminalInputWriter = (
  id: string,
  data: string,
) => Promise<TerminalInputWriteResult | void>

export interface TerminalInputQueueOptions {
  /** 单片 UTF-8 字节上限。 */
  maxChunkBytes?: number
  /** 每标签待写总量上限（含当前请求）。 */
  maxPendingBytes?: number
  /** 单次写入 RPC 的超时。 */
  writeTimeoutMs?: number
  /** 写入失败（被拒绝或超时）时回调一次；后续片段已停止。 */
  onFailure?: (id: string, reason: string) => void
  /** 待写字节变化时回调，供界面显示积压。 */
  onPendingChange?: (id: string, pendingBytes: number) => void
}

export type TerminalInputEnqueueResult =
  | { accepted: true; bytes: number }
  | { accepted: false; reason: 'TERMINAL_INPUT_LIMIT' | 'TERMINAL_CLOSED' }

const DEFAULT_MAX_CHUNK_BYTES = 16 * 1024
const DEFAULT_MAX_PENDING_BYTES = 128 * 1024
const DEFAULT_WRITE_TIMEOUT_MS = 10_000

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * 按 UTF-8 字节上限把文本切成完整字符分片。
 * 单个码点就超过上限时（理论上不会，四字节上限远小于 16 KiB）单独成片。
 */
export function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (maxBytes <= 0) return text ? [text] : []
  const chunks: string[] = []
  let current = ''
  let currentBytes = 0

  for (const char of text) {
    // for..of 按码点迭代：emoji 等代理对不会被拆开。
    const bytes = utf8ByteLength(char)
    if (currentBytes + bytes > maxBytes && current.length > 0) {
      chunks.push(current)
      current = ''
      currentBytes = 0
    }
    current += char
    currentBytes += bytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

interface Batch {
  chunks: string[]
  index: number
  bytes: number
}

interface TabState {
  id: string
  batches: Batch[]
  pendingBytes: number
  running: boolean
  closed: boolean
  /** 清理待发送内容时递增：在途分片的结果不再把旧批次推到新标签。 */
  generation: number
}

export class TerminalInputQueue {
  private readonly tabs = new Map<string, TabState>()
  /** 已释放的标签：释放后迟到的入队一律拒绝（id 是 UUID，不会复用）。 */
  private readonly closedIds = new Set<string>()
  private readonly writer: TerminalInputWriter
  private readonly maxChunkBytes: number
  private readonly maxPendingBytes: number
  private readonly writeTimeoutMs: number
  private readonly onFailure: ((id: string, reason: string) => void) | undefined
  private readonly onPendingChange: ((id: string, pendingBytes: number) => void) | undefined

  constructor(writer: TerminalInputWriter, options: TerminalInputQueueOptions = {}) {
    this.writer = writer
    this.maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
    this.writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS
    this.onFailure = options.onFailure
    this.onPendingChange = options.onPendingChange
  }

  pendingBytes(id: string): number {
    return this.tabs.get(id)?.pendingBytes ?? 0
  }

  /**
   * 入队整批输入。整次粘贴先按总量检查：容纳不下就整批拒绝，不会只写入开头。
   */
  enqueue(id: string, text: string): TerminalInputEnqueueResult {
    if (this.closedIds.has(id)) return { accepted: false, reason: 'TERMINAL_CLOSED' }
    if (!text) return { accepted: true, bytes: 0 }
    const state = this.stateOf(id)
    if (state.closed) return { accepted: false, reason: 'TERMINAL_CLOSED' }

    const bytes = utf8ByteLength(text)
    if (state.pendingBytes + bytes > this.maxPendingBytes) {
      return { accepted: false, reason: 'TERMINAL_INPUT_LIMIT' }
    }

    const chunks = splitUtf8Chunks(text, this.maxChunkBytes)
    state.batches.push({ chunks, index: 0, bytes })
    state.pendingBytes += bytes
    this.notifyPending(state)
    void this.pump(state)
    return { accepted: true, bytes }
  }

  /**
   * 后台 xterm 协议应答：不计入用户待写额度，也不随用户输入失败而丢弃。
   * 与用户输入分开写入（宿主侧按请求顺序处理）。
   */
  enqueueProtocol(id: string, text: string): void {
    if (!text || this.closedIds.has(id)) return
    const state = this.stateOf(id)
    if (state.closed) return
    void Promise.resolve(this.writer(id, text)).catch(() => undefined)
  }

  /** 清理该标签的待发送内容：在途分片的后续结果不再继续写入。 */
  clear(id: string): void {
    const state = this.tabs.get(id)
    if (!state) return
    state.generation += 1
    state.batches = []
    state.pendingBytes = 0
    this.notifyPending(state)
  }

  /** 标签释放：清理并拒绝后续入队。 */
  close(id: string): void {
    this.closedIds.add(id)
    const state = this.tabs.get(id)
    if (!state) return
    state.closed = true
    this.clear(id)
    this.tabs.delete(id)
  }

  dispose(): void {
    for (const id of [...this.tabs.keys()]) this.close(id)
  }

  private stateOf(id: string): TabState {
    let state = this.tabs.get(id)
    if (!state) {
      state = { id, batches: [], pendingBytes: 0, running: false, closed: false, generation: 0 }
      this.tabs.set(id, state)
    }
    return state
  }

  private notifyPending(state: TabState): void {
    this.onPendingChange?.(state.id, state.pendingBytes)
  }

  private async pump(state: TabState): Promise<void> {
    if (state.running) return
    state.running = true
    try {
      while (state.batches.length > 0) {
        const batch = state.batches[0]!
        const generation = state.generation
        const chunk = batch.chunks[batch.index]!
        let result: TerminalInputWriteResult | void
        try {
          result = await this.withTimeout(this.writer(state.id, chunk))
        } catch (error) {
          if (generation !== state.generation || state.closed) {
            // 已被 clear/close：旧批次的结果直接丢弃。
            if (state.batches[0] === batch) this.dropBatch(state, batch)
            continue
          }
          this.fail(state, error instanceof Error ? error.message : String(error))
          return
        }
        if (generation !== state.generation || state.closed) {
          if (state.batches[0] === batch) this.dropBatch(state, batch)
          continue
        }
        if (result && result.accepted === false) {
          this.fail(state, result.reason ?? 'TERMINAL_CLOSED')
          return
        }
        const chunkBytes = utf8ByteLength(chunk)
        batch.index += 1
        state.pendingBytes = Math.max(0, state.pendingBytes - chunkBytes)
        if (batch.index >= batch.chunks.length) {
          this.dropBatch(state, batch)
        } else {
          this.notifyPending(state)
        }
      }
    } finally {
      state.running = false
      // 循环退出前可能又有新入队（clear 后立即入队等）：继续泵一次。
      if (state.batches.length > 0 && !state.closed) void this.pump(state)
    }
  }

  private dropBatch(state: TabState, batch: Batch): void {
    const index = state.batches.indexOf(batch)
    if (index >= 0) state.batches.splice(index, 1)
  }

  private fail(state: TabState, reason: string): void {
    // 顺序已断：丢弃该批与之后所有待发送内容，禁止自动重发。
    state.batches = []
    state.pendingBytes = 0
    this.notifyPending(state)
    this.onFailure?.(state.id, reason)
  }

  private withTimeout(promise: Promise<TerminalInputWriteResult | void>): Promise<TerminalInputWriteResult | void> {
    if (this.writeTimeoutMs <= 0) return promise
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('写入超时')), this.writeTimeoutMs)
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          clearTimeout(timer)
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }
}
