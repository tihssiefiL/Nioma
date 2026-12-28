/**
 * “继续任务”恢复上下文构建（第二十一轮）。
 *
 * 目标：在模型因重复生成/输出截断等可恢复原因中断后，基于会话记录里的
 * **已确认事实**拼出一段有界的恢复上下文，而不是把原始用户消息重发一遍：
 * - 保留原任务目标（含恢复链的根轮次目标）；
 * - 列出已修改文件、已完成工具步骤、任务计划未完成步骤、未解决失败、验收状态、
 *   未执行工具调用与结果未知的副作用；
 * - 绝不重新注入长篇重复的助手输出，也不重放残缺/截断的工具参数；
 * - 只读会话日志与任务计划，不扩权、不访问文件系统、不调用模型。
 *
 * 纯函数模块，便于单测与桌面/Remote 共用同一份判定。
 */

import { deriveTurnError, type RunErrorInfo, type SessionTaskItem, type TurnRecord } from '@nioma/protocol'

export const RECOVERY_PROMPT_CHAR_LIMIT = 3600
export const RECOVERY_VISIBLE_INPUT_CHAR_LIMIT = 120

export interface RecoverySource {
  turn: TurnRecord
  /** 当前分支所有轮次（用于追溯恢复链的根目标与检查后续轮次）。 */
  turns: readonly TurnRecord[]
  /** 本会话当前的任务计划（可能为空）。 */
  planSteps?: readonly SessionTaskItem[]
}

export type RecoveryEligibility =
  | { ok: true; error: RunErrorInfo }
  | { ok: false; reason: string; code: 'RUN_RECOVERY_UNAVAILABLE' }

/** 从结构化错误判断轮次是否适合提供“继续任务”（旧 RUN_FAILED 文本由协议层兼容推导）。 */
export function resolveTurnError(turn: Pick<TurnRecord, 'status' | 'text' | 'error'>): RunErrorInfo | undefined {
  return deriveTurnError({ status: turn.status, text: turn.text, ...(turn.error ? { error: turn.error } : {}) })
}

export function recoveryEligibility(source: RecoverySource): RecoveryEligibility {
  const { turn, turns } = source
  const error = resolveTurnError(turn)
  if (!error) {
    return { ok: false, reason: '该轮次没有可恢复的中断错误', code: 'RUN_RECOVERY_UNAVAILABLE' }
  }
  if (!error.resumable) {
    return { ok: false, reason: '该中断原因不支持自动恢复，请检查错误详情后手动处理', code: 'RUN_RECOVERY_UNAVAILABLE' }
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

/** 沿恢复链找到最初的任务目标轮次。 */
export function rootTurnOf(turn: TurnRecord, turns: readonly TurnRecord[]): TurnRecord {
  let current = turn
  const seen = new Set<string>()
  while (current.recovery?.fromTurnId && !seen.has(current.id)) {
    seen.add(current.id)
    const prev = turns.find((item) => item.id === current.recovery?.fromTurnId)
    if (!prev) break
    current = prev
  }
  return current
}

/** 恢复链里是否已经自动恢复过（同一故障链最多自动恢复一次）。 */
export function autoRecoveryCount(turn: TurnRecord, turns: readonly TurnRecord[]): number {
  let count = 0
  let current: TurnRecord | undefined = turn
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.recovery?.auto) count += 1
    const fromId: string | undefined = current.recovery?.fromTurnId
    current = fromId ? turns.find((item) => item.id === fromId) : undefined
  }
  return count
}

function bound(value: string, limit: number): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1))}…` : text
}

function compactInput(input: unknown): string {
  if (input === undefined || input === null) return ''
  if (typeof input === 'string') return bound(input, 80)
  try {
    const json = JSON.stringify(input)
    return typeof json === 'string' ? bound(json, 80) : ''
  } catch {
    return ''
  }
}

function describeStepStatus(status: string): string {
  switch (status) {
    case 'completed':
      return '已完成'
    case 'in_progress':
      return '进行中'
    case 'blocked':
      return '受阻'
    case 'pending':
      return '待办'
    case 'cancelled':
      return '已取消'
    case 'skipped':
      return '已跳过'
    default:
      return status
  }
}

export interface RecoverySummary {
  changedFiles: string[]
  completedSteps: string[]
  openPlanSteps: string[]
  unresolvedFailures: string[]
  incompleteToolCalls: string[]
  unknownSideEffects: string[]
  verificationNote: string
}

export function summarizeRecoverySource(source: RecoverySource): RecoverySummary {
  const { turn, planSteps } = source
  const error = resolveTurnError(turn)
  const changedFiles = turn.changes
    .filter((change) => !change.reverted)
    .slice(0, 12)
    .map((change) => `${change.path}${change.added || change.removed ? ` (+${change.added}/-${change.removed})` : ''}`)
  const completedSteps = (turn.steps ?? [])
    .filter((step) => step.status === 'ok')
    .slice(-15)
    .map((step) => {
      const input = compactInput(step.input)
      return `${step.name}${input ? `(${input})` : ''}`
    })
  const openPlanSteps = (planSteps ?? [])
    .filter((step) => step.status === 'pending' || step.status === 'in_progress' || step.status === 'blocked')
    .slice(0, 12)
    .map((step) => `${step.text}（${describeStepStatus(step.status)}${step.blockReason ? `：${bound(step.blockReason, 60)}` : ''}）`)
  const unresolvedFailures = (
    turn.outcome?.unresolvedDetails?.length
      ? turn.outcome.unresolvedDetails
      : (turn.outcome?.unresolvedTools ?? []).map((name) => `${name}: 执行失败`)
  ).slice(0, 6).map((item) => bound(item, 140))
  const incompleteToolCalls = (error?.incompleteToolCalls ?? []).slice(0, 8).map((call) => {
    const reason = call.reason === 'truncated-arguments'
      ? '参数被截断'
      : call.reason === 'invalid-arguments'
        ? '参数无效'
        : '未执行'
    return `${call.name}（${reason}）`
  })
  const unknownSideEffects = [...new Set(error?.unknownSideEffects ?? [])].slice(0, 8)
  const outcome = turn.outcome
  let verificationNote = '未配置自动验收'
  if (outcome?.verificationConfigured) {
    verificationNote =
      outcome.verification === 'passed'
        ? '自动验收已通过'
        : outcome.verification === 'failed'
          ? '自动验收未通过，需要修复后重新验收'
          : outcome.verification === 'not-run'
            ? '已配置自动验收但本轮尚未执行，需要在完成剩余修改后执行'
            : '自动验收未全部执行，需要补充验收'
  } else if (outcome?.verification && outcome.verification !== 'not-run') {
    verificationNote = `上轮验收状态：${outcome.verification}`
  }
  return {
    changedFiles,
    completedSteps,
    openPlanSteps,
    unresolvedFailures,
    incompleteToolCalls,
    unknownSideEffects,
    verificationNote,
  }
}

export function recoveryVisibleInput(target: RecoverySource): string {
  const root = rootTurnOf(target.turn, target.turns)
  const goal = bound(root.input || target.turn.input || '任务', RECOVERY_VISIBLE_INPUT_CHAR_LIMIT - 10)
  return `继续未完成的任务：${goal}`
}

/**
 * 生成有界的恢复上下文（发给模型的实际提示词）。
 * 不包含上一轮助手的长篇回答、不包含被截断的工具参数原文。
 */
export function buildRecoveryPrompt(source: RecoverySource): string {
  const { turn } = source
  const error = resolveTurnError(turn)
  const summary = summarizeRecoverySource(source)
  const root = rootTurnOf(turn, source.turns)
  const goal = bound(root.input || turn.input || '（未记录原始目标）', 700)
  const reason = error?.category === 'provider-repetition'
    ? '模型检测到重复生成（Provider finish_reason: repetition）'
    : error?.category === 'provider-output-limit'
      ? '模型输出达到长度上限被截断（Provider finish_reason: length）'
      : error?.category === 'provider-network-error'
        ? '模型服务网络中断（Provider finish_reason: network_error）'
        : error?.message ?? '模型生成意外中断'

  const lines: string[] = []
  lines.push('【继续任务 · 恢复上下文】')
  lines.push(`上一轮（${turn.id}）因「${reason}」中断。此前已经确认完成的文件改动与工具结果均已保留；请检查当前状态后从尚未完成的部分继续。`)
  lines.push('')
  lines.push('原始任务目标（只读引用，不要原样重发）：')
  lines.push(goal)
  lines.push('')
  lines.push('当前已确认的状态：')
  lines.push(
    summary.changedFiles.length > 0
      ? `- 已修改文件（改动已保留；修改前请重新读取最新内容）：${summary.changedFiles.join('；')}`
      : '- 已修改文件：无（上一轮没有确认落盘的文件改动）',
  )
  lines.push(
    summary.completedSteps.length > 0
      ? `- 已完成的工具步骤（不要重复执行已确认完成的操作）：${summary.completedSteps.join('；')}`
      : '- 已完成的工具步骤：无',
  )
  lines.push(
    summary.openPlanSteps.length > 0
      ? `- 任务计划未完成步骤：${summary.openPlanSteps.join('；')}`
      : '- 任务计划：没有未完成的计划步骤（若当前任务仍有缺口，请按原始目标补齐）',
  )
  if (summary.unresolvedFailures.length > 0) {
    lines.push(`- 未解决的工具失败（需要先核对/修复）：${summary.unresolvedFailures.join('；')}`)
  }
  if (summary.incompleteToolCalls.length > 0) {
    lines.push(
      `- 未执行/不完整的工具调用：${summary.incompleteToolCalls.join('；')}（原始参数已丢弃，禁止重放残缺参数；需要时重新构造合法参数）`,
    )
  }
  if (summary.unknownSideEffects.length > 0) {
    lines.push(
      `- 结果未知的副作用：${summary.unknownSideEffects.join('、')}（不要自动重放；先检查实际状态再决定下一步）`,
    )
  }
  lines.push(`- 验收状态：${summary.verificationNote}`)
  lines.push('')
  lines.push('执行要求：')
  lines.push('1. 从尚未完成的部分继续，不要重复执行已经确认完成且有副作用的操作。')
  lines.push('2. 修改任何文件前，先重新读取该文件的最新状态。')
  lines.push('3. 工具参数必须完整合法；不要沿用上一轮残缺或截断的参数。')
  lines.push('4. 对外部命令/结果未知的副作用不要自动重放，先核对状态。')
  lines.push('5. 完成剩余任务后执行必要验收，并如实说明已完成与未完成的部分。')

  let text = lines.join('\n')
  if (text.length > RECOVERY_PROMPT_CHAR_LIMIT) {
    text = `${text.slice(0, RECOVERY_PROMPT_CHAR_LIMIT - 40)}\n…（恢复上下文已按上限截断，请以会话记录为准）`
  }
  return text
}

/**
 * 自动恢复资格判定（P1，默认关闭，仅隔离测试/显式允许时启用）：
 * 同一故障链最多一次；用户停止、审批拒绝、安全限制、认证失败、未知高风险副作用、
 * 已有恢复轮次或超预算都不允许自动恢复。
 */
export function canAutoRecover(input: {
  source: RecoverySource
  userStopped?: boolean
  approvalDenied?: boolean
  securityBlocked?: boolean
  authFailed?: boolean
  overBudget?: boolean
  autoRecoveryEnabled?: boolean
  isIsolatedTest?: boolean
}): { ok: true } | { ok: false; reason: string } {
  if (!input.autoRecoveryEnabled) return { ok: false, reason: '用户未允许自动恢复' }
  if (!input.isIsolatedTest) return { ok: false, reason: '正式环境未开启自动恢复（默认提供用户主动继续）' }
  if (input.userStopped) return { ok: false, reason: '运行被用户主动停止' }
  if (input.approvalDenied) return { ok: false, reason: '涉及审批拒绝' }
  if (input.securityBlocked) return { ok: false, reason: '涉及安全限制' }
  if (input.authFailed) return { ok: false, reason: '身份认证失败' }
  if (input.overBudget) return { ok: false, reason: '已超出运行时间或 Token 预算' }
  const eligibility = recoveryEligibility(input.source)
  if (!eligibility.ok) return { ok: false, reason: eligibility.reason }
  if (eligibility.error.category !== 'provider-repetition' && eligibility.error.category !== 'provider-output-limit') {
    return { ok: false, reason: '该中断类型不自动恢复' }
  }
  if (eligibility.error.unknownSideEffects && eligibility.error.unknownSideEffects.length > 0) {
    return { ok: false, reason: '存在结果未知的高风险副作用' }
  }
  if (autoRecoveryCount(input.source.turn, input.source.turns) >= 1) {
    return { ok: false, reason: '同一故障已自动恢复过一次，停止自动恢复' }
  }
  return { ok: true }
}
