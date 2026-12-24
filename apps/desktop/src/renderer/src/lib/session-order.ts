import { sessionScopeOf, type SessionInfo, type SessionMode } from '@nioma/protocol'
import { isArchivedSession } from './relative-time'

/**
 * 一个会话是否属于当前标签的作用域。
 *
 * 按 `sessionScopeOf` 分类，标签与底层 `mode` 解耦（A3）：
 * - Chat 标签：所有 general 会话——通用助手（mode=agent, tools=auto/off）与
 *   历史纯对话（mode=chat）都在这里；
 * - Agent 标签：当前选中项目的项目会话（scope=project 且 projectId 命中）。
 */
export function sessionInScope(
  session: SessionInfo,
  scope: { mode: SessionMode; projectId: string | null },
): boolean {
  if (scope.mode === 'chat') return sessionScopeOf(session) === 'general'
  return sessionScopeOf(session) === 'project' && session.projectId === scope.projectId
}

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
  // Chat 标签列所有 general 会话，Agent 标签只列当前项目的会话。
  const visible = sessions.filter((session) => sessionInScope(session, scope))

  const recent: SessionInfo[] = []
  const archived: SessionInfo[] = []

  const byId = new Map(visible.map((session) => [session.id, session]))
  for (const session of visible) {
    if (isArchivedInTree(session, byId, now)) archived.push(session)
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
 * 一个会话最终的归档归属：子会话跟随父会话。
 *
 * 派发出来的子会话只是父会话的一次拆解，它自己的活动时间也常常比父会话新（子会话
 * 跑完不再回写父会话）。如果两边各自按时间判，就会出现「父会话在归档组、子会话却在
 * 最近列表顶端」的错位：读起来像两条无关的对话，而子会话脱离了父会话本就无从理解。
 * 所以子会话自己没有明确决定（`archived` 缺省）时，直接采用父会话的结果——包括父会话
 * 按 30 天规则自动归档的情况；取消归档后也跟着回来。
 *
 * 明确设过归档 / 取消归档的子会话保留自己的判断：那是用户或流程对「这一条」的决定
 * （例如被新一轮结论取代的专家子会话会被主动归档），不该被父会话覆盖。分叉不参与
 * 跟随，它是平级的另一条对话。
 */
function isArchivedInTree(
  session: SessionInfo,
  byId: ReadonlyMap<string, SessionInfo>,
  now: number,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (session.archived === true) return true
  if (session.archived === false) return false
  const parent =
    session.origin === 'child' && session.parentSessionId
      ? byId.get(session.parentSessionId)
      : undefined
  // 父会话不在本次可见范围（别的项目 / 已删除）或链条成环时，回到自己的规则。
  if (!parent || seen.has(parent.id)) return isArchivedSession(session, now)
  return isArchivedInTree(parent, byId, now, new Set(seen).add(session.id))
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

/**
 * 计算侧栏真正要显示的行：先按「默认收起」算折叠，再保留正在查看的子会话。
 *
 * `expandedParents` 记的是**用户主动展开过**的父会话，不是收起的那些。默认收起
 * 与默认展开只差一次取反，但语义必须定死在一边：存「收起」集合时，新增的父会话
 * 会默认展开，用户永远得到一份越来越长的列表。
 *
 * 三条规则：
 * - 只折叠 `origin === 'child'` 且有父会话的行；分叉（fork）是平级，不跟着收；
 * - 正在查看的子会话永不被隐藏，否则用户点着它、列表却把它藏了；
 * - 父会话不在当前列表时子会话保留原位，与 {@link nestChildren} 的兜底一致。
 */
export function visibleSessionRows(
  list: readonly SessionInfo[],
  expandedParents: ReadonlySet<string>,
  activeSessionId?: string | null,
): SessionInfo[] {
  const parentsWithChildren = new Set<string>()
  for (const session of list) {
    if (session.origin === 'child' && session.parentSessionId) {
      parentsWithChildren.add(session.parentSessionId)
    }
  }

  return list.filter((session) => {
    if (session.origin !== 'child' || !session.parentSessionId) return true
    if (session.id === activeSessionId) return true
    // 父会话本身不在列表里时无从收起它，子会话保持原位。
    if (!parentsWithChildren.has(session.parentSessionId)) return true
    return expandedParents.has(session.parentSessionId)
  })
}

/** 收起的含义只有展示层关心：这里只回答「这个父会话有几个直接子会话」。 */
export function countChildrenByParent(list: readonly SessionInfo[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const session of list) {
    if (session.origin !== 'child' || !session.parentSessionId) continue
    counts.set(session.parentSessionId, (counts.get(session.parentSessionId) ?? 0) + 1)
  }
  return counts
}

/**
 * 名下还有在跑的子会话的父会话。
 *
 * 侧栏用它回答一个具体问题：用户正看着的父会话，此刻是不是「看起来什么都没发生」。
 * 咨询与派发都跑在子会话里，父会话那阵子甚至还没有 run；子会话默认收起，不自动
 * 展开这一层，用户就只能看到一个安静的空会话。
 */
export function parentsWithBusyChildren(
  list: readonly SessionInfo[],
  isBusy: (sessionId: string) => boolean,
): Set<string> {
  const parents = new Set<string>()
  for (const session of list) {
    if (session.origin !== 'child' || !session.parentSessionId) continue
    if (isBusy(session.id)) parents.add(session.parentSessionId)
  }
  return parents
}
