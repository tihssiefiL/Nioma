import type { SessionInfo, SessionMode } from '@nioma/protocol'
import { isArchivedSession } from './relative-time'

/**
 * 侧栏的分组结果。
 *
 * `visible` 保持主进程给的顺序（updatedAt 倒序）：它只用于「当前会话不属于这个
 * 作用域时回落到哪一个」和空态判断。
 */
export interface SessionGroups {
  visible: SessionInfo[]
  /** 最近列表：按最近活动倒序。 */
  recent: SessionInfo[]
  /** 归档组：同样按时间倒序，单独放在下方折叠组里。 */
  archived: SessionInfo[]
}

/**
 * 侧栏的唯一排序：最近活动在前；同毫秒时按 id 兜底，顺序不会抖动。
 *
 * 曾经做过手动排序（拖动），已经移除：会话列表的价值就是「刚聊过的在最上面」，
 * 手动顺序会把这个性质按下去，还要求用户记得自己排过、必要时点「按时间」恢复。
 * 星标保留为纯标记，不参与排序。
 */
export function compareByUpdatedAt(a: SessionInfo, b: SessionInfo): number {
  return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
}

/**
 * 过滤 + 分组 + 排序。纯函数：传什么时间就按什么时间判断归档，不读时钟，
 * 这样单测可以直接构造「40 天前」的会话。
 */
export function groupSessions(
  sessions: readonly SessionInfo[],
  scope: { mode: SessionMode; projectId: string | null },
  now: number,
): SessionGroups {
  // Agent 会话活在项目里：切项目就换一份列表。Chat 会话从不绑项目。
  const visible = sessions.filter((session) =>
    scope.mode === 'agent'
      ? session.mode === 'agent' && session.projectId === scope.projectId
      : session.mode === 'chat',
  )

  const recent: SessionInfo[] = []
  const archived: SessionInfo[] = []

  for (const session of visible) {
    if (isArchivedSession(session, now)) archived.push(session)
    else recent.push(session)
  }

  recent.sort(compareByUpdatedAt)
  archived.sort(compareByUpdatedAt)

  return {
    visible,
    recent: nestChildren(recent),
    archived: nestChildren(archived),
  }
}

/**
 * Put each delegated child right after the session that spawned it.
 *
 * Time order alone would float a freshly created child above its parent, which
 * reads like two unrelated conversations. Forks stay top-level on purpose: they
 * are peers, not children. A child whose parent is not in this list (other
 * group, other project, deleted) simply keeps its own place.
 */
export function nestChildren(list: readonly SessionInfo[]): SessionInfo[] {
  const ids = new Set(list.map((session) => session.id))
  const childrenByParent = new Map<string, SessionInfo[]>()
  const roots: SessionInfo[] = []

  for (const session of list) {
    const parentId = session.parentSessionId
    if (session.origin === 'child' && parentId && ids.has(parentId)) {
      const bucket = childrenByParent.get(parentId) ?? []
      bucket.push(session)
      childrenByParent.set(parentId, bucket)
      continue
    }
    roots.push(session)
  }

  const ordered: SessionInfo[] = []
  for (const root of roots) {
    ordered.push(root)
    for (const child of childrenByParent.get(root.id) ?? []) ordered.push(child)
  }
  return ordered
}
