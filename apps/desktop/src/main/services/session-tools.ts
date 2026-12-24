import { describeError, sessionScopeOf } from '@nioma/protocol'
import type { SessionInfo, SessionToolMode } from '@nioma/protocol'
import type { InteractionBroker } from './interaction-broker'
import type { ProjectSessionStore } from './project-session-store'
import type { SessionDirGrantService } from './session-dir-grants'

/**
 * 通用会话工具开关的共用实现：桌面渲染层（`session:setTools`）与远控（`sessions/setTools`）
 * 走同一套校验与副作用，不各自判断一次。
 */
export interface GeneralToolsServiceDeps {
  store: ProjectSessionStore
  interactions?: InteractionBroker
  sessionDirGrants?: SessionDirGrantService
  isRunning?: (sessionId: string) => boolean
  /** 会话排队里是否还有未发出的消息（含暂停状态）：与运行中/待交互一样禁止切换。 */
  hasQueued?: (sessionId: string) => boolean
  /** 会话更新后的广播（桌面窗口）；手机端由远端服务自行唤醒长轮询。 */
  onUpdated?: (session: SessionInfo) => void
}

export interface SetGeneralToolsOptions {
  /** 期望的当前值（远端并发保护）：与宿主实际状态不一致时拒绝写入。 */
  expectedTools?: SessionToolMode
}

/** 会话是否停在某个待处理交互上（审批 / 提问 / 方案）。 */
export function hasPendingInteraction(interactions: InteractionBroker | undefined, sessionId: string): boolean {
  if (!interactions) return false
  return interactions.listPending().some((item) => {
    if (item.kind === 'approval') return item.approval.sessionId === sessionId
    if (item.kind === 'ask_user') return item.askUser.sessionId === sessionId
    return item.plan.sessionId === sessionId
  })
}

/** 通用会话当前生效的工具开关（旧纯对话视为 off）。 */
export function currentToolsOf(session: Pick<SessionInfo, 'mode' | 'tools'>): SessionToolMode {
  if (session.mode === 'chat') return 'off'
  return session.tools === 'off' ? 'off' : 'auto'
}

export function setGeneralTools(
  deps: GeneralToolsServiceDeps,
  sessionId: unknown,
  value: unknown,
  options: SetGeneralToolsOptions = {},
): SessionInfo {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
  const session = deps.store.getSession(sessionId)
  if (!session) throw new Error('会话不存在，请刷新会话列表')
  // 通用会话（Chat 标签）都可以切换：旧纯对话（mode=chat）重新开启工具时
  // 会被提升为 general + agent，沿用同一会话与历史。
  if (sessionScopeOf(session) !== 'general') {
    throw new Error(describeError('CAPABILITY_UNAVAILABLE', '只有通用会话可以切换工具开关'))
  }
  if (value !== 'auto' && value !== 'off') {
    throw new Error(describeError('SCOPE_INVALID', '工具开关'))
  }
  const current = currentToolsOf(session)
  if (options.expectedTools !== undefined && options.expectedTools !== current) {
    throw new Error(describeError('REMOTE_STATE_CHANGED'))
  }
  // 幂等：目标值已经生效时不再写入，也不重复撤销授权。
  if (current === value) return session
  // 运行中、有待审批交互时拒绝：这一轮已经按旧快照在跑，中途切换只会让
  // 界面与实际行为不一致。下一轮才会快照新值。
  if (
    deps.isRunning?.(sessionId) ||
    hasPendingInteraction(deps.interactions, sessionId) ||
    deps.hasQueued?.(sessionId) === true
  ) {
    throw new Error(describeError('SESSION_BUSY', '当前轮次结束或处理完弹窗、排队后再切换'))
  }
  if (value === 'off') {
    // 关掉工具 = 撤销本轮/本会话的临时目录授权与未使用的执行许可；
    // 重新打开时这些许可不会复活，需要重新申请。
    deps.interactions?.clearSession(sessionId)
    deps.sessionDirGrants?.revokeSession(sessionId)
  }
  const updated = deps.store.updateSession(sessionId, {
    tools: value,
    // 旧纯对话（mode=chat）默认关闭工具；重新开启时升级为通用助手（agent），
    // 否则运行时仍按 chat 分支零工具处理。
    ...(value === 'auto' && session.mode === 'chat' ? { mode: 'agent' as const } : {}),
  })
  deps.onUpdated?.(updated)
  return updated
}
