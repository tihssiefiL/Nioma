import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  WORKER_EVENT_TYPES,
  redactSensitiveText,
  type WorkerEventPage,
  type WorkerEventType,
  type WorkerTaskEvent,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

/** 单任务事件缓存上限；超出后丢最旧事件，保留最新状态与终态。 */
export const WORKER_EVENT_TASK_LIMIT = 500
/** 全局事件缓存上限（跨任务），防止长时间运行内存无限增长。 */
export const WORKER_EVENT_GLOBAL_LIMIT = 3000
/** 单个事件 payload 序列化上限（字符），超出截断并标注 truncated。 */
export const WORKER_EVENT_PAYLOAD_LIMIT = 8000

const PRIVATE_KEYS = new Set([
  'thinking',
  'reasoning',
  'systemprompt',
  'roleprompt',
  'systemPrompt',
  'apikey',
  'authorization',
  'token',
  'password',
  'secret',
  'cookie',
  'headers',
])

function cloneRedacted(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[深度截断]'
  if (typeof value === 'string') {
    const text = redactSensitiveText(value)
    return text.length > WORKER_EVENT_PAYLOAD_LIMIT
      ? `${text.slice(0, WORKER_EVENT_PAYLOAD_LIMIT)}…（已截断）`
      : text
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => cloneRedacted(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[-_\s]/g, '')
      if (PRIVATE_KEYS.has(normalized) || PRIVATE_KEYS.has(key)) continue
      const next = cloneRedacted(item, depth + 1)
      if (next !== undefined) out[key] = next
    }
    return out
  }
  return undefined
}

/** 统一事件脱敏：去除隐藏推理/系统提示词/凭据，截断超长内容。 */
export function sanitizeWorkerEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const result = cloneRedacted(payload)
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {}
  const normalized = result as Record<string, unknown>
  const serialized = JSON.stringify(normalized)
  if (serialized.length <= WORKER_EVENT_PAYLOAD_LIMIT) return normalized
  return {
    truncated: true,
    preview: `${serialized.slice(0, WORKER_EVENT_PAYLOAD_LIMIT)}…`,
  }
}

export interface WorkerEventInput {
  taskId: string | null
  sessionId: string | null
  runId: string | null
  attempt: number | null
  type: WorkerEventType
  payload?: Record<string, unknown>
  timestamp?: number
}

interface WorkerEventFile {
  version: 1
  events: WorkerTaskEvent[]
}

function isEventType(value: unknown): value is WorkerEventType {
  return typeof value === 'string' && (WORKER_EVENT_TYPES as readonly string[]).includes(value)
}

/**
 * 任务事件总线：内存环形缓存 + 轻量落盘。
 *
 * - sequence 全局单调递增，客户端用 after 游标增量读取与去重；
 * - 支持按任务过滤、按类型过滤和长轮询等待新事件；
 * - 客户端断开时通过 AbortSignal 立刻释放监听器与定时器。
 */
export class WorkerEventStore extends EventEmitter {
  private events: WorkerTaskEvent[] = []
  private nextSequence = 1
  private nextEventSuffix = 0
  private persistTimer?: ReturnType<typeof setTimeout>
  private dirty = false

  constructor(
    private readonly file: string | null = null,
    private readonly now: () => number = Date.now,
  ) {
    super()
    this.setMaxListeners(0)
    if (file) this.load()
  }

  append(input: WorkerEventInput): WorkerTaskEvent {
    const sequence = this.nextSequence++
    const event: WorkerTaskEvent = {
      eventId: `we-${sequence}-${++this.nextEventSuffix}`,
      sequence,
      taskId: input.taskId,
      sessionId: input.sessionId,
      runId: input.runId,
      attempt: input.attempt,
      timestamp: input.timestamp ?? this.now(),
      type: input.type,
      payload: sanitizeWorkerEventPayload(input.payload ?? {}),
    }
    this.events.push(event)
    this.prune()
    this.schedulePersist()
    this.emit('event', event)
    return event
  }

  /** 按游标增量读取（after 为上次收到的最后一条 sequence，0 表示从头）。 */
  page(
    options: {
      taskId?: string | null
      sessionId?: string | null
      after?: number
      limit?: number
      types?: readonly WorkerEventType[]
    } = {},
  ): WorkerEventPage {
    const after = Number.isFinite(options.after) && (options.after ?? 0) > 0 ? Math.floor(options.after ?? 0) : 0
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 200), 1), 500)
    const latestSequence = this.events.at(-1)?.sequence ?? 0
    const matched = this.events.filter((event) => {
      if (event.sequence <= after) return false
      if (options.taskId && event.taskId !== options.taskId) return false
      if (!options.taskId && options.sessionId && event.sessionId !== options.sessionId) return false
      if (options.types?.length && !options.types.includes(event.type)) return false
      return true
    })
    const slice = matched.slice(0, limit)
    const last = slice.at(-1)
    return {
      taskId: options.taskId ?? null,
      events: slice,
      nextCursor: last ? last.sequence : after,
      latestSequence,
      hasMore: matched.length > slice.length,
    }
  }

  latestSequence(): number {
    return this.events.at(-1)?.sequence ?? 0
  }

  recent(limit = 100): WorkerTaskEvent[] {
    const safe = Math.min(Math.max(Math.floor(limit), 1), 500)
    return this.events.slice(-safe)
  }

  /**
   * 等待指定游标之后的新事件，或等待任务状态变化。
   *
   * 返回的 page 可能是空（等待超时）；调用方在 AbortSignal 触发后应立即停止。
   */
  waitForEvents(
    options: {
      taskId?: string | null
      sessionId?: string | null
      after: number
      limit?: number
      types?: readonly WorkerEventType[]
    },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkerEventPage> {
    const first = this.page(options)
    if (first.events.length > 0 || timeoutMs <= 0 || signal?.aborted) return Promise.resolve(first)
    return new Promise<WorkerEventPage>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        this.removeListener('event', onEvent)
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (): void => {
        cleanup()
        resolve(this.page(options))
      }
      const onAbort = (): void => finish()
      const onEvent = (event: WorkerTaskEvent): void => {
        if (options.taskId && event.taskId !== options.taskId) return
        if (!options.taskId && options.sessionId && event.sessionId !== options.sessionId) return
        if (options.types?.length && !options.types.includes(event.type)) return
        if (event.sequence > options.after) finish()
      }
      this.on('event', onEvent)
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
    })
  }

  /** 订阅全部新事件（SSE 等长连接使用），返回取消订阅函数。 */
  subscribe(listener: (event: WorkerTaskEvent) => void): () => void {
    this.on('event', listener)
    return () => {
      this.removeListener('event', listener)
    }
  }

  flush(): void {
    if (!this.file || !this.dirty) return
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.dirty = false
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const payload: WorkerEventFile = { version: 1, events: this.events }
      const temp = `${this.file}.tmp`
      writeFileSync(temp, JSON.stringify(payload), 'utf8')
      renameSync(temp, this.file)
    } catch {
      // 事件缓存落盘失败不影响主流程；下次写入时重试。
    }
  }

  private schedulePersist(): void {
    if (!this.file) return
    this.dirty = true
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.flush()
    }, 250)
    this.persistTimer.unref?.()
  }

  private prune(): void {
    if (this.events.length > WORKER_EVENT_GLOBAL_LIMIT) {
      this.events = this.events.slice(-WORKER_EVENT_GLOBAL_LIMIT)
    }
    // 每任务上限：超出时丢该任务最旧事件。
    const counts = new Map<string, number>()
    for (const event of this.events) {
      const key = event.taskId ?? '__global__'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const over = new Set<string>()
    for (const [key, count] of counts) {
      if (count > WORKER_EVENT_TASK_LIMIT) over.add(key)
    }
    if (over.size === 0) return
    const seen = new Map<string, number>()
    const dropAfter = new Map<string, number>()
    for (const [key, count] of counts) {
      if (over.has(key)) dropAfter.set(key, count - WORKER_EVENT_TASK_LIMIT)
    }
    this.events = this.events.filter((event) => {
      const key = event.taskId ?? '__global__'
      const allowed = dropAfter.get(key)
      if (allowed === undefined) return true
      const seenCount = (seen.get(key) ?? 0) + 1
      seen.set(key, seenCount)
      return seenCount > allowed
    })
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<WorkerEventFile>
      const events = Array.isArray(parsed.events)
        ? parsed.events.filter(
            (event): event is WorkerTaskEvent =>
              typeof event?.eventId === 'string' &&
              typeof event.sequence === 'number' &&
              isEventType(event.type) &&
              typeof event.timestamp === 'number',
          )
        : []
      this.events = events.slice(-WORKER_EVENT_GLOBAL_LIMIT)
      this.nextSequence = (this.events.at(-1)?.sequence ?? 0) + 1
    } catch {
      this.events = []
    }
  }
}

export function defaultWorkerEventStore(now: () => number = Date.now): WorkerEventStore {
  return new WorkerEventStore(join(getConfigDir(), 'worker-events.json'), now)
}
