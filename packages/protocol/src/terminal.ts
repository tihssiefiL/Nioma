/**
 * 项目内置终端的协议形状。
 *
 * 两层边界共用这一份定义：
 * - 渲染层 ↔ 主进程：`window.nioma.terminal` 暴露的 invoke 方法与事件推送；
 * - 主进程 ↔ 终端宿主（utilityProcess）：握手、spawn、输入输出与确认。
 *
 * 渲染层只提交 `projectId` 与可选的 `cwdRel`；绝对可执行路径、参数、环境变量
 * 和初始目录由主进程解析后只在内部 `spawn` 请求里出现，不向渲染层透传。
 */

export const TERMINAL_IPC = {
  PROFILES: 'terminal:profiles',
  LIST: 'terminal:list',
  CREATE: 'terminal:create',
  START: 'terminal:start',
  WRITE: 'terminal:write',
  RESIZE: 'terminal:resize',
  ACK: 'terminal:ack',
  CLOSE: 'terminal:close',
  /** 主进程 → 渲染层：终端事件推送（只投递给创建方页面）。 */
  EVENT: 'terminal:event',
  /** 主进程 → 渲染层：定向确认请求（关窗、退出、重载、移除项目）。 */
  CONFIRM_REQUEST: 'terminal:confirm-request',
  /** 渲染层 → 主进程：对定向确认请求的答复（只返回决定）。 */
  CONFIRM_REPLY: 'terminal:confirm-reply',
  /** 主进程 → 渲染层：协调流程结果（用于提示重试入口）。 */
  COORDINATOR_RESULT: 'terminal:coordinator-result',
  /** 渲染层 → 主进程：终端输入区获得/失去焦点（协调菜单加速键归属）。 */
  FOCUS: 'terminal:focus',
} as const

export type TerminalIpcChannel = (typeof TERMINAL_IPC)[keyof typeof TERMINAL_IPC]

export const TERMINAL_RUNTIME_PROTOCOL_VERSION = 2

export type ProfileId = 'login' | 'zsh' | 'bash' | 'pwsh' | 'powershell' | 'cmd'

export const PROFILE_IDS: readonly ProfileId[] = [
  'login',
  'zsh',
  'bash',
  'pwsh',
  'powershell',
  'cmd',
]

export function isProfileId(value: unknown): value is ProfileId {
  return typeof value === 'string' && (PROFILE_IDS as readonly string[]).includes(value)
}

export type TerminalState =
  | 'reserved'
  | 'starting'
  | 'running'
  | 'closing'
  | 'exited'
  | 'failed'

/** 一个可选 Shell：只含 ID、显示名、可用性与原因，不含可执行路径。 */
export interface TerminalProfile {
  id: ProfileId
  label: string
  available: boolean
  /** 不可用时的简短原因（例如未安装），可直接展示。 */
  reason?: string
}

export interface TerminalProfilesResult {
  profiles: TerminalProfile[]
  /** 默认项：用户偏好（M4 之后）或平台自动探测结果；无法确定时为 null。 */
  defaultProfileId: ProfileId | null
}

export interface TerminalCreate {
  /** 同一次用户动作的重试键；有效期内重复请求返回原记录。 */
  requestId: string
  projectId: string
  profileId: ProfileId
  /** 项目内相对路径；缺省表示项目根。拒绝绝对路径、盘符、UNC 与父级跳转。 */
  cwdRel?: string
}

export interface TerminalInfo {
  id: string
  projectId: string
  profileId: ProfileId
  cwdRel: string
  state: TerminalState
  createdAt: number
  /** PTY 进程号（宿主 spawn 后回填）；用于把监听端口归属到这个终端。 */
  pid?: number
  /** 关闭/失败的可选原因码（只含稳定错误码，不含命令、路径与输出）。 */
  reason?: string
}

/** 渲染层收到的终端事件，按标签保序。 */
export type TerminalEvent =
  | { kind: 'started'; id: string }
  | { kind: 'data'; id: string; seq: number; data: string }
  | { kind: 'exit'; id: string; lastSeq: number; code: number | null; signal?: number }
  | { kind: 'error'; id: string; lastSeq: number; code: string; truncated: boolean }

export interface TerminalStartInput {
  id: string
  cols: number
  rows: number
}

export interface TerminalStartResult {
  accepted: boolean
}

export interface TerminalWriteResult {
  accepted: boolean
}

export interface TerminalResizeInput {
  id: string
  cols: number
  rows: number
}

export interface TerminalAckInput {
  id: string
  seq: number
}

export type TerminalCloseReason = 'TERMINAL_CLEANUP_TIMEOUT' | 'TERMINAL_RUNTIME_EXITED'

export interface TerminalCloseResult {
  /** true 表示没有待创建实例、受管进程已确认结束、归属已释放。 */
  released: boolean
  /** released=false 时的可选原因码。 */
  reason?: TerminalCloseReason
}

/** 需要用户确认的关闭范围类型。 */
export type TerminalConfirmOperation = 'close-window' | 'quit' | 'reload' | 'remove-project'

/** 一个项目内待确认的任务数量（不包含命令原文）。 */
export interface TerminalConfirmScope {
  projectId: string
  projectName: string
  /** 该范围内需要结束的任务数（starting / running / 未确认收尾的 closing）。 */
  count: number
}

/** 主进程 → 渲染层的定向确认请求；渲染层只返回决定，目标集合由主进程持有。 */
export interface TerminalConfirmRequest {
  requestId: string
  operation: TerminalConfirmOperation
  projects: TerminalConfirmScope[]
  total: number
  /** 过期时间（ms 时间戳）；过期或页面失效不按同意处理。 */
  expiresAt: number
}

export interface TerminalConfirmReply {
  requestId: string
  confirmed: boolean
}

/** 协调流程结果：渲染层据此提示部分失败与重试入口。 */
export interface TerminalCoordinatorResult {
  operation: TerminalConfirmOperation
  /** 是否放行原操作。 */
  approved: boolean
  canceled: boolean
  /** 已确认结束的任务数。 */
  released: number
  /** 未能确认结束、仍需重试的任务数。 */
  failed: number
  projectId?: string
}

/** 移除项目的结果：项目索引只在全部清理成功后移除。 */
export interface TerminalRemoveProjectResult {
  removed: boolean
  released: number
  failed: number
  canceled?: boolean
}

/**
 * 试跑初值（文档 4.1 / 6.2 / 3.2）。由安装版实测调整，不在各处散落魔数。
 */
export const TERMINAL_LIMITS = {
  /** 每个项目最多保留的标签数（含只读屏幕与创建中的标签）。 */
  perProject: 12,
  /** 全窗口最多标签数。 */
  perWindow: 24,
  minCols: 2,
  maxCols: 500,
  minRows: 1,
  maxRows: 300,
  /** 单次合并输出：8 ms 或 32 KiB，先到即发。 */
  outputFlushMs: 8,
  outputFlushBytes: 32 * 1024,
  /** 已发未确认字节的高 / 低水位。 */
  highWaterBytes: 256 * 1024,
  lowWaterBytes: 64 * 1024,
  /** 每标签未发送与未确认输出的硬上限。 */
  hardLimitBytes: 2 * 1024 * 1024,
  /** 渲染层待写输入上限，也按 UTF-8 字节计。 */
  pendingInputBytes: 128 * 1024,
  /** 单次写入分片上限（UTF-8 字节），不切断字符。 */
  maxInputChunkBytes: 16 * 1024,
  /** 预留后 10 秒未启动则释放。 */
  reserveTtlMs: 10_000,
  /** 最后一个 PTY 释放后空闲 30 秒回收宿主进程。 */
  idleHostMs: 30_000,
  /** 标签标题长度上限（按字符计）。 */
  maxTitleLength: 64,
  /** 单次粘贴上限（UTF-8 字节）；超出直接提示。 */
  maxPasteBytes: 64 * 1024,
  /** 正常关停等待：kill 后等待真实退出的宽限时间。 */
  closeGraceMs: 2_000,
  /** 宿主总预算：并行收尾全部实例的上限。 */
  hostCloseBudgetMs: 5_000,
  /** 外层 RPC 超时：在宿主预算之外预留传输时间。 */
  closeRequestTimeoutMs: 7_000,
  /** 定向确认请求的有效期。 */
  confirmTimeoutMs: 120_000,
} as const

export interface TerminalTabLimits {
  perProject: number
  perWindow: number
}

export const DEFAULT_TERMINAL_TAB_LIMITS: TerminalTabLimits = {
  perProject: TERMINAL_LIMITS.perProject,
  perWindow: TERMINAL_LIMITS.perWindow,
}

export function isTerminalTabLimits(value: unknown): value is TerminalTabLimits {
  if (!value || typeof value !== 'object') return false
  const { perProject, perWindow } = value as TerminalTabLimits
  return Number.isSafeInteger(perProject) && perProject > 0 &&
    Number.isSafeInteger(perWindow) && perWindow >= perProject
}

export function isValidCols(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TERMINAL_LIMITS.minCols &&
    value <= TERMINAL_LIMITS.maxCols
  )
}

export function isValidRows(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TERMINAL_LIMITS.minRows &&
    value <= TERMINAL_LIMITS.maxRows
  )
}

/* ───────────────────────── 主进程 ↔ 终端宿主（utilityProcess） ───────────────────────── */

/**
 * 宿主内部 `spawn` 入参：全部是主进程已解析、校验过的值。
 * 这个结构绝不越过 preload 暴露给渲染层。
 */
export interface TerminalSpawnInput {
  id: string
  /** 绝对可执行路径。 */
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
}

export interface TerminalRuntimePayloadMap {
  handshake: { protocolVersion: number; bootId: string }
  spawn: TerminalSpawnInput
  write: { id: string; data: string }
  resize: { id: string; cols: number; rows: number }
  ack: { id: string; seq: number }
  close: { id: string }
  shutdown: Record<string, never>
}

export type TerminalRuntimeMethod = keyof TerminalRuntimePayloadMap

export type TerminalRuntimeRequest = {
  [M in TerminalRuntimeMethod]: {
    kind: 'request'
    /** 宿主代次：旧宿主、旧页面的迟到消息据此丢弃。 */
    bootId: string
    id: string
    method: M
    payload: TerminalRuntimePayloadMap[M]
  }
}[TerminalRuntimeMethod]

export interface TerminalRuntimeResponse {
  kind: 'response'
  bootId: string
  id: string
  ok: boolean
  result?: unknown
  error?: {
    code: string
    message: string
  }
}

/** 宿主 → 主进程：带 hook 代次的事件封装。 */
export interface TerminalRuntimeEventMessage {
  kind: 'event'
  bootId: string
  event: TerminalEvent
}

export type TerminalRuntimeMessage =
  | TerminalRuntimeRequest
  | TerminalRuntimeResponse
  | TerminalRuntimeEventMessage

export function createTerminalRuntimeRequest<M extends TerminalRuntimeMethod>(
  bootId: string,
  id: string,
  method: M,
  payload: TerminalRuntimePayloadMap[M],
): TerminalRuntimeRequest {
  return { kind: 'request', bootId, id, method, payload } as TerminalRuntimeRequest
}

export function createTerminalRuntimeResponse(
  bootId: string,
  id: string,
  ok: boolean,
  result?: unknown,
  error?: TerminalRuntimeResponse['error'],
): TerminalRuntimeResponse {
  return { kind: 'response', bootId, id, ok, result, error }
}

export function createTerminalRuntimeEvent(
  bootId: string,
  event: TerminalEvent,
): TerminalRuntimeEventMessage {
  return { kind: 'event', bootId, event }
}

export function isTerminalRuntimeRequest(value: unknown): value is TerminalRuntimeRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.kind === 'request' &&
    typeof record.bootId === 'string' &&
    typeof record.id === 'string' &&
    typeof record.method === 'string'
  )
}

export function isTerminalRuntimeResponse(value: unknown): value is TerminalRuntimeResponse {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.kind === 'response' &&
    typeof record.bootId === 'string' &&
    typeof record.id === 'string' &&
    typeof record.ok === 'boolean'
  )
}

export function isTerminalRuntimeEvent(value: unknown): value is TerminalRuntimeEventMessage {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.kind !== 'event' || typeof record.bootId !== 'string') return false
  return isTerminalEvent(record.event)
}

export function isTerminalEvent(value: unknown): value is TerminalEvent {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string') return false
  switch (record.kind) {
    case 'started':
      return true
    case 'data':
      return typeof record.seq === 'number' && typeof record.data === 'string'
    case 'exit':
      return (
        typeof record.lastSeq === 'number' &&
        (record.code === null || typeof record.code === 'number') &&
        (record.signal === undefined || typeof record.signal === 'number')
      )
    case 'error':
      return (
        typeof record.lastSeq === 'number' &&
        typeof record.code === 'string' &&
        typeof record.truncated === 'boolean'
      )
    default:
      return false
  }
}
