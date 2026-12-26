/**
 * 工具调用失败诊断（第四轮 P1）：纯函数、脱敏、可聚合。
 *
 * 数据来源：评测运行从 `sessions/<id>/events.jsonl` 解析出的步骤（`StepLite`）。
 * 这些步骤带有工具参数与输出，但诊断结果**绝不复制**它们：只保留工具名、序号、
 * 状态、耗时、错误码 / 分类、阶段、重复与恢复关系等可聚合枚举与计数。
 * 不保存：原始参数、原始输出、文件内容、用户输入、绝对路径、凭据。
 *
 * 失败分类只依据确定性证据（错误码前缀 / 已知错误文案），无法可靠归类时记
 * `UNKNOWN`，不按关键词猜产品缺陷。分类不改变任何工具执行行为。
 */

import type { RecoveryOutcome, StepLite, ToolStats } from './types'

export const TOOL_FAILURE_CATEGORIES = [
  'INVALID_ARGUMENT',
  'MISSING_ARGUMENT',
  'INVALID_PATH',
  'PATH_OUTSIDE_GRANT',
  'FILE_NOT_FOUND',
  'TARGET_EXISTS',
  'NOT_A_DIRECTORY',
  'CONTENT_MISMATCH',
  'PERMISSION_DENIED',
  'APPROVAL_REJECTED',
  'PLAN_REQUIRED',
  'COMMAND_FAILED',
  'COMMAND_NOT_FOUND',
  'TOOL_UNAVAILABLE',
  'TOOL_TIMEOUT',
  'NETWORK_ERROR',
  'RESOURCE_LIMIT',
  'MEMORY_SCOPE_DENIED',
  'MCP_ERROR',
  'USER_CANCELLED',
  'INTERNAL_ERROR',
  'UNKNOWN',
] as const
export type ToolFailureCategory = (typeof TOOL_FAILURE_CATEGORIES)[number]

export const TOOL_FAILURE_STAGES = [
  'parameter',
  'path',
  'permission',
  'approval',
  'plan',
  'execution',
  'timeout',
  'unknown',
] as const
export type ToolFailureStage = (typeof TOOL_FAILURE_STAGES)[number]

export const RECOVERY_RELATIONS = [
  'retried-succeeded',
  'retried-failed',
  'alternative-tool-succeeded',
  'no-retry',
  'unknown',
] as const
export type ToolRecoveryRelation = (typeof RECOVERY_RELATIONS)[number]

/** 单次工具调用的脱敏诊断记录（不含参数 / 输出原文）。 */
export interface ToolCallDiagnostic {
  /** 本次运行内的调用序号（从 0 开始，仅工具调用，不含自动验收 / 追加指令）。 */
  callIndex: number
  /** 所属轮次（turnId / runId），便于跨会话定位；不含用户输入。 */
  runId: string | null
  toolName: string
  status: 'ok' | 'error' | 'running' | 'unknown'
  durationMs: number | null
  /** 仅失败调用有值。 */
  failureStage: ToolFailureStage | null
  errorCategory: ToolFailureCategory | null
  /** 已知稳定错误码（如 PATH_OUTSIDE_GRANT / TOOL_TIMEOUT）；识别不到为 null。 */
  errorCode: string | null
  /** 是否值得在「原目标未变」前提下重试；无法判断为 null。 */
  retryable: boolean | null
  /** 权限 / 审批层结论（仅对权限类失败有确定值）。 */
  permissionDecision: 'denied' | null
  /** 失败后的恢复关系（仅失败调用有值；不确定性保持 unknown）。 */
  recoveryRelation: ToolRecoveryRelation | null
  /** 同名同参重复调用（从第 2 次起计）。 */
  repeatedCall: boolean
  /** 连续同名同参且状态 / 输出完全一致的疑似无效重复。 */
  suspectedInvalidRepeat: boolean
  /** 该失败调用所属任务最终判定的恢复结果（由运行器在分类后写入；未知为 null）。 */
  recoveryOutcome: RecoveryOutcome | null
}

export interface ToolDiagnosticsSummary {
  callCount: number
  failureCount: number
  /** 各工具调用次数与失败次数（按工具名排序，便于聚合）。 */
  byTool: Record<string, { calls: number; failures: number }>
  failureCategories: Partial<Record<ToolFailureCategory, number>>
  failureStages: Partial<Record<ToolFailureStage, number>>
  recoveryRelations: Partial<Record<ToolRecoveryRelation, number>>
  /** 有确定性分类的失败数（category !== UNKNOWN）。 */
  attributableFailures: number
  /** 无法可靠归类的失败数。 */
  unknownFailures: number
  repeatedCallCount: number
  suspectedInvalidRepeatCount: number
  calls: ToolCallDiagnostic[]
  /** 任务级恢复结果（由运行器写入）。 */
  taskRecoveryOutcome: RecoveryOutcome | null
}

/** 稳定错误码集合（协议错误码字典的键）；只做名称匹配，不解释文案。 */
const KNOWN_ERROR_CODES = new Set([
  'PATH_OUTSIDE_GRANT',
  'GRANT_READ_ONLY',
  'SANDBOX_WRITE_DENIED',
  'BLOCKED_COMMAND',
  'APPROVAL_REQUIRED',
  'USER_DENIED',
  'APPROVAL_TIMEOUT',
  'TOOL_TIMEOUT',
  'USER_NO_ANSWER',
  'INTERACTION_INVALID',
  'NIOMA_PATH_GUARD',
  'PLAN_REQUIRED',
  'RUN_FAILED',
  'RUN_IN_PROGRESS',
  'RUN_LIMIT_REACHED',
  'HOST_REQUEST_FAILED',
  'DELEGATION_UNAVAILABLE',
  'TOOL_OUTPUT_TOO_LARGE',
])

const CODE_CATEGORY: Record<string, { category: ToolFailureCategory; stage: ToolFailureStage; retryable: boolean }> = {
  PATH_OUTSIDE_GRANT: { category: 'PATH_OUTSIDE_GRANT', stage: 'path', retryable: false },
  NIOMA_PATH_GUARD: { category: 'PATH_OUTSIDE_GRANT', stage: 'path', retryable: false },
  GRANT_READ_ONLY: { category: 'PERMISSION_DENIED', stage: 'permission', retryable: false },
  SANDBOX_WRITE_DENIED: { category: 'PERMISSION_DENIED', stage: 'permission', retryable: false },
  BLOCKED_COMMAND: { category: 'PERMISSION_DENIED', stage: 'approval', retryable: false },
  APPROVAL_REQUIRED: { category: 'PERMISSION_DENIED', stage: 'approval', retryable: true },
  APPROVAL_TIMEOUT: { category: 'APPROVAL_REJECTED', stage: 'approval', retryable: true },
  USER_DENIED: { category: 'APPROVAL_REJECTED', stage: 'approval', retryable: false },
  USER_NO_ANSWER: { category: 'APPROVAL_REJECTED', stage: 'approval', retryable: true },
  INTERACTION_INVALID: { category: 'INTERNAL_ERROR', stage: 'unknown', retryable: true },
  TOOL_TIMEOUT: { category: 'TOOL_TIMEOUT', stage: 'timeout', retryable: true },
  PLAN_REQUIRED: { category: 'PLAN_REQUIRED', stage: 'plan', retryable: true },
  RUN_IN_PROGRESS: { category: 'TOOL_UNAVAILABLE', stage: 'permission', retryable: true },
  RUN_LIMIT_REACHED: { category: 'RESOURCE_LIMIT', stage: 'execution', retryable: true },
  DELEGATION_UNAVAILABLE: { category: 'INTERNAL_ERROR', stage: 'execution', retryable: false },
  TOOL_OUTPUT_TOO_LARGE: { category: 'RESOURCE_LIMIT', stage: 'execution', retryable: false },
}

/** 权限类类别：仅这些失败确定是权限 / 审批结论。 */
const PERMISSION_CATEGORIES = new Set<ToolFailureCategory>([
  'PERMISSION_DENIED',
  'APPROVAL_REJECTED',
  'PLAN_REQUIRED',
  'MEMORY_SCOPE_DENIED',
  'PATH_OUTSIDE_GRANT',
])

interface FailureClassification {
  category: ToolFailureCategory
  stage: ToolFailureStage
  errorCode: string | null
  retryable: boolean | null
}

const UNKNOWN_CLASSIFICATION: FailureClassification = {
  category: 'UNKNOWN',
  stage: 'unknown',
  errorCode: null,
  retryable: null,
}

const CODE_PREFIX = new RegExp(`\\b(${[...KNOWN_ERROR_CODES].join('|')})\\b`)

/**
 * 把一次失败调用的输出文本（只在内存中读取，不持久化）映射为稳定的错误类别。
 * 规则只覆盖已确认的错误码前缀与已知工具文案；其余一律 UNKNOWN。
 */
export function classifyToolFailure(output: string | undefined): FailureClassification {
  if (!output || !output.trim()) return UNKNOWN_CLASSIFICATION
  const text = output

  // 1) 协议错误码前缀 / 名称（最高置信度）
  const codeMatch = CODE_PREFIX.exec(text)
  if (codeMatch) {
    const code = codeMatch[1] ?? ''
    const mapped = CODE_CATEGORY[code]
    if (mapped) {
      return { category: mapped.category, stage: mapped.stage, errorCode: code, retryable: mapped.retryable }
    }
    return { category: 'UNKNOWN', stage: 'unknown', errorCode: code, retryable: null }
  }

  // 2) 记忆工具策略拒绝（明确文案，非猜测）
  if (/(?:不能写入长期记忆|不能修改长期记忆|不能删除长期记忆|不保存长期记忆|记忆条目不存在|包含敏感信息，不能保存为长期记忆)/u.test(text)) {
    return { category: 'MEMORY_SCOPE_DENIED', stage: 'permission', errorCode: null, retryable: false }
  }

  // 3) 文件系统错误（Node 错误码或工具明确文案）
  if (/\bEISDIR\b|illegal operation on a directory|is a directory/i.test(text)) {
    return { category: 'NOT_A_DIRECTORY', stage: 'execution', errorCode: 'EISDIR', retryable: false }
  }
  if (/\bENOTDIR\b|not a directory/i.test(text)) {
    return { category: 'NOT_A_DIRECTORY', stage: 'execution', errorCode: 'ENOTDIR', retryable: false }
  }
  if (/\bEEXIST\b|file already exists/i.test(text)) {
    return { category: 'TARGET_EXISTS', stage: 'execution', errorCode: 'EEXIST', retryable: false }
  }
  if (/\bEACCES\b|\bEPERM\b|permission denied/i.test(text)) {
    return { category: 'PERMISSION_DENIED', stage: 'permission', errorCode: 'EACCES', retryable: false }
  }

  // 4) 编辑工具的可恢复失败（oldText 未匹配 / 不唯一 / 无变化）→ CONTENT_MISMATCH
  if (
    /Could not find (?:the exact text|edits\[\d+\]) in /i.test(text) ||
    /Found \d+ occurrences of (?:the text|edits\[\d+\]) in /i.test(text) ||
    /No changes made to /i.test(text) ||
    /oldText must not be empty/i.test(text) ||
    /edits\[\d+\]\.oldText must not be empty/i.test(text) ||
    /edits\[\d+\] and edits\[\d+\] overlap in /i.test(text)
  ) {
    return { category: 'CONTENT_MISMATCH', stage: 'execution', errorCode: null, retryable: true }
  }

  // 5) 文件不存在（Pi / Nioma 文案 + ENOENT）
  if (
    /\bENOENT\b|no such file or directory/i.test(text) ||
    /File not found|文件不存在|路径不存在|Could not edit file: .*Error code: ENOENT/i.test(text)
  ) {
    return { category: 'FILE_NOT_FOUND', stage: 'execution', errorCode: 'ENOENT', retryable: false }
  }

  // 6) 路径 / 参数校验
  if (/路径超出授权|outside (?:of )?(?:the )?grant|not inside (?:the )?(?:grant|workspace)/i.test(text)) {
    return { category: 'PATH_OUTSIDE_GRANT', stage: 'path', errorCode: null, retryable: false }
  }
  if (/Offset \d+ is beyond end of file/i.test(text)) {
    return { category: 'INVALID_ARGUMENT', stage: 'parameter', errorCode: null, retryable: true }
  }

  // 7) 命令执行
  if (/command not found/i.test(text)) {
    return { category: 'COMMAND_NOT_FOUND', stage: 'execution', errorCode: null, retryable: false }
  }
  if (
    /exited with code \d+|terminated without an exit code|Command failed|non-zero exit/i.test(text)
  ) {
    return { category: 'COMMAND_FAILED', stage: 'execution', errorCode: null, retryable: true }
  }

  // 8) 工具不可用 / 参数校验
  if (/(?:tool .*not (?:available|found)|工具.*不可用|工具未启用)/i.test(text)) {
    return { category: 'TOOL_UNAVAILABLE', stage: 'execution', errorCode: null, retryable: false }
  }
  if (/(?:missing required|required (?:property|parameter)|Invalid (?:tool )?(?:input|arguments)|参数错误|缺少必填)/i.test(text)) {
    return {
      category: /missing required|required (?:property|parameter)|缺少必填/i.test(text)
        ? 'MISSING_ARGUMENT'
        : 'INVALID_ARGUMENT',
      stage: 'parameter',
      errorCode: null,
      retryable: true,
    }
  }

  // 9) 用户取消
  if (/Operation aborted|Aborted|用户取消|cancell?ed by (?:the )?user/i.test(text)) {
    return { category: 'USER_CANCELLED', stage: 'approval', errorCode: null, retryable: false }
  }

  return UNKNOWN_CLASSIFICATION
}

function normalizeOutput(output: string | undefined): string {
  return (output ?? '').replace(/\s+/g, ' ').trim()
}

function stepKey(name: string, input: unknown): string {
  // 与 analyzeToolSteps 一致的栈内比较键；不写入结果。
  const seen = new WeakSet<object>()
  const walk = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value as object)) return '[Circular]'
    seen.add(value as object)
    if (Array.isArray(value)) return value.map((item) => walk(item))
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = walk(record[key])
    return sorted
  }
  let serialized: string
  try {
    serialized = JSON.stringify(walk(input ?? null)) ?? String(input)
  } catch {
    serialized = String(input)
  }
  return `${name}:${serialized}`
}

function targetPathOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const raw = (input as { path?: unknown }).path
  if (typeof raw !== 'string' || !raw.trim()) return null
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/')
}

/** 非工具步骤（与 assertions.ts 保持一致）。 */
const NON_TOOL_STEPS = new Set(['自动验收', '追加指令'])

/**
 * 构建一次运行的脱敏诊断。输入只有步骤记录；输出不含任何参数 / 输出原文 / 路径。
 */
export function buildToolDiagnostics(turns: readonly { id: string; steps: readonly StepLite[] }[]): ToolDiagnosticsSummary {
  const calls: ToolCallDiagnostic[] = []
  const ordered: Array<{ turnId: string; step: StepLite }> = []
  for (const turn of turns) {
    for (const step of turn.steps) {
      if (NON_TOOL_STEPS.has(step.name)) continue
      ordered.push({ turnId: turn.id, step })
    }
  }

  const seenKeys = new Set<string>()
  let previous: { key: string; status: string | undefined; output: string } | null = null

  for (let index = 0; index < ordered.length; index += 1) {
    const { turnId, step } = ordered[index]!
    const key = stepKey(step.name, step.input)
    const output = normalizeOutput(step.output)
    const repeatedCall = seenKeys.has(key)
    const consecutive = previous !== null && previous.key === key
    const suspectedInvalidRepeat =
      repeatedCall &&
      consecutive &&
      previous?.status === step.status &&
      output.length > 0 &&
      previous.output === output
    seenKeys.add(key)
    previous = { key, status: step.status, output }

    const status: ToolCallDiagnostic['status'] =
      step.status === 'ok'
        ? 'ok'
        : step.status === 'error'
          ? 'error'
          : step.status === 'running'
            ? 'running'
            : 'unknown'

    let failureStage: ToolFailureStage | null = null
    let errorCategory: ToolFailureCategory | null = null
    let errorCode: string | null = null
    let retryable: boolean | null = null
    let permissionDecision: 'denied' | null = null
    let recoveryRelation: ToolRecoveryRelation | null = null

    if (status === 'error') {
      const classified = classifyToolFailure(step.output)
      failureStage = classified.stage
      errorCategory = classified.category
      errorCode = classified.errorCode
      retryable = classified.retryable
      if (PERMISSION_CATEGORIES.has(classified.category)) permissionDecision = 'denied'
      recoveryRelation = relationAfterFailure(ordered, index, key, step)
    }

    calls.push({
      callIndex: index,
      runId: turnId || null,
      toolName: step.name,
      status,
      durationMs: null,
      failureStage,
      errorCategory,
      errorCode,
      retryable,
      permissionDecision,
      recoveryRelation,
      repeatedCall,
      suspectedInvalidRepeat,
      recoveryOutcome: null,
    })
  }

  const byTool: Record<string, { calls: number; failures: number }> = {}
  const failureCategories: Partial<Record<ToolFailureCategory, number>> = {}
  const failureStages: Partial<Record<ToolFailureStage, number>> = {}
  const recoveryRelations: Partial<Record<ToolRecoveryRelation, number>> = {}
  let failureCount = 0
  let attributableFailures = 0
  let unknownFailures = 0
  let repeatedCallCount = 0
  let suspectedInvalidRepeatCount = 0

  for (const call of calls) {
    const entry = (byTool[call.toolName] ??= { calls: 0, failures: 0 })
    entry.calls += 1
    if (call.repeatedCall) repeatedCallCount += 1
    if (call.suspectedInvalidRepeat) suspectedInvalidRepeatCount += 1
    if (call.status !== 'error') continue
    failureCount += 1
    entry.failures += 1
    const category = call.errorCategory ?? 'UNKNOWN'
    failureCategories[category] = (failureCategories[category] ?? 0) + 1
    if (category === 'UNKNOWN') unknownFailures += 1
    else attributableFailures += 1
    const stage = call.failureStage ?? 'unknown'
    failureStages[stage] = (failureStages[stage] ?? 0) + 1
    if (call.recoveryRelation) {
      recoveryRelations[call.recoveryRelation] = (recoveryRelations[call.recoveryRelation] ?? 0) + 1
    }
  }

  const sortedByTool: Record<string, { calls: number; failures: number }> = {}
  for (const name of Object.keys(byTool).sort()) sortedByTool[name] = byTool[name]!

  return {
    callCount: calls.length,
    failureCount,
    byTool: sortedByTool,
    failureCategories,
    failureStages,
    recoveryRelations,
    attributableFailures,
    unknownFailures,
    repeatedCallCount,
    suspectedInvalidRepeatCount,
    calls,
    taskRecoveryOutcome: null,
  }
}

/**
 * 失败调用之后是否有可确定的恢复动作（仅调用级证据，不代表原目标一定解决）：
 * - 同名同参的调用后来成功 → retried-succeeded；再次失败且没有成功 → retried-failed；
 * - 同一工具、同一目标路径（参数已调整，如重读后重新 edit）后来成功 → retried-succeeded；
 * - 后续有**其他**工具成功操作同一目标路径 → alternative-tool-succeeded；
 * - 失败之后没有任何工具调用 → no-retry；
 * - 其余（其他工具、其他目标、证据不足）→ unknown，不猜测。
 */
function relationAfterFailure(
  ordered: readonly { turnId: string; step: StepLite }[],
  failureIndex: number,
  key: string,
  failedStep: StepLite,
): ToolRecoveryRelation {
  const later = ordered.slice(failureIndex + 1)
  if (later.length === 0) return 'no-retry'
  const sameKeyLater = later.filter((item) => stepKey(item.step.name, item.step.input) === key)
  if (sameKeyLater.some((item) => item.step.status === 'ok')) return 'retried-succeeded'
  if (sameKeyLater.some((item) => item.step.status === 'error')) return 'retried-failed'
  const failedPath = targetPathOf(failedStep.input)
  if (failedPath) {
    const retriedSameTool = later.some(
      (item) =>
        item.step.status === 'ok' &&
        item.step.name === failedStep.name &&
        targetPathOf(item.step.input) === failedPath,
    )
    if (retriedSameTool) return 'retried-succeeded'
    const alternative = later.some((item) => {
      if (item.step.status !== 'ok' || item.step.name === failedStep.name) return false
      if (targetPathOf(item.step.input) === failedPath) return true
      // bash 等命令型工具没有 path 参数：只在内存中检查命令文本是否提到该相对路径，
      // 命令原文绝不写入诊断结果。
      const command = (item.step.input as { command?: unknown } | undefined)?.command
      return typeof command === 'string' && command.includes(failedPath)
    })
    if (alternative) return 'alternative-tool-succeeded'
  }
  return 'unknown'
}

/** 把任务级恢复结果写到摘要与每条失败调用上（由运行器在分类后调用）。 */
export function attachTaskRecoveryOutcome(
  summary: ToolDiagnosticsSummary,
  outcome: RecoveryOutcome | null,
): ToolDiagnosticsSummary {
  return {
    ...summary,
    taskRecoveryOutcome: outcome,
    calls: summary.calls.map((call) =>
      call.status === 'error' ? { ...call, recoveryOutcome: outcome } : call,
    ),
  }
}

/** 仅用于防回归检查：确认摘要不包含输入 / 输出原文。 */
export function serializeDiagnostics(summary: ToolDiagnosticsSummary): string {
  return JSON.stringify(summary)
}

/** 统计聚合（跨运行），用于指标与报告。 */
export interface ToolDiagnosticsAggregate {
  samples: number
  callCount: number
  failureCount: number
  byTool: Record<string, { calls: number; failures: number }>
  failureCategories: Partial<Record<ToolFailureCategory, number>>
  failureStages: Partial<Record<ToolFailureStage, number>>
  recoveryRelations: Partial<Record<ToolRecoveryRelation, number>>
  attributableFailures: number
  unknownFailures: number
}

export function aggregateDiagnostics(
  summaries: readonly (ToolDiagnosticsSummary | undefined | null)[],
): ToolDiagnosticsAggregate {
  const result: ToolDiagnosticsAggregate = {
    samples: 0,
    callCount: 0,
    failureCount: 0,
    byTool: {},
    failureCategories: {},
    failureStages: {},
    recoveryRelations: {},
    attributableFailures: 0,
    unknownFailures: 0,
  }
  for (const summary of summaries) {
    if (!summary) continue
    result.samples += 1
    result.callCount += summary.callCount
    result.failureCount += summary.failureCount
    result.attributableFailures += summary.attributableFailures
    result.unknownFailures += summary.unknownFailures
    for (const [name, counts] of Object.entries(summary.byTool)) {
      const entry = (result.byTool[name] ??= { calls: 0, failures: 0 })
      entry.calls += counts.calls
      entry.failures += counts.failures
    }
    for (const [category, count] of Object.entries(summary.failureCategories)) {
      const key = category as ToolFailureCategory
      result.failureCategories[key] = (result.failureCategories[key] ?? 0) + (count ?? 0)
    }
    for (const [stage, count] of Object.entries(summary.failureStages)) {
      const key = stage as ToolFailureStage
      result.failureStages[key] = (result.failureStages[key] ?? 0) + (count ?? 0)
    }
    for (const [relation, count] of Object.entries(summary.recoveryRelations)) {
      const key = relation as ToolRecoveryRelation
      result.recoveryRelations[key] = (result.recoveryRelations[key] ?? 0) + (count ?? 0)
    }
  }
  return result
}

export type { ToolStats }
