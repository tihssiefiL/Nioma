import { redactSensitiveText, type RemoteConversationStep, type ToolStep } from '@nioma/protocol'

/** 单步展示摘要长度：足够辨认调用，避免长内容拖慢手机端长轮询。 */
const INPUT_SUMMARY_LIMIT = 300
const OUTPUT_SUMMARY_LIMIT = 2000

/** 回退摘要只读取这些展示型字段，避免把任意参数（如 secret / token）透出。 */
const SAFE_SUMMARY_KEYS = [
  'title',
  'goal',
  'name',
  'description',
  'mode',
  'url',
  'query',
  'text',
] as const

function truncate(text: string, limit: number): string {
  const clean = redactSensitiveText(text)
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * 工具参数的安全展示摘要。
 *
 * 只识别常见的展示字段并脱敏；不认识或敏感的参数不返回，确保远控响应里
 * 不会出现原始参数对象（见 remote-service.test.ts 的 secret 校验）。
 */
export function remoteStepInputSummary(step: ToolStep): string | undefined {
  const input = asRecord(step.input)
  if (!input) return undefined
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  if (command) return truncate(command, INPUT_SUMMARY_LIMIT)
  const path = typeof input.path === 'string' ? input.path.trim() : ''
  if (path) {
    const extras: string[] = []
    if (typeof input.bytes === 'number') extras.push(`${input.bytes}B`)
    if (typeof input.edits === 'number') extras.push(`${input.edits} 处`)
    if (typeof input.pattern === 'string' && input.pattern.trim()) extras.push(input.pattern.trim())
    return truncate(extras.length ? `${path} · ${extras.join(' · ')}` : path, INPUT_SUMMARY_LIMIT)
  }
  if (typeof input.pattern === 'string' && input.pattern.trim()) {
    return truncate(input.pattern.trim(), INPUT_SUMMARY_LIMIT)
  }
  for (const key of SAFE_SUMMARY_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return truncate(value.trim(), INPUT_SUMMARY_LIMIT)
  }
  return undefined
}

/** 把会话日志/运行快照里的 ToolStep 转成远控协议步骤（保留全部步骤，不截断条数）。 */
export function toRemoteConversationStep(step: ToolStep): RemoteConversationStep {
  const inputSummary = remoteStepInputSummary(step)
  const output = typeof step.output === 'string' && step.output.length > 0
    ? truncate(step.output, OUTPUT_SUMMARY_LIMIT)
    : undefined
  return {
    name: step.name,
    status: step.status,
    ...(typeof step.durationMs === 'number' ? { durationMs: step.durationMs } : {}),
    ...(inputSummary ? { inputSummary } : {}),
    ...(output ? { output } : {}),
  }
}

export function toRemoteConversationSteps(steps: readonly ToolStep[]): RemoteConversationStep[] {
  return steps.map(toRemoteConversationStep)
}
