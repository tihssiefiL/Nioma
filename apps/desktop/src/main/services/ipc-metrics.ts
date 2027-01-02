/**
 * 主进程 IPC 大对象计数（D1 / O12）。
 *
 * 只估算返回给渲染层的 payload 大小，不序列化整份对象（避免为了统计再复制
 * 一份大 JSON 字符串），也不记录任何 payload 内容。按通道保留有界统计，
 * 供诊断摘要导出与回归对比。
 */
export interface IpcChannelMetric {
  channel: string
  count: number
  totalBytes: number
  maxBytes: number
  lastAt: number
}

const MAX_CHANNELS = 64
const MAX_DEPTH = 12

function estimateValueBytes(value: unknown, seen: WeakSet<object>, depth: number): number {
  if (value === null || value === undefined) return 4
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return 8
  if (typeof value !== 'object') return 0
  if (value instanceof Uint8Array) return value.byteLength
  if (depth >= MAX_DEPTH) return 16
  if (seen.has(value)) return 4
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let total = 2
      for (const item of value) total += estimateValueBytes(item, seen, depth + 1) + 1
      return total
    }
    let total = 2
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record)) {
      total += Buffer.byteLength(key, 'utf8') + 3 + estimateValueBytes(record[key], seen, depth + 1)
    }
    return total
  } finally {
    seen.delete(value)
  }
}

/** 估算一段 IPC payload 的 UTF-8 字节量；不生成完整 JSON 字符串。 */
export function estimateIpcPayloadBytes(value: unknown): number {
  try {
    return estimateValueBytes(value, new WeakSet<object>(), 0)
  } catch {
    return 0
  }
}

export class IpcMetrics {
  private readonly channels = new Map<string, IpcChannelMetric>()
  private readonly maxChannels: number
  private readonly now: () => number

  constructor(options: { maxChannels?: number; now?: () => number } = {}) {
    this.maxChannels = options.maxChannels ?? MAX_CHANNELS
    this.now = options.now ?? Date.now
  }

  record(channel: string, bytes: number): void {
    const safe = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0
    const existing = this.channels.get(channel)
    if (existing) {
      existing.count += 1
      existing.totalBytes += safe
      if (safe > existing.maxBytes) existing.maxBytes = safe
      existing.lastAt = this.now()
      // 刷新 LRU 顺序：最近使用的通道放到末尾。
      this.channels.delete(channel)
      this.channels.set(channel, existing)
      return
    }
    this.channels.set(channel, {
      channel,
      count: 1,
      totalBytes: safe,
      maxBytes: safe,
      lastAt: this.now(),
    })
    while (this.channels.size > this.maxChannels) {
      const oldest = this.channels.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.channels.delete(oldest)
    }
  }

  /** 按累计字节倒序返回快照副本（不泄漏内部对象）。 */
  snapshot(): IpcChannelMetric[] {
    return [...this.channels.values()]
      .map((item) => ({ ...item }))
      .sort((a, b) => b.totalBytes - a.totalBytes || a.channel.localeCompare(b.channel))
  }

  reset(): void {
    this.channels.clear()
  }
}

export const ipcMetrics = new IpcMetrics()

/** 记录并原样返回 handler 结果，用于包裹关键 IPC 通道。 */
export function trackIpcResult<T>(channel: string, value: T, metrics: IpcMetrics = ipcMetrics): T {
  metrics.record(channel, estimateIpcPayloadBytes(value))
  return value
}
