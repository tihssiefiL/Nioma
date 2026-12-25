/**
 * MCP (Model Context Protocol) server configuration shared by the settings
 * panel, the session composer and the Agent runtime.
 *
 * The stored file keeps the standard `mcpServers` shape other clients use, so a
 * definition can be copied in from Claude Desktop or Pi unchanged. The app works
 * on {@link McpServerConfig}, a normalized form with an explicit `transport`;
 * {@link parseStoredMcpServer} / {@link toStoredMcpServer} are the only two
 * directions of that mapping.
 */

export const MCP_TRANSPORTS = ['stdio', 'http'] as const

export type McpTransportKind = (typeof MCP_TRANSPORTS)[number]

export const DEFAULT_MCP_TIMEOUT_SECONDS = 60
const MIN_MCP_TIMEOUT_SECONDS = 1
const MAX_MCP_TIMEOUT_SECONDS = 600
const MAX_NAME_LENGTH = 40
const MAX_DESCRIPTION_LENGTH = 200

/**
 * Server names become the middle segment of every tool name
 * (`mcp__<name>__<tool>`), so they are kept to a lowercase slug: Pi's own
 * namespace sanitizer then leaves them untouched, and an allowlist pattern can
 * be derived from the name without guessing.
 */
const SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

/** One MCP server, normalized for the UI and the main process. */
export interface McpServerConfig {
  /** Lowercase slug; also the identity used by `mcp__<name>__<tool>`. */
  name: string
  transport: McpTransportKind
  /** stdio: program to start. */
  command?: string
  /** stdio: arguments passed to the program. */
  args?: string[]
  /** stdio: extra environment variables; values may reference `${NAME}`. */
  env?: Record<string, string>
  /** stdio: working directory; relative paths resolve against the session cwd. */
  cwd?: string
  /** http: Streamable HTTP endpoint. */
  url?: string
  /** http: extra request headers; values may reference `${NAME}`. */
  headers?: Record<string, string>
  /** One sentence describing what the server offers, shown to the model. */
  description?: string
  /** Keep the entry without connecting when false. Default: true. */
  enabled?: boolean
  /** Per-request timeout in seconds. Default: 60. */
  timeout?: number
}

/** A tool one server offered when it was probed. */
export interface McpToolInfo {
  name: string
  description?: string
}

/** Outcome of a "test connection" attempt from the settings panel. */
export interface McpProbeResult {
  ok: boolean
  message: string
  tools: McpToolInfo[]
  /** The server exposes MCP resources; Nioma does not read them yet. */
  hasResources?: boolean
  /** Non-fatal problems, such as an unresolved `${NAME}` reference. */
  warnings?: string[]
}

/**
 * How one session uses MCP.
 *
 * - `off`: no server is registered for the run.
 * - `auto`: every enabled server is registered with deferred exposure, so the
 *   model decides which one to use through `tool_search`.
 * - `picked`: only the listed servers are registered, with their tools declared
 *   to the model right away.
 */
export type McpSessionChoice =
  | { mode: 'off' }
  | { mode: 'auto' }
  | { mode: 'picked'; servers: string[] }

/** The plan the main process hands to the Agent runtime for one run. */
export interface McpRunPlan {
  mode: 'off' | 'auto' | 'picked'
  /** Already filtered: enabled, selected, and never populated in chat mode. */
  servers: McpServerConfig[]
}

/** Everything the settings panel needs in one read. */
export interface McpServersSnapshot {
  servers: McpServerConfig[]
  /** Problems with the file itself or with single hand-edited entries. */
  errors: string[]
}

export const MCP_IPC = {
  /** → McpServersSnapshot */
  LIST: 'mcp:list',
  /** (config) → McpServersSnapshot */
  SAVE: 'mcp:save',
  /** (name) → McpServersSnapshot */
  REMOVE: 'mcp:remove',
  /** (config) → McpProbeResult */
  TEST: 'mcp:test',
  /** (JSON text) → McpServersSnapshot；可一次添加多个服务器，整批校验后一次写入 */
  IMPORT: 'mcp:import',
} as const

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** Normalize a `Record<string, string>` field, dropping blank keys. */
function stringRecord(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value)
  if (!record) return undefined

  const entries: Array<[string, string]> = []
  for (const [key, item] of Object.entries(record)) {
    const name = key.trim()
    if (!name || typeof item !== 'string') continue
    entries.push([name, item])
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

/** Validate a server name and throw a user-facing message when it is unusable. */
export function assertMcpServerName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw new Error('请填写服务器名称')
  if (name.length > MAX_NAME_LENGTH) {
    throw new Error(`服务器名称最长 ${MAX_NAME_LENGTH} 个字符`)
  }
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new Error('服务器名称只能包含小写字母、数字、- 和 _，且以字母或数字开头')
  }
  return name
}

function clampTimeout(value: unknown): number {
  const seconds = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(seconds)) return DEFAULT_MCP_TIMEOUT_SECONDS
  return Math.min(MAX_MCP_TIMEOUT_SECONDS, Math.max(MIN_MCP_TIMEOUT_SECONDS, Math.round(seconds)))
}

/**
 * Validate one server entry coming from the UI or from `mcp.json`.
 *
 * Throws for unusable entries; callers that list a whole file catch the message
 * per entry instead of failing the list.
 */
export function validateMcpServerConfig(raw: unknown, fallbackName?: string): McpServerConfig {
  const record = asRecord(raw)
  if (!record) throw new Error('MCP 服务器配置无效')

  const name = assertMcpServerName(record.name ?? fallbackName)
  const url = trimmedString(record.url)
  const command = trimmedString(record.command)
  const declared = trimmedString(record.transport) ?? trimmedString(record.type)

  const transport: McpTransportKind | undefined =
    declared === 'http' || declared === 'streamable-http' || declared === 'sse'
      ? 'http'
      : declared === 'stdio'
        ? 'stdio'
        : url
          ? 'http'
          : command
            ? 'stdio'
            : undefined

  if (!transport) {
    throw new Error('请选择传输方式：stdio 需要命令，HTTP 需要 URL')
  }
  if (declared === 'sse') {
    throw new Error('暂不支持 SSE 传输，请使用 stdio 或 Streamable HTTP')
  }

  const description = trimmedString(record.description)

  if (transport === 'stdio') {
    if (!command) throw new Error('stdio 服务器需要填写启动命令')
    const args = stringList(record.args)
    const env = stringRecord(record.env)
    const cwd = trimmedString(record.cwd)
    return {
      name,
      transport,
      command,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...(description ? { description: description.slice(0, MAX_DESCRIPTION_LENGTH) } : {}),
      enabled: record.enabled !== false,
      timeout: clampTimeout(record.timeout),
    }
  }

  if (!url) throw new Error('HTTP 服务器需要填写 URL')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('URL 格式不正确')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL 只支持 http 或 https')
  }

  const headers = stringRecord(record.headers)
  return {
    name,
    transport,
    url: parsed.toString(),
    ...(headers ? { headers } : {}),
    ...(description ? { description: description.slice(0, MAX_DESCRIPTION_LENGTH) } : {}),
    enabled: record.enabled !== false,
    timeout: clampTimeout(record.timeout),
  }
}

/** Whether a bare object looks like one server entry rather than a name→entry map. */
function isSingleServerEntry(record: Record<string, unknown>): boolean {
  return ['command', 'url', 'type', 'transport'].some((key) => typeof record[key] === 'string')
}

/**
 * Parse MCP server JSON pasted into the settings panel.
 *
 * Accepts the portable `{ "mcpServers": { ... } }` object other clients export,
 * a bare `{ "<name>": { ... } }` map, or one server object. Every entry goes
 * through {@link validateMcpServerConfig}; any unusable entry or a duplicate
 * tool namespace fails the whole paste, so nothing is half-imported.
 */
export function parseMcpServersJson(text: string): McpServerConfig[] {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('请粘贴 MCP 服务器 JSON')

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`JSON 解析失败：${message}`)
  }

  const record = asRecord(parsed)
  if (!record) throw new Error('JSON 需要是一个对象，例如 { "mcpServers": { ... } }')

  let entries: Array<[string | undefined, unknown]>
  if (record.mcpServers !== undefined) {
    const servers = asRecord(record.mcpServers)
    if (!servers) throw new Error('mcpServers 需要是一个对象')
    entries = Object.entries(servers)
  } else if (isSingleServerEntry(record)) {
    entries = [[undefined, record]]
  } else {
    entries = Object.entries(record)
  }

  if (entries.length === 0) throw new Error('JSON 里没有 MCP 服务器')

  const configs: McpServerConfig[] = []
  const failures: string[] = []
  for (const [fallbackName, value] of entries) {
    try {
      configs.push(validateMcpServerConfig(value, fallbackName))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push(fallbackName ? `${fallbackName}：${reason}` : reason)
    }
  }
  if (failures.length > 0) {
    throw new Error(
      failures.length === 1 ? failures[0]! : `有 ${failures.length} 项无法识别：${failures.join('；')}`,
    )
  }

  for (let index = 0; index < configs.length; index++) {
    const current = configs[index]!
    for (const other of configs.slice(index + 1)) {
      if (sharesMcpToolNamespace(current.name, other.name)) {
        throw new Error(
          `「${current.name}」与「${other.name}」会共享同一套工具命名（- 和 _ 等价），不能同时添加`,
        )
      }
    }
  }

  return configs
}

/**
 * Parse one `mcpServers` entry. Returns the error message instead of throwing so
 * a single broken entry does not hide the rest of the file.
 */
export function parseStoredMcpServer(name: string, raw: unknown): McpServerConfig | string {
  try {
    return validateMcpServerConfig(raw, name)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** Serialize a server back into the portable `mcpServers` shape. */
export function toStoredMcpServer(config: McpServerConfig): Record<string, unknown> {
  const description = config.description ? { description: config.description } : {}
  const enabled = config.enabled === false ? { enabled: false } : {}
  const timeout =
    typeof config.timeout === 'number' ? { timeout: config.timeout } : {}

  if (config.transport === 'http') {
    return {
      type: 'http',
      url: config.url ?? '',
      ...(config.headers ? { headers: config.headers } : {}),
      ...description,
      ...enabled,
      ...timeout,
    }
  }

  return {
    type: 'stdio',
    command: config.command ?? '',
    ...(config.args && config.args.length > 0 ? { args: config.args } : {}),
    ...(config.env ? { env: config.env } : {}),
    ...(config.cwd ? { cwd: config.cwd } : {}),
    ...description,
    ...enabled,
    ...timeout,
  }
}

/**
 * Namespace Pi gives a server's tools: `mcp__<name>`, with `-` mapped to `_`.
 * Mirrors `mcpNamespace` from `@earendil-works/pi-mcp`, so a tool allowlist
 * entry can be derived without importing the MCP runtime.
 */
export function mcpToolNamespace(name: string): string {
  return `mcp__${name.replace(/-/g, '_')}`
}

/** Allowlist pattern matching every tool of one server (`mcp__<ns>__*`). */
export function mcpToolPattern(name: string): string {
  return `${mcpToolNamespace(name)}__*`
}

/** Whether two names would share a tool namespace (`a-b` and `a_b`). */
export function sharesMcpToolNamespace(left: string, right: string): boolean {
  return mcpToolNamespace(left) === mcpToolNamespace(right)
}

/** One-line transport summary for list rows and tooltips. */
export function describeMcpServer(config: McpServerConfig): string {
  if (config.transport === 'http') return config.url ?? ''
  return [config.command ?? '', ...(config.args ?? [])].join(' ').trim()
}

/** Whether a value is structurally one of the three session choices. */
export function isMcpSessionChoice(value: unknown): value is McpSessionChoice {
  const record = asRecord(value)
  if (!record) return false
  if (record.mode === 'off' || record.mode === 'auto') return true
  return record.mode === 'picked' && Array.isArray(record.servers)
}

/**
 * Normalize a persisted or renderer-supplied choice against the servers that
 * exist now: unknown names are dropped (a removed server must not keep a
 * session pinned to nothing), and an empty pick falls back to `auto`.
 */
export function normalizeMcpSessionChoice(
  raw: unknown,
  known: readonly string[] = [],
): McpSessionChoice {
  const record = asRecord(raw)
  if (!record) return { mode: 'auto' }

  if (record.mode === 'off') return { mode: 'off' }
  if (record.mode !== 'picked') return { mode: 'auto' }

  const available = new Set(known)
  const names = Array.isArray(record.servers)
    ? [
        ...new Set(
          record.servers
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter((item) => item && (available.size === 0 || available.has(item))),
        ),
      ]
    : []

  if (names.length === 0) return { mode: 'auto' }
  return { mode: 'picked', servers: names }
}
