import { resolveTaskResult, type TaskResult, type TurnDeliverable, type TurnOutcomeSummary } from '@nioma/protocol'

export interface OutcomeDisplay {
  tone: 'warning' | 'danger'
  label: string
  detail: string
}

export interface OutcomeContext {
  /** 轮次生命周期终态；用于区分用户取消 / 异常中断 / 正常结束。 */
  status?: 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'interrupted' | 'streaming'
  /** 最终回答文本（空文本不能当成功）。 */
  text?: string
  changes?: readonly { path: string }[]
  deliverables?: readonly TurnDeliverable[]
}

type Lifecycle = 'running' | 'done' | 'stopped' | 'failed'

function toLifecycle(status: OutcomeContext['status']): Lifecycle {
  if (status === 'done') return 'done'
  if (status === 'stopped') return 'stopped'
  if (status === 'failed' || status === 'interrupted') return 'failed'
  return 'running'
}

/**
 * 把结构化完成证据翻成一句可读提示。
 *
 * 只在「有异常」时返回内容：干净完成、未配置验收（not-run）都不显示，
 * 避免正常轮次出现无意义噪音；也不把「没跑验收」说成「已验证」。
 * 传入 context 时复用统一 resolveTaskResult，保证界面与调度/Worker/任务库口径一致。
 */
export function describeTurnOutcome(
  outcome: TurnOutcomeSummary,
  context?: OutcomeContext,
): OutcomeDisplay | null {
  let delivery: TaskResult | null = null
  if (context) {
    delivery = resolveTaskResult({
      status: toLifecycle(context.status),
      outcome,
      text: context.text ?? '',
      changes: context.changes ?? [],
      ...(context.deliverables ? { deliverables: context.deliverables } : {}),
    })
    if (context.status === 'stopped') {
      return { tone: 'warning', label: '已取消', detail: delivery.reason }
    }
    if (delivery.kind === 'interrupted') {
      return { tone: 'danger', label: '异常中断', detail: delivery.reason }
    }
  }

  const verificationTone = outcome.verification === 'failed' || outcome.verification === 'unavailable'
    ? 'danger'
    : 'warning'
  const verificationLabel =
    outcome.verification === 'failed'
      ? '自动验收未通过'
      : outcome.verification === 'cancelled'
        ? '自动验收已取消'
        : outcome.verification === 'incomplete'
          ? '自动验收未全部执行'
          : outcome.verification === 'unavailable'
            ? '自动验收工具不可用'
            : null
  if (verificationLabel) {
    return {
      tone: verificationTone,
      label: verificationLabel,
      detail: outcome.unresolvedDetails.join('；') || verificationLabel,
    }
  }
  if (delivery?.kind === 'verification-not-run') {
    return { tone: 'warning', label: '验收未执行', detail: delivery.reason }
  }
  if (delivery?.kind === 'partial') {
    return { tone: 'warning', label: '部分完成', detail: delivery.reason }
  }
  if (outcome.unresolvedFailures > 0) {
    return {
      tone: 'warning',
      label: `存在 ${outcome.unresolvedFailures} 项未解决失败`,
      detail: outcome.unresolvedDetails.join('；') || outcome.unresolvedTools.join('、'),
    }
  }
  if (delivery?.kind === 'plan-incomplete') {
    return { tone: 'warning', label: '任务计划未完成', detail: delivery.reason }
  }
  if (delivery?.kind === 'blocked') {
    return { tone: 'warning', label: '任务被阻塞', detail: delivery.reason }
  }
  if (delivery?.kind === 'cancelled') {
    return { tone: 'warning', label: '任务已取消', detail: delivery.reason }
  }
  if (delivery?.kind === 'unconfirmed') {
    return { tone: 'warning', label: '结果待确认', detail: delivery.reason }
  }
  return null
}

export function TurnOutcomeBadge({
  outcome,
  status,
  text,
  changes,
  deliverables,
}: {
  outcome: TurnOutcomeSummary
  status?: OutcomeContext['status']
  text?: string
  changes?: readonly { path: string }[]
  deliverables?: readonly TurnDeliverable[]
}) {
  const hasContext =
    status !== undefined || text !== undefined || changes !== undefined || deliverables !== undefined
  const display = describeTurnOutcome(
    outcome,
    hasContext
      ? {
          ...(status !== undefined ? { status } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(changes !== undefined ? { changes } : {}),
          ...(deliverables !== undefined ? { deliverables } : {}),
        }
      : undefined,
  )
  if (!display) return null
  return (
    <span
      className={`message-outcome ${display.tone}`}
      title={display.detail}
      role="status"
      data-outcome-verification={outcome.verification}
      data-outcome-unresolved={outcome.unresolvedFailures}
    >
      {display.label}
    </span>
  )
}
