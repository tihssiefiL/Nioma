import type { SearchIndexEngine } from './engine'
import type { InitRequest, MainToWorker, WorkerResult, WorkerToMain } from './messages'

/**
 * worker 端的消息处理与批次调度（不 import `node:worker_threads`，便于单测在
 * 进程内直接驱动）。
 *
 * 抽象与真实 worker 都串行处理：每条消息同步处理完（读来源最多是个别 stale
 * 会话），后台建索引按批执行；每批之后通过 `schedule` 让出一次事件循环，
 * 使排在后面的 query/usageQuery 消息能在批与批之间插进来。
 */

export interface WorkerRuntimeOptions {
  createEngine: (init: InitRequest) => SearchIndexEngine
  post: (message: WorkerToMain) => void
  /** 调度一批后台索引；默认 setImmediate（真实 worker 让出给消息事件）。 */
  schedule?: (task: () => void) => void
  /** shutdown 响应发出后调用（worker 入口用它关闭 parentPort）。 */
  onShutdown?: () => void
}

export interface WorkerRuntime {
  handle(message: MainToWorker): void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code
  }
  return fallback
}

export function createWorkerRuntime(options: WorkerRuntimeOptions): WorkerRuntime {
  const schedule =
    options.schedule ??
    ((task: () => void) => {
      setImmediate(task)
    })

  let engine: SearchIndexEngine | null = null
  let drainScheduled = false
  let disposed = false
  let lastStatusJson = ''

  const reply = (id: number, result: WorkerResult): void => {
    options.post({ id, ok: true, result })
  }

  const replyError = (id: number, errorCode: string, message: string): void => {
    options.post({ id, ok: false, errorCode, message })
  }

  const pushStatus = (): void => {
    if (!engine || disposed) return
    const stats = engine.stats()
    const lastErrorCode = engine.getLastErrorCode()
    const payload = JSON.stringify({ stats, lastErrorCode })
    if (payload === lastStatusJson) return
    lastStatusJson = payload
    options.post(
      lastErrorCode !== undefined
        ? { type: 'status', stats, lastErrorCode }
        : { type: 'status', stats },
    )
  }

  const scheduleDrain = (): void => {
    if (drainScheduled || disposed || !engine) return
    drainScheduled = true
    schedule(() => {
      drainScheduled = false
      if (disposed || !engine) return
      try {
        const more = engine.processPendingBatch()
        pushStatus()
        if (more) scheduleDrain()
      } catch {
        // 批次失败的会话保留在队列/待重试，状态里可见；不退出 worker。
        pushStatus()
      }
    })
  }

  const handle = (message: MainToWorker): void => {
    switch (message.type) {
      case 'init': {
        if (engine) {
          replyError(message.id, 'ALREADY_INITIALIZED', '索引引擎已初始化')
          return
        }
        try {
          engine = options.createEngine(message)
        } catch (error) {
          replyError(message.id, errorCodeOf(error, 'INIT_FAILED'), errorMessage(error))
          return
        }
        reply(message.id, engine.stats())
        pushStatus()
        return
      }
      case 'shutdown': {
        const stats = engine?.stats()
        try {
          engine?.shutdown()
        } finally {
          reply(message.id, stats ?? null)
          disposed = true
          options.onShutdown?.()
        }
        return
      }
      default:
        break
    }

    if (!engine) {
      replyError(message.id, 'NOT_INITIALIZED', '索引引擎尚未初始化')
      return
    }

    try {
      switch (message.type) {
        case 'sync':
          reply(
            message.id,
            engine.syncSessions(message.sessions.map((session) => session.id)),
          )
          break
        case 'touch':
          reply(message.id, engine.touch(message.sessionIds))
          break
        case 'remove':
          reply(message.id, engine.remove(message.sessionIds))
          break
        case 'query':
          reply(
            message.id,
            engine.query({
              query: message.query,
              options: message.options,
              sessions: message.sessions,
            }),
          )
          break
        case 'usageQuery':
          reply(message.id, engine.usageSummary(message.query, message.labels))
          break
        case 'rebuild':
          reply(
            message.id,
            engine.rebuild(
              message.key && message.keyId
                ? { key: message.key, keyId: message.keyId }
                : undefined,
            ),
          )
          break
        case 'status':
          reply(message.id, engine.stats())
          break
      }
      pushStatus()
      scheduleDrain()
    } catch (error) {
      const fallback =
        message.type === 'usageQuery'
          ? 'USAGE_INDEX_UNAVAILABLE'
          : message.type === 'query'
            ? 'QUERY_FAILED'
            : 'INDEX_FAILED'
      replyError(message.id, errorCodeOf(error, fallback), errorMessage(error))
      pushStatus()
    }
  }

  return { handle }
}
