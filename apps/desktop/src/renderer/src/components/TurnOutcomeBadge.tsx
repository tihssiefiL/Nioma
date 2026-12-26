import type { TurnOutcomeSummary } from '@nioma/protocol'

export interface OutcomeDisplay {
  tone: 'warning' | 'danger'
  label: string
  detail: string
}

/**
 * 把结构化完成证据翻成一句可读提示。
 *
 * 只在「有异常」时返回内容：干净完成、未配置验收（not-run）都不显示，
 * 避免正常轮次出现无意义噪音；也不把「没跑验收」说成「已验证」。
 */
export function describeTurnOutcome(outcome: TurnOutcomeSummary): OutcomeDisplay | null {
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
  if (outcome.unresolvedFailures > 0) {
    return {
      tone: 'warning',
      label: `存在 ${outcome.unresolvedFailures} 项未解决失败`,
      detail: outcome.unresolvedDetails.join('；') || outcome.unresolvedTools.join('、'),
    }
  }
  return null
}

export function TurnOutcomeBadge({ outcome }: { outcome: TurnOutcomeSummary }) {
  const display = describeTurnOutcome(outcome)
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
