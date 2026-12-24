import { sessionScopeOf } from '@nioma/protocol'
import type { ChildWriteScope } from '@nioma/protocol'
import type { SessionFlow, SessionMode, SessionOrigin, SessionScope } from '@nioma/protocol'
import type { RemoteToolsLockedReason } from '@nioma/protocol'

/** 判定远端可见性所需的会话字段（ProjectSessionStore 的原始记录即可满足）。 */
export interface RemoteSessionCandidate {
  id: string
  projectId: string
  mode: SessionMode
  scope?: SessionScope
  flow?: SessionFlow
  origin?: SessionOrigin
  childWriteScope?: ChildWriteScope
}

export type RemoteSessionScopeKind = 'project' | 'general'

/**
 * 统一的远端会话判定：列表、详情、发送、停止、管理操作、附件、交互与通知都走这里。
 *
 * - 持续排除分析流程、受限子会话（`childWriteScope`）与委派子会话（`origin === 'child'`）；
 * - `general` 必须是空 projectId（矛盾组合直接拒绝，空 projectId 本身也不能证明是 general）；
 * - `project` 必须是仍存在的已登记项目。
 *
 * 返回 null 表示该会话对手机不可见（与桌面自己看得到的范围无关）。
 */
export function remoteSessionVisibility(
  session: RemoteSessionCandidate,
  projectIds: ReadonlySet<string>,
): RemoteSessionScopeKind | null {
  if (session.flow) return null
  if (session.childWriteScope) return null
  if (session.origin === 'child') return null
  const scope = sessionScopeOf(session)
  if (scope === 'general') {
    // 空 projectId 本身不证明是 general：只有显式 general 记录且确实没有项目才算。
    if (session.projectId !== '') return null
    if (session.mode !== 'agent' && session.mode !== 'chat') return null
    return 'general'
  }
  if (session.mode !== 'agent') return null
  if (!session.projectId || !projectIds.has(session.projectId)) return null
  return 'project'
}

/**
 * 工具开关被锁定的原因：运行中、停在一个待处理交互（审批 / 提问 / 方案）上，
 * 或队列里还有未发出的消息（含已暂停的队列——排队已按旧快照入队）。
 */
export function remoteToolsLockedReason(input: {
  running: boolean
  pendingInteraction: boolean
  queued?: boolean
}): RemoteToolsLockedReason | undefined {
  if (input.running) return 'running'
  if (input.pendingInteraction) return 'pending'
  if (input.queued) return 'queued'
  return undefined
}
