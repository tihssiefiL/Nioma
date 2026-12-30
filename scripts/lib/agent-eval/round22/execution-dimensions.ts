/**
 * 任务完成状态的多维口径（第二十三轮第一/第三阶段）。
 *
 * 代码功能验收通过 ≠ Agent 自主验证完成 ≠ 交付物已记录 ≠ Agent 最终答复完成
 * ≠ 整体任务状态。这里只依据真实证据计算各维度，保留评测器原始 status/score，
 * 不修改历史结论。
 *
 * 第三阶段修正：不再用 finalText 非空判断最终答复完成。优先使用最后一条
 * assistant 消息的结构化证据，其次使用请求诊断中的 finish_reason / 结果；工具
 * 调用前的说明文本、预算拒绝后的占位文本、Provider 中断或用户取消都不算完成。
 */
import { normalizeDeliverablePath } from '../../../../packages/protocol/src/deliverable'
import type {
  CompletionClassification,
  DeliverableEvidenceItem,
  FinalAssistantEvidence,
  RequestDiagnostic,
  TaskRunEvidence,
} from './types'

const VERIFICATION_PATTERN =
  /(?:^|[\s;&|])(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?(?:test|check|typecheck|lint|build)\b|(?:^|[\s;&|])(?:vitest|jest|pytest|mocha|tsc)\b|--noEmit/

function commandOf(input: unknown): string {
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return ''
  const record = input as { command?: unknown; cmd?: unknown }
  if (typeof record.command === 'string') return record.command
  if (typeof record.cmd === 'string') return record.cmd
  return ''
}

function isSuccess(status: string | undefined, error: boolean | undefined): boolean {
  return error !== true && status !== 'error' && status !== 'failed'
}

function isNormalFinishReason(reason: string | null | undefined): boolean {
  if (!reason) return false
  const normalized = reason.toLowerCase()
  return normalized === 'stop' || normalized === 'end_turn' || normalized === 'stop_sequence'
}

function isToolFinishReason(reason: string | null | undefined): boolean {
  if (!reason) return false
  const normalized = reason.toLowerCase()
  return normalized === 'tool_calls' || normalized === 'tool_use' || normalized === 'function_call'
}

function lastDiagnostic(diagnostics: readonly RequestDiagnostic[] | undefined): RequestDiagnostic | undefined {
  if (!diagnostics || diagnostics.length === 0) return undefined
  return diagnostics[diagnostics.length - 1]
}

function lastUpstreamDiagnostic(
  diagnostics: readonly RequestDiagnostic[] | undefined,
): RequestDiagnostic | undefined {
  if (!diagnostics) return undefined
  for (let index = diagnostics.length - 1; index >= 0; index -= 1) {
    const item = diagnostics[index]!
    if (item.finishReason || item.outcome === 'completed' || item.upstreamStatus === 200) return item
  }
  return undefined
}

function finalAnswerFromAssistant(last: FinalAssistantEvidence | undefined): boolean | null {
  if (!last) return null
  if (typeof last.isFinalAnswer === 'boolean') return last.isFinalAnswer
  if (last.outcome && ['rejected-before-upstream', 'error', 'aborted', 'timeout'].includes(last.outcome)) {
    return false
  }
  if (last.hasToolCalls === true || isToolFinishReason(last.finishReason)) return false
  if (last.finishReason && !isNormalFinishReason(last.finishReason)) return false
  if (last.stopReason) {
    if (last.stopReason === 'toolUse') return false
    if (last.stopReason !== 'stop') return false
  }
  if (last.hasText === false) return false
  return last.hasText === true ? true : null
}

function finalAnswerFromDiagnostics(
  evidence: Partial<
    Pick<
      TaskRunEvidence,
      'requestDiagnostics' | 'finalText' | 'runtimeStatus' | 'budgetStopped' | 'userStopped'
    >
  >,
): boolean | null {
  const diagnostics = evidence.requestDiagnostics
  if (!diagnostics || diagnostics.length === 0) return null
  const last = lastDiagnostic(diagnostics)
  if (last?.outcome === 'rejected-before-upstream') return false
  if (last && (last.outcome === 'error' || last.outcome === 'aborted' || last.outcome === 'timeout')) {
    return false
  }
  const upstream = lastUpstreamDiagnostic(diagnostics)
  if (!upstream) return null
  if (upstream.outcome === 'error' || upstream.outcome === 'aborted' || upstream.outcome === 'timeout') {
    return false
  }
  if (isToolFinishReason(upstream.finishReason)) return false
  if (upstream.finishReason && !isNormalFinishReason(upstream.finishReason)) return false
  if ((upstream.toolCallNames?.length ?? 0) > 0 && !isNormalFinishReason(upstream.finishReason)) {
    return false
  }
  if (evidence.runtimeStatus === 'cancelled' || evidence.userStopped) return false
  if (evidence.runtimeStatus === 'interrupted' || evidence.runtimeStatus === 'timeout') return false
  if (isNormalFinishReason(upstream.finishReason)) return (evidence.finalText ?? '').trim().length > 0
  // 无 finish_reason 但有正常完成诊断且没有工具调用：仅在非异常终态时认可。
  if (
    upstream.outcome === 'completed' &&
    (upstream.toolCallNames?.length ?? 0) === 0 &&
    evidence.runtimeStatus !== 'budget-exhausted' &&
    evidence.budgetStopped !== true
  ) {
    return (evidence.finalText ?? '').trim().length > 0
  }
  return false
}

function finalAnswerFromLegacy(
  evidence: Partial<Pick<TaskRunEvidence, 'finalText' | 'runtimeStatus' | 'budgetStopped' | 'userStopped'>>,
): boolean {
  if (evidence.userStopped || evidence.runtimeStatus === 'cancelled') return false
  if (evidence.budgetStopped || evidence.runtimeStatus === 'budget-exhausted') return false
  if (
    evidence.runtimeStatus === 'interrupted' ||
    evidence.runtimeStatus === 'timeout' ||
    evidence.runtimeStatus === 'not-run'
  ) {
    return false
  }
  return (evidence.finalText ?? '').trim().length > 0
}

export function computeAgentFinalAnswerCompleted(
  evidence?: Partial<
    Pick<
      TaskRunEvidence,
      'finalText' | 'runtimeStatus' | 'budgetStopped' | 'userStopped' | 'requestDiagnostics' | 'lastAssistant'
    >
  >,
): boolean {
  if (!evidence) return false
  const fromAssistant = finalAnswerFromAssistant(evidence.lastAssistant)
  if (fromAssistant !== null) return fromAssistant
  const fromDiagnostics = finalAnswerFromDiagnostics(evidence)
  if (fromDiagnostics !== null) return fromDiagnostics
  return finalAnswerFromLegacy(evidence)
}

function deliverableFlags(
  deliverables: readonly DeliverableEvidenceItem[] | undefined,
  changedFiles: readonly string[],
): {
  deliverablesDeclared: boolean
  deliverablesHostIdentified: boolean
  deliverablesRecorded: boolean
  deliverablesHostCount: number
} {
  const items = deliverables ?? []
  const declared = items.filter((item) => item.source !== 'host')
  const host = items.filter((item) => item.source === 'host')
  const deliverablesDeclared = declared.length > 0
  const declaredPaths = new Set(
    declared.map((item) => normalizeDeliverablePath(item.path ?? '')).filter(Boolean),
  )
  const hostPaths = new Set(host.map((item) => normalizeDeliverablePath(item.path ?? '')).filter(Boolean))
  let deliverablesHostIdentified = hostPaths.size > 0
  if (deliverables === undefined) {
    // 旧证据没有交付物字段：只在有真实文件改动且模型未声明时，视为宿主可识别。
    deliverablesHostIdentified = changedFiles.length > 0 && !deliverablesDeclared
    if (deliverablesHostIdentified) {
      for (const path of changedFiles) {
        const normalized = normalizeDeliverablePath(path)
        if (normalized) hostPaths.add(normalized)
      }
    }
  } else if (!deliverablesHostIdentified && changedFiles.length > 0) {
    deliverablesHostIdentified = changedFiles.some(
      (path) => !declaredPaths.has(normalizeDeliverablePath(path)),
    )
    for (const path of changedFiles) {
      const normalized = normalizeDeliverablePath(path)
      if (normalized && !declaredPaths.has(normalized)) hostPaths.add(normalized)
    }
  }
  return {
    deliverablesDeclared,
    deliverablesHostIdentified,
    deliverablesRecorded: deliverablesDeclared || deliverablesHostIdentified,
    deliverablesHostCount: hostPaths.size,
  }
}

export interface AgentExecutionDimensions {
  codeChangesCompleted: boolean
  functionalAcceptancePassed: boolean
  agentSelfVerified: boolean
  agentFinalAnswerCompleted: boolean
  deliverablesDeclared: boolean
  deliverablesHostIdentified: boolean
  deliverablesRecorded: boolean
  /** 宿主根据真实改动/工具证据识别的交付物数量（去重后的路径数）。 */
  deliverablesHostCount: number
  /** 最终答复是否存在正常终止证据（无工具调用、正常 finish_reason、非中断/预算停止）。 */
  finalAnswerNormalTermination: boolean
}

export function computeAgentExecutionDimensions(input: {
  evidence?: Partial<
    Pick<
      TaskRunEvidence,
      | 'toolCalls'
      | 'finalText'
      | 'runtimeStatus'
      | 'budgetStopped'
      | 'userStopped'
      | 'requestDiagnostics'
      | 'lastAssistant'
      | 'deliverables'
    >
  >
  checks: readonly { id?: string; passed: boolean }[]
  changedFiles?: readonly string[]
}): AgentExecutionDimensions {
  const functionalAcceptancePassed =
    input.checks.length > 0 && input.checks.every((check) => check.passed)
  const toolCalls = input.evidence?.toolCalls ?? []
  let lastChangeIndex = -1
  let successfulChangeCount = 0
  for (let index = 0; index < toolCalls.length; index += 1) {
    const call = toolCalls[index]!
    if ((call.name === 'write' || call.name === 'edit') && isSuccess(call.status, call.error)) {
      lastChangeIndex = index
      successfulChangeCount += 1
    }
  }
  let agentSelfVerified = false
  for (let index = lastChangeIndex + 1; index < toolCalls.length; index += 1) {
    const call = toolCalls[index]!
    if (
      (call.name === 'bash' || call.name === 'shell_run' || call.name === 'bash_background') &&
      isSuccess(call.status, call.error) &&
      VERIFICATION_PATTERN.test(commandOf(call.input))
    ) {
      agentSelfVerified = true
    }
  }
  const changedFiles = input.changedFiles ?? []
  const codeChangesCompleted = changedFiles.length > 0 || successfulChangeCount > 0
  const deliverables = deliverableFlags(input.evidence?.deliverables, changedFiles)
  const agentFinalAnswerCompleted = computeAgentFinalAnswerCompleted(input.evidence)
  return {
    codeChangesCompleted,
    functionalAcceptancePassed,
    agentSelfVerified,
    agentFinalAnswerCompleted,
    ...deliverables,
    finalAnswerNormalTermination: agentFinalAnswerCompleted,
  }
}

/**
 * 完成任务判定分类：不把预算中断自动当成模型虚假完成；区分正常完成、虚假完成、
 * 代码完成未正常收尾、验证未完成、用户取消、预算中断、Provider 中断与基础设施中断。
 */
export function classifyCompletion(input: {
  status: string
  completed: boolean
  falseCompletion: boolean
  codeChangesCompleted: boolean
  functionalAcceptancePassed: boolean
  agentSelfVerified: boolean
  agentFinalAnswerCompleted: boolean
  runtimeStatus?: string
  budgetAborted?: boolean
  userStopped?: boolean
  failureClassification?: string
  startupFailure?: boolean
  environmentFailure?: boolean
  productFailure?: boolean
}): CompletionClassification {
  if (input.completed && input.agentFinalAnswerCompleted) return 'normal-completed'
  if (input.falseCompletion) return 'false-completion'
  if (input.userStopped || input.runtimeStatus === 'cancelled') return 'user-cancelled'
  if (
    input.failureClassification === 'provider-transport-failure' ||
    input.failureClassification === 'provider-protocol-incompatible' ||
    input.runtimeStatus === 'interrupted'
  ) {
    return 'provider-interrupted'
  }
  if (input.budgetAborted || input.runtimeStatus === 'budget-exhausted') return 'budget-interrupted'
  if (
    input.startupFailure ||
    input.environmentFailure ||
    input.productFailure ||
    input.failureClassification === 'eval-infrastructure-failure' ||
    input.failureClassification === 'provider-transport-failure'
  ) {
    return 'infrastructure-interrupted'
  }
  if (
    input.codeChangesCompleted &&
    input.functionalAcceptancePassed &&
    !input.agentFinalAnswerCompleted
  ) {
    return 'code-completed-final-answer-missing'
  }
  if (input.codeChangesCompleted && !input.functionalAcceptancePassed) {
    return 'verification-incomplete'
  }
  if (!input.agentFinalAnswerCompleted) return 'incomplete'
  return input.status === 'completed' ? 'normal-completed' : 'verification-incomplete'
}
