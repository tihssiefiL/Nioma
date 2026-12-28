import { describeError, classifyRunError, type IncompleteToolCall, type RunErrorInfo, type ToolStep } from '@nioma/protocol'

/** 具有外部副作用、结果不确定时绝不能自动重放的工具体验清单。 */
const SIDE_EFFECT_TOOL_NAMES = new Set([
  'write',
  'edit',
  'bash',
  'shell_run',
  'bash_background',
  'job_cancel',
  'task_plan',
  'task_set_status',
  'task_clear',
  'delegate_agent',
  'delegate_agents',
  'page_open',
  'page_act',
  'page_close',
  'memory_add',
  'memory_update',
  'memory_delete',
  'todo_add',
  'todo_toggle',
  'todo_delete',
  'skill_add',
  'propose_plan',
])

/**
 * 从本轮 assistant 消息里找出没有对应 toolResult 的工具调用（第二十一轮）。
 *
 * Provider 以 error/length 结束时 Pi SDK 会直接结束本轮，不执行该条消息里的
 * 工具调用，也不会补 toolResult。这里只记录工具名与未执行原因，绝不保存残缺
 * 参数，避免把截断的 JSON 再次注入模型上下文或被误当成已交付。
 */
export function collectIncompleteToolCalls(
  messages: readonly unknown[],
  fromIndex: number,
): IncompleteToolCall[] {
  const pending = new Map<string, IncompleteToolCall>()
  const resolved = new Set<string>()
  for (let i = fromIndex; i < messages.length; i += 1) {
    const message = messages[i] as
      | { role?: string; stopReason?: string; toolCallId?: string; content?: unknown }
      | undefined
    if (!message) continue
    if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      resolved.add(message.toolCallId)
      continue
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    const truncated = message.stopReason === 'length'
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (!block || block.type !== 'toolCall') continue
      if (typeof block.id !== 'string' || typeof block.name !== 'string') continue
      const reason: IncompleteToolCall['reason'] =
        typeof block.argumentsError === 'string' && block.argumentsError.trim()
          ? 'invalid-arguments'
          : truncated
            ? 'truncated-arguments'
            : 'not-executed'
      pending.set(block.id, { name: block.name, reason })
    }
  }
  return [...pending.entries()]
    .filter(([id]) => !resolved.has(id))
    .map(([, call]) => call)
}

/** 把结束时仍处于 running 的步骤收敛为“结果未知”的错误步骤，并列出副作用工具。 */
export function finalizeInterruptedSteps(steps: Map<string, ToolStep>): {
  steps: ToolStep[]
  unknownSideEffects: string[]
} {
  const unknownSideEffects: string[] = []
  const list = [...steps.values()].map((step) => {
    if (step.status !== 'running') return step
    if (SIDE_EFFECT_TOOL_NAMES.has(step.name)) unknownSideEffects.push(step.name)
    return {
      ...step,
      status: 'error' as const,
      output: '工具调用结果未知：本轮运行中断，系统不会自动重放，请先核对实际状态。',
    }
  })
  return { steps: list, unknownSideEffects }
}

export function fallbackRunError(errorMessage?: string): RunErrorInfo {
  const raw = errorMessage?.trim() || '模型返回错误'
  return {
    category: 'provider-interrupted',
    code: 'RUN_FAILED',
    title: '本轮运行失败',
    message: '本轮运行异常结束，未完成的部分不会被自动重放。',
    raw,
    rawCode: 'RUN_FAILED',
    resumable: false,
  }
}

export function toolLoopRunError(): RunErrorInfo {
  return {
    category: 'provider-interrupted',
    code: 'TOOL_LOOP',
    title: '检测到重复探查，已停止本轮',
    message: '连续 8 次探查结果相同，已停止本轮；此前已完成的修改已保留。',
    raw: describeError('TOOL_LOOP', '连续 8 次探查结果相同'),
    rawCode: 'TOOL_LOOP',
    resumable: true,
  }
}

export function buildRunErrorInfo(input: {
  errorMessage?: string
  rawStopReason?: string
  thrown?: boolean
}): RunErrorInfo {
  return (
    classifyRunError(input) ??
    fallbackRunError(input.thrown ? input.errorMessage : input.errorMessage)
  )
}

