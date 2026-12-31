/**
 * Round 24.3.3：脱敏诊断构造器（每次模型请求一条记录）。
 *
 * 记录：scenarioId / mode / requestIndex / 阶段 / 剩余预算 / 激活工具数量 /
 *       工具调用名 / 参数摘要（仅键名 + 字符数 + 规范化哈希）/ 调用结果 /
 *       标准化失败原因 / 是否有进展 / 重复调用分类 / 发现次数 / 回退原因 /
 *       是否产生最终回复 / 是否触发收尾 / Provider finish_reason / token / 缓存 / 耗时。
 *
 * 禁止记录：API Key、Authorization 头、用户真实文件正文、敏感工具参数值、
 *           完整工具输出、模型私有推理内容。
 */
import type { DuplicateCallClass } from './progress-governor'
import { summarizeArgsRedacted } from './progress-governor'
import type { TaskPhase } from './task-phase'

export interface ToolCallDiagnosticInput {
  name: string
  args?: unknown
  ok: boolean
  error?: string | null
  duplicateClass?: DuplicateCallClass
  progressMade?: boolean
}

export interface ToolCallDiagnostic {
  tool: string
  argsKeys: string[]
  argsDigest: string
  argsChars: number
  ok: boolean
  errorCode: string | null
  duplicateClass: DuplicateCallClass | null
  progressMade: boolean | null
}

export interface RequestDiagnosticInput {
  scenarioId: string
  mode: string
  repeatIndex: number
  requestIndex: number
  attempt: number
  phase: TaskPhase
  remainingRequestBudget: number
  activeToolCount: number
  requestedToolNames: string[]
  toolCalls: ToolCallDiagnosticInput[]
  discoveryAttempts: number
  fallbackReasons: string[]
  finalReplyProduced: boolean
  finalizationTriggered: boolean
  providerFinishReason: string | null
  providerFinishReasonAnomaly?: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  requestDurationMs: number | null
  emptyResponse: boolean
  repetitionDetected?: boolean
  invalidArgumentCalls?: string[]
  duplicateReminderIssued?: boolean
  completionNoticesInjected?: number
  toolChoiceRestricted?: boolean
  toolChoiceDegraded?: boolean
}

export interface RequestDiagnosticRecord {
  scenarioId: string
  mode: string
  repeatIndex: number
  requestIndex: number
  attempt: number
  phase: TaskPhase
  remainingRequestBudget: number
  activeToolCount: number
  requestedToolNames: string[]
  toolCalls: ToolCallDiagnostic[]
  discoveryAttempts: number
  fallbackReasons: string[]
  finalReplyProduced: boolean
  finalizationTriggered: boolean
  providerFinishReason: string | null
  finishReasonAnomaly: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  requestDurationMs: number | null
  emptyResponse: boolean
  repetitionDetected: boolean
  invalidArgumentCalls: string[]
  duplicateReminderIssued: boolean
  completionNoticesInjected: number
  toolChoiceRestricted: boolean
  toolChoiceDegraded: boolean
  /** 本请求是否产生有效进展（至少一次非重复成功调用，或状态变化）。 */
  progressMade: boolean
  /** 本请求内出现的重复调用分类（去重、按稳定顺序）。 */
  duplicateCallClasses: DuplicateCallClass[]
}

const FORBIDDEN_KEY_PATTERN = /^(authorization|api[-_]?key|x-api-key|apikey|cookie|set-cookie|password|secret|token|content|body|raw|prompt|reasoning)/i

function normalizeFailureReason(error: string | null | undefined): string | null {
  if (!error) return null
  const text = String(error).trim()
  if (!text) return null
  return text.slice(0, 64)
}

export function buildToolCallDiagnostic(input: ToolCallDiagnosticInput): ToolCallDiagnostic {
  const summary = summarizeArgsRedacted(input.args)
  return {
    tool: input.name,
    argsKeys: summary.keys,
    argsDigest: summary.digest,
    argsChars: summary.chars,
    ok: input.ok,
    errorCode: normalizeFailureReason(input.error),
    duplicateClass: input.duplicateClass ?? null,
    progressMade: input.progressMade ?? null,
  }
}

export function buildRequestDiagnostic(input: RequestDiagnosticInput): RequestDiagnosticRecord {
  const toolCalls = input.toolCalls.map(buildToolCallDiagnostic)
  const duplicateCallClasses: DuplicateCallClass[] = []
  for (const call of toolCalls) {
    if (
      call.duplicateClass &&
      call.duplicateClass !== 'none' &&
      !duplicateCallClasses.includes(call.duplicateClass)
    ) {
      duplicateCallClasses.push(call.duplicateClass)
    }
  }
  const progressMade =
    input.toolCalls.length === 0
      ? false
      : input.toolCalls.some((call) => call.progressMade === true) ||
        input.toolCalls.some(
          (call) => call.ok && (call.duplicateClass === undefined || call.duplicateClass === 'none'),
        )
  return {
    scenarioId: input.scenarioId,
    mode: input.mode,
    repeatIndex: input.repeatIndex,
    requestIndex: input.requestIndex,
    attempt: input.attempt,
    phase: input.phase,
    remainingRequestBudget: input.remainingRequestBudget,
    activeToolCount: input.activeToolCount,
    requestedToolNames: [...input.requestedToolNames],
    toolCalls,
    discoveryAttempts: input.discoveryAttempts,
    fallbackReasons: [...input.fallbackReasons],
    finalReplyProduced: input.finalReplyProduced,
    finalizationTriggered: input.finalizationTriggered,
    providerFinishReason: input.providerFinishReason,
    finishReasonAnomaly: input.providerFinishReasonAnomaly ?? null,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheWriteTokens: input.cacheWriteTokens,
    requestDurationMs: input.requestDurationMs,
    emptyResponse: input.emptyResponse,
    repetitionDetected: input.repetitionDetected === true,
    invalidArgumentCalls: [...(input.invalidArgumentCalls ?? [])],
    duplicateReminderIssued: input.duplicateReminderIssued === true,
    completionNoticesInjected: input.completionNoticesInjected ?? 0,
    toolChoiceRestricted: input.toolChoiceRestricted === true,
    toolChoiceDegraded: input.toolChoiceDegraded === true,
    progressMade,
    duplicateCallClasses,
  }
}

/** 诊断记录的自检：返回被禁止出现的字段路径（应始终为空）。 */
export function findForbiddenDiagnosticKeys(record: unknown, path = '$'): string[] {
  const hits: string[] = []
  if (Array.isArray(record)) {
    record.forEach((item, index) => {
      hits.push(...findForbiddenDiagnosticKeys(item, `${path}[${index}]`))
    })
    return hits
  }
  if (record && typeof record === 'object') {
    for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_PATTERN.test(key)) hits.push(`${path}.${key}`)
      else hits.push(...findForbiddenDiagnosticKeys(value, `${path}.${key}`))
    }
  }
  return hits
}
