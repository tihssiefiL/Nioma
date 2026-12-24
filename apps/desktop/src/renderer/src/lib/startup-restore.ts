import {
  isSelectionRestore,
  sessionScopeOf,
  type ProjectInfo,
  type SelectionRestore,
  type SessionInfo,
  type SessionMode,
  type UiBootstrap,
} from '@nioma/protocol'

/**
 * 启动时恢复「上次看的视图」。
 *
 * 记忆本身由主进程落在 `ui.json`（见 UiPrefsStore），preload 在首帧之前同步带下来，
 * 所以这里读到的就是磁盘上的真实值。恢复只做一件事：把用户上次停留的项目/会话
 * 重新选中。它不保证一定命中——项目可能已被移除、会话可能已被删除、也可能被归档——
 * 每个消费方都必须能回落到原有默认规则（第一个未归档项目 / 最新一条会话）。
 */
let cached: SelectionRestore | null | undefined

/** preload 首帧带下来的视图记忆；没有 preload（测试、浏览器预览）时为 null。 */
export function startupSelection(): SelectionRestore | null {
  if (cached !== undefined) return cached
  const bootstrap: UiBootstrap | undefined =
    typeof window === 'undefined' ? undefined : window.nioma?.ui?.bootstrap?.()
  // 存储里可能是旧版本或被改坏的形状，认不出来就当作没有记忆。
  cached = isSelectionRestore(bootstrap?.selection) ? bootstrap.selection : null
  return cached
}

/**
 * 恢复项目：记忆里的项目还在列表里就选它，否则返回 null 交给默认规则。
 *
 * 已归档的项目仍然可以恢复：归档只是把行收进另一个视图，不是把用户正在看的东西
 * 关掉（与会话列表对“当前项目被归档”的处理保持一致）。
 */
export function resolveRestoredProject(
  selection: SelectionRestore | null,
  projects: readonly ProjectInfo[],
): string | null {
  const id = selection?.projectId
  if (!id) return null
  return projects.some((project) => project.id === id) ? id : null
}

/**
 * 恢复会话。
 *
 * 顺序：记忆里的会话 → 项目记录上的 `lastSessionId`（该项目最后一次新建的会话）。
 * 后者是给「还没有记忆」的场景兜底的升级路径（老用户第一次带新版本启动），
 * 它只是一个粗粒度提示，所以排在真正的记忆之后。
 *
 * 命中必须同时满足作用域（同一个模式、Agent 会话属于当前项目）：否则说明那个会话
 * 已经不在当前视图里，交给调用方回落到最新一条。
 */
export function resolveRestoredSession(options: {
  selection: SelectionRestore | null
  /** 当前作用域下的会话（调用方传 groupSessions 的 visible）。 */
  sessions: readonly SessionInfo[]
  scope: { mode: SessionMode; projectId: string | null }
  /** 项目记录上的 `lastSessionId`；Chat 标签没有项目，不传。 */
  lastSessionId?: string
}): string | null {
  const { selection, sessions, scope, lastSessionId } = options

  // 每个标签各自记住自己的会话（`sessionByMode`）；旧记录没有这个字段，
  // 回落到单一的 `sessionId`，最后才是项目上的 lastSessionId 兵底。
  const remembered = selection?.sessionByMode?.[scope.mode] ?? null
  for (const candidate of [remembered, selection?.sessionId, lastSessionId]) {
    if (!candidate) continue
    const hit = sessions.find((session) => session.id === candidate)
    if (!hit) continue
    // `sessions` 已经被作用域过滤过；再做一次同口径校对，防止调用方传错列表。
    if (scope.mode === 'chat' && sessionScopeOf(hit) !== 'general') continue
    if (scope.mode === 'agent' && hit.projectId !== scope.projectId) continue
    return hit.id
  }

  return null
}
