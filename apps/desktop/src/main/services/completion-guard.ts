/**
 * 第十八轮 P0：任务提前结束治理（确定性、无额外模型调用）。
 *
 * 只依据结构化证据判断「运行正常结束但任务交付还不完整」：
 * - 绑定本轮的任务计划仍有 pending / in_progress / blocked 步骤；
 * - 存在未解决的工具有失败；
 * - 配置了自动验收但没有执行/未通过；
 * - 子 Agent 交付未完成；
 * - 仍等待用户输入/授权。
 *
 * 普通问答/解释/闲聊（无计划、无未解决失败、无验收配置、无子任务）不会命中，
 * 也不触发任何额外模型请求。自动续跑默认关闭，仅在隔离测试模式下通过
 * NIOMA_R18_PREMATURE_CONTINUE=1 启用，且每轮最多 1 次。
 */
import type { TaskPlanSummary, TurnOutcomeSummary } from '@nioma/protocol'

export type PrematureFinishReason =
  | 'plan-steps-remaining'
  | 'blocked-steps'
  | 'unresolved-tool-failures'
  | 'verification-not-run'
  | 'verification-failed'
  | 'child-undelivered'
  | 'awaiting-user'

export interface PrematureFinishEvidence {
  /** 运行生命周期终态；只有 done 才检查（用户停止/异常中断另算）。 */
  status: 'done' | 'stopped' | 'failed'
  /** 与本轮绑定的任务计划闭环摘要。 */
  taskPlan?: TaskPlanSummary
  /** 运行结构化结果摘要。 */
  outcome?: Pick<
    TurnOutcomeSummary,
    'unresolvedFailures' | 'verification' | 'verificationConfigured'
  >
  /** 子 Agent 已返回但交付不完整/未验证的数量（结构化字段）。 */
  childUndelivered?: number
  /** 仍在等待用户输入/授权的步骤或交互数量。 */
  awaitingUser?: number
  /** 用户已主动停止或拒绝授权：不再自动继续。 */
  stoppedByUser?: boolean
  /** 权限/审批被拒绝：不得反复尝试。 */
  permissionDenied?: boolean
}

export interface PrematureFinishFinding {
  premature: boolean
  reasons: PrematureFinishReason[]
  /** 给模型的一次性提醒（仅在受控续跑启用时注入）；普通问答不生成。 */
  reminder?: string
}

export function detectPrematureFinish(evidence: PrematureFinishEvidence): PrematureFinishFinding {
  if (evidence.status !== 'done') return { premature: false, reasons: [] }
  if (evidence.stoppedByUser || evidence.permissionDenied) return { premature: false, reasons: [] }
  const reasons: PrematureFinishReason[] = []
  const plan = evidence.taskPlan
  if (plan && plan.open > 0) {
    if (plan.blocked > 0 && plan.blocked === plan.open) reasons.push('blocked-steps')
    else reasons.push('plan-steps-remaining')
  }
  const outcome = evidence.outcome
  if (outcome) {
    if (outcome.unresolvedFailures > 0) reasons.push('unresolved-tool-failures')
    if (outcome.verification === 'failed' || outcome.verification === 'incomplete') {
      reasons.push('verification-failed')
    } else if (outcome.verification === 'not-run' && outcome.verificationConfigured === true) {
      reasons.push('verification-not-run')
    }
  }
  if ((evidence.childUndelivered ?? 0) > 0) reasons.push('child-undelivered')
  if ((evidence.awaitingUser ?? 0) > 0) reasons.push('awaiting-user')
  if (reasons.length === 0) return { premature: false, reasons: [] }
  return { premature: true, reasons, reminder: buildPrematureReminder(reasons, plan) }
}

/** 紧凑的一行提醒（避免显著增加 Token）；只引用结构化未完成证据。 */
export function buildPrematureReminder(
  reasons: readonly PrematureFinishReason[],
  plan?: TaskPlanSummary,
): string {
  const parts: string[] = ['[系统提醒] 本轮即将结束，但结构化证据显示任务尚未完成：']
  if (plan && plan.open > 0) {
    const open = plan.openSteps
      .slice(0, 5)
      .map((step) => `「${step.text}」${step.status === 'blocked' ? '（受阻）' : ''}`)
      .join('、')
    parts.push(
      `计划 ${plan.total} 步已完成 ${plan.completed} 步，仍有 ${plan.open} 步未完成${open ? `：${open}` : ''}。`,
    )
  }
  if (reasons.includes('unresolved-tool-failures')) parts.push('存在未解决的工具失败。')
  if (reasons.includes('verification-not-run')) parts.push('已配置的自动验收尚未执行。')
  if (reasons.includes('verification-failed')) parts.push('自动验收未通过。')
  if (reasons.includes('child-undelivered')) parts.push('部分子任务尚未交付或未验证。')
  if (reasons.includes('awaiting-user')) parts.push('仍有等待用户确认/输入的步骤。')
  parts.push('请继续完成可执行步骤并验证；若确实被阻塞，请如实说明未完成项与原因，不要声称全部完成。')
  return parts.join('')
}

/** 隔离测试专用开关：默认关闭，最多触发 1 次自动续跑。 */
export function prematureContinueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NIOMA_R18_PREMATURE_CONTINUE === '1'
}
