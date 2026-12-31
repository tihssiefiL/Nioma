/**
 * Round 24.3.3：任务执行阶段与收尾控制（仅用于隔离评测执行器）。
 *
 * 设计约束：
 * - 阶段判断只依赖**模型可见上下文**（已发生工具调用/结果）、用户目标与可观察执行状态
 *   （剩余请求预算、是否已有最终回复）；不读取标准答案、验证器结果、plannedCalls、
 *   场景 ID、预期工具序列或评分结果。
 * - 明确区分三件事：
 *   1. 工具执行成功（单次调用 ok）；
 *   2. 任务目标达成（由独立验证器在事后评分，本模块**不**判定成功）；
 *   3. 最终回复已交付（assistant 输出了非空最终文本且没有继续调用工具）。
 * - 收尾动作是有界的：只在请求预算即将耗尽时强制一次最终回复；其余情况仅给出
 *   一次 advisory 提示，不阻止模型继续调用工具，避免为了收尾牺牲任务目标质量。
 * - 禁止把「模型输出了一段结束文字」认定为任务成功：`completionClass` 分开记录
 *   目标是否达成、是否正常回复、是否部分完成、是否预算耗尽/工具失败/Provider 异常/取消。
 */

export type TaskPhase =
  | 'executing'
  | 'verifying'
  | 'ready_to_finalize'
  | 'finalizing'
  | 'completed'
  | 'partial'
  | 'blocked'
  | 'failed'

export type FinalizationStage = 'none' | 'advisory' | 'forced_final'

export type ToolChoiceMode = 'none' | 'omit' | 'auto'

export interface FinalizationPolicy {
  enabled: boolean
  /** 至少为最终回复保留的请求数（默认 1）。 */
  reserveFinalReplyRequests: number
  /** 在剩余请求数 <= 该值时给出预算提示（默认 2）。 */
  budgetNoticeLeadRequests: number
  /** 最终回复阶段的工具限制方式：none(provider 原生 tool_choice) / omit(不下发工具) / auto(先 none，拒绝后降级 omit)。 */
  toolChoiceMode: ToolChoiceMode
  /** 每个任务最多强制多少次最终回复请求（默认 1，有界）。 */
  maxForcedFinalRequests: number
  /** 每个任务最多注入多少次完成证据提示（默认 1）。 */
  maxCompletionNotices: number
}

export const DEFAULT_FINALIZATION_POLICY: FinalizationPolicy = {
  enabled: false,
  reserveFinalReplyRequests: 1,
  budgetNoticeLeadRequests: 2,
  toolChoiceMode: 'auto',
  maxForcedFinalRequests: 1,
  maxCompletionNotices: 1,
}

export function resolveFinalizationPolicy(
  overrides: Partial<FinalizationPolicy> | undefined,
): FinalizationPolicy {
  const base = { ...DEFAULT_FINALIZATION_POLICY, ...(overrides ?? {}) }
  return {
    ...base,
    reserveFinalReplyRequests: Math.max(0, Math.trunc(base.reserveFinalReplyRequests)),
    budgetNoticeLeadRequests: Math.max(0, Math.trunc(base.budgetNoticeLeadRequests)),
    maxForcedFinalRequests: Math.max(0, Math.trunc(base.maxForcedFinalRequests)),
    maxCompletionNotices: Math.max(0, Math.trunc(base.maxCompletionNotices)),
  }
}

export interface ToolCallObservation {
  name: string
  args?: Record<string, unknown>
  ok: boolean
  error?: string | null
}

const TEST_LIKE_COMMAND = /(^|[\s;&|])((bun|npm|pnpm|yarn)\s+(run\s+)?)?(test|typecheck|lint|build|check|vitest|jest|pytest|tsc)([\s;&|]|$)/i

const MUTATING_TOOLS = new Set([
  'write',
  'edit',
  'propose_plan',
  'page_act',
  'page_open',
  'page_evaluate',
  'delegate_agent',
  'delegate_agents',
  'memory_add',
  'memory_update',
  'memory_delete',
  'todo_add',
  'todo_toggle',
  'todo_delete',
  'task_plan',
  'task_set_status',
  'task_clear',
  'job_cancel',
  'present',
])

const PAGE_VERIFICATION_TOOLS = new Set([
  'page_extract',
  'page_observe',
  'page_screenshot',
  'page_find',
  'page_wait',
])

function commandOf(args: Record<string, unknown> | undefined): string {
  if (!args) return ''
  if (typeof args.command === 'string') return args.command
  return ''
}

export function isTestLikeCommand(command: string): boolean {
  return TEST_LIKE_COMMAND.test(command)
}

/** 工具调用是否会改变工作区/页面/协作状态（用于「修改后允许重新读取验证」）。 */
export function isMutatingCall(call: Pick<ToolCallObservation, 'name' | 'args'>): boolean {
  if (call.name === 'bash' || call.name === 'shell_run') {
    return !isTestLikeCommand(commandOf(call.args))
  }
  return MUTATING_TOOLS.has(call.name)
}

/** 工具调用是否属于「验证」性质（测试命令或页面状态确认）。 */
export function isVerificationCall(call: Pick<ToolCallObservation, 'name' | 'args'>): boolean {
  if (call.name === 'bash' || call.name === 'shell_run') {
    return isTestLikeCommand(commandOf(call.args))
  }
  return PAGE_VERIFICATION_TOOLS.has(call.name)
}

export interface FinalizationNotice {
  kind: 'budget_notice' | 'completion_notice' | 'unfinished_notice' | 'final_directive'
  text: string
}

export interface FinalizationDecision {
  /** 本次请求前的可观察阶段（进入 finalizing 时会直接给出 finalizing）。 */
  phase: TaskPhase
  /** 本次请求前的剩余请求预算（含本次）。 */
  remainingRequests: number
  /** 是否处于强制最终回复阶段。 */
  forceFinalReply: boolean
  /** 本次请求是否应限制工具调用（结合 toolChoiceMode 与降级状态）。 */
  restrictToolCalls: boolean
  /** 使用的 provider 级 tool_choice 选项；restrictToolCalls=false 时为 undefined。 */
  toolChoice?: 'none'
  /** 是否应该从请求体中移除 tools（结构降级，Provider 无条件兼容）。 */
  omitTools: boolean
  notices: FinalizationNotice[]
  /** 阶段发生迁移时记录（诊断用）。 */
  phaseBefore: TaskPhase
}

export interface TaskCompletionSummary {
  phase: TaskPhase
  finalReplyProduced: boolean
  goalMutationObserved: boolean
  verificationPassed: boolean
  evidenceSuccessCount: number
  toolFailureCount: number
  unrecoveredFailure: boolean
  forcedFinalRequests: number
  noticesInjected: number
  blockedReason: string | null
}

export interface TaskFinalizationOptions {
  /** 用户原始目标文本（仅用于在收尾指令中复述目标，不回传隐藏信息）。 */
  userGoal: string
  /** 单任务请求上限。 */
  maxRequests: number
  policy?: Partial<FinalizationPolicy>
}

export class TaskFinalizationController {
  readonly userGoal: string
  readonly maxRequests: number
  readonly policy: FinalizationPolicy

  private phase: TaskPhase = 'executing'
  private mutationSeen = false
  private verificationPassed = false
  private evidenceSuccessCount = 0
  private toolFailureCount = 0
  private lastTurnAllOk = false
  private lastFailureError: string | null = null
  private lastTurnHadAnyCall = false
  private finalReplyProduced = false
  private finalContent = ''
  private forcedFinalRequests = 0
  private completionNoticesInjected = 0
  private budgetNoticesInjected = 0
  private unfinishedNoticesInjected = 0
  private noticesInjected = 0
  private degradationUsed = false
  private lastPhaseChange: TaskPhase | null = null

  constructor(options: TaskFinalizationOptions) {
    this.userGoal = options.userGoal
    this.maxRequests = Math.max(1, Math.trunc(options.maxRequests))
    this.policy = resolveFinalizationPolicy(options.policy)
  }

  /** 请求前决策：只读取累计可观察状态与剩余预算，不读取任何评测答案。 */
  beforeRequest(
    requestsStarted: number,
    input?: {
      /** 来自可观察进展追踪的用户要求未完成项标签（例如缺少截图/提取）；不包含答案。 */
      unfinishedRequirements?: string[]
    },
  ): FinalizationDecision {
    const remaining = Math.max(0, this.maxRequests - requestsStarted)
    const phaseBefore = this.computeExecutingPhase()
    const unfinished = (input?.unfinishedRequirements ?? []).filter((item) => item.length > 0)
    const notices: FinalizationNotice[] = []
    let forceFinalReply = false
    let restrictToolCalls = false
    let phase: TaskPhase = phaseBefore
    // 未完成用户要求时不能进入 ready_to_finalize（不得因部分工具成功而提前催促收尾）。
    if (unfinished.length > 0 && phase === 'ready_to_finalize') phase = 'verifying'

    if (this.policy.enabled && !this.finalReplyProduced) {
      const reserve = this.policy.reserveFinalReplyRequests
      const allowedForced =
        this.policy.maxForcedFinalRequests + (this.degradationUsed ? 1 : 0)
      if (remaining > 0 && remaining <= reserve && this.forcedFinalRequests < allowedForced) {
        forceFinalReply = true
        restrictToolCalls = true
        phase = 'finalizing'
        notices.push({ kind: 'final_directive', text: this.finalDirective(remaining, unfinished) })
      } else if (
        unfinished.length > 0 &&
        remaining > reserve &&
        remaining <= Math.max(this.policy.budgetNoticeLeadRequests + 1, 4) &&
        this.unfinishedNoticesInjected === 0
      ) {
        notices.push({
          kind: 'unfinished_notice',
          text: this.unfinishedNotice(remaining, unfinished),
        })
      } else if (
        remaining > reserve &&
        remaining <= this.policy.budgetNoticeLeadRequests &&
        this.budgetNoticesInjected === 0
      ) {
        notices.push({ kind: 'budget_notice', text: this.budgetNotice(remaining) })
      } else if (
        phaseBefore === 'ready_to_finalize' &&
        unfinished.length === 0 &&
        this.completionNoticesInjected < this.policy.maxCompletionNotices
      ) {
        notices.push({ kind: 'completion_notice', text: this.completionNotice() })
        phase = 'ready_to_finalize'
      }
    } else if (
      this.policy.enabled &&
      !this.finalReplyProduced &&
      remaining > 0 &&
      phaseBefore === 'ready_to_finalize' &&
      unfinished.length === 0 &&
      this.completionNoticesInjected < this.policy.maxCompletionNotices
    ) {
      notices.push({ kind: 'completion_notice', text: this.completionNotice() })
    }

    const mode = this.effectiveToolChoiceMode()
    const omitTools = restrictToolCalls && mode === 'omit'
    const toolChoice = restrictToolCalls && mode === 'none' ? 'none' : undefined

    if (forceFinalReply) this.forcedFinalRequests += 1
    for (const notice of notices) {
      if (notice.kind === 'final_directive') {
        this.noticesInjected += 1
      } else if (notice.kind === 'completion_notice') {
        this.completionNoticesInjected += 1
        this.noticesInjected += 1
      } else if (notice.kind === 'unfinished_notice') {
        this.unfinishedNoticesInjected += 1
        this.noticesInjected += 1
      } else {
        this.budgetNoticesInjected += 1
        this.noticesInjected += 1
      }
    }
    this.recordPhase(phase)
    return {
      phase,
      remainingRequests: remaining,
      forceFinalReply,
      restrictToolCalls,
      ...(toolChoice ? { toolChoice } : {}),
      omitTools,
      notices,
      phaseBefore,
    }
  }

  /** Provider 拒绝 tool_choice 参数时的安全降级（每个任务只降级一次）。 */
  noteToolChoiceRejected(): boolean {
    if (this.policy.toolChoiceMode !== 'auto' || this.degradationUsed) return false
    this.degradationUsed = true
    return true
  }

  getToolChoiceDegraded(): boolean {
    return this.degradationUsed
  }

  private effectiveToolChoiceMode(): 'none' | 'omit' {
    if (this.policy.toolChoiceMode === 'omit') return 'omit'
    if (this.policy.toolChoiceMode === 'auto' && this.degradationUsed) return 'omit'
    return 'none'
  }

  /** 记录一轮工具调用结果（全部调用都必须来自真实的工具结果）。 */
  recordToolCalls(calls: ToolCallObservation[]): void {
    if (calls.length === 0) return
    this.lastTurnHadAnyCall = true
    let allOk = true
    for (const call of calls) {
      if (!call.ok) {
        allOk = false
        this.toolFailureCount += 1
        this.lastFailureError = call.error ?? 'tool_error'
        continue
      }
      this.lastFailureError = null
      const mutating = isMutatingCall(call)
      if (mutating) {
        this.mutationSeen = true
        this.verificationPassed = false
        continue
      }
      if (isVerificationCall(call)) {
        if (!this.verificationPassed) this.verificationPassed = true
        this.evidenceSuccessCount += 1
        continue
      }
      this.evidenceSuccessCount += 1
    }
    this.lastTurnAllOk = allOk
    this.recordPhase(this.computeExecutingPhase())
  }

  /** 记录一次模型回复；有内容且没有工具调用时视为最终回复已交付。 */
  recordAssistantReply(input: { content: string; toolCallCount: number }): void {
    if (input.toolCallCount > 0) return
    const content = input.content.trim()
    if (content.length === 0) return
    this.finalReplyProduced = true
    this.finalContent = content
  }

  getPhase(): TaskPhase {
    return this.phase
  }

  getFinalReplyProduced(): boolean {
    return this.finalReplyProduced
  }

  getFinalContentLength(): number {
    return this.finalContent.length
  }

  /** 最终回复正文（仅用于内存内语义分类，不写入报告/诊断）。 */
  getFinalContent(): string {
    return this.finalContent
  }

  getLastPhaseChange(): TaskPhase | null {
    return this.lastPhaseChange
  }

  private computeExecutingPhase(): TaskPhase {
    if (this.lastTurnHadAnyCall && !this.lastTurnAllOk) return 'executing'
    if (this.verificationPassed) return 'ready_to_finalize'
    if (this.mutationSeen && this.lastTurnHadAnyCall) return 'verifying'
    return 'executing'
  }

  private recordPhase(next: TaskPhase): void {
    if (next !== this.phase) {
      this.lastPhaseChange = next
      this.phase = next
    }
  }

  /** 收尾结束：给出终态阶段与可观察摘要（不判定目标是否达成）。 */
  finish(input: {
    stopReason: string
    taskError: string | null
    cancelled: boolean
    providerError: boolean
    /** 可观察进展中仍然缺失的用户要求（为空表示未发现缺失）。 */
    unfinishedRequirements?: string[]
  }): TaskCompletionSummary {
    const unrecoveredFailure = this.toolFailureCount > 0 && this.lastFailureError !== null
    const unfinished = (input.unfinishedRequirements ?? []).filter((item) => item.length > 0)
    let phase: TaskPhase
    if (input.cancelled || input.taskError === 'cancelled') {
      phase = 'failed'
    } else if (input.providerError || (input.taskError !== null && !input.taskError.startsWith('budget_exceeded'))) {
      phase = this.isBlockingError(input.taskError) ? 'blocked' : 'failed'
    } else if (this.finalReplyProduced) {
      if (unfinished.length > 0) phase = 'partial'
      else if (unrecoveredFailure && !this.verificationPassed) phase = 'partial'
      else if (this.mutationSeen && !this.verificationPassed) phase = 'partial'
      else if (this.evidenceSuccessCount === 0 && !this.mutationSeen) phase = 'partial'
      else phase = 'completed'
    } else if (unfinished.length > 0) {
      phase = this.evidenceSuccessCount > 0 || this.mutationSeen ? 'partial' : 'blocked'
    } else if (unrecoveredFailure) {
      phase = this.evidenceSuccessCount > 0 || this.mutationSeen ? 'partial' : 'blocked'
    } else if (this.evidenceSuccessCount > 0 || this.mutationSeen) {
      phase = 'partial'
    } else if (input.stopReason === 'max_requests' || input.taskError?.startsWith('budget_exceeded')) {
      phase = 'partial'
    } else {
      phase = 'failed'
    }
    this.recordPhase(phase)
    return {
      phase,
      finalReplyProduced: this.finalReplyProduced,
      goalMutationObserved: this.mutationSeen,
      verificationPassed: this.verificationPassed,
      evidenceSuccessCount: this.evidenceSuccessCount,
      toolFailureCount: this.toolFailureCount,
      unrecoveredFailure,
      forcedFinalRequests: this.forcedFinalRequests,
      noticesInjected: this.noticesInjected,
      blockedReason: phase === 'blocked' ? (this.lastFailureError ?? input.taskError) : null,
    }
  }

  private isBlockingError(error: string | null): boolean {
    if (!error) return false
    return (
      error === 'repeated_call_blocked' ||
      error.startsWith('permission') ||
      error.startsWith('workspace') ||
      error.startsWith('isolation')
    )
  }

  private budgetNotice(remaining: number): string {
    return (
      `【预算提示】本任务还有 ${remaining} 次模型请求（含本次）。` +
      '若目标已经达成或验证已经通过，请直接输出最终答复，不要继续探索；' +
      '如果仍需调用工具，请优先选择最关键、信息增量最大的一步。'
    )
  }

  private completionNotice(): string {
    return (
      '【完成证据】最近一次验证已经通过，且此后没有新的修改。' +
      '只有当用户明确要求的每个步骤都有工具结果支撑时，才可以直接输出最终答复并声称完成；' +
      '如仍有尚未满足的用户要求或尚未验证的结果，请继续用工具完成，或在预算不足时如实说明未完成部分。' +
      '不要重复已经通过的验证。'
    )
  }

  private finalDirective(remaining: number, unfinished: string[] = []): string {
    const goal = this.userGoal.replace(/\s+/g, ' ').trim()
    const truncatedGoal = goal.length > 240 ? `${goal.slice(0, 240)}…` : goal
    const status = this.verificationPassed
      ? '最新一次验证已通过。'
      : this.mutationSeen
        ? '已经有修改，但尚未看到通过验证的结果。'
        : this.evidenceSuccessCount > 0
          ? '已经收集到部分工具结果。'
          : '尚未收集到有效工具结果。'
    const unfinishedLines =
      unfinished.length > 0
        ? `\n- 尚缺工具结果支撑的用户要求：${unfinished.join('；')}（属于未完成，不得声称全部完成）`
        : ''
    return (
      `【收尾阶段】本任务只剩最后 ${remaining} 次模型请求预算，不能再调用工具。` +
      `请基于已经获得的工具结果直接输出最终答复：\n` +
      `- 用户目标：${truncatedGoal}\n` +
      `- 当前可观察状态：${status}${unfinishedLines}\n` +
      `- 说明已完成的部分及其工具依据；若目标未全部完成，如实列出未完成事项、失败原因与阻塞点；\n` +
      `- 不要编造未执行的验证，也不要把未完成说成已完成。`
    )
  }

  private unfinishedNotice(remaining: number, unfinished: string[]): string {
    return (
      `【未完成目标】用户要求的以下结果尚缺工具结果：${unfinished.join('；')}。` +
      `本任务还有 ${remaining} 次模型请求（含本次）；请优先用已激活的页面工具完成这些必要步骤，` +
      '不要跳过它们或提前声称全部完成；若预算不足请如实说明未完成部分。'
    )
  }
}

export type CompletionClass =
  | 'goal_completed_replied'
  | 'goal_completed_no_reply'
  | 'partial_replied'
  | 'not_completed'
  | 'budget_exhausted'
  | 'tool_failed'
  | 'provider_error'
  | 'cancelled'

/** 汇总「目标是否达成」与「是否正常回复」为互斥的完成类别（不改变评分口径）。 */
export function classifyCompletion(input: {
  goalAchieved: boolean
  goalStatus: 'passed' | 'partial' | 'failed'
  finalReplyProduced: boolean
  phase: TaskPhase
  budgetExhausted: boolean
  providerError: boolean
  cancelled: boolean
  toolFailureObserved: boolean
}): CompletionClass {
  if (input.cancelled) return 'cancelled'
  if (input.goalAchieved) {
    return input.finalReplyProduced ? 'goal_completed_replied' : 'goal_completed_no_reply'
  }
  if (input.providerError) return 'provider_error'
  if (input.goalStatus === 'partial' && input.finalReplyProduced) return 'partial_replied'
  if (input.budgetExhausted && !input.finalReplyProduced) return 'budget_exhausted'
  if (input.toolFailureObserved && input.phase === 'blocked') return 'tool_failed'
  if (input.goalStatus === 'partial') return 'partial_replied'
  return 'not_completed'
}
