/**
 * Provider 终止原因与结构化运行错误（第二十一轮）。
 *
 * Pi SDK 的 finish_reason 映射（openai-completions 适配器）：
 * - stop / end            → stop（正常结束）
 * - tool_calls / function → toolUse（正常工具调用）
 * - length                → length（输出达到长度上限，工具调用一律不执行）
 * - content_filter        → error（"Provider finish_reason: content_filter"）
 * - network_error         → error（"Provider finish_reason: network_error"）
 * - repetition            → error（"Provider finish_reason: repetition"，未识别值走 default）
 *
 * Nioma 不再把这类终止原因降级成一句 `RUN_FAILED: ...` 助手正文，而是分类成
 * 稳定结构：保留原始码用于诊断，同时给出用户可理解的中文说明与可恢复标记。
 * 本模块是纯函数，不访问文件系统、不调用模型。
 */

export type RunErrorCategory =
  | 'provider-repetition'
  | 'provider-output-limit'
  | 'provider-network-error'
  | 'invalid-tool-arguments'
  | 'provider-interrupted'

export interface IncompleteToolCall {
  /** 未执行的工具名（不保存原始参数，避免残缺参数再次进入上下文）。 */
  name: string
  /** 未执行原因：参数不完整 / 参数校验失败 / 运行中断未执行。 */
  reason: 'truncated-arguments' | 'invalid-arguments' | 'not-executed'
}

export interface RunErrorInfo {
  category: RunErrorCategory
  /** 稳定错误码（用于诊断、评测与旧日志归类）。 */
  code: string
  /** 简洁中文标题。 */
  title: string
  /** 用户可理解的原因说明（不含技术细节）。 */
  message: string
  /** 原始 Provider/SDK 错误文本（截断且脱敏；只在可展开详情里展示）。 */
  raw?: string
  /** 原始 finish_reason 或其他原始错误码，保留用于诊断。 */
  rawCode?: string
  /** 是否允许用户安全地“继续任务”。 */
  resumable: boolean
  /** 未执行/未完成的工具调用（不含原始参数）。 */
  incompleteToolCalls?: IncompleteToolCall[]
  /** 结果未知、可能已经产生副作用的工具名（不会自动重放）。 */
  unknownSideEffects?: string[]
}

export const RUN_ERROR_RAW_LIMIT = 4000

/** 去掉长错误文本里可能夹带的凭据（脱敏诊断信息用）。 */
export function redactDiagnosticText(input: string): string {
  return input
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '$1-***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)[^\s,;'"]+/gi,
      '$1***',
    )
    .replace(/(\/\/)[^/@\s]+:[^/@\s]+@/g, '$1***@')
}

function boundedRaw(text: string): string {
  const redacted = redactDiagnosticText(text).trim()
  if (redacted.length <= RUN_ERROR_RAW_LIMIT) return redacted
  return `${redacted.slice(0, RUN_ERROR_RAW_LIMIT)}\n…（原始错误过长已截断，共 ${redacted.length} 字符）`
}

const REPETITION_TITLE = '模型生成中断'
const REPETITION_MESSAGE = '模型检测到重复生成，本次运行已中断。'
const REPETITION_PRESERVED = '此前已完成的修改已保留。'

function outputLimitError(raw?: string, rawCode = 'length'): RunErrorInfo {
  return {
    category: 'provider-output-limit',
    code: 'PROVIDER_OUTPUT_LIMIT',
    title: '模型输出达到上限',
    message: '模型输出达到长度上限后被截断，本次运行已中断；未完成的工具调用不会执行。',
    raw: raw ? boundedRaw(raw) : `Provider finish_reason: ${rawCode}`,
    rawCode,
    resumable: true,
  }
}

function repetitionError(raw?: string, rawCode = 'repetition'): RunErrorInfo {
  return {
    category: 'provider-repetition',
    code: 'PROVIDER_REPETITION',
    title: REPETITION_TITLE,
    message: REPETITION_MESSAGE,
    raw: raw ? boundedRaw(raw) : `Provider finish_reason: ${rawCode}`,
    rawCode,
    resumable: true,
  }
}

function networkError(raw?: string, rawCode = 'network_error'): RunErrorInfo {
  return {
    category: 'provider-network-error',
    code: 'PROVIDER_NETWORK_ERROR',
    title: '模型服务网络异常',
    message: '与模型服务的网络连接中断，本次运行已中断；未完成的工具调用不会执行。',
    raw: raw ? boundedRaw(raw) : `Provider finish_reason: ${rawCode}`,
    rawCode,
    resumable: true,
  }
}

function interruptedError(
  title: string,
  message: string,
  raw?: string,
  rawCode?: string,
  resumable = false,
): RunErrorInfo {
  return {
    category: 'provider-interrupted',
    code: 'PROVIDER_INTERRUPTED',
    title,
    message,
    ...(raw ? { raw: boundedRaw(raw) } : {}),
    ...(rawCode ? { rawCode } : {}),
    resumable,
  }
}

function invalidArgumentsError(raw: string, toolName?: string): RunErrorInfo {
  const name = toolName?.trim()
  return {
    category: 'invalid-tool-arguments',
    code: 'INVALID_TOOL_ARGUMENTS',
    title: '工具调用参数无效',
    message: name
      ? `模型生成的 ${name} 工具参数不完整或格式无效，该调用没有执行。`
      : '模型生成的工具参数不完整或格式无效，该调用没有执行。',
    raw: boundedRaw(raw),
    rawCode: 'argumentsError',
    resumable: true,
    ...(name ? { incompleteToolCalls: [{ name, reason: 'invalid-arguments' as const }] } : {}),
  }
}

const AUTH_FAILURE_PATTERN =
  /(invalid api key|incorrect api key|unauthorized|forbidden|authentication|401|403|api key (?:is )?missing|未配置 API Key)/i

/**
 * 把 Pi SDK / Provider 的终止原因分类成结构化运行错误。
 *
 * `rawStopReason` 来自 assistant 消息的 `rawStopReason`（若 SDK 提供），
 * `errorMessage` 是 SDK 写入的 `Provider finish_reason: xxx` 或抛出的错误文本。
 * 正常结束（stop / tool_calls）返回 undefined。
 */
export function classifyRunError(input: {
  errorMessage?: string
  rawStopReason?: string
  thrown?: boolean
}): RunErrorInfo | undefined {
  const errorMessage = (input.errorMessage ?? '').trim()
  const rawStop = (input.rawStopReason ?? '').trim()
  const raw = errorMessage || (rawStop ? `Provider finish_reason: ${rawStop}` : '')
  if (!raw && !rawStop) return undefined

  // 1. SDK 直接把未知 finish_reason 写进 errorMessage：`Provider finish_reason: X`
  const finishMatch = errorMessage.match(/Provider finish_reason:\s*([A-Za-z0-9_.:-]+)/i)
  const reason = rawStop || finishMatch?.[1] || ''

  if (reason) {
    const lower = reason.toLowerCase()
    if (lower === 'stop' || lower === 'end' || lower === 'tool_calls' || lower === 'function_call' || lower === 'tooluse') {
      return undefined
    }
    if (lower === 'repetition') return repetitionError(raw, reason)
    if (lower === 'length' || lower === 'max_tokens') return outputLimitError(raw, reason)
    if (lower === 'network_error' || lower === 'networkerror') return networkError(raw, reason)
    if (lower === 'content_filter') {
      return interruptedError(
        '模型输出被内容策略中断',
        '服务商的内容安全策略中断了本次输出，本次运行已中断。',
        raw,
        reason,
        false,
      )
    }
    return interruptedError(
      '模型生成意外中断',
      `模型返回了未识别的终止原因（${reason}），本次运行已中断。`,
      raw,
      reason,
      false,
    )
  }

  // 2. 工具参数解析/校验失败（Pi 的 argumentsError 或 schema validation）
  const invalidTool = errorMessage.match(
    /(?:Invalid arguments for tool|Validation failed for tool)\s+"([^"]+)"/,
  )
  if (invalidTool || /argumentsError/i.test(errorMessage)) {
    return invalidArgumentsError(errorMessage, invalidTool?.[1])
  }

  // 3. 网络类错误（Pi 自动重试耗尽或直接抛出）
  if (
    /(fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|timed? ?out|超时|502|503|504|接口 5\d\d)/i.test(
      errorMessage,
    ) &&
    !AUTH_FAILURE_PATTERN.test(errorMessage)
  ) {
    return networkError(errorMessage)
  }

  // 4. 身份认证 / 配置失败：保留为中断但不可自动/手动“继续”绕过
  if (AUTH_FAILURE_PATTERN.test(errorMessage)) {
    return interruptedError(
      '模型身份验证失败',
      '模型服务拒绝了身份验证（API Key 或权限无效），本次运行已中断；请检查渠道配置。',
      errorMessage,
      'auth',
      false,
    )
  }

  // 5. 其它通用失败：保留原始文本用于诊断，不声称可恢复
  const detail = errorMessage.replace(/^RUN_FAILED[:：]\s*/, '').slice(0, 200)
  return interruptedError(
    '本轮运行失败',
    input.thrown ? '运行过程中发生错误，本轮已中断，未完成的部分不会被自动重放。' : '本轮运行失败。',
    errorMessage,
    detail ? 'RUN_FAILED' : undefined,
    false,
  )
}

/** 模型检测到重复生成时，只有真的存在文件改动才声明“修改已保留”。 */
export function withPreservedChangesNotice(
  error: RunErrorInfo,
  input: { changedFiles: number },
): RunErrorInfo {
  if (error.category !== 'provider-repetition') return error
  if (error.message.includes(REPETITION_PRESERVED)) return error
  if (input.changedFiles <= 0) return error
  return { ...error, message: `${error.message}${REPETITION_PRESERVED}` }
}

export interface RunErrorSummaryInput {
  status?: string
  error?: RunErrorInfo
  changes?: ReadonlyArray<{ path: string; reverted?: boolean }>
  steps?: ReadonlyArray<{ name: string; status?: string }>
  outcome?: {
    toolFailureCount?: number
    unresolvedFailures?: number
    verification?: string
    verificationConfigured?: boolean
    taskPlan?: { open?: number; total?: number; completed?: number }
  }
}

/**
 * 已完成工作概况（界面错误提示与“继续任务”说明共用）。
 * 没有发生过工具执行时不会声称完成过任何工作。
 */
export function summarizeInterruptedWork(input: RunErrorSummaryInput): string[] {
  const parts: string[] = []
  const changes = (input.changes ?? []).filter((change) => !change.reverted)
  const steps = input.steps ?? []
  const okSteps = steps.filter((step) => step.status === 'ok').length
  const errorSteps = steps.filter((step) => step.status === 'error').length
  const runningSteps = steps.filter((step) => step.status === 'running').length

  if (changes.length > 0) parts.push(`已修改 ${changes.length} 个文件（改动已保留）`)
  if (okSteps > 0) parts.push(`已完成 ${okSteps} 个工具步骤`)
  if (errorSteps > 0) parts.push(`${errorSteps} 个工具步骤失败`)
  if (runningSteps > 0) parts.push(`${runningSteps} 个工具调用结果未知`)
  if (parts.length === 0) parts.push('尚未执行工具步骤，也没有文件改动')

  const pending = input.error?.incompleteToolCalls ?? []
  if (pending.length > 0) {
    const names = [...new Set(pending.map((call) => call.name))].join('、')
    parts.push(`${pending.length} 个工具调用未执行（${names}，参数不完整或未开始）`)
  }
  const unknown = input.error?.unknownSideEffects ?? []
  if (unknown.length > 0) {
    parts.push(`有 ${unknown.length} 个工具结果未知（${[...new Set(unknown)].join('、')}），不会自动重放`)
  }
  const unresolved = input.outcome?.unresolvedFailures ?? 0
  if (unresolved > 0) parts.push(`有 ${unresolved} 项未解决的失败`)
  const open = input.outcome?.taskPlan?.open ?? 0
  if (open > 0) parts.push(`任务计划还有 ${open} 步未完成`)
  if (
    input.outcome?.verificationConfigured === true &&
    (input.outcome?.verification === 'not-run' || input.outcome?.verification === 'incomplete' || input.outcome?.verification === 'cancelled')
  ) {
    parts.push('自动验收尚未执行')
  }
  return parts
}

export function interruptedWorkText(input: RunErrorSummaryInput): string {
  return summarizeInterruptedWork(input).join('；')
}

/**
 * 旧版历史（没有结构化 error 字段）里，失败轮次的文本就是 `RUN_FAILED: ...`。
 * 读取侧把它拆出来：正文保留其余内容，错误提示走结构化错误区域。
 */
export function parseLegacyRunFailedText(text: string): {
  body: string
  error: RunErrorInfo
} | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('RUN_FAILED')) return null
  const match = trimmed.match(/^RUN_FAILED[:：]\s*([\s\S]*)$/)
  const detail = (match?.[1] ?? '').trim()
  const classified = classifyRunError({ errorMessage: detail || 'RUN_FAILED' })
  const error: RunErrorInfo =
    classified ?? {
      category: 'provider-interrupted',
      code: 'PROVIDER_INTERRUPTED',
      title: '本轮运行失败',
      message: detail || '本轮运行失败。',
      raw: detail || 'RUN_FAILED',
      rawCode: 'RUN_FAILED',
      resumable: false,
    }
  // 旧日志里的技术错误码是 RUN_FAILED：除非文本里明确记录 Provider finish_reason
  // （repetition / length / network_error 等），否则保留 RUN_FAILED 原始码且不声称
  // 可安全自动继续，避免对旧历史做未经确认的恢复承诺。
  const explicitFinish = /Provider finish_reason:\s*([A-Za-z0-9_.:-]+)/i.test(detail)
  if (explicitFinish) return { body: '', error }
  return {
    body: '',
    error: { ...error, code: 'RUN_FAILED', rawCode: 'RUN_FAILED', resumable: false },
  }
}

/** 决定界面/日志展示的错误信息：优先结构化 error，其次兼容旧 RUN_FAILED 文本。 */
export function deriveTurnError(input: {
  status?: string
  text?: string
  error?: RunErrorInfo
}): RunErrorInfo | undefined {
  if (input.error) return input.error
  if (
    input.text &&
    (input.status === 'failed' || input.status === 'interrupted' || input.status === undefined)
  ) {
    return parseLegacyRunFailedText(input.text)?.error
  }
  return undefined
}

/** 从旧文本中剥离 RUN_FAILED 那一句，保留其它有效正文。 */
export function stripLegacyRunFailedText(text: string): string {
  const parsed = parseLegacyRunFailedText(text)
  if (!parsed) return text
  return parsed.body
}

/** 生成供用户复制的脱敏诊断信息（详情面板 / 剪贴板）。 */
export function formatRunErrorDiagnostic(input: {
  sessionId?: string
  turnId?: string
  status?: string
  modelId?: string
  error: RunErrorInfo
  work?: RunErrorSummaryInput
  at?: number
}): string {
  const error = input.error
  const lines = [
    '[Nioma 运行中断诊断]',
    ...(input.sessionId ? [`会话: ${input.sessionId}`] : []),
    ...(input.turnId ? [`轮次: ${input.turnId}`] : []),
    ...(input.status ? [`状态: ${input.status}`] : []),
    ...(input.modelId ? [`模型: ${input.modelId}`] : []),
    `分类: ${error.category} (${error.code})`,
    ...(error.rawCode ? [`原始码: ${error.rawCode}`] : []),
    `中断原因: ${error.message}`,
    `可继续: ${error.resumable ? '是' : '否'}`,
    ...(error.incompleteToolCalls?.length
      ? [`未执行工具: ${error.incompleteToolCalls.map((call) => `${call.name}(${call.reason})`).join('、')}`]
      : []),
    ...(error.unknownSideEffects?.length
      ? [`结果未知工具: ${[...new Set(error.unknownSideEffects)].join('、')}`]
      : []),
  ]
  if (input.work) {
    lines.push(`已完成工作: ${interruptedWorkText({ ...input.work, error })}`)
  }
  if (error.raw) {
    lines.push('原始错误:', redactDiagnosticText(error.raw).slice(0, RUN_ERROR_RAW_LIMIT))
  }
  lines.push(`诊断时间: ${new Date(input.at ?? Date.now()).toISOString()}`)
  return lines.join('\n')
}
