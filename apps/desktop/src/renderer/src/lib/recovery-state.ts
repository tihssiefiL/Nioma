import {
  recoveryAvailabilityForTurns,
  type RecoveryTurnLike,
  type TurnRecoveryState,
} from '@nioma/protocol'
import type { ChatMessage } from '../atoms/chat-atoms'

/**
 * 从聊天状态还原当前分支轮次（仅作为 preload 未提供 recoveryState 时的兜底；
 * 正常链路以主进程 RECOVERY_STATE 为准，并共享协议层 recoveryAvailabilityForTurns）。
 */
export function recoveryTurnsFromMessages(messages: readonly ChatMessage[]): RecoveryTurnLike[] {
  const order: string[] = []
  const byId = new Map<string, RecoveryTurnLike>()
  for (const message of messages) {
    const id = message.turnId
    if (!id) continue
    if (!byId.has(id)) {
      order.push(id)
      byId.set(id, {
        id,
        status: message.role === 'user' ? 'running' : message.status,
      })
    }
    if (message.role !== 'assistant') continue
    byId.set(id, {
      id,
      ...(message.status !== undefined ? { status: message.status } : {}),
      text: message.text,
      ...(message.error ? { error: message.error } : {}),
    })
  }
  return order.map((id) => byId.get(id)!)
}

export function recoveryStateFromMessages(
  sessionId: string,
  messages: readonly ChatMessage[],
): TurnRecoveryState {
  return {
    sessionId,
    ...recoveryAvailabilityForTurns(recoveryTurnsFromMessages(messages)),
  }
}
