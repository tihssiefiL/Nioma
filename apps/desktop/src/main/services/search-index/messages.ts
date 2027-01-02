import type { SearchIndexStats, SessionSearchResult, UsageQuery, UsageSummary } from '@nioma/protocol'
import type { SessionDescriptor } from '../session-search-core'

/**
 * 主进程 ↔ 索引 worker 的消息协议（`worker_threads` postMessage）。
 *
 * 约束：
 * - 主进程从不 import 数据库驱动、不打开索引库；密钥只装在这两条消息里
 *   （init / rebuild）以 `Uint8Array` 传递，worker 内不落盘、不写日志。
 * - 每个请求带 `id`，响应带同一 `id`；worker 串行处理，按批次让出给查询。
 * - 状态推送（`type: 'status'`）不带 id，节流后只在统计变化时发送。
 */

export interface WorkerDiagnostics {
  /** worker 线程 isolate 堆（字节）。 */
  heapUsed: number
  heapTotal: number
  /** 进程级参考值（字节），在 worker 线程读取。 */
  external: number
  arrayBuffers: number
  rss: number
  sqlitePages?: number
  sqlitePageSize?: number
  sqliteCachePages?: number
}

export function isWorkerDiagnostics(value: unknown): value is WorkerDiagnostics {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (!['heapUsed', 'heapTotal', 'external', 'arrayBuffers', 'rss'].every(
    (key) => typeof record[key] === 'number' && Number.isFinite(record[key]) && (record[key] as number) >= 0,
  )) return false
  return ['sqlitePages', 'sqlitePageSize', 'sqliteCachePages'].every((key) => {
    const value = record[key]
    return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
  })
}

export interface QueryOptions {
  limit?: number
  perSessionLimit?: number
}

export interface UsageLabels {
  channels: ReadonlyArray<{ id: string; label: string }>
  projects: ReadonlyArray<{ id: string; name: string }>
}

export interface EncryptedSessionSourceInit {
  kind: 'encrypted-append'
  /** 加密实验根目录（包含 keys/ 与 sessions/）。 */
  rootDir: string
}

export interface InitRequest {
  id: number
  type: 'init'
  dbPath: string
  key: Uint8Array
  keyId: string
  sessionsDir: string
  ledgerPath: string
  /** 可选：覆盖引擎默认批预算（会话数 / 文本字节 / 单批耗时）。 */
  batchLimits?: { maxSessions?: number; maxTextBytes?: number; maxDurationMs?: number }
  /**
   * 会话来源（第十九轮）：缺省读取明文 events.jsonl；加密模式由 worker 只读
   * 打开加密日志，不落盘明文副本，也不接收业务主密钥。
   */
  sessionSource?: EncryptedSessionSourceInit
}

export type MainToWorker =
  | InitRequest
  | { id: number; type: 'sync'; sessions: Array<{ id: string }> }
  | { id: number; type: 'touch'; sessionIds: string[] }
  | { id: number; type: 'remove'; sessionIds: string[] }
  | { id: number; type: 'query'; query: string; options: QueryOptions; sessions: SessionDescriptor[] }
  | { id: number; type: 'usageQuery'; query: UsageQuery; labels: UsageLabels }
  | { id: number; type: 'rebuild'; key?: Uint8Array; keyId?: string }
  | { id: number; type: 'shutdown' }
  | { id: number; type: 'status' }
  | { id: number; type: 'diagnostics' }

export type WorkerResult = SessionSearchResult | UsageSummary | SearchIndexStats | WorkerDiagnostics | null

export type WorkerToMain =
  | { id: number; ok: true; result?: WorkerResult }
  | { id: number; ok: false; errorCode: string; message: string }
  | { type: 'status'; stats: SearchIndexStats; lastErrorCode?: string }

export type WorkerStatusMessage = Extract<WorkerToMain, { type: 'status' }>
export type WorkerResponse = Extract<WorkerToMain, { id: number }>

export function isWorkerStatusMessage(message: unknown): message is WorkerStatusMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'status' &&
    typeof (message as { stats?: unknown }).stats === 'object'
  )
}

export function isWorkerResponse(message: unknown): message is WorkerResponse {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof (message as { id?: unknown }).id === 'number'
  )
}
