import type { DelegationBatchSummary, DelegationUsageTotals } from '@nioma/protocol'

export interface DelegationDisplay {
  tone: 'info' | 'warning' | 'danger'
  label: string
  detail: string
}

function formatTokens(value: number | undefined): string {
  if (value === undefined) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

function formatCost(cost: number | undefined, currency?: 'CNY' | 'USD'): string {
  if (cost === undefined) return '费用不可用'
  const symbol = currency === 'USD' ? '$' : '¥'
  return `${symbol}${cost.toFixed(2)}`
}

function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s'
  return `${(ms / 1000).toFixed(1)}s`
}

function usageText(label: string, usage: DelegationUsageTotals): string {
  if (!usage.available) return `${label}消耗不可用`
  const tokens = formatTokens(usage.totalTokens)
  const cost = formatCost(usage.cost, usage.currency)
  return `${label} ${tokens} tokens / ${cost}${usage.incomplete ? '（不完整）' : ''}`
}

/**
 * 把父子 Agent 批次统计翻成父轮次下方的一行可读摘要。
 * 明确区分：子任务完成情况 / 并行耗时 / 子任务累计 / 父任务整体 / 未验证与冲突提示。
 */
export function describeDelegationSummary(summary: DelegationBatchSummary): DelegationDisplay {
  const { counts } = summary
  // 旧记录也可能同时标记 failed 和 partial，按交付状态展示，避免重复计数。
  const partial = summary.children.filter((child) => child.deliveryStatus === 'partial').length
  const conflicts = Math.max(0, counts.conflictOrPartial - partial)
  const overlapping = summary.children.filter(
    (child) => child.deliveryStatus === 'partial' || child.deliveryStatus === 'conflict',
  )
  const done = counts.done - overlapping.filter((child) => child.status === 'done').length
  const failed = counts.failed - overlapping.filter((child) => child.status === 'failed').length
  const statusParts: string[] = [`${done}/${counts.total} 完成`]
  if (partial > 0) statusParts.push(`${partial} 部分交付`)
  if (conflicts > 0) statusParts.push(`${conflicts} 冲突`)
  if (failed > 0) statusParts.push(`${failed} 失败`)
  if (counts.cancelled > 0) statusParts.push(`${counts.cancelled} 取消`)
  if (counts.timeout > 0) statusParts.push(`${counts.timeout} 超时`)
  if (counts.verified > 0) statusParts.push(`${counts.verified} 已验证`)
  if (counts.unverified > 0) statusParts.push(`${counts.unverified} 未验证`)
  if (counts.blocked > 0) statusParts.push(`${counts.blocked} 阻塞`)
  if (counts.queued > 0) statusParts.push(`${counts.queued} 排队`)

  const decisionNote = summary.decision ? ` · 策略 ${summary.decision}` : ''
  const label =
    `协作 ${counts.total} 个子任务：${statusParts.join('，')} · 并行 ${formatSeconds(summary.parallelWallClockMs)}${decisionNote}` +
    ` · ${usageText('子任务', summary.childUsage)} · ${usageText('父任务合计', summary.totalUsage)}` +
    (summary.complete ? '' : ' · 统计不完整')

  const reasonLabels: Record<string, string> = {
    'waiting-dependency': '等待前置任务',
    'concurrency-limit': '等待并发资源',
    'project-limit': '项目并发已满',
    'file-write-conflict': '文件写入冲突',
    'model-limit': '模型并发限制',
  }
  const detailLines = summary.children.map((child) => {
    const role = child.role
    const status = child.deliveryStatus ?? child.status
    const usage = child.usage.available
      ? `${formatTokens(child.usage.totalTokens)} tokens`
      : 'usage 不可用'
    const duration = child.durationMs !== undefined ? `，${formatSeconds(child.durationMs)}` : ''
    const dependency =
      child.dependsOn && child.dependsOn.length > 0 ? `，依赖 ${child.dependsOn.join('+')}` : ''
    const queueReason = child.queueReason ? `，${reasonLabels[child.queueReason] ?? child.queueReason}` : ''
    const blocked = child.blockedReason ? `，阻塞：${child.blockedReason}` : ''
    return `${child.taskId ? `${child.taskId}·` : ''}${child.title}（${role}/${status}${duration}${usage ? `，${usage}` : ''}${dependency}${queueReason}${blocked}）`
  })
  if (summary.decisionReasons?.length) detailLines.push(`调度原因：${summary.decisionReasons.join('；')}`)
  if (!summary.parentUsage.available) detailLines.push('父任务自身 usage 不可用')
  if (!summary.complete) detailLines.push('存在缺失的 usage/费用数据，未按 0 计入')

  const tone: DelegationDisplay['tone'] =
    failed > 0 || conflicts > 0 || counts.blocked > 0
      ? 'danger'
      : partial > 0 || counts.unverified > 0 || !summary.complete || counts.timeout > 0 || counts.cancelled > 0
        ? 'warning'
        : 'info'
  return { tone, label, detail: detailLines.join('；') }
}

export function TurnDelegationSummary({ summary }: { summary: DelegationBatchSummary }) {
  const display = describeDelegationSummary(summary)
  return (
    <span
      className={`message-outcome message-delegation ${display.tone}`}
      title={display.detail}
      role="status"
      data-delegation-batch={summary.batchId}
      data-delegation-children={summary.counts.total}
      data-delegation-complete={summary.complete ? 'true' : 'false'}
      data-delegation-queued={summary.counts.queued}
      data-delegation-blocked={summary.counts.blocked}
      {...(summary.decision ? { 'data-delegation-decision': summary.decision } : {})}
    >
      {display.label}
    </span>
  )
}
