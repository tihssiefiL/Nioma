/**
 * 中断轮次的恢复资格判定（第二十一轮收尾）。
 *
 * 主进程的 continueTurn / RECOVERY_STATE 与渲染层兜底展示共用这一份纯函数语义，
 * 避免“Renderer 显示继续按钮、主进程却拒绝”的不一致。只看当前分支的真实轮次顺序，
 * 不依赖渲染窗口或最后一条可见消息。
 */
import { deriveTurnError, type RunErrorInfo } from './run-error'

export interface RecoveryTurnLike {
  id: string
  status?: string
  text?: string
  error?: RunErrorInfo
}

export type RecoveryEligibility =
  | { ok: true; error: RunErrorInfo }
  | { ok: false; reason: string; code: 'RUN_RECOVERY_UNAVAILABLE' }

export interface RecoveryAvailabilitySnapshot {
  lastTurnId: string | null
  eligibleTurnId: string | null
  unavailableReasons: Record<string, string>
}

/** 从结构化错误判断轮次是否适合提供“继续任务”（旧 RUN_FAILED 文本兼容推导）。 */
export function resolveTurnError(
  turn: Pick<RecoveryTurnLike, 'status' | 'text' | 'error'>,
): RunErrorInfo | undefined {
  return deriveTurnError({
    ...(turn.status !== undefined ? { status: turn.status } : {}),
    ...(turn.text !== undefined ? { text: turn.text } : {}),
    ...(turn.error ? { error: turn.error } : {}),
  })
}

export function recoveryEligibilityForTurns(
  turn: RecoveryTurnLike,
  turns: readonly RecoveryTurnLike[],
): RecoveryEligibility {
  const error = resolveTurnError(turn)
  if (!error) {
    return { ok: false, reason: '该轮次没有可恢复的中断错误', code: 'RUN_RECOVERY_UNAVAILABLE' }
  }
  if (!error.resumable) {
    return {
      ok: false,
      reason: '该中断原因不支持自动恢复，请检查错误详情后手动处理',
      code: 'RUN_RECOVERY_UNAVAILABLE',
    }
  }
  const index = turns.findIndex((item) => item.id === turn.id)
  if (index < 0) {
    return { ok: false, reason: '找不到要继续的轮次', code: 'RUN_RECOVERY_UNAVAILABLE' }
  }
  if (index !== turns.length - 1) {
    return {
      ok: false,
      reason: '只能继续最近一个中断的轮次；后续轮次已经改变了当前状态',
      code: 'RUN_RECOVERY_UNAVAILABLE',
    }
  }
  if (turn.status !== 'failed' && turn.status !== 'interrupted') {
    return { ok: false, reason: '该轮次不是中断失败状态', code: 'RUN_RECOVERY_UNAVAILABLE' }
  }
  return { ok: true, error }
}

export function recoveryAvailabilityForTurns(
  turns: readonly RecoveryTurnLike[],
): RecoveryAvailabilitySnapshot {
  const last = turns[turns.length - 1]
  const unavailableReasons: Record<string, string> = {}
  let eligibleTurnId: string | null = null
  for (const turn of turns) {
    if (!resolveTurnError(turn)) continue
    const eligibility = recoveryEligibilityForTurns(turn, turns)
    if (eligibility.ok) eligibleTurnId = turn.id
    else unavailableReasons[turn.id] = eligibility.reason
  }
  return { lastTurnId: last?.id ?? null, eligibleTurnId, unavailableReasons }
}
