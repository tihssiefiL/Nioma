/**
 * 任务交付结果判定（第十五轮 P0）。
 *
 * 明确区分两条轴，禁止把「运行结束」等同于「任务完成」：
 * 1. 生命周期状态（lifecycle）：running / done / stopped / failed，仍由运行层原样给出；
 * 2. 任务交付结果（kind）：根据结构化证据（未解决工具失败、自动验收、实际改动、
 *    声明的交付物、有效输出）确定的确定性结论。
 *
 * 约束：
 * - 纯函数，不做关键词识别、不调用模型、不访问文件系统；
 * - 不修改生命周期状态；调用方（调度器 / Worker / 任务库 / UI）统一消费本结果；
 * - 正常纯问答、只读分析：有有效输出且无未解决失败即可视为 completed；
 * - 未配置自动验收（verification=not-run 且不由用户配置）不视为失败，只是未验证；
 * - 配置了验收命令却没有执行（verificationConfigured=true 且 not-run）不能算完成；
 * - 模型只说「完成了」但工具失败未恢复 / 无有效输出，不构成成功证据。
 */

import { checkDeliverables, type TurnDeliverable } from './deliverable'
import type { TurnOutcomeSummary } from './runtime'
import type { SessionTaskStatus } from './session'
import type { RunErrorInfo } from './run-error'

export type TaskResultLifecycle = 'running' | 'done' | 'stopped' | 'failed'

export type TaskResultKind =
  | 'completed'
  | 'partial'
  | 'unresolved-failures'
  | 'verification-failed'
  | 'verification-not-run'
  | 'unconfirmed'
  | 'cancelled'
  | 'interrupted'
  /** 任务计划仍有 pending / in_progress 步骤，不能按全部完成结算（第十八轮）。 */
  | 'plan-incomplete'
  /** 任务计划只剩被阻塞步骤（需要外部条件/用户处理），不能算完成。 */
  | 'blocked'
  /** 计划步骤全部不再适用/已明确无需执行：没有实际交付，但也不属于失败。 */
  | 'not-applicable'
  /** 计划步骤全部跳过/关闭但没有任何已完成交付，也没有可核实的无需执行依据。 */
  | 'no-delivery'

export const TASK_RESULT_LABELS: Record<TaskResultKind, string> = {
  completed: '已完成',
  partial: '部分完成',
  'unresolved-failures': '存在未解决失败',
  'verification-failed': '验收失败',
  'verification-not-run': '验收未执行',
  unconfirmed: '结果待确认',
  cancelled: '已取消',
  interrupted: '异常中断',
  'plan-incomplete': '任务计划未完成',
  blocked: '任务被阻塞',
  'not-applicable': '无需执行',
  'no-delivery': '无有效交付',
}

/** 任务计划步骤（用于交付判定的最小结构）。 */
export interface TaskPlanStepInput {
  id?: string
  text: string
  status: SessionTaskStatus
  blockReason?: string
}

/**
 * 任务计划的结构化闭环摘要：区分完成 / 未完成 / 阻塞 / 取消 / 跳过 / 不再适用。
 * 未完成只统计 pending / in_progress / blocked；取消与跳过不永久阻塞任务。
 */
export interface TaskPlanSummary {
  total: number
  completed: number
  inProgress: number
  pending: number
  blocked: number
  cancelled: number
  skipped: number
  notApplicable: number
  /** 仍需要完成/处理的步骤数（pending + in_progress + blocked）。 */
  open: number
  /** 剩余未完成步骤（最多 10 条，供界面与判定说明）。 */
  openSteps: TaskPlanStepInput[]
  /** 计划绑定的用户目标原文（若有）。 */
  goal?: string
}

export function summarizeTaskPlan(
  steps: readonly TaskPlanStepInput[] | undefined,
  goal?: string,
): TaskPlanSummary | undefined {
  if (!steps || steps.length === 0) return undefined
  const summary: TaskPlanSummary = {
    total: steps.length,
    completed: 0,
    inProgress: 0,
    pending: 0,
    blocked: 0,
    cancelled: 0,
    skipped: 0,
    notApplicable: 0,
    open: 0,
    openSteps: [],
  }
  if (goal?.trim()) summary.goal = goal.trim()
  for (const step of steps) {
    switch (step.status) {
      case 'completed':
        summary.completed += 1
        break
      case 'in_progress':
        summary.inProgress += 1
        summary.open += 1
        break
      case 'blocked':
        summary.blocked += 1
        summary.open += 1
        break
      case 'cancelled':
        summary.cancelled += 1
        break
      case 'skipped':
        summary.skipped += 1
        break
      case 'not_applicable':
        summary.notApplicable += 1
        break
      default:
        summary.pending += 1
        summary.open += 1
    }
    if (step.status === 'pending' || step.status === 'in_progress' || step.status === 'blocked') {
      if (summary.openSteps.length < 10) summary.openSteps.push(step)
    }
  }
  return summary
}

export interface TaskResultChangeLike {
  path: string
  added?: number
  removed?: number
}

export interface TaskResultInput {
  /** 运行生命周期终态。 */
  status: TaskResultLifecycle
  /** 运行层给出的结构化结果摘要（旧事件可能缺失）。 */
  outcome?: TurnOutcomeSummary
  /** 模型最终可见输出（用于判断是否有有效输出，不做内容语义判定）。 */
  text?: string
  /** 本轮实际文件改动（与交付物对账）。 */
  changes?: readonly TaskResultChangeLike[]
  /** 模型显式声明的交付物。 */
  deliverables?: readonly TurnDeliverable[]
  /** 异常/取消的可读原因（优先于默认文案）。 */
  failureReason?: string
  /**
   * 与本次运行绑定的任务计划（第十八轮）：只有本轮建立/更新/访问过的计划才传入，
   * 上一轮遗留的旧计划不会污染新的独立问题。
   */
  taskPlan?: readonly TaskPlanStepInput[]
  taskPlanGoal?: string
  /**
   * 结构化运行错误（第二十一轮）：Provider 重复生成/输出截断/网络中断等。
   * 与 `failureReason` 一起决定中断类别：有真实交付且错误可恢复时归为“部分完成”，
   * 否则仍是“异常中断”，绝不把中断判为成功。
   */
  error?: RunErrorInfo
}

export interface TaskResult {
  kind: TaskResultKind
  /** 原始生命周期状态，保持与运行层一致。 */
  lifecycle: TaskResultLifecycle
  /** 是否允许按任务成功/完成结算。 */
  succeeded: boolean
  /** 是否真实通过自动验收（not-run 不等于通过）。 */
  verified: boolean
  verification: TurnOutcomeSummary['verification']
  verificationConfigured: boolean
  unresolvedFailures: number
  /** 声明了但本轮没有实际改动记录的交付物数量。 */
  unmatchedDeliverables: number
  /** 参与本次判定的任务计划摘要（未绑定计划时缺省）。 */
  taskPlan?: TaskPlanSummary
  /** 子任务未完成/未验证交付的数量（父任务闭环判定）。 */
  childUndelivered?: number
  /** 结构化错误分类（运行中断时存在；旧判定无此字段）。 */
  errorCategory?: RunErrorInfo['category']
  /** 该中断是否提供安全的“继续任务”操作。 */
  resumable?: boolean
  /** 可读判定依据（用于调度历史 note、Worker error、界面提示）。 */
  reason: string
}

const EMPTY_OUTCOME: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}

function failureDetail(outcome: TurnOutcomeSummary): string {
  if (outcome.unresolvedDetails.length > 0) return outcome.unresolvedDetails.join('；')
  if (outcome.unresolvedTools.length > 0) return outcome.unresolvedTools.join('、')
  return '未知工具'
}

function verificationFailureReason(verification: TurnOutcomeSummary['verification']): string {
  switch (verification) {
    case 'failed':
      return '自动验收未通过'
    case 'incomplete':
      return '自动验收未全部执行'
    case 'unavailable':
      return '自动验收工具不可用'
    case 'cancelled':
      return '自动验收被取消'
    default:
      return '自动验收未通过'
  }
}

/**
 * 由运行生命周期与结构化证据统一推导任务交付结果。
 * 所有业务消费方（定时任务、Worker、任务库、界面）必须使用本函数，不要各自判断。
 */
export function resolveTaskResult(input: TaskResultInput): TaskResult {
  const outcome = input.outcome ?? EMPTY_OUTCOME
  const verification = outcome.verification
  const verificationConfigured = outcome.verificationConfigured === true
  const unresolved = outcome.unresolvedFailures
  const text = (input.text ?? '').trim()
  const hasOutput = text.length > 0
  const changes = input.changes ?? []
  const deliverables = input.deliverables ?? []
  const taskPlanSummary =
    summarizeTaskPlan(input.taskPlan, input.taskPlanGoal) ?? input.outcome?.taskPlan
  const deliverableReport =
    deliverables.length > 0
      ? checkDeliverables(
          deliverables,
          changes.map((change) => ({
            path: change.path,
            added: change.added ?? 0,
            removed: change.removed ?? 0,
          })),
        )
      : null
  const unmatchedDeliverables = deliverableReport?.declaredOnly ?? 0
  const matchedDeliverables = deliverableReport?.matched ?? 0
  const hasConcreteDelivery = changes.length > 0 || matchedDeliverables > 0

  const base = {
    lifecycle: input.status,
    verification,
    verificationConfigured,
    unresolvedFailures: unresolved,
    unmatchedDeliverables,
    ...(taskPlanSummary ? { taskPlan: taskPlanSummary } : {}),
  }

  if (input.status === 'running') {
    return {
      ...base,
      kind: 'unconfirmed',
      succeeded: false,
      verified: false,
      reason: '运行尚未结束，不能判定任务完成',
    }
  }

  if (input.status === 'stopped') {
    return {
      ...base,
      kind: 'cancelled',
      succeeded: false,
      verified: false,
      reason: input.failureReason?.trim() || '用户已停止运行，不计为正常完成',
    }
  }

  if (input.status === 'failed') {
    // 自动验收失败会把运行生命周期置为 failed；这是「验收失败」而不是异常崩溃，
    // 两者必须可区分，否则会错误显示为异常中断。
    if (verification === 'failed' || verification === 'incomplete' || verification === 'unavailable') {
      return {
        ...base,
        kind: 'verification-failed',
        succeeded: false,
        verified: false,
        reason: verificationFailureReason(verification),
      }
    }
    if (input.error) {
      const error = input.error
      // 有真实交付（文件改动/匹配的交付物）且错误可安全恢复：归为“部分完成”，
      // 保留中断原因；仍然 succeeded=false，绝不伪装成任务成功。
      const partial = hasConcreteDelivery && error.resumable && unresolved === 0
      return {
        ...base,
        kind: partial ? 'partial' : 'interrupted',
        succeeded: false,
        verified: false,
        errorCategory: error.category,
        resumable: error.resumable,
        reason: partial
          ? `部分完成：${error.message}`
          : input.failureReason?.trim() || error.message || '运行异常结束，结果不可视为完成',
      }
    }
    return {
      ...base,
      kind: 'interrupted',
      succeeded: false,
      verified: false,
      reason: input.failureReason?.trim() || '运行异常结束，结果不可视为完成',
    }
  }

  // 生命周期 done：以下只依据结构化证据，不把「模型停止输出」直接当成功。
  if (verification === 'cancelled') {
    return {
      ...base,
      kind: 'cancelled',
      succeeded: false,
      verified: false,
      reason: '自动验收被取消，任务不视为完成',
    }
  }

  if (verification === 'failed' || verification === 'incomplete' || verification === 'unavailable') {
    return {
      ...base,
      kind: 'verification-failed',
      succeeded: false,
      verified: false,
      reason: verificationFailureReason(verification),
    }
  }

  if (unresolved > 0) {
    const partial = hasConcreteDelivery
    return {
      ...base,
      kind: partial ? 'partial' : 'unresolved-failures',
      succeeded: false,
      verified: false,
      reason: `${partial ? '部分完成：' : '存在'} ${unresolved} 项未解决工具失败（${failureDetail(outcome)}）`,
    }
  }

  if (verification === 'not-run' && verificationConfigured) {
    return {
      ...base,
      kind: 'verification-not-run',
      succeeded: false,
      verified: false,
      reason: '已配置自动验收命令但本轮没有执行记录，不能视为验收通过',
    }
  }

  if (unmatchedDeliverables > 0) {
    const missing = deliverableReport?.items
      .filter((item) => item.status === 'declared-only')
      .map((item) => item.path)
      .slice(0, 3)
    return {
      ...base,
      kind: 'partial',
      succeeded: false,
      verified: verification === 'passed',
      reason: `部分交付：声明的交付物有 ${unmatchedDeliverables} 项没有实际改动记录${
        missing && missing.length > 0 ? `（${missing.join('、')}）` : ''
      }`,
    }
  }

  if (taskPlanSummary && taskPlanSummary.open > 0) {
    const openText = taskPlanSummary.openSteps
      .map((step) =>
        `「${step.text}」${
          step.status === 'blocked'
            ? step.blockReason
              ? `（受阻：${step.blockReason}）`
              : '（受阻）'
            : step.status === 'in_progress'
              ? '（进行中）'
              : ''
        }`,
      )
      .slice(0, 4)
      .join('、')
    if (taskPlanSummary.blocked > 0 && taskPlanSummary.blocked === taskPlanSummary.open) {
      return {
        ...base,
        kind: 'blocked',
        succeeded: false,
        verified: verification === 'passed',
        reason: `任务被阻塞：计划 ${taskPlanSummary.total} 步中已完成 ${taskPlanSummary.completed} 步，剩余步骤受阻（${openText}）`,
      }
    }
    return {
      ...base,
      kind: 'plan-incomplete',
      succeeded: false,
      verified: verification === 'passed',
      reason: `任务计划未完成：计划 ${taskPlanSummary.total} 步中已完成 ${taskPlanSummary.completed} 步，仍有 ${taskPlanSummary.open} 步未完成（${openText}）`,
    }
  }

  const childUndelivered = input.outcome?.childUndelivered ?? 0
  if (childUndelivered > 0) {
    return {
      ...base,
      kind: 'partial',
      succeeded: false,
      verified: verification === 'passed',
      reason: `部分完成：有 ${childUndelivered} 个子任务未完成、未验证交付或存在交付冲突`,
      childUndelivered,
    }
  }

  // 计划已关闭（open === 0）并不等于有实际交付：必须检查 completed 与非完成终态
  // 的组合（第十九轮 P0）。旧实现只在「全部 cancelled」时特判，导致全部 skipped /
  // not_applicable 或取消+跳过混合在 open === 0 时被误判为 completed。
  if (taskPlanSummary && taskPlanSummary.total > 0 && taskPlanSummary.open === 0) {
    const closedSteps = input.taskPlan
    // 能拿到步骤级输入时才检查跳过原因；只有摘要计数时保守视为未说明原因。
    const unexplainedSkipped = closedSteps
      ? closedSteps.filter((step) => step.status === 'skipped' && !step.blockReason?.trim()).length
      : taskPlanSummary.skipped
    const cancelledCount = taskPlanSummary.cancelled
    const skippedCount = taskPlanSummary.skipped
    const notApplicableCount = taskPlanSummary.notApplicable
    const completedCount = taskPlanSummary.completed

    if (completedCount === 0) {
      if (cancelledCount > 0) {
        return {
          ...base,
          kind: 'cancelled',
          succeeded: false,
          verified: false,
          reason:
            cancelledCount === taskPlanSummary.total
              ? '任务计划的所有步骤已被取消'
              : `任务计划没有完成任何步骤：${cancelledCount} 步用户取消${
                  skippedCount + notApplicableCount > 0
                    ? `，${skippedCount + notApplicableCount} 步跳过/不再适用`
                    : ''
                }`,
        }
      }
      if (notApplicableCount > 0 && unexplainedSkipped === 0) {
        return {
          ...base,
          kind: 'not-applicable',
          succeeded: false,
          verified: false,
          reason: `任务计划 ${taskPlanSummary.total} 步均无需执行（跳过/不再适用），没有实际交付`,
        }
      }
      return {
        ...base,
        kind: 'no-delivery',
        succeeded: false,
        verified: false,
        reason: `任务计划 ${taskPlanSummary.total} 步均被跳过且没有明确无需执行依据，没有有效交付`,
      }
    }

    if (unexplainedSkipped > 0) {
      return {
        ...base,
        kind: 'partial',
        succeeded: false,
        verified: verification === 'passed',
        reason: `部分完成：${completedCount} 步已完成，另有 ${unexplainedSkipped} 步无明确原因被跳过`,
      }
    }
  }

  if (!hasOutput) {
    return {
      ...base,
      kind: 'unconfirmed',
      succeeded: false,
      verified: verification === 'passed',
      reason: '模型没有给出有效最终输出，不能无依据标记成功',
    }
  }

  return {
    ...base,
    kind: 'completed',
    succeeded: true,
    verified: verification === 'passed',
    reason:
      verification === 'passed'
        ? '运行正常结束且自动验收通过'
        : verificationConfigured
          ? '运行正常结束，无未解决工具失败'
          : '运行正常结束，无未解决工具失败（未配置自动验收）',
  }
}

export function taskResultLabel(kind: TaskResultKind): string {
  return TASK_RESULT_LABELS[kind]
}
