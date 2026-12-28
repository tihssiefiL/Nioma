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

export const TASK_RESULT_LABELS: Record<TaskResultKind, string> = {
  completed: '已完成',
  partial: '部分完成',
  'unresolved-failures': '存在未解决失败',
  'verification-failed': '验收失败',
  'verification-not-run': '验收未执行',
  unconfirmed: '结果待确认',
  cancelled: '已取消',
  interrupted: '异常中断',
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
