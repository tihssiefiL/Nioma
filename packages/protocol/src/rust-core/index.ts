/**
 * Rust Core 协议契约（TS 侧）：
 * - 类型与常量来自 `contract.json`（与 Rust `nioma-protocol` 共用同一份文件）；
 * - 错误码字典遵循 AGENTS.md「协议与错误码先于实现」，与 `errors.ts` 的 `CODE: 中文说明` 约定一致；
 * - 契约测试（`rust-core/contract.test.ts`）比较本文件、`errors.ts` 与真实 `nioma-core` 进程返回的契约。
 */
import contractFile from './contract.json' with { type: 'json' }

export const RUST_CORE_PROTOCOL_VERSION: string = contractFile.protocolVersion
export const RUST_CORE_MIN_CLIENT_VERSION: string = contractFile.minClientVersion

/** 核心原生方法（不代理到 Node Agent 宿主）。 */
export const RUST_CORE_NATIVE_METHODS: readonly string[] = contractFile.nativeMethods
/** 代理到 Node Agent 宿主的请求方法前缀（与现有 Headless 方法名一致）。 */
export const RUST_CORE_PROXY_PREFIXES: readonly string[] = contractFile.proxyPrefixes
/** 能力列表。 */
export const RUST_CORE_CAPABILITIES: readonly string[] = contractFile.capabilities

/** 核心错误码 → 中文说明（与 `errors.ts` 及 Rust 侧逐项一致）。 */
export const RUST_CORE_ERROR_CODES = contractFile.errorCodes as Readonly<Record<string, string>>
export type RustCoreErrorCode = keyof typeof contractFile.errorCodes

export const RUST_CORE_METHODS = {
  hello: 'core.hello',
  contract: 'core.contract',
  ping: 'core.ping',
  diagnostics: 'core.diagnostics',
  shutdown: 'core.shutdown',
  cancel: 'core.cancel',
  nodeHost: 'core.nodeHost',
  health: 'health',
} as const

export interface RustCoreContract {
  protocolVersion: string
  minClientVersion: string
  nativeMethods: string[]
  proxyPrefixes: string[]
  capabilities: string[]
  errorCodes: Record<string, string>
}

export function readRustCoreContract(): RustCoreContract {
  return {
    protocolVersion: contractFile.protocolVersion,
    minClientVersion: contractFile.minClientVersion,
    nativeMethods: [...contractFile.nativeMethods],
    proxyPrefixes: [...contractFile.proxyPrefixes],
    capabilities: [...contractFile.capabilities],
    errorCodes: { ...contractFile.errorCodes },
  }
}

/** 结构化错误对象（与 Rust `CoreError` 序列化形状一致）。 */
export interface RustCoreErrorPayload {
  code: string
  message: string
  retryable: boolean
  details?: unknown
}

/** 核心事件（来自 Node Agent 宿主或核心自身）。 */
export interface RustCoreEvent {
  id: number
  method: string
  params: unknown
  ts: number
}

export interface RustCoreHandshake {
  ok: true
  service: 'nioma-core'
  coreVersion: string
  version: string
  protocolVersion: string
  minClientVersion: string
  pid: number
  startedAtMs: number
  uptimeMs: number
  capabilities: string[]
  nativeMethods: string[]
  proxyPrefixes: string[]
}

export interface RustCoreHealth {
  ok: true
  headless?: boolean
  service?: string
  version: string
  coreVersion?: string
  protocolVersion: string
  pid: number
  uptimeMs: number
  nodeHost?: string
}

export interface RustCoreNodeHostStatus {
  state: 'running' | 'stopped'
  pid: number | null
  activeRequests: number
  spawns: number
  idleExits: number
  crashes: number
  requests: number
  lastError: string | null
  idleTimeoutMs: number
  entry: string | null
  nodeBinary: string
}

export interface RustCoreDiagnostics {
  pid: number
  uptimeMs: number
  rssBytes: number | null
  cpuTimeMs: number | null
  connections: number
  activeRequests: number
  protocolVersion: string
  coreVersion: string
  shuttingDown: boolean
  transport: 'stdio' | 'uds'
  configDir: string
  nodeHost: RustCoreNodeHostStatus
}

/** 只读方法可安全重试（与 Rust `is_read_only_method` 保持一致）。 */
export const RUST_CORE_READ_ONLY_METHODS: readonly string[] = [
  'core.hello',
  'core.ping',
  'core.contract',
  'core.diagnostics',
  'core.nodeHost',
  'health',
  'projects.list',
  'sessions.list',
  'sessions.history',
  'sessions.export',
  'sessions.search',
  'sessions.tasks',
  'sessions.plan',
  'todos.list',
  'memory.status',
  'memory.list',
  'schedules.list',
  'files.tree',
  'files.read',
  'files.stat',
  'git.status',
  'git.diff',
  'git.inspect',
  'git.log',
  'git.commitDetail',
  'git.branches',
  'git.remotes',
  'agent.status',
  'agent.interactions',
  'agent.context',
]

export function isRustCoreReadOnlyMethod(method: string): boolean {
  return RUST_CORE_READ_ONLY_METHODS.includes(method)
}
