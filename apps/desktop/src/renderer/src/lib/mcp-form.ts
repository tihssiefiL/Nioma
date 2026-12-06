import {
  DEFAULT_MCP_TIMEOUT_SECONDS,
  type McpServerConfig,
  type McpTransportKind,
} from '@nioma/protocol'
import type { KeyValueEntry } from '../ui'

/** Editable form of one MCP server; lists are structured, not text. */
export interface McpFormState {
  /** Name of the server being edited; names are immutable once saved. */
  original?: string
  name: string
  transport: McpTransportKind
  command: string
  /** Ordered arguments, one row each. */
  args: string[]
  cwd: string
  /** Environment variables as key/value rows. */
  env: KeyValueEntry[]
  url: string
  /** HTTP headers as key/value rows. */
  headers: KeyValueEntry[]
  description: string
  /** Kept as text so an empty box can mean「默认值」. */
  timeout: string
  enabled: boolean
}

export function createEmptyMcpForm(): McpFormState {
  return {
    name: '',
    transport: 'stdio',
    command: '',
    args: [],
    cwd: '',
    env: [],
    url: '',
    headers: [],
    description: '',
    timeout: String(DEFAULT_MCP_TIMEOUT_SECONDS),
    enabled: true,
  }
}

/** A saved record becomes editable rows, keeping its order. */
export function entriesFromRecord(record: Record<string, string> | undefined): KeyValueEntry[] {
  return Object.entries(record ?? {}).map(([key, value]) => ({ key, value }))
}

export function formFromServer(config: McpServerConfig): McpFormState {
  return {
    original: config.name,
    name: config.name,
    transport: config.transport,
    command: config.command ?? '',
    args: [...(config.args ?? [])],
    cwd: config.cwd ?? '',
    env: entriesFromRecord(config.env),
    url: config.url ?? '',
    headers: entriesFromRecord(config.headers),
    description: config.description ?? '',
    timeout: String(config.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS),
    enabled: config.enabled !== false,
  }
}

/**
 * Turn rows into the stored record.
 *
 * Fully blank rows are dropped (the editor keeps one ready to be filled), a row
 * with a value but no name is refused by number, names may not contain `=` or
 * whitespace, and a duplicate name is refused instead of silently overwriting
 * the earlier one.
 */
export function entriesToRecord(rows: KeyValueEntry[], label: string): Record<string, string> {
  const result: Record<string, string> = {}

  for (const [index, row] of rows.entries()) {
    const key = row.key.trim()
    const value = row.value.trim()
    if (!key && !value) continue
    if (!key) throw new Error(`${label}第 ${index + 1} 行缺少名称`)
    if (/[=\s]/.test(key)) throw new Error(`${label}「${key}」不能包含空格或等号`)

    if (Object.prototype.hasOwnProperty.call(result, key)) {
      throw new Error(`${label}「${key}」重复，请合并成一行`)
    }
    result[key] = value
  }

  return result
}

/** Trim arguments and drop the blank rows an empty editor leaves behind. */
export function normalizeArgs(args: string[]): string[] {
  return args.map((arg) => arg.trim()).filter(Boolean)
}

/** Build the wire config from the form; throws the same messages the form shows. */
export function buildMcpConfig(form: McpFormState): McpServerConfig {
  const name = form.name.trim()
  if (!name) throw new Error('请填写服务器名称')

  const timeoutText = form.timeout.trim()
  const timeout = timeoutText ? Number(timeoutText) : undefined
  if (timeout !== undefined && !Number.isFinite(timeout)) {
    throw new Error('超时时间需要填数字（秒）')
  }

  const description = form.description.trim()
  const shared = {
    name,
    transport: form.transport,
    enabled: form.enabled,
    ...(description ? { description } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  }

  if (form.transport === 'http') {
    const headers = entriesToRecord(form.headers, 'Header ')
    return {
      ...shared,
      url: form.url.trim(),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    }
  }

  const args = normalizeArgs(form.args)
  const env = entriesToRecord(form.env, '环境变量')
  const cwd = form.cwd.trim()

  return {
    ...shared,
    command: form.command.trim(),
    ...(args.length > 0 ? { args } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  }
}
