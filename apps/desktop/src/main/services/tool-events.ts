/**
 * Helpers that turn raw Pi tool args/results into small, display-friendly
 * payloads. Kept pure (no Pi import) so the runtime can import them statically
 * and they can be unit-tested without the ESM agent package.
 */

const INPUT_STRING_LIMIT = 300
const OUTPUT_LIMIT = 2000

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/** Compact, tool-specific view of the invocation arguments. */
export function compactToolInput(name: string, args: unknown): Record<string, unknown> {
  const record = asRecord(args) ?? {}
  const path = typeof record.path === 'string' ? record.path : undefined

  switch (name) {
    case 'bash':
      return {
        command:
          typeof record.command === 'string' ? truncate(record.command, INPUT_STRING_LIMIT) : '',
      }
    case 'read':
      return { path: path ?? '' }
    case 'write': {
      const content = typeof record.content === 'string' ? record.content : ''
      return { path: path ?? '', bytes: content.length }
    }
    case 'edit': {
      const edits = Array.isArray(record.edits) ? record.edits.length : 0
      return { path: path ?? '', edits }
    }
    case 'grep':
    case 'find':
      return {
        pattern: typeof record.pattern === 'string' ? truncate(record.pattern, 120) : '',
        ...(path ? { path } : {}),
      }
    case 'web_fetch':
      return { url: typeof record.url === 'string' ? truncate(record.url, INPUT_STRING_LIMIT) : '' }
    case 'web_search':
      return {
        query: typeof record.query === 'string' ? truncate(record.query, INPUT_STRING_LIMIT) : '',
      }
    default: {
      const out: Record<string, unknown> = {}
      let count = 0
      for (const [key, value] of Object.entries(record)) {
        if (count >= 6) break
        if (typeof value === 'string') out[key] = truncate(value, INPUT_STRING_LIMIT)
        else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value
        else continue
        count += 1
      }
      return out
    }
  }
}

/** Extract a short text summary from a tool result of arbitrary shape. */
export function summarizeToolResult(result: unknown): string {
  const text = extractText(result)
  return truncate(text, OUTPUT_LIMIT)
}

/** Extract text from a tool result content of arbitrary shape. */
export function extractText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)

  if (Array.isArray(value)) {
    return value.map((item) => extractText(item)).filter(Boolean).join('\n')
  }

  const record = asRecord(value)
  if (!record) return ''

  if (typeof record.text === 'string') return record.text
  if (record.content !== undefined) return extractText(record.content)
  if (typeof record.output === 'string') return record.output
  if (typeof record.message === 'string') return record.message

  try {
    return JSON.stringify(record)
  } catch {
    return ''
  }
}