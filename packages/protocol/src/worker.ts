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
  /** (taskId) → WorkerTask：在安全执行边界暂停任务 */
  PAUSE_TASK: 'worker:task:pause',
  /** (taskId) → WorkerTask：从检查点恢复暂停任务 */
  RESUME_TASK: 'worker:task:resume',
  /** (clientId, patch) → WorkerClient：更新客户端能力与范围 */
  SET_CLIENT_PERMISSIONS: 'worker:client:permissions',
  /** (filter?) → WorkerAuditEntry[] */
  LIST_AUDIT: 'worker:audit:list',
  /** (filter?) → WorkerTaskEvent[] */
  LIST_EVENTS: 'worker:events:list',
  /** → WorkerPendingInteraction[] */
  LIST_INTERACTIONS: 'worker:interactions:list',
  /** → WorkerProjectRequest[] */
  LIST_PROJECT_REQUESTS: 'worker:project-requests:list',
  /** (requestId, approve) → WorkerProjectRequest */
  DECIDE_PROJECT_REQUEST: 'worker:project-request:decide',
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
/** 外部控制端自报来源名/缩写的显示上限（标签用，超长截断）。 */
export const WORKER_SOURCE_LABEL_LIMIT = 12

/**
 * 归一外部控制端自报的名字或缩写：只用于会话/轮次来源标注。
 *
 * 去控制字符与零宽字符、折叠空白并截断到上限；空或非法输入返回 undefined，
 * 由调用方统一回退「外部」。缺省「外部」是兜底，不是可上报的取值。
 */
export function sanitizeWorkerSourceLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  const shortened = Array.from(cleaned).slice(0, WORKER_SOURCE_LABEL_LIMIT).join('').trim()
  return shortened || undefined
}

export const WORKER_APPROVAL_POLICIES = ['manual', 'restricted_auto', 'full_auto'] as const
export type WorkerApprovalPolicy = (typeof WORKER_APPROVAL_POLICIES)[number]

/** Agent 主动提问 / 方案确认等交互由谁处理。 */
export const WORKER_INTERACTION_POLICIES = ['local', 'controller', 'auto_skip'] as const
export type WorkerInteractionPolicy = (typeof WORKER_INTERACTION_POLICIES)[number]

/** 客户端能力授权（最小权限，按工具逐一校验）。 */
export const WORKER_CAPABILITIES = [
  'task.read',
  'task.create',
  'task.control',
  'task.observe',
  'session.read',
  'session.continue',
  'interaction.answer',
  'interaction.approve',
  'model.read',
  'file.read',
  'file.write',
  'file.delete',
  'command.execute',
  'git.read',
  'git.write',
  'plugin.read',
  'plugin.manage',
  'skill.read',
  'skill.manage',
  'project.access.request',
] as const
export type WorkerCapability = (typeof WORKER_CAPABILITIES)[number]

/** V1 已有客户端（无 permissions 字段）的兼容默认能力：只覆盖 V1 任务工具，新能力默认关闭。 */
export const WORKER_LEGACY_CAPABILITIES: readonly WorkerCapability[] = [
  'task.read',
  'task.create',
  'task.control',
  'task.observe',
]

export const WORKER_CAPABILITY_LABELS: Record<WorkerCapability, string> = {
  'task.read': '读取任务',
  'task.create': '创建任务',
  'task.control': '控制任务（取消/重试/暂停恢复/追加）',
  'task.observe': '观察事件与日志',
  'session.read': '读取会话历史',
  'session.continue': '在原会话继续对话',
  'interaction.answer': '回答提问',
  'interaction.approve': '审批操作与方案',
  'model.read': '查询模型与渠道',
  'file.read': '读取项目文件',
  'file.write': '修改项目文件',
  'file.delete': '删除/移动项目文件',
  'command.execute': '执行命令',
  'git.read': '读取 Git 信息',
  'git.write': '执行 Git 写操作',
  'plugin.read': '查看插件',
  'plugin.manage': '启停插件',
  'skill.read': '查看技能',
  'skill.manage': '管理技能',
  'project.access.request': '申请/撤销项目授权',
}

export function isWorkerCapability(value: unknown): value is WorkerCapability {
  return typeof value === 'string' && (WORKER_CAPABILITIES as readonly string[]).includes(value)
}

export function sanitizeWorkerCapabilities(value: unknown): WorkerCapability[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<WorkerCapability>()
  for (const item of value) if (isWorkerCapability(item)) seen.add(item)
  return WORKER_CAPABILITIES.filter((cap) => seen.has(cap))
}

/** 兼容旧客户端记录：缺省字段按 V1 能力集合解释。 */
export function workerClientCapabilities(client: Pick<WorkerClient, 'permissions'>): WorkerCapability[] {
  return client.permissions
    ? sanitizeWorkerCapabilities(client.permissions)
    : [...WORKER_LEGACY_CAPABILITIES]
}

export function workerClientHasCapability(
  client: Pick<WorkerClient, 'permissions'>,
  capability: WorkerCapability,
): boolean {
  return workerClientCapabilities(client).includes(capability)
}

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
  'waiting_input',
  'pausing',
  'paused',
  'resuming',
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
  waiting_input: '等待回答',
  pausing: '暂停中',
  paused: '已暂停',
  resuming: '恢复中',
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
  /** 外部 Agent 的提问/方案确认由谁处理；默认 local 保持原有行为。 */
  interactionPolicy: WorkerInteractionPolicy
  /** 直接文件写/删除工具（P1-3）默认关闭。 */
  allowDirectFileWrite: boolean
  /** 直接命令执行工具（P1-3）默认关闭。 */
  allowDirectCommands: boolean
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
  interactionPolicy: 'auto_skip',
  allowDirectFileWrite: false,
  allowDirectCommands: false,
}

/** 一个接入客户端；token 密文存 SecretStore，这里只有元数据与使用痕迹。 */
export interface WorkerClient {
  id: string
  name: string
  kind: WorkerClientKind
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
  /** 能力授权；缺省按 V1 兼容集合（只读任务工具）解释。 */
  permissions?: WorkerCapability[]
  /** 限定可访问项目；缺省跟随全局 allowedProjectIds。 */
  projectIds?: string[]
  /** 是否允许接管普通用户会话；默认 false，仅显式授权才可。 */
  allowOrdinarySessions?: boolean
  /** 客户端在 MCP initialize 里自报的名字（clientInfo.name）；仅用于来源标注。 */
  reportedName?: string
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
        | 'WORKER_PERMISSION_DENIED'
        | 'WORKER_FORBIDDEN'
        | 'WORKER_INTERACTION_INVALID'
        | 'WORKER_CONFLICT'
        | 'WORKER_TOOL_DISABLED'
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
  /** MCP 服务版本与协议能力版本（设置页展示/诊断）。 */
  version?: string
  capabilitiesVersion?: string
  toolCount?: number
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
  /** 本轮结构化完成证据与统一交付判定（第十五轮）。 */
  delivery?: import('./task-result').TaskResult
  outcome?: import('./runtime').TurnOutcomeSummary
}

export interface WorkerAwaitingApproval {
  tool?: string
  ruleTitle?: string
  at: number
}

export interface WorkerTaskCheckpoint {
  taskId: string
  sessionId?: string
  runId?: string
  attempt: number
  savedAt: number
  /** 暂停前最近一轮的完成摘要（如有）。 */
  summary?: string
  changedFiles: string[]
  /** 已完成的工具步骤数，用于核对恢复进度。 */
  completedSteps: number
  /** 恢复时追加给模型的上下文提示。 */
  resumePrompt: string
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
  pausedAt?: number
  /** 恢复请求时间：启动时据此把检查点续跑提示注入提示词。 */
  resumeRequestedAt?: number
  /** 任务创建来源：普通任务或会话续聊。 */
  origin?: 'task' | 'session'
  /** 外部控制端自报的名字或缩写（已清洗）；缺省由界面回退「外部」。 */
  sourceLabel?: string
  /** 失败 / 中断 / 取消的可读原因。 */
  error?: string
  messages: WorkerMessage[]
  awaitingApproval?: WorkerAwaitingApproval
  result?: WorkerTaskResult
  checkpoint?: WorkerTaskCheckpoint
  /** 最近一次任务进度快照（控制端可上报或系统采集）。 */
  progress?: Record<string, unknown>
}

/** 任务事件类型（统一事件总线，脱敏后对外暴露）。 */
export const WORKER_EVENT_TYPES = [
  'task.created',
  'task.queued',
  'task.started',
  'task.pausing',
  'task.paused',
  'task.resumed',
  'task.progress',
  'task.finished',
  'task.failed',
  'task.cancelled',
  'task.timeout',
  'task.waiting_input',
  'run.started',
  'message.delta',
  'tool.call',
  'tool.result',
  'command.output',
  'command.end',
  'file.change',
  'plan.updated',
  'interaction.requested',
  'interaction.resolved',
  'usage',
  'run.retry',
  'run.error',
] as const
export type WorkerEventType = (typeof WORKER_EVENT_TYPES)[number]

export interface WorkerTaskEvent {
  eventId: string
  /** 同一任务内单调递增；客户端据此做增量与去重。 */
  sequence: number
  taskId: string | null
  sessionId: string | null
  runId: string | null
  attempt: number | null
  timestamp: number
  type: WorkerEventType
  payload: Record<string, unknown>
}

export interface WorkerEventPage {
  taskId: string | null
  events: WorkerTaskEvent[]
  /** 下一次调用应传的游标（最后一条事件的 sequence）；无新事件时等于 after。 */
  nextCursor: number
  latestSequence: number
  hasMore: boolean
}

/** 外部控制端可见的待处理交互（不含隐藏推理/内部提示词）。 */
export interface WorkerPendingInteraction {
  interactionId: string
  taskId: string | null
  sessionId: string
  runId: string
  attempt: number | null
  kind: 'approval' | 'ask_user' | 'plan'
  createdAt: number
  expiresAt?: number
  remainingMs?: number
  payload: Record<string, unknown>
}

/** 控制端主动申请项目授权 / 撤销授权的待处理请求。 */
export interface WorkerProjectRequest {
  id: string
  clientId: string
  projectId: string
  action: 'grant' | 'revoke'
  reason?: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: number
  decidedAt?: number
}

/** 敏感操作审计条目：不保存原始 Token / 密钥。 */
export interface WorkerAuditEntry {
  id: number
  at: number
  clientId: string | null
  /** 工具名或内部动作名。 */
  action: string
  projectId?: string
  target?: string
  result: 'ok' | 'denied' | 'error'
  detail?: string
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
    interactionPolicy: isWorkerInteractionPolicy(raw.interactionPolicy)
      ? raw.interactionPolicy
      : 'auto_skip',
    allowDirectFileWrite: raw.allowDirectFileWrite === true,
    allowDirectCommands: raw.allowDirectCommands === true,
  }
}

export function isWorkerInteractionPolicy(value: unknown): value is WorkerInteractionPolicy {
  return (
    typeof value === 'string' &&
    (WORKER_INTERACTION_POLICIES as readonly string[]).includes(value)
  )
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
  if (!isWorkerInteractionPolicy(config.interactionPolicy)) return '未知的交互处理策略'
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
  if (raw.channelId !== undefined && (typeof raw.channelId !== 'string' || !raw.channelId.trim())) {
    return 'channelId 应为非空字符串'
  }
  if (raw.modelId !== undefined && (typeof raw.modelId !== 'string' || !raw.modelId.trim())) {
    return 'modelId 应为非空字符串'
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

/** 生成调度 Skill 时的上下文：地址与已授权项目决定模板里写死的连接与项目表。 */
export interface WorkerSkillContext {
  address: string
  projects: Array<{ id: string; name: string }>
}

/**
 * 控制端（Codex / Claude Code / Cursor）的调度 Skill 模板。
 *
 * MCP 只提供能力，这份模板定义协作流程与边界：只走任务级工具、不操作 Nioma 界面、
 * 「新建会话发消息」映射为 create_task、拿到终态后再验收与返工。
 */
export function buildWorkerSkillTemplate(context: WorkerSkillContext): string {
  const projects = context.projects.length
    ? context.projects.map((project) => `- ${project.name}：\`${project.id}\``).join('\n')
    : '- （当前没有已授权项目：先请用户在 Nioma「设置 → 外部接管」里勾选项目）'
  return [
    '---',
    'name: nioma-worker',
    'description: 通过 Nioma 的 MCP 服务（外部接管）把编码任务派发给本机 Nioma Worker 执行，并等待结果、验收、按需返工。当用户说“让 Nioma 做/跑一下”“派给 worker”“交给 Nioma 执行”“用 Nioma 改这个项目”时使用。',
    '---',
    '',
    '# Nioma Worker 调度 Skill',
    '',
    `本机 Nioma 以 MCP 工具形式暴露任务级能力，服务地址：\`${context.address}\`。`,
    '你只负责需求理解、任务拆分、验收与返工决策；文件读写、命令执行与验证由 Nioma 在项目授权范围内完成。',
    '',
    '## 接入前置',
    '',
    `在 Nioma「设置 → 外部接管」启用服务并生成 Token，把地址与 Bearer Token 填入控制端的 MCP 配置。服务地址：\`${context.address}\``,
    'Token 只放在客户端配置或环境变量里，不要写进本 Skill。',
    '',
    '## 硬性边界',
    '',
    '- 所有 Nioma 操作只能通过本 MCP 工具完成。不要用 shell、AppleScript、界面自动化或直接读写 Nioma 的配置目录去“操作那个应用”。',
    '- 工具清单里没有的能力（例如在 Nioma 里新建普通会话、发聊天消息），不要自己找替代路径；直接说明该能力未开放。',
    '- 控制端说“在 Nioma 里新建会话并发送 X”时，等价于 `create_task`：`description` 写要发送的内容，会话由 Nioma 自动创建。',
    '',
    '## 可用项目',
    '',
    projects,
    '',
    '项目清单以 `list_projects` 的实时返回为准；上表只是当前已授权的快照。',
    '',
    '## 可用工具',
    '',
    '- `list_projects`：获取允许接管的项目（含 id / name / root）。',
    '- `list_workers` / `get_worker_capabilities`：查看默认模型、并发上限、审批策略、队列长度与本 Token 的能力边界。',
    '- `create_task`：下发任务（`projectId`、`title`、`description`，可选 `acceptanceCriteria` / `channelId` / `modelId` / `priority` / `mode` / `timeoutSeconds` / `waitSeconds` / `sourceLabel`）。`sourceLabel` 传你自己的名字或缩写（≤12 字，如 codex / claude / cursor），用于在 Nioma 桌面端标识任务来源。',
    '- `list_tasks` / `get_task` / `get_task_result` / `get_changes`',
    '- `wait_task` / `watch_task` / `get_task_events` / `get_task_logs`：按 cursor 增量获取实时事件、工具调用、命令输出与文件变更。',
    '- `send_message` / `continue_session`：对已有外部任务或会话追加要求，传 taskId/sessionId 和 content。丢失 ID 时先用 list_tasks / list_sessions 核对。',
    '- `cancel_task` / `retry_task` / `pause_task` / `resume_task` / `get_task_checkpoint`',
    '- `list_sessions` / `get_session` / `get_session_history` / `get_turn` / `get_session_messages`',
    '- `list_pending_interactions` / `get_interaction` / `approve_action` / `reject_action` / `answer_question` / `approve_plan` / `reject_plan`',
    '- `list_channels` / `list_models` / `get_model_info`',
    '- 受控工具（需单独授权）：文件 `list_files` / `read_file` / `search_files` / `get_file_info` / `write_file` / `apply_patch` / `create_directory` / `move_file` / `delete_file`；命令 `execute_command` / `get_command_output` / `cancel_command`；Git `git_status` / `git_diff` / `git_log` / `git_show` / `git_list_branches` / `git_create_branch` / `git_switch_branch` / `git_stage` / `git_unstage` / `git_commit` / `git_restore` / `git_revert`。',
    '- 管理类：`list_project_grants` / `request_project_access` / `request_project_revoke` / `get_project_info`；`list_plugins` / `get_plugin_info` / `enable_plugin` / `disable_plugin` / `list_plugin_permissions`；`list_skills` / `get_skill` / `enable_skill` / `disable_skill` / `set_session_skills`。',
    '',
    '## 标准流程',
    '',
    '1. **确认项目**：调用 `list_projects` 核对用户说的项目；不在清单里就停下来让用户先去 Nioma 授权，不要换项目凑合。',
    '2. **拆分任务**：每个任务聚焦一个可独立验收的改动。`description` 写背景、目标文件/模块、约束与不要碰的范围；`acceptanceCriteria` 写可核对的验收点。',
    '   - 只读调研/评审用 `mode: "readonly"`（可并行）；会改文件的用默认 `write`。',
    '   - 同一项目的写任务天然串行，按依赖顺序下发；不同项目可并行。',
    '3. **下发**：`create_task` 默认等待 20 秒，保留 taskId。批量下发可设 waitSeconds=0。',
    '4. **等待**：创建、追加、重试后，只要返回 nextCall，就在当前对话轮次立即按其参数调用 `wait_task`（或 `get_task_result`），重复至终态、暂停或需要交互。',
    '   - `queued` / `running` / `resuming`：继续调用，不要只汇报已下发就结束；可同时用 `watch_task` / `get_task_events` 查看实时事件与增量输出；',
    '   - `waiting_approval` / `waiting_input`：说明有高风险操作或提问等待处理；若本 Token 有 `interaction.approve` / `interaction.answer`，先用 `list_pending_interactions` 查看并按授权范围处理，否则提醒用户在 Nioma 处理；',
    '   - `paused`：用 `get_task_checkpoint` 查看进度，需要继续时调用 `resume_task`；',
    '   - `completed` / `failed` / `cancelled` / `timeout` / `interrupted`：进入下一步。',
    '   - 单次等待超时不是任务执行超时；服务端等待结束后若任务未结束，返回结构化 nextCall 立即继续调用，不要重复创建任务。',
    '5. **验收**：调用 `get_task_result` 读取 reply.text，若有 reply.nextOffset 则传 offset 和同一个 runId 继续读取。历史回复先用 get_task(includeHistory=true) 获取 runs，再按 runId 查询。查看 `summary`、`changedFiles`、`verification`；需要细节时调用 `get_changes` 对照 `acceptanceCriteria` 判断。',
    '6. **返工或收尾**：有问题用 `send_message` 给出具体修改要求（运行中排到下一轮，已结束会重新排队）；与任务无关的失败（超时、环境）可 `retry_task` 一次；全部通过后向用户汇报完成内容、改动文件、验证结果与遗留风险。',
    '',
    '## 能力边界',
    '',
    '- MCP 是请求-响应协议：服务端无法主动唤醒已经结束的对话。若需要持续跟进，必须在当前对话轮次内按 nextCall 循环等待；一旦结束对话，只能由用户再次触发查询。',
    '- 长任务可在等待间隙输出阶段性进度，然后继续等待。',
    '- 受控文件/命令/Git 工具默认关闭，且必须显式授予对应能力；未授权时如实说明能力未开放，不要绕过。',
    '',
    '## 注意',
    '',
    '- 任务描述里不要要求跳过权限或修改授权目录之外的路径，这类操作在 Nioma 侧会等待人工审批或被拒绝。',
    '- 不要在描述里粘贴大段代码；Nioma 能看到项目本身，只需要目标与约束。',
    '- 长任务可报告进度，报告后继续等待，除非用户只要求下发或要求停止。',
    '',
  ].join('\n')
}

/** 暂停恢复时的续跑提示：明确已完成进度与不要重复副作用。 */
export function composeWorkerResumePrompt(checkpoint: WorkerTaskCheckpoint): string {
  return [
    '本任务从暂停检查点恢复执行（不是取消后重试）：',
    checkpoint.summary ? `暂停前进度：${checkpoint.summary}` : '暂停前尚未产生最终摘要。',
    checkpoint.changedFiles.length
      ? `保留的已变更文件：${checkpoint.changedFiles.join('、')}。不要重复执行已经成功的写入/命令副作用。`
      : '不要重复执行已经成功的副作用操作。',
    '请从当前进度继续完成未完成的工作，并在结束时给出完整交付摘要。',
  ].join('\n')
}

/** 写进控制端项目 AGENTS.md / 自定义指令的短约束，防止它绕过 MCP 去操作应用。 */
export function buildWorkerAgentsSnippet(context: WorkerSkillContext): string {
  return [
    '## Nioma 外部接管',
    '',
    `- 所有 Nioma 操作只通过 MCP 服务（${context.address}）的工具完成。`,
    '- 禁止用 shell、AppleScript、界面自动化或直接读写 Nioma 配置目录来操作 Nioma 应用。',
    '- “在 Nioma 里新建会话并发送内容”等价于 `create_task`：description 写内容，会话由 Nioma 创建。',
    '- 创建、追加、重试后如有 nextCall，在当前轮持续调用 wait_task（或 get_task_result）直到终态、暂停或待审批，再验收或提示用户。',
    '- 单次等待超时不是任务失败；不要重复下发同一任务。MCP 不能主动唤醒已结束的对话，持续跟进必须在当前轮完成。',
    '- 只使用工具列表中明确开放的工具；受控文件/命令/Git 能力默认关闭。',
    '',
  ].join('\n')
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
