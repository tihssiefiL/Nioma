/**
 * Round 24.3 报告脱敏：确保 API Key、用户目录、敏感正文不写入报告。
 */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
  /\b(?:api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]{6,}/gi,
]

export interface RedactionOptions {
  secrets?: string[]
  workspacePath?: string
  homeDir?: string
}

export function redactText(input: string, options: RedactionOptions = {}): string {
  let output = input
  for (const secret of options.secrets ?? []) {
    if (!secret) continue
    output = output.split(secret).join('[REDACTED_SECRET]')
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED_SECRET]')
  }
  if (options.workspacePath) {
    output = output.split(options.workspacePath).join('<isolated-workspace>')
  }
  if (options.homeDir) {
    output = output.split(options.homeDir).join('<home>')
  }
  // 通用 /Users/<name> 路径脱敏。
  output = output.replace(/\/Users\/[^/\s"']+/g, '<home>')
  output = output.replace(/\/home\/[^/\s"']+/g, '<home>')
  return output
}

export function redactReport<T>(value: T, options: RedactionOptions = {}): T {
  if (typeof value === 'string') return redactText(value, options) as unknown as T
  if (Array.isArray(value)) return value.map((item) => redactReport(item, options)) as unknown as T
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (/api[_-]?key|authorization|^token$|secret|password/i.test(key)) {
        result[key] = '[REDACTED]'
        continue
      }
      result[key] = redactReport(item, options)
    }
    return result as T
  }
  return value
}
