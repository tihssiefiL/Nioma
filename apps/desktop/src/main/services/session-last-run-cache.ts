import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { SESSION_FORMAT_VERSION } from '@nioma/protocol'

/** 与《远程》恢复使用的最后轮次信息同形：只关心 id 与持久化状态。 */
export interface LastRunCacheTurn {
  id: string
  status: 'done' | 'stopped' | 'failed' | 'interrupted'
}

export const LAST_RUN_CACHE_VERSION = 1

/**
 * 会话最后轮次的派生缓存（明文存储）。
 *
 * `visible` 与 `seen` 精确复刻 `foldSessionEvents` 的可见分支语义：`turn/branch`
 * 截断 `visible`，`turn/start` 只在该 turnId 从未出现过时追加。缓存只保存轮次
 * id 与状态，不保存正文，所以启动读取成本与会话历史字节数脱钩。
 */
export interface LastRunCacheEntry {
  version: typeof LAST_RUN_CACHE_VERSION
  /** 缓存对应的日志格式版本；升级迁移语义变化时旧缓存失效。 */
  sessionFormatVersion: number
  logSize: number
  mtimeMs: number
  ino: number
  seen: string[]
  visible: LastRunCacheTurn[]
}

const STATUSES: readonly LastRunCacheTurn['status'][] = ['done', 'stopped', 'failed', 'interrupted']

function isStatus(value: unknown): value is LastRunCacheTurn['status'] {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value)
}

/** 从完整折叠出来的轮次（`readSession().turns`）构造缓存条目。 */
export function cacheFromTurns(
  turns: ReadonlyArray<{ id: string; status: LastRunCacheTurn['status'] }>,
  stat: Pick<Stats, 'size' | 'mtimeMs' | 'ino'>,
): LastRunCacheEntry {
  const visible: LastRunCacheTurn[] = []
  for (const turn of turns) {
    if (typeof turn.id !== 'string' || !turn.id) continue
    if (!isStatus(turn.status)) continue
    visible.push({ id: turn.id, status: turn.status })
  }
  return {
    version: LAST_RUN_CACHE_VERSION,
    sessionFormatVersion: SESSION_FORMAT_VERSION,
    logSize: stat.size,
    mtimeMs: stat.mtimeMs,
    ino: typeof stat.ino === 'number' ? stat.ino : 0,
    seen: visible.map((turn) => turn.id),
    visible,
  }
}

/** 日志文件自缓存建立后没有被改写（大小、mtime、inode 均一致）。 */
export function lastRunCacheMatches(
  entry: LastRunCacheEntry,
  stat: Pick<Stats, 'size' | 'mtimeMs' | 'ino'>,
): boolean {
  if (entry.logSize !== stat.size || entry.mtimeMs !== stat.mtimeMs) return false
  const cachedIno = entry.ino
  const currentIno = typeof stat.ino === 'number' ? stat.ino : 0
  if (cachedIno !== 0 && currentIno !== 0 && cachedIno !== currentIno) return false
  return true
}

export function lastRunOfVisible(visible: LastRunCacheTurn[]): LastRunCacheTurn | undefined {
  return visible[visible.length - 1]
}

function parseEntry(raw: unknown): LastRunCacheEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (record.version !== LAST_RUN_CACHE_VERSION) return undefined
  if (record.sessionFormatVersion !== SESSION_FORMAT_VERSION) return undefined
  if (typeof record.logSize !== 'number' || !Number.isFinite(record.logSize) || record.logSize < 0) return undefined
  if (typeof record.mtimeMs !== 'number' || !Number.isFinite(record.mtimeMs)) return undefined
  if (typeof record.ino !== 'number' || !Number.isFinite(record.ino)) return undefined
  if (!Array.isArray(record.seen) || !record.seen.every((id) => typeof id === 'string')) return undefined
  if (!Array.isArray(record.visible)) return undefined
  const visible: LastRunCacheTurn[] = []
  for (const item of record.visible) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const turn = item as Record<string, unknown>
    if (typeof turn.id !== 'string' || !turn.id || !isStatus(turn.status)) return undefined
    visible.push({ id: turn.id, status: turn.status })
  }
  return {
    version: LAST_RUN_CACHE_VERSION,
    sessionFormatVersion: SESSION_FORMAT_VERSION,
    logSize: record.logSize,
    mtimeMs: record.mtimeMs,
    ino: record.ino,
    seen: [...(record.seen as string[])],
    visible,
  }
}

/** 读取缓存文件；不存在或任何字段不合法都返回 undefined（调用方回退全量解析）。 */
export function readLastRunCache(path: string): LastRunCacheEntry | undefined {
  if (!existsSync(path)) return undefined
  try {
    return parseEntry(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return undefined
  }
}

/** 原子写入：先写同目录临时文件再重命名，崩溃时最多留下临时文件。 */
export function writeLastRunCache(path: string, entry: LastRunCacheEntry): void {
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, path)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // 临时文件可能尚未创建或已被清理。
    }
    throw error
  }
}

export type LastRunCacheUpdate = 'updated' | 'unchanged' | 'dirty'

/**
 * 按 `foldSessionEvents` 的语义把一条追加事件应用到缓存上。
 *
 * 返回 `dirty` 表示无法安全增量维护（例如终点事件早于起点、字段形状异常），
 * 调用方应删除缓存，待下次启动读取时回退完整解析并重建。
 */
export function applyLastRunEvent(
  entry: LastRunCacheEntry,
  event: { type?: unknown; turnId?: unknown; status?: unknown; fromTurnId?: unknown },
): LastRunCacheUpdate {
  if (event.type === 'turn/start') {
    if (typeof event.turnId !== 'string' || !event.turnId) return 'dirty'
    if (entry.seen.includes(event.turnId)) return 'unchanged'
    entry.seen.push(event.turnId)
    entry.visible.push({ id: event.turnId, status: 'interrupted' })
    return 'updated'
  }
  if (event.type === 'turn/end') {
    if (typeof event.turnId !== 'string' || !event.turnId || !isStatus(event.status)) return 'dirty'
    const existing = entry.visible.find((turn) => turn.id === event.turnId)
    if (!existing) {
      // 已回退隐藏的轮次结束不影响当前分支；从未出现过的轮次则无法增量判定。
      return entry.seen.includes(event.turnId) ? 'unchanged' : 'dirty'
    }
    if (existing.status === event.status) return 'unchanged'
    existing.status = event.status
    return 'updated'
  }
  if (event.type === 'turn/branch') {
    const from = event.fromTurnId
    if (from === null) {
      if (entry.visible.length === 0) return 'unchanged'
      entry.visible = []
      return 'updated'
    }
    if (typeof from !== 'string' || !from) return 'dirty'
    const index = entry.visible.findIndex((turn) => turn.id === from)
    // 目标不在当前分支上时折叠逻辑同样忽略这条分支事件。
    if (index < 0 || index === entry.visible.length - 1) return 'unchanged'
    entry.visible = entry.visible.slice(0, index + 1)
    return 'updated'
  }
  return 'unchanged'
}
