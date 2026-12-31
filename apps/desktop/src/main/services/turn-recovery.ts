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

import {
  recoveryAvailabilityForTurns,
  recoveryEligibilityForTurns,
  redactDiagnosticText,
  resolveTurnError,
  type RecoveryAvailabilitySnapshot,
  type SessionTaskItem,
  type TurnRecord,
} from '@nioma/protocol'

export { resolveTurnError }
export type { RecoveryEligibility } from '@nioma/protocol'

export const RECOVERY_PROMPT_CHAR_LIMIT = 3600
export const RECOVERY_VISIBLE_INPUT_CHAR_LIMIT = 120

export interface RecoverySource {
  turn: TurnRecord
  /** 当前分支所有轮次（用于追溯恢复链的根目标与检查后续轮次）。 */
  turns: readonly TurnRecord[]
  /** 本会话当前的任务计划（可能为空）。 */
  planSteps?: readonly SessionTaskItem[]
}

/** 从结构化错误判断轮次是否适合提供“继续任务”（与 Renderer 共享协议层语义）。 */
export function recoveryEligibility(source: RecoverySource) {
  return recoveryEligibilityForTurns(source.turn, source.turns)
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
/**
 * 当前分支的恢复资格快照：主进程与渲染层共用的唯一判定入口。
 * 只看当前分支真实轮次列表，不依赖渲染窗口/最后一条可见消息。
 */
export function recoveryAvailability(turns: readonly TurnRecord[]): RecoveryAvailabilitySnapshot {
  return recoveryAvailabilityForTurns(turns)
}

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

const SAFE_PATH_KEYS = ['path', 'file_path', 'filePath'] as const
const SHELL_TOOLS = new Set(['bash', 'shell_run', 'bash_background'])

/**
 * 只从工具输入里提取可安全复述的目标路径：不复制命令、文件内容或任何认证参数。
 * 超长/换行/疑似含凭据的路径整条省略，避免把截断后的假路径交给模型。
 */
function safeStepTarget(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  for (const key of SAFE_PATH_KEYS) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || /[\r\n]/.test(trimmed)) return undefined
    if (trimmed.length > RECOVERY_VISIBLE_INPUT_CHAR_LIMIT) return undefined
    if (redactDiagnosticText(trimmed) !== trimmed) return undefined
    return trimmed
  }
  return undefined
}

/** 已完成工具步骤只保留工具名、必要目标或退出结果摘要，不回放原始输入。 */
function describeCompletedStep(step: {
  name: string
  input?: unknown
  execution?: { exitCode?: number | null }
}): string {
  const target = safeStepTarget(step.input)
  if (target) return `${step.name}(${target})`
  if (typeof step.execution?.exitCode === 'number') {
    return `${step.name}（退出码 ${step.execution.exitCode}）`
  }
  if (SHELL_TOOLS.has(step.name)) return `${step.name}（已完成，命令原文不回放）`
  return step.name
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
  changedFileTotal: number
  completedSteps: string[]
  completedStepTotal: number
  openPlanSteps: string[]
  openPlanTotal: number
  unresolvedFailures: string[]
  unresolvedFailureTotal: number
  incompleteToolCalls: string[]
  incompleteToolCallTotal: number
  unknownSideEffects: string[]
  unknownSideEffectTotal: number
  verificationNote: string
}

export function summarizeRecoverySource(source: RecoverySource): RecoverySummary {
  const { turn, planSteps } = source
  const error = resolveTurnError(turn)
  const activeChanges = turn.changes.filter((change) => !change.reverted)
  const changedFiles = activeChanges
    .slice(0, 12)
    .map((change) => `${change.path}${change.added || change.removed ? ` (+${change.added}/-${change.removed})` : ''}`)
  const okSteps = (turn.steps ?? []).filter((step) => step.status === 'ok')
  const completedSteps = okSteps.slice(-15).map(describeCompletedStep)
  const openPlan = (planSteps ?? []).filter(
    (step) => step.status === 'pending' || step.status === 'in_progress' || step.status === 'blocked',
  )
  const openPlanSteps = openPlan
    .slice(0, 12)
    .map((step) => `${step.text}（${describeStepStatus(step.status)}${step.blockReason ? `：${bound(redactDiagnosticText(step.blockReason), 60)}` : ''}）`)
  const unresolvedSource = turn.outcome?.unresolvedDetails?.length
    ? turn.outcome.unresolvedDetails
    : (turn.outcome?.unresolvedTools ?? []).map((name) => `${name}: 执行失败`)
  const unresolvedFailures = unresolvedSource
    .slice(0, 6)
    .map((item) => bound(redactDiagnosticText(item), 140))
  const incompleteSource = error?.incompleteToolCalls ?? []
  const incompleteToolCalls = incompleteSource.slice(0, 8).map((call) => {
    const reason = call.reason === 'truncated-arguments'
      ? '参数被截断'
      : call.reason === 'invalid-arguments'
        ? '参数无效'
        : '未执行'
    return `${call.name}（${reason}）`
  })
  const uniqueSideEffects = [...new Set(error?.unknownSideEffects ?? [])]
  const unknownSideEffects = uniqueSideEffects.slice(0, 8)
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
    changedFileTotal: activeChanges.length,
    completedSteps,
    completedStepTotal: okSteps.length,
    openPlanSteps,
    openPlanTotal: openPlan.length,
    unresolvedFailures,
    unresolvedFailureTotal: Math.max(outcome?.unresolvedFailures ?? 0, unresolvedSource.length),
    incompleteToolCalls,
    incompleteToolCallTotal: incompleteSource.length,
    unknownSideEffects,
    unknownSideEffectTotal: uniqueSideEffects.length,
    verificationNote,
  }
}

export function recoveryVisibleInput(target: RecoverySource): string {
  const root = rootTurnOf(target.turn, target.turns)
  const goal = bound(root.input || target.turn.input || '任务', RECOVERY_VISIBLE_INPUT_CHAR_LIMIT - 10)
  return `继续未完成的任务：${goal}`
}

const RECOVERY_SAFETY_BLOCK = [
  '执行要求（必须遵守，不得省略）：',
  '1. 从尚未完成的部分继续，不要重复执行已经确认完成且有副作用的操作。',
  '2. 修改任何文件前，先重新读取该文件的最新状态。',
  '3. 工具参数必须完整合法；不要沿用上一轮残缺或截断的参数。',
  '4. 对外部命令/结果未知的副作用不要自动重放，先核对状态。',
  '5. 完成剩余任务后执行必要验收，并如实说明已完成与未完成的部分。',
].join('\n')

interface FitListOptions {
  lead: string
  entries: readonly string[]
  /** 该项在原始数据里的真实总数（可能大于 entries.length）。 */
  total: number
  separator: string
  /** 必须始终保留的约束文案（不被省略）。 */
  trailing?: string
  omission: (omitted: number) => string
  budget: number
}

/**
 * 在给定字符预算内放入尽可能多的完整条目，并明确写出省略数量。
 * 条目按原样整条加入，绝不把文件路径或约束文案截成半截。
 */
function fitListBlock(options: FitListOptions): string {
  const { lead, entries, total, separator, trailing, omission, budget } = options
  for (let count = entries.length; count >= 0; count -= 1) {
    const included = entries.slice(0, count)
    const omitted = Math.max(0, total - count)
    let text = lead
    if (included.length > 0) text += `：${included.join(separator)}`
    if (trailing) text += trailing
    if (omitted > 0) text += omission(omitted)
    if (text.length <= budget) return text
  }
  const fallback = `${lead}${trailing ?? ''}${total > 0 ? omission(total) : ''}`
  return fallback.length <= budget ? fallback : `${lead}${trailing ?? ''}`
}

/**
 * 生成有界的恢复上下文（发给模型的实际提示词）。
 *
 * 分区预算构建：安全规则、结果未知副作用、不可重放与未执行工具分类始终优先预留；
 * 其次保留原始目标、未完成计划、未解决失败与验收状态；文件/已完成步骤摘要只使用
 * 剩余预算并按整条截取，超出时明确写出省略数量。绝不重新注入助手长回答或原始工具输入。
 */
export function buildRecoveryPrompt(source: RecoverySource): string {
  const { turn } = source
  const error = resolveTurnError(turn)
  const summary = summarizeRecoverySource(source)
  const root = rootTurnOf(turn, source.turns)
  const reason = bound(
    error?.category === 'provider-repetition'
      ? '模型检测到重复生成（Provider finish_reason: repetition）'
      : error?.category === 'provider-output-limit'
        ? '模型输出达到长度上限被截断（Provider finish_reason: length）'
        : error?.category === 'provider-network-error'
          ? '模型服务网络中断（Provider finish_reason: network_error）'
          : error?.message ?? '模型生成意外中断',
    140,
  )

  const blocks: string[] = []
  let length = 0
  const remaining = (): number =>
    RECOVERY_PROMPT_CHAR_LIMIT - length - (blocks.length > 0 ? 1 : 0)
  const push = (block: string): boolean => {
    if (!block) return false
    const separator = blocks.length > 0 ? 1 : 0
    if (length + separator + block.length > RECOVERY_PROMPT_CHAR_LIMIT) return false
    blocks.push(block)
    length += separator + block.length
    return true
  }
  const pushList = (options: Omit<FitListOptions, 'budget'>, cap?: number): void => {
    const available = remaining()
    if (available <= 0) return
    const budget = Math.min(available, cap ?? available)
    const block = fitListBlock({ ...options, budget })
    if (push(block)) return
    const retryAvailable = remaining()
    if (retryAvailable > 0) push(fitListBlock({ ...options, budget: retryAvailable }))
  }

  // 最高优先级：标题与固定安全规则先占位，后续任何内容都不允许挤掉它们。
  push('【继续任务 · 恢复上下文】')
  push(`上一轮（${turn.id}）因「${reason}」中断。此前已经确认完成的文件改动与工具结果均已保留；请检查当前状态后从尚未完成的部分继续。`)
  push(RECOVERY_SAFETY_BLOCK)

  // 最高优先级：结果未知副作用与未执行/不完整工具调用分类。
  if (summary.unknownSideEffectTotal > 0) {
    pushList(
      {
        lead: `- 结果未知的副作用（共 ${summary.unknownSideEffectTotal} 项）`,
        entries: summary.unknownSideEffects,
        total: summary.unknownSideEffectTotal,
        separator: '、',
        trailing: '（不要自动重放；先检查实际状态再决定下一步）',
        omission: (omitted) => `；另有 ${omitted} 个结果未知工具未列出（受恢复上下文预算限制）`,
      },
      380,
    )
  }
  if (summary.incompleteToolCallTotal > 0) {
    pushList(
      {
        lead: `- 未执行/不完整的工具调用（共 ${summary.incompleteToolCallTotal} 个）`,
        entries: summary.incompleteToolCalls,
        total: summary.incompleteToolCallTotal,
        separator: '；',
        trailing: '（原始参数已丢弃，禁止重放残缺参数；需要时重新构造合法参数）',
        omission: (omitted) => `；另有 ${omitted} 个未执行工具调用未列出（受恢复上下文预算限制）`,
      },
      380,
    )
  }

  // 高优先级：原始目标、未完成计划、未解决失败与验收状态。
  const rawGoal = (root.input || turn.input || '（未记录原始目标）').replace(/\s+/g, ' ').trim()
  const goal =
    rawGoal.length > 700 ? `${rawGoal.slice(0, 690)}…（目标过长已截断，共 ${rawGoal.length} 字）` : rawGoal
  if (!push(`原始任务目标（只读引用，不要原样重发）：\n${goal}`)) {
    push(`原始任务目标（只读引用，不要原样重发）：\n${goal.slice(0, Math.max(0, remaining() - 30))}…`)
  }
  if (summary.openPlanTotal === 0) {
    push('- 任务计划：没有未完成的计划步骤（若当前任务仍有缺口，请按原始目标补齐）')
  } else {
    pushList(
      {
        lead: `- 任务计划未完成步骤（共 ${summary.openPlanTotal} 项）`,
        entries: summary.openPlanSteps,
        total: summary.openPlanTotal,
        separator: '；',
        omission: (omitted) => `；另有 ${omitted} 项未列出（受恢复上下文预算限制）`,
      },
      440,
    )
  }
  if (summary.unresolvedFailureTotal > 0) {
    pushList(
      {
        lead: `- 未解决的工具失败（共 ${summary.unresolvedFailureTotal} 项，需要先核对/修复）`,
        entries: summary.unresolvedFailures,
        total: summary.unresolvedFailureTotal,
        separator: '；',
        omission: (omitted) => `；另有 ${omitted} 项未列出（受恢复上下文预算限制）`,
      },
      380,
    )
  }
  push(`- 验收状态：${summary.verificationNote}`)

  // 普通优先级：文件与已完成步骤摘要只用剩余预算，整条取舍并写明省略数量。
  if (summary.changedFileTotal === 0) {
    push('- 已修改文件：无（上一轮没有确认落盘的文件改动）')
  } else {
    // 文件与已完成步骤都属于普通优先级：按剩余预算比例分配，避免文件列表独占全部空间。
    const availableForLow = Math.max(0, remaining() - (summary.completedStepTotal > 0 ? 140 : 0))
    const fileCap = Math.max(100, Math.floor(availableForLow * 0.45))
    pushList(
      {
        lead: `- 已修改文件（共 ${summary.changedFileTotal} 个；改动已保留；修改前请重新读取最新内容）`,
        entries: summary.changedFiles,
        total: summary.changedFileTotal,
        separator: '；',
        omission: (omitted) => `；受恢复上下文预算限制，另有 ${omitted} 个文件路径未列出`,
      },
      fileCap,
    )
  }
  if (summary.completedStepTotal === 0) {
    push('- 已完成的工具步骤：无')
  } else {
    pushList(
      {
        lead: `- 已完成的工具步骤（共 ${summary.completedStepTotal} 个；不要重复执行已确认完成的操作）`,
        entries: summary.completedSteps,
        total: summary.completedStepTotal,
        separator: '；',
        omission: (omitted) => `；受恢复上下文预算限制，另有 ${omitted} 个已完成步骤未列出`,
      },
      remaining(),
    )
  }

  return blocks.join('\n')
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
