/**
 * 可重建搜索索引与用量索引的协议（P1，独立于 SQLite 实现）。
 *
 * 索引库只是 `events.jsonl` / `usage-ledger.jsonl` 的派生缓存：任何状态都可以
 * 整库删掉重建。检索与统计结果仍走现有 `SessionSearchResult` / `UsageSummary`
 * 形状（本文件不改它们），调用方无需感知索引是否存在；这里只放索引自身的
 * 状态、IPC 通道与错误分类。
 */

export const SEARCH_INDEX_STATES = [
  'disabled',
  'starting',
  'ready',
  'degraded',
  'unavailable',
] as const

export type SearchIndexState = (typeof SEARCH_INDEX_STATES)[number]

/**
 * 不可用 / 降级的内部原因分类。与用户可见的协议错误码（`lastErrorCode`）
 * 分开：原因码说明是哪一步失败，错误码是 `ERROR_CODES` 里的稳定文本。
 */
export const SEARCH_INDEX_REASON_CODES = [
  /** 系统保护（钥匙串 / DPAPI / 密钥环）不可用，含 Linux basic_text。 */
  'PROTECTION_UNAVAILABLE',
  /** 已有索引密文库但索引密钥缺失或解包失败；原文件保留。 */
  'KEY_MISSING',
  /** 密钥打不开库（错误密钥或库损坏）；原文件保留，需显式重建。 */
  'KEY_OR_CORRUPT',
  /** 驱动 / SQLCipher 模式 / FTS5-trigram 能力探测失败；不会生成明文库。 */
  'DRIVER_UNAVAILABLE',
  /** 打开或初始化索引库失败（非密钥原因）。 */
  'INIT_FAILED',
  /** worker 线程异常退出或崩溃。 */
  'WORKER_EXITED',
  /** 查询请求超时，本次已回退扫描。 */
  'QUERY_TIMEOUT',
  /** 显式重建失败。 */
  'REBUILD_FAILED',
] as const

export type SearchIndexReasonCode = (typeof SEARCH_INDEX_REASON_CODES)[number]

export const SEARCH_INDEX_IPC = {
  STATUS: 'search-index:status',
  /** 显式重建：轮换索引密钥并删除旧库重扫（只在用户确认后触发）。 */
  REBUILD: 'search-index:rebuild',
} as const

export type SearchIndexIpcChannel = (typeof SEARCH_INDEX_IPC)[keyof typeof SEARCH_INDEX_IPC]

export const SEARCH_INDEX_PUSH = {
  STATUS: 'search-index:status',
} as const

export type SearchIndexPushChannel = (typeof SEARCH_INDEX_PUSH)[keyof typeof SEARCH_INDEX_PUSH]

export interface SearchIndexUsageStatus {
  /** 用量账本已消费到的字节偏移（行边界）。 */
  processedOffset: number
  /** 索引中的用量行数（与账本可解析行一一对应）。 */
  entries: number
  /** 最近一次用量同步时间。 */
  lastSyncAt?: number
}

/** worker 汇报的索引统计；主进程再叠加 state / 原因码 / 错误码。 */
export interface SearchIndexStats {
  /** 已索引且来源版本匹配的会话数。 */
  indexedSessions: number
  /** 已知过期、等待重建的会话数。 */
  staleSessions: number
  /** 待处理的索引任务数。 */
  pendingJobs: number
  /** 最近一次成功写入会话索引的时间。 */
  lastIndexedAt?: number
  usage?: SearchIndexUsageStatus
}

export interface SearchIndexStatus extends SearchIndexStats {
  state: SearchIndexState
  reasonCode?: SearchIndexReasonCode
  /** 最近一次失败对应的协议错误码（`ERROR_CODES` 的 key）；成功后可保留作诊断。 */
  lastErrorCode?: string
}
