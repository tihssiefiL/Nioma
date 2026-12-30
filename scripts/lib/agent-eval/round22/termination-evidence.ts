/**
 * Round 23.7：任务终止语义的多信号判定。
 *
 * 不能仅凭 finish_reason=stop 把所有 aborted 改判成功。这里综合：
 * - 代理请求的原始 outcome 与结构化终止证据（阶段/终止事件/[DONE]/关闭原因）；
 * - Provider finish_reason 与工具调用声明；
 * - 最终 assistant 文本是否已经持久化（消息持久化证据）；
 * - 运行时最终状态、是否用户取消/预算拦截/超时/宿主退出。
 * 证据不足时返回 conflict-unknown / unknown，不猜测成功。
 */
import type {
  FinalAssistantEvidence,
  RequestDiagnostic,
  RequestTerminationEvidence,
  TaskRunEvidence,
  TerminationClassification,
} from './types'

export interface TerminationAssessment {
  classification: TerminationClassification
  modelNormalTermination: boolean
  finalAnswerCompleted: boolean
  conflict: boolean
  conflictResolved: boolean
  basis: string[]
  lastRequestOutcome?: string
  finishReason?: string
}

function normalized(value: string | undefined | null): string {
  return (value ?? '').toLowerCase()
}

export function isNormalFinishReason(reason: string | undefined | null): boolean {
  const value = normalized(reason)
  return value === 'stop' || value === 'end_turn' || value === 'stop_sequence'
}

export function isToolFinishReason(reason: string | undefined | null): boolean {
  const value = normalized(reason)
  return value === 'tool_calls' || value === 'tool_use' || value === 'function_call'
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

function terminationOf(diagnostic: RequestDiagnostic | undefined): RequestTerminationEvidence | undefined {
  return diagnostic?.termination
}

export type TerminationEvidenceInput = Partial<
  Pick<
    TaskRunEvidence,
    | 'requestDiagnostics'
    | 'lastAssistant'
    | 'finalText'
    | 'runtimeStatus'
    | 'budgetStopped'
    | 'userStopped'
    | 'budgetStopCode'
    | 'failureStage'
    | 'errorCategory'
    | 'environmentError'
    | 'lastAssistant'
  >
> & {
  finalMessagePersisted?: boolean
  hostExited?: boolean
}

/** 根据完整多信号证据评估终止语义与最终答复完成情况。 */
export function assessTermination(input: TerminationEvidenceInput): TerminationAssessment {
  const diagnostics = input.requestDiagnostics
  const last = lastDiagnostic(diagnostics)
  const upstream = lastUpstreamDiagnostic(diagnostics)
  const lastAssistant: FinalAssistantEvidence | undefined = input.lastAssistant
  const lastTermination = terminationOf(last)
  const upstreamTermination = terminationOf(upstream)
  const finishReason =
    lastAssistant?.finishReason ?? last?.finishReason ?? upstream?.finishReason ?? undefined
  const toolCalls = upstream?.toolCallNames?.length ?? last?.toolCallNames?.length ?? 0
  const hasToolCalls =
    lastAssistant?.hasToolCalls === true ||
    toolCalls > 0 ||
    isToolFinishReason(finishReason) ||
    lastAssistant?.stopReason === 'toolUse'
  const persistedText =
    input.finalMessagePersisted === true || (input.finalText ?? '').trim().length > 0
  const hasText = lastAssistant?.hasText ?? persistedText
  const lastOutcome = last?.outcome
  const runtimeStatus = input.runtimeStatus
  const basis: string[] = []

  const base = (extra: Partial<TerminationAssessment> = {}): TerminationAssessment => ({
    classification: 'unknown',
    modelNormalTermination: false,
    finalAnswerCompleted: false,
    conflict: false,
    conflictResolved: false,
    basis,
    ...(lastOutcome ? { lastRequestOutcome: lastOutcome } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...extra,
  })

  if (input.userStopped || runtimeStatus === 'cancelled') {
    basis.push('user-cancelled')
    if (lastTermination) basis.push(`termination-close:${lastTermination.closeCause}`)
    return base({ classification: 'user-cancelled' })
  }
  if (input.budgetStopped || runtimeStatus === 'budget-exhausted' || input.budgetStopCode) {
    basis.push('budget-interrupted')
    if (lastOutcome === 'rejected-before-upstream') basis.push('last-request-rejected-before-upstream')
    return base({ classification: 'budget-interrupted' })
  }

  // 宿主进程/应用退出（有独立信号时才认可）。
  if (input.hostExited === true) {
    basis.push('host-exit')
    return base({ classification: 'host-exit' })
  }

  const streamOrNetworkError =
    (lastOutcome === 'error' || upstream?.outcome === 'error') &&
    (lastTermination?.closeCause === 'upstream-error' ||
      upstreamTermination?.closeCause === 'upstream-error') &&
    !(typeof last?.upstreamStatus === 'number' && last.upstreamStatus >= 500) &&
    normalized(finishReason) !== 'error'
  if (streamOrNetworkError) {
    basis.push('network-interrupted', 'upstream-stream-error')
    if (lastTermination) basis.push(`termination-phase:${lastTermination.phase}`)
    return base({ classification: 'network-interrupted' })
  }
  const providerError =
    lastOutcome === 'error' ||
    upstream?.outcome === 'error' ||
    normalized(finishReason) === 'error' ||
    (typeof last?.upstreamStatus === 'number' && last.upstreamStatus >= 500)
  if (providerError) {
    basis.push('provider-error')
    if (lastOutcome) basis.push(`last-outcome:${lastOutcome}`)
    if (last?.upstreamStatus !== undefined) basis.push(`upstream-status:${last?.upstreamStatus}`)
    return base({ classification: 'provider-error' })
  }

  // 被预算/策略闸门在上游前拒绝（不是用户取消，也不代表模型完成）。
  if (lastOutcome === 'rejected-before-upstream') {
    const rule = last?.rejectionRule ?? ''
    if (/BUDGET|COST|REQUEST|RETRY|OUTPUT|MODEL_MISMATCH|TRACE/i.test(rule)) {
      basis.push('rejected-before-upstream')
      if (rule) basis.push(`rejection-rule:${rule}`)
      return base({ classification: 'budget-interrupted' })
    }
    basis.push('rejected-before-upstream')
    return base({ classification: 'conflict-unknown', conflict: true })
  }

  const terminalEventSeen =
    lastTermination?.terminalEventSeen === true ||
    upstreamTermination?.terminalEventSeen === true ||
    Boolean(finishReason) ||
    lastTermination?.doneMarkerSeen === true ||
    upstreamTermination?.doneMarkerSeen === true
  const phase = lastTermination?.phase ?? upstreamTermination?.phase ?? 'unknown'
  const closeCause = lastTermination?.closeCause ?? upstreamTermination?.closeCause
  const consumedAfterTerminal =
    phase === 'after-terminal' || phase === 'after-end' || lastTermination?.upstreamFinished === true

  // 显式最终答复标记（正常停止、无工具调用）仍然可信，但若伴随取消/中断已在上面拦截。
  if (
    lastAssistant?.isFinalAnswer === true &&
    hasText &&
    !hasToolCalls &&
    (isNormalFinishReason(finishReason) || !finishReason)
  ) {
    basis.push('last-assistant-final-answer')
    if (lastOutcome === 'completed') basis.push('request-completed')
    return base({
      classification: 'normal-completed',
      modelNormalTermination: true,
      finalAnswerCompleted: true,
    })
  }

  // 正常完成（包括只完成一次工具回合的正常模型终止；最终答复完成与否分开）。
  if (lastOutcome === 'completed' || lastAssistant?.outcome === 'completed') {
    if (isNormalFinishReason(finishReason) && !hasToolCalls) {
      if (persistedText && hasText !== false) {
        basis.push('normal-finish-reason', 'persisted-final-message', 'no-tool-calls')
        return base({
          classification: 'normal-completed',
          modelNormalTermination: true,
          finalAnswerCompleted: true,
        })
      }
      basis.push('normal-finish-reason', 'no-persisted-final-message')
      return base({
        classification: 'normal-completed',
        modelNormalTermination: true,
        finalAnswerCompleted: false,
      })
    }
    if (isToolFinishReason(finishReason) || hasToolCalls) {
      basis.push('tool-call-turn')
      return base({
        classification: 'normal-completed',
        modelNormalTermination: true,
        finalAnswerCompleted: false,
      })
    }
    // 无 finish_reason 但代理记录 completed 且无工具调用：与旧逻辑一致，仅在非中断终态认可。
    if (
      runtimeStatus !== 'interrupted' &&
      runtimeStatus !== 'timeout' &&
      runtimeStatus !== 'failed' &&
      persistedText &&
      !hasToolCalls
    ) {
      basis.push('request-completed', 'persisted-final-message', 'no-tool-calls')
      return base({
        classification: 'normal-completed',
        modelNormalTermination: true,
        finalAnswerCompleted: true,
      })
    }
  }

  // 客户端/连接关闭与正常终止的竞态：只有同时具备完整终止事件、无工具调用、
  // 最终消息已持久化、运行时正常收尾且无取消/预算时，才归类为“正常消费后关闭”。
  const abortedOrCancelled =
    lastOutcome === 'aborted' ||
    lastOutcome === 'cancelled' ||
    lastAssistant?.outcome === 'aborted' ||
    lastAssistant?.outcome === 'cancelled'
  if (abortedOrCancelled) {
    const conflict = Boolean(terminalEventSeen || isNormalFinishReason(finishReason))
    const strongEvidence =
      terminalEventSeen &&
      isNormalFinishReason(finishReason) &&
      !hasToolCalls &&
      hasText !== false &&
      persistedText &&
      (runtimeStatus === 'completed' || runtimeStatus === undefined) &&
      (consumedAfterTerminal || lastTermination === undefined)
    if (strongEvidence) {
      basis.push(
        `proxy-outcome:${lastOutcome}`,
        'finish-reason-normal',
        'no-tool-calls',
        'persisted-final-message',
        'runtime-completed',
      )
      if (lastTermination) {
        basis.push(`termination-phase:${phase}`)
        if (lastTermination.doneMarkerSeen) basis.push('done-marker-seen')
        if (lastTermination.consumerClosed) basis.push('consumer-closed')
      } else {
        basis.push('legacy-termination-metadata-absent')
      }
      return base({
        classification: 'normal-post-consumption-close',
        modelNormalTermination: true,
        finalAnswerCompleted: true,
        conflict,
        conflictResolved: true,
      })
    }
    if (terminalEventSeen && isNormalFinishReason(finishReason) && !persistedText) {
      basis.push('terminal-but-final-message-not-persisted')
      return base({ classification: 'conflict-unknown', conflict: true })
    }
    if (lastTermination && phase !== 'after-terminal' && phase !== 'after-end') {
      basis.push(`stream-interrupted-at:${phase}`, `close-cause:${closeCause ?? 'unknown'}`)
    } else {
      basis.push(`request-${lastOutcome}`, `close-cause:${closeCause ?? 'unknown'}`)
    }
    if (runtimeStatus === 'interrupted' || runtimeStatus === 'timeout') {
      basis.push(`runtime:${runtimeStatus}`)
    }
    return base({ classification: 'network-interrupted' })
  }

  // 运行时中断/超时且没有明确的 Provider 异常：归为网络中断或宿主退出。
  if (runtimeStatus === 'interrupted' || runtimeStatus === 'timeout') {
    if (lastTermination?.closeCause === 'proxy-stop') {
      basis.push('proxy-stop', `runtime:${runtimeStatus}`)
      return base({ classification: 'host-exit' })
    }
    basis.push(`runtime:${runtimeStatus}`)
    return base({ classification: 'network-interrupted' })
  }

  if (
    last?.outcome === undefined &&
    lastAssistant === undefined &&
    input.environmentError
  ) {
    basis.push('environment-error')
    return base({ classification: 'host-exit' })
  }

  // 无请求诊断的旧式证据：仅当显式正常收尾且已有持久化最终文本时认可。
  if (
    diagnostics === undefined &&
    (lastAssistant?.isFinalAnswer === true || (persistedText && runtimeStatus === 'completed'))
  ) {
    basis.push('legacy-final-message', 'runtime-completed')
    return base({
      classification: 'normal-completed',
      modelNormalTermination: true,
      finalAnswerCompleted: true,
    })
  }

  basis.push('insufficient-termination-evidence')
  return base({ classification: 'unknown' })
}

/** 仅用于判断模型请求是否正常终止（不要求最终答复存在）。 */
export function assessModelNormalTermination(input: TerminationEvidenceInput): boolean {
  return assessTermination(input).modelNormalTermination
}
