import { loadPiMcp } from './pi-loader'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { McpProbeResult, McpServerConfig, McpToolInfo } from '@nioma/protocol'

type PiMcpModule = typeof import('@earendil-works/pi-mcp')

/**
 * `@earendil-works/pi-mcp` is ESM-only, and the main process runs as CommonJS,
 * so a static import would fail at load time (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
 * The module is the same one the Agent runtime loads for MCP runs; it is pulled
 * in on the first 「测试连接」 and reused afterwards.
 */
let mcpModule: Promise<PiMcpModule> | undefined
function loadMcp(): Promise<PiMcpModule> {
  mcpModule ??= loadPiMcp()
  return mcpModule
}

/** Probing is a settings action; never let a hung server hold the IPC open. */
const PROBE_GRACE_MS = 8_000

export interface ProbeTransportSpec {
  kind: 'stdio' | 'http'
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface ProbeTransportPlan {
  spec: ProbeTransportSpec
  /** Non-fatal problems: unresolved references, unsupported substitutions. */
  warnings: string[]
}

/**
 * Resolve `${NAME}` references against the environment. An undefined variable
 * becomes an empty string — the same thing Pi does — and is reported so the
 * 「测试连接」result can explain a server that lost its credential.
 */
export function expandEnvRefs(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): { value: string; missing: string[] } {
  const missing: string[] = []
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const resolved = env[name]
    if (resolved === undefined) {
      missing.push(name)
      return ''
    }
    return resolved
  })
  return { value: expanded, missing }
}

/** `~` and `~/…` name the home directory, like in Pi's own MCP config. */
function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Turn a stored server into the transport a probe would start, expanding the
 * same references Pi expands at run time so「测试连接」matches the real run.
 */
export function buildProbeTransport(
  config: McpServerConfig,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ProbeTransportPlan {
  const env = options.env ?? process.env
  const warnings: string[] = []

  if (config.transport === 'http') {
    const headers: Record<string, string> = {}
    for (const [key, raw] of Object.entries(config.headers ?? {})) {
      const { value, missing } = expandEnvRefs(raw, env)
      for (const name of missing) warnings.push(`Header ${key} 引用的环境变量 ${name} 未设置`)
      headers[key] = value
    }
    return { spec: { kind: 'http', url: config.url ?? '', headers }, warnings }
  }

  const resolveField = (label: string, raw: string): string => {
    if (raw.startsWith('!')) {
      warnings.push(`${label} 使用了 !命令替换，Nioma 不支持，将按字面值使用`)
      return raw
    }
    const { value, missing } = expandEnvRefs(raw, env)
    for (const name of missing) warnings.push(`${label} 引用的环境变量 ${name} 未设置`)
    return value
  }

  const envPairs: Record<string, string> = {}
  for (const [key, raw] of Object.entries(config.env ?? {})) {
    envPairs[key] = resolveField(`环境变量 ${key}`, raw)
  }

  const cwd = config.cwd ? resolve(options.cwd ?? process.cwd(), expandHome(config.cwd)) : undefined

  return {
    spec: {
      kind: 'stdio',
      command: expandHome(resolveField('命令', config.command ?? '')),
      ...(config.args && config.args.length > 0
        ? { args: config.args.map((arg) => expandHome(resolveField('参数', arg))) }
        : {}),
      ...(cwd && isAbsolute(cwd) ? { cwd } : {}),
      env: envPairs,
    },
    warnings,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Keep the last lines of a stdio server's stderr: that is where it says why it died. */
function stderrTail(text: string, limit = 600): string {
  const trimmed = text.trim()
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed
}

/**
 * Connect to one server, list its tools and disconnect. Used by the settings
 * panel before (or after) saving, so a broken definition is caught while the
 * form is still open instead of silently producing no tools during a run.
 */
export async function probeMcpServer(
  config: McpServerConfig,
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<McpProbeResult> {
  if (config.transport === 'stdio' && !config.command?.trim()) {
    return { ok: false, message: 'stdio 服务器需要填写启动命令', tools: [] }
  }
  if (config.transport === 'http' && !config.url?.trim()) {
    return { ok: false, message: 'HTTP 服务器需要填写 URL', tools: [] }
  }

  const plan = buildProbeTransport(config, options)
  const timeoutMs =
    options.timeoutMs ?? Math.max(10_000, (config.timeout ?? 60) * 1000) + PROBE_GRACE_MS

  const { McpClient, StdioTransport, StreamableHttpTransport } = await loadMcp()
  const client = new McpClient({ name: 'Nioma', version: '0.0.0' })
  let stderr = ''
  const transport =
    plan.spec.kind === 'http'
      ? new StreamableHttpTransport({
          url: plan.spec.url ?? '',
          ...(plan.spec.headers && Object.keys(plan.spec.headers).length > 0
            ? { headers: plan.spec.headers }
            : {}),
        })
      : new StdioTransport({
          command: plan.spec.command ?? '',
          ...(plan.spec.args ? { args: plan.spec.args } : {}),
          ...(plan.spec.cwd ? { cwd: plan.spec.cwd } : {}),
          ...(plan.spec.env && Object.keys(plan.spec.env).length > 0 ? { env: plan.spec.env } : {}),
          stderr: 'pipe',
          onStderr: (chunk) => {
            stderr = `${stderr}${chunk}`
          },
        })

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`连接超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs)
  })

  try {
    const tools = await Promise.race([
      (async (): Promise<McpToolInfo[]> => {
        await client.connect(transport)
        const listed = await client.listTools()
        return listed.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description.split('\n', 1)[0] ?? '' } : {}),
        }))
      })(),
      deadline,
    ])

    const hasResources = Boolean(client.serverCapabilities?.resources)
    const lines = [`测试通过，发现 ${tools.length} 个工具`]
    if (hasResources) lines.push('该服务器还提供 resources（Nioma 暂未读取）')
    return {
      ok: true,
      message: lines.join('；'),
      tools,
      ...(hasResources ? { hasResources } : {}),
      ...(plan.warnings.length > 0 ? { warnings: plan.warnings } : {}),
    }
  } catch (error) {
    const detail = stderrTail(stderr)
    return {
      ok: false,
      message: `${errorMessage(error)}${detail ? `\n${detail}` : ''}`,
      tools: [],
      ...(plan.warnings.length > 0 ? { warnings: plan.warnings } : {}),
    }
  } finally {
    if (timer) clearTimeout(timer)
    await client.close().catch(() => undefined)
    await transport.close().catch(() => undefined)
  }
}
