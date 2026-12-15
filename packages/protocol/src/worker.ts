/**
 * 外部接管（Worker Mode）：Nioma 作为 MCP Server 接受外部 Agent 下发的任务。
 *
 * 这里的类型横跨三处：设置页（主进程 ↔ 渲染层 IPC）、任务持久化文件、
 * 以及 MCP Server 的 JSON-RPC 返回（structuredContent）。三处共用同一份定义，
 * 避免 MCP 侧再写一套校验。
 */

export const WORKER_IPC = {
  /** → WorkerConfigSnapshot */
  STATUS: 'worker:status',
  /** (config) → WorkerConfigSnapshot */
  SAVE_CONFIG: 'worker:config:save',
  /** (input) → { client, token }：新建一个接入客户端并返回一次性明文 token */
  CREATE_CLIENT: 'worker:client:create',
  /** (clientId) → WorkerConfigSnapshot */
  REVOKE_CLIENT: 'worker:client:revoke',
  /** (clientId) → { token }：重新生成该客户端 token（旧 token 立即失效） */
  REGENERATE_TOKEN: 'worker:token:regenerate',
  /** → WorkerTask[] */
  LIST_TASKS: 'worker:tasks:list',
  /** (taskId) → WorkerTask */
  GET_TASK: 'worker:task:get',
  /** (taskId) → WorkerTask */
  CANCEL_TASK: 'worker:task:cancel',
  /** (taskId) → WorkerTask */
  RETRY_TASK: 'worker:task:retry',
} as const

/** main → renderer：配置、客户端或任务发生变化。 */
export const WORKER_PUSH = {
  CHANGED: 'worker:changed',
  /** WorkerAccessSnapshot。发现和轮询工具不需要重新拉取整份任务历史。 */
  ACCESS: 'worker:access',
} as const

export const DEFAULT_WORKER_PORT = 17890
export const MIN_WORKER_PORT = 1024
export const MAX_WORKER_PORT = 65535
export const DEFAULT_WORKER_MAX_CONCURRENCY = 3
export const MAX_WORKER_CONCURRENCY = 10
export const DEFAULT_WORKER_TIMEOUT_SECONDS = 30 * 60
export const MIN_WORKER_TIMEOUT_SECONDS = 60
export const MAX_WORKER_TIMEOUT_SECONDS = 4 * 60 * 60
export const WORKER_TASK_HISTORY_LIMIT = 100
export const WORKER_ACCESS_LOG_LIMIT = 100
export const WORKER_TASK_TITLE_LIMIT = 120
export const WORKER_TASK_DESCRIPTION_LIMIT = 8000
export const WORKER_TASK_CRITERIA_LIMIT = 20
export const WORKER_MESSAGE_LIMIT = 4000

export const WORKER_APPROVAL_POLICIES = ['manual', 'restricted_auto', 'full_auto'] as const
export type WorkerApprovalPolicy = (typeof WORKER_APPROVAL_POLICIES)[number]

export const WORKER_CLIENT_KINDS = ['codex', 'claude-code', 'cursor', 'generic'] as const
export type WorkerClientKind = (typeof WORKER_CLIENT_KINDS)[number]

export const WORKER_CLIENT_KIND_LABELS: Record<WorkerClientKind, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  generic: '通用 MCP 客户端',
}

export const WORKER_TASK_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
  'timeout',
  'interrupted',
] as const
export type WorkerTaskStatus = (typeof WORKER_TASK_STATUSES)[number]

export const WORKER_TASK_STATUS_LABELS: Record<WorkerTaskStatus, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  timeout: '已超时',
  interrupted: '已中断',
}

export function isTerminalWorkerStatus(status: WorkerTaskStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'timeout' ||
    status === 'interrupted'
  )
}

/** 非敏感的接入配置；token 永远不在这里。 */
export interface WorkerConfig {
  enabled: boolean
  port: number
  /** 不传时用渠道的第一个可用模型。 */
  channelId?: string
  modelId?: string
  maxConcurrentTasks: number
  timeoutSeconds: number
  approvalPolicy: WorkerApprovalPolicy
  /** 允许接管的项目；默认空，必须显式勾选。 */
  allowedProjectIds: string[]
  allowFileWrite: boolean
  allowCommands: boolean
  allowExternalMcp: boolean
}

export const DEFAULT_WORKER_CONFIG: WorkerConfig = {
  enabled: false,
  port: DEFAULT_WORKER_PORT,
  maxConcurrentTasks: DEFAULT_WORKER_MAX_CONCURRENCY,
  timeoutSeconds: DEFAULT_WORKER_TIMEOUT_SECONDS,
  approvalPolicy: 'restricted_auto',
  allowedProjectIds: [],
  allowFileWrite: true,
  allowCommands: true,
  allowExternalMcp: false,
}

/** 一个接入客户端；token 密文存 SecretStore，这里只有元数据与使用痕迹。 */
export interface WorkerClient {
  id: string
  name: string
  kind: WorkerClientKind
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

/** 接入日志仅保留本次监听期间的元数据。认证失败的请求不能归属到具体客户端。 */
export type WorkerAccessEvent =
  | { kind: 'auth'; error: 'missing_token' | 'invalid_token' }
  | { kind: 'request'; clientId: string; error: 'invalid_request' | 'unknown_method' | 'read_failed' }
  | { kind: 'initialize'; clientId: string }
  | { kind: 'tools/list'; clientId: string; count: number }
  | {
      kind: 'tools/call'
      clientId: string
      /** 只允许服务端已注册的工具名。 */
      tool?: string
      error?:
        | 'unknown_tool'
        | 'tool_failed'
        | 'WORKER_INVALID_INPUT'
        | 'WORKER_TASK_NOT_FOUND'
        | 'WORKER_PROJECT_NOT_ALLOWED'
        | 'WORKER_DISABLED'
        | 'WORKER_BUSY'
    }

export type WorkerAccessEntry = WorkerAccessEvent & { id: number; at: number }

/** Token 明文只在创建或重置凭据时返回，不能进入状态快照或推送。 */
export interface WorkerAccessSnapshot {
  clients: WorkerClient[]
  /** 最新在前，最多 WORKER_ACCESS_LOG_LIMIT 条。 */
  accessLog: WorkerAccessEntry[]
}

export interface WorkerConfigSnapshot extends WorkerAccessSnapshot {
  config: WorkerConfig
  /** 是否正在监听（enabled 且 server 已起）。 */
  running: boolean
  /** 如 http://127.0.0.1:17890/mcp；未运行时仍给出按配置计算的地址。 */
  address: string
  /** 服务启动失败原因。 */
  error?: string
  queue: {
    running: number
    queued: number
    maxConcurrent: number
  }
}

export interface WorkerTaskInput {
  projectId: string
  title: string
  description: string
  acceptanceCriteria?: string[]
  channelId?: string
  modelId?: string
  priority?: 'low' | 'normal' | 'high'
  /** 默认 write：同项目写任务串行；readonly 可与写任务并行。 */
  mode?: 'write' | 'readonly'
  timeoutSeconds?: number
}

export interface WorkerMessage {
  id: string
  at: number
  content: string
  /** 控制端在任务第几次尝试期间追加的（返工要求）。 */
  attempt: number
}

export interface WorkerVerificationCheck {
  name: string
  status: 'passed' | 'failed' | 'unknown'
  detail?: string
}

export interface WorkerTaskResult {
  summary: string
  changedFiles: string[]
  verification: WorkerVerificationCheck[]
  durationSeconds: number
  usage?: { inputTokens?: number; outputTokens?: number }
}

export interface WorkerAwaitingApproval {
  tool?: string
  ruleTitle?: string
  at: number
}

export interface WorkerTask {
  id: string
  projectId: string
  input: WorkerTaskInput
  status: WorkerTaskStatus
  attempt: number
  /** 本任务的固定会话：返工/追加指令在同一段对话里继续。 */
  sessionId?: string
  runId?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
  /** 失败 / 中断 / 取消的可读原因。 */
  error?: string
  messages: WorkerMessage[]
  awaitingApproval?: WorkerAwaitingApproval
  result?: WorkerTaskResult
}

/** 设置页 / IPC 校验与落库前的收窄。 */
export function sanitizeWorkerConfig(value: unknown): WorkerConfig {
  const raw = (value ?? {}) as Record<string, unknown>
  const port = typeof raw.port === 'number' && Number.isFinite(raw.port) ? Math.round(raw.port) : DEFAULT_WORKER_PORT
  const maxConcurrentTasks =
    typeof raw.maxConcurrentTasks === 'number' && Number.isFinite(raw.maxConcurrentTasks)
      ? Math.round(raw.maxConcurrentTasks)
      : DEFAULT_WORKER_MAX_CONCURRENCY
  const timeoutSeconds =
    typeof raw.timeoutSeconds === 'number' && Number.isFinite(raw.timeoutSeconds)
      ? Math.round(raw.timeoutSeconds)
      : DEFAULT_WORKER_TIMEOUT_SECONDS
  const approvalPolicy = isWorkerApprovalPolicy(raw.approvalPolicy)
    ? raw.approvalPolicy
    : DEFAULT_WORKER_CONFIG.approvalPolicy
  return {
    enabled: raw.enabled === true,
    port,
    ...(typeof raw.channelId === 'string' && raw.channelId ? { channelId: raw.channelId } : {}),
    ...(typeof raw.modelId === 'string' && raw.modelId ? { modelId: raw.modelId } : {}),
    maxConcurrentTasks,
    timeoutSeconds,
    approvalPolicy,
    allowedProjectIds: Array.isArray(raw.allowedProjectIds)
      ? [...new Set(raw.allowedProjectIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))]
      : [],
    allowFileWrite: raw.allowFileWrite !== false,
    allowCommands: raw.allowCommands !== false,
    allowExternalMcp: raw.allowExternalMcp === true,
  }
}

export function validateWorkerConfig(config: WorkerConfig): string | null {
  if (!Number.isInteger(config.port) || config.port < MIN_WORKER_PORT || config.port > MAX_WORKER_PORT) {
    return `端口需在 ${MIN_WORKER_PORT}–${MAX_WORKER_PORT} 之间`
  }
  if (
    !Number.isInteger(config.maxConcurrentTasks) ||
    config.maxConcurrentTasks < 1 ||
    config.maxConcurrentTasks > MAX_WORKER_CONCURRENCY
  ) {
    return `最大并发任务需在 1–${MAX_WORKER_CONCURRENCY} 之间`
  }
  if (
    !Number.isInteger(config.timeoutSeconds) ||
    config.timeoutSeconds < MIN_WORKER_TIMEOUT_SECONDS ||
    config.timeoutSeconds > MAX_WORKER_TIMEOUT_SECONDS
  ) {
    return '任务超时时间超出允许范围'
  }
  if (!isWorkerApprovalPolicy(config.approvalPolicy)) return '未知的执行审批策略'
  return null
}

export function isWorkerApprovalPolicy(value: unknown): value is WorkerApprovalPolicy {
  return typeof value === 'string' && (WORKER_APPROVAL_POLICIES as readonly string[]).includes(value)
}

export function isWorkerClientKind(value: unknown): value is WorkerClientKind {
  return typeof value === 'string' && (WORKER_CLIENT_KINDS as readonly string[]).includes(value)
}

export function isWorkerTaskStatus(value: unknown): value is WorkerTaskStatus {
  return typeof value === 'string' && (WORKER_TASK_STATUSES as readonly string[]).includes(value)
}

/** 外部控制端（MCP tools/call）与 IPC 共用的任务入参校验。 */
export function validateWorkerTaskInput(input: unknown): string | null {
  const raw = (input ?? {}) as Record<string, unknown>
  if (typeof raw.projectId !== 'string' || !raw.projectId.trim()) return 'projectId 不能为空'
  if (typeof raw.title !== 'string' || !raw.title.trim()) return 'title 不能为空'
  if (raw.title.length > WORKER_TASK_TITLE_LIMIT) return `title 不能超过 ${WORKER_TASK_TITLE_LIMIT} 字`
  if (typeof raw.description !== 'string' || !raw.description.trim()) return 'description 不能为空'
  if (raw.description.length > WORKER_TASK_DESCRIPTION_LIMIT) {
    return `description 不能超过 ${WORKER_TASK_DESCRIPTION_LIMIT} 字`
  }
  if (raw.acceptanceCriteria !== undefined) {
    if (!Array.isArray(raw.acceptanceCriteria)) return 'acceptanceCriteria 应为字符串数组'
    if (raw.acceptanceCriteria.length > WORKER_TASK_CRITERIA_LIMIT) {
      return `acceptanceCriteria 最多 ${WORKER_TASK_CRITERIA_LIMIT} 条`
    }
    if (raw.acceptanceCriteria.some((item) => typeof item !== 'string')) {
      return 'acceptanceCriteria 只能包含字符串'
    }
  }
  if (raw.priority !== undefined && !['low', 'normal', 'high'].includes(raw.priority as string)) {
    return 'priority 只能是 low / normal / high'
  }
  if (raw.mode !== undefined && raw.mode !== 'write' && raw.mode !== 'readonly') {
    return 'mode 只能是 write / readonly'
  }
  if (raw.timeoutSeconds !== undefined) {
    if (
      typeof raw.timeoutSeconds !== 'number' ||
      !Number.isFinite(raw.timeoutSeconds) ||
      raw.timeoutSeconds < MIN_WORKER_TIMEOUT_SECONDS ||
      raw.timeoutSeconds > MAX_WORKER_TIMEOUT_SECONDS
    ) {
      return 'timeoutSeconds 超出允许范围'
    }
  }
  return null
}

/** 收窄为落库结构；调用前应已通过 validateWorkerTaskInput。 */
export function normalizeWorkerTaskInput(input: WorkerTaskInput): WorkerTaskInput {
  return {
    projectId: input.projectId.trim(),
    title: input.title.trim().slice(0, WORKER_TASK_TITLE_LIMIT),
    description: input.description.trim().slice(0, WORKER_TASK_DESCRIPTION_LIMIT),
    ...(input.acceptanceCriteria?.length
      ? {
          acceptanceCriteria: input.acceptanceCriteria
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, WORKER_TASK_CRITERIA_LIMIT),
        }
      : {}),
    ...(input.channelId ? { channelId: input.channelId } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.priority ? { priority: input.priority } : {}),
    mode: input.mode === 'readonly' ? 'readonly' : 'write',
    ...(input.timeoutSeconds ? { timeoutSeconds: Math.round(input.timeoutSeconds) } : {}),
  }
}

/** 把任务描述 + 验收标准拼成发给 Agent 的一条消息。 */
export function composeWorkerPrompt(input: WorkerTaskInput, messages: WorkerMessage[], attempt: number): string {
  const parts: string[] = [input.description.trim()]
  if (input.acceptanceCriteria?.length) {
    parts.push(['验收标准：', ...input.acceptanceCriteria.map((item) => `- ${item}`)].join('\n'))
  }
  if (input.mode === 'readonly') {
    parts.push('本任务是只读任务：只分析与汇报，不要修改任何文件。')
  }
  const followUps = messages.filter((message) => message.attempt === attempt)
  if (attempt > 1 || followUps.length > 0) {
    parts.push('这是返工轮次：请先核对上一轮的结果，再按下面的补充要求修改。')
  }
  for (const message of followUps) {
    parts.push(['补充要求：', message.content.trim()].join('\n'))
  }
  return parts.join('\n\n')
}

/** 两种 Codex 接法共用一种客户端，切换教程无需重新签发 Token。 */
export type WorkerSnippetTarget = WorkerClientKind | 'codex-cli'
export const WORKER_TOKEN_ENV = 'NIOMA_WORKER_TOKEN'

/** 每个片段只包含一种可粘贴的格式。设置页始终使用占位符，明文限于一次性弹窗。 */
export function buildWorkerClientSnippet(
  target: WorkerSnippetTarget,
  address: string,
  token = '<YOUR_TOKEN>',
): string {
  if (target === 'codex' || target === 'codex-cli') {
    return [
      '[mcp_servers.nioma]',
      `url = "${address}"`,
      target === 'codex'
        ? `http_headers = { Authorization = "Bearer ${token}" }`
        : `bearer_token_env_var = "${WORKER_TOKEN_ENV}"`,
    ].join('\n')
  }
  if (target === 'claude-code') {
    return [
      `claude mcp add --transport http nioma ${address} \\`,
      `  --header "Authorization: Bearer $${WORKER_TOKEN_ENV}"`,
    ].join('\n')
  }
  const bearer = target === 'cursor' ? `\${${WORKER_TOKEN_ENV}}` : token
  return JSON.stringify(
    { mcpServers: { nioma: { url: address, headers: { Authorization: `Bearer ${bearer}` } } } },
    null,
    2,
  )
}
