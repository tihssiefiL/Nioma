import {
  sessionScopeOf,
  type SessionInfo,
  type SessionMode,
  type SessionScope,
  type SessionToolMode,
} from '@nioma/protocol'

/**
 * 标签（Agent / Chat）与会话范围（project / general）的关系。
 *
 * A3 起标签不再等于 `session.mode`：Agent 标签展示项目与当前项目会话，
 * Chat 标签展示所有 general 会话（含 tools=auto 的通用助手与历史纯对话）。
 * 所有「这个会话现在在哪个标签下」「这个标签新建出来是什么范围」的判断都走这里，
 * 组件里不再散落 `mode === 'agent'` 这种把标签当能力的判断。
 */

/** 会话归在哪个标签下：general → Chat，project → Agent。 */
export function tabOfSession(session: Pick<SessionInfo, 'mode' | 'scope'>): SessionMode {
  return sessionScopeOf(session) === 'general' ? 'chat' : 'agent'
}

/** 当前标签还没有会话时，新建出来的会话落在哪个范围。 */
export function scopeOfTab(tab: SessionMode): SessionScope {
  return tab === 'chat' ? 'general' : 'project'
}

/** 当前的会话范围：有会话看会话，没有（空的新对话）看标签。 */
export function scopeInTab(
  session: Pick<SessionInfo, 'mode' | 'scope'> | null | undefined,
  tab: SessionMode,
): SessionScope {
  return session ? sessionScopeOf(session) : scopeOfTab(tab)
}

/**
 * 会话的工具开关值。项目会话恒为 auto；通用会话读 `tools`；旧纯对话（mode=chat）
 * 缺省视为 off（可在本会话重新开启，主进程会把它提升为 agent）。
 */
export function toolsModeOf(
  session: Pick<SessionInfo, 'mode' | 'tools'> | null | undefined,
): SessionToolMode {
  if (!session) return 'auto'
  return session.tools ?? (session.mode === 'chat' ? 'off' : 'auto')
}

/**
 * 会话这一轮是否带工具。
 *
 * 项目会话恒为开启；通用会话看 `tools`（缺省 auto）；旧 chat 记录是 mode=chat，
 * 恒为关闭。还没有会话时按「新会话 = general + agent + auto」算开启。
 */
export function toolsOnFor(
  session: Pick<SessionInfo, 'mode' | 'tools'> | null | undefined,
): boolean {
  if (!session) return true
  return session.mode === 'agent' && toolsModeOf(session) !== 'off'
}
