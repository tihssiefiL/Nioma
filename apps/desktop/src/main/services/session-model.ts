import { describeError, pickChannelModel } from '@nioma/protocol'
import type { SessionInfo } from '@nioma/protocol'
import type { ChannelService } from './channel-service'
import type { InteractionBroker } from './interaction-broker'
import type { ProjectSessionStore } from './project-session-store'
import { hasPendingInteraction } from './session-tools'

/**
 * 会话模型切换（桌面 Composer 的 ModelSelector / `session:setChannel` 与远控
 * `sessions/setModel` 共用同一套校验）。
 *
 * 运行中、待审批（审批 / 提问 / 方案）或队列里还有未发出的消息（含已暂停队列）时
 * 禁止切换：排队与进行中的轮次都已按旧模型快照在跑/入队，中途切换只会让界面与实际
 * 行为不一致。桌面与远控必须走这里，避免两端口径不同。
 */
export interface SessionModelServiceDeps {
  store: ProjectSessionStore
  channelService: Pick<ChannelService, 'list'>
  interactions?: InteractionBroker
  isRunning?: (sessionId: string) => boolean
  /** 排队里还有未发出的消息（含已暂停队列）。 */
  hasQueued?: (sessionId: string) => boolean
}

export interface SessionModelChange {
  channelId: unknown
  modelId?: unknown
  /** 期望的当前值（远端并发保护）：不一致时拒绝写入。 */
  expectedChannelId?: unknown
  expectedModelId?: unknown
  /** true：模型不在渠道里直接拒绝（不静默回退到渠道首模型）。 */
  strict?: boolean
}

/** 当前是否禁止切换模型：运行中 / 待审批 / 排队中（含暂停队列）。 */
export function sessionModelLockedReason(
  deps: Pick<SessionModelServiceDeps, 'interactions' | 'isRunning' | 'hasQueued'>,
  sessionId: string,
): 'running' | 'pending' | 'queued' | undefined {
  if (deps.isRunning?.(sessionId) === true) return 'running'
  if (hasPendingInteraction(deps.interactions, sessionId)) return 'pending'
  if (deps.hasQueued?.(sessionId) === true) return 'queued'
  return undefined
}

export function setSessionModel(
  deps: SessionModelServiceDeps,
  sessionId: unknown,
  change: SessionModelChange,
): SessionInfo {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
  const session = deps.store.getSession(sessionId)
  if (!session) throw new Error('会话不存在，请刷新会话列表')
  // 运行中 / 待审批 / 有排队消息（含暂停）：都不允许切换模型。
  if (sessionModelLockedReason(deps, sessionId) !== undefined) {
    throw new Error(describeError('SESSION_BUSY', '当前轮次结束、处理完弹窗或排队后再切换模型'))
  }
  if (change.expectedChannelId !== undefined && change.expectedChannelId !== session.channelId) {
    throw new Error(describeError('REMOTE_STATE_CHANGED'))
  }
  if (change.expectedModelId !== undefined && change.expectedModelId !== session.modelId) {
    throw new Error(describeError('REMOTE_STATE_CHANGED'))
  }
  if (typeof change.channelId !== 'string' || !change.channelId) throw new Error('模型渠道 ID 无效')
  const channel = deps.channelService.list().find((item) => item.id === change.channelId)
  if (!channel) throw new Error('模型渠道不存在，请刷新后重试')
  if (channel.models.length === 0) throw new Error('该渠道还没有添加模型，请先在设置里补充')
  const requestedModel = typeof change.modelId === 'string' ? change.modelId : undefined
  if (change.strict && requestedModel !== undefined && !channel.models.includes(requestedModel)) {
    throw new Error(describeError('REMOTE_STATE_CHANGED', '所选模型已不可用，请刷新后重试'))
  }
  // A model that is no longer part of the channel falls back to its first one
  // instead of leaving the session pointing at something unrunnable.
  const nextModel = pickChannelModel(channel.models, requestedModel)
  // The runtime snapshots its channel when a run starts. Persisting the
  // selection here therefore changes the next run, never the active one.
  return deps.store.updateSession(sessionId, { channelId: channel.id, modelId: nextModel })
}
