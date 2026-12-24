import type { RemoteSessionSearchItem, RemoteSessionSearchResult } from '@nioma/protocol'
import type { SessionScope } from '@nioma/protocol'
import { remoteSessionVisibility, type RemoteSessionCandidate } from './remote-session-scope'

/** 一条已落盘命中的最小信息（来自 session-search 的搜索函数）。 */
export interface RemoteSearchHitInput {
  sessionId: string
  sessionTitle: string
  turnId?: string
  field: string
  snippet: string
}

export interface RemoteSearchSession extends RemoteSessionCandidate {
  workerTaskId?: string
  archived?: boolean
  updatedAt: number
}

export interface RemoteSearchInput {
  hits: RemoteSearchHitInput[]
  sessions: ReadonlyMap<string, RemoteSearchSession>
  projectIds: ReadonlySet<string>
  scope?: SessionScope | undefined
  projectId?: string | undefined
  archived: 'active' | 'archived' | 'all'
  includeGeneral: boolean
  offset: number
  limit: number
  now: number
}

const ARCHIVE_AFTER_MS = 30 * 24 * 60 * 60 * 1000

/**
 * 把电脑端搜索命中过滤成手机可见结果：
 *
 * - 与列表/详情同一套可见性判定（排除分析流程、受限子会话、未知项目）；
 * - 旧手机不传 includeGeneral 时不返回通用会话的结果；
 * - 按当前标签范围、项目与归档状态过滤（归档与桌面同一 30 天规则）；
 * - 命中摘要截断，不返回本地路径或完整正文。
 */
export function buildRemoteSearchResult(input: RemoteSearchInput): RemoteSessionSearchResult {
  const items: RemoteSessionSearchItem[] = []
  const seen = new Set<string>()
  for (const hit of input.hits) {
    const session = input.sessions.get(hit.sessionId)
    if (!session || session.workerTaskId) continue
    const scope = remoteSessionVisibility(session, input.projectIds)
    if (scope === null) continue
    if (scope === 'general' && !input.includeGeneral) continue
    if (input.scope && scope !== input.scope) continue
    if (input.projectId && session.projectId !== input.projectId) continue
    const archived =
      session.archived === true ||
      (session.archived === undefined && input.now - session.updatedAt >= ARCHIVE_AFTER_MS)
    if (input.archived === 'active' && archived) continue
    if (input.archived === 'archived' && !archived) continue
    const key = `${hit.sessionId}:${hit.turnId ?? ''}:${hit.field}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({
      sessionId: hit.sessionId,
      title: hit.sessionTitle,
      scope,
      projectId: session.projectId,
      ...(hit.turnId ? { turnId: hit.turnId } : {}),
      snippet: hit.snippet.replace(/\s+/g, ' ').slice(0, 240),
      updatedAt: session.updatedAt,
      ...(session.archived !== undefined ? { archived: session.archived } : {}),
    })
  }
  const page = items.slice(input.offset, input.offset + input.limit)
  const next = input.offset + input.limit < items.length ? String(input.offset + input.limit) : undefined
  return { items: page, ...(next ? { nextCursor: next } : {}) }
}
