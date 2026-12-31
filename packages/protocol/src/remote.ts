/**
 * 移动远控接入层（Remote Mode）：手机是与电脑同级的 Nioma 客户端，经内嵌网络共享电脑上的项目与对话。
 *
 * 配对只确认一次设备身份：确认后手机可访问电脑上的所有项目（含后续新增）与对话，
 * 发起任务、继续对话并处理审批（含提问与方案确认）；文件与命令审批仍由桌面策略决定。
 * 公开 Nioma 只提供版本化本机接口、远程连接设置与设备管理；原生网络库和手机 App 在私有仓库。
 */

import type { AttachmentInfo } from './attachment'
import type { AskUserQuestion } from './interaction'
import type { SessionScope, SessionToolMode } from './project'
import type { PersistedTurnStatus, SessionTaskStatus } from './session'
import { resolveTaskResult, type TaskResult, type TaskResultKind, type TaskResultLifecycle } from './task-result'
import type { TurnOutcomeSummary } from './runtime'
import type { TurnDeliverable } from './deliverable'
import type { WorkerTaskStatus } from './worker'

export const REMOTE_PROTOCOL_VERSION = 1

export const REMOTE_IPC = {
  /** → RemoteConfigSnapshot */
  STATUS: 'remote:status',
  /** (config) → RemoteConfigSnapshot */
  SAVE_CONFIG: 'remote:config:save',
  /** → RemoteConfigSnapshot：生成短时一次性配对二维码会话 */
  START_PAIRING: 'remote:pairing:start',
  /** → RemoteConfigSnapshot */
  CANCEL_PAIRING: 'remote:pairing:cancel',
  /** (input) → RemoteConfigSnapshot：桌面显式确认某个配对请求 */
  CONFIRM_PAIRING: 'remote:pairing:confirm',
  /** (deviceId) → RemoteConfigSnapshot：解除绑定（立即拒绝后续请求） */
  REVOKE_DEVICE: 'remote:device:revoke',
  /** (deviceId, name) → RemoteConfigSnapshot：修改已配对手机的名称 */
  RENAME_DEVICE: 'remote:device:rename',
} as const

/** main → renderer：配置、设备、配对或监听状态变化。 */
export const REMOTE_PUSH = {
  CHANGED: 'remote:changed',
} as const

/** 配对会话 / 二维码有效期。 */
export const REMOTE_PAIRING_TTL_MS = 5 * 60 * 1000
/** 待确认配对请求的有效期（不超过会话本身）。 */
export const REMOTE_PAIRING_REQUEST_TTL_MS = 2 * 60 * 1000
/** 单次提交请求允许的最长有效期（从 issuedAt 起）。 */
export const REMOTE_SUBMIT_MAX_TTL_MS = 5 * 60 * 1000

/**
 * 电脑端声明的能力标记（`hello.capabilities`）。
 *
 * 手机只按显式标记启用新入口：例如发送附件必须看到 `attachments`，
 * 不能因为存在 `sessions/send` 就推断支持附件；没有标记时手机隐藏入口或提示升级。
 */
export const REMOTE_CAPABILITIES = {
  /** 分块上传附件 + `sessions/send.attachmentIds`。 */
  ATTACHMENTS: 'attachments',
  ATTACHMENT_READ: 'attachment-read',
  /** 按轮次查询改动与差异（changes/list、changes/get）。 */
  TURN_CHANGES: 'turn-changes',
  /** 会话摘要带 lastRunStatus（真实终态）。 */
  RUN_STATUS: 'run-status',
  /**
   * 通用会话（Chat）与工具开关：`sessions/list|get|send` 显式传 `includeGeneral`/`scope`，
   * `sessions/setTools`、`sessions/stop` 可用。没有该标记的电脑只按项目会话处理。
   */
  GENERAL_SESSIONS: 'general-sessions',
  /** 手机可查询可用模型列表，并按会话切换模型（`models/list`、`sessions/setModel`）。 */
  MODEL_SELECT: 'model-select',
  /** 运行中会话可追加一条排队消息（`sessions/enqueue`），由电脑端唯一调度。 */
  QUEUE_APPEND: 'queue-append',
  /** 手机可检索电脑上的会话标题与已落盘正文（`sessions/search`）。 */
  SESSION_SEARCH: 'session-search',
  /** 项目会话可远程开关完全自动模式（`sessions/setAutoMode`，摘要带 `autoMode`）。 */
  AUTO_MODE: 'auto-mode',
  /** 会话步骤计划：`sessions/get` 附带 `tasks`，`sessions/setTaskStatus` 可切换完成状态。 */
  SESSION_TASKS: 'session-tasks',
  /** 会话摘要附带结构化任务结果（TaskResult）；旧手机忽略未知字段。 */
  TASK_RESULT: 'task-result',
} as const

/** 通用会话工具开关被锁定的原因（运行中 / 有待处理交互 / 有排队轮次）。 */
export const REMOTE_TOOLS_LOCK_REASONS = ['running', 'pending', 'queued'] as const
export type RemoteToolsLockedReason = (typeof REMOTE_TOOLS_LOCK_REASONS)[number]

/** 附件上传上限：与桌面附件服务一致（每轮最多 8 个、图片 10 MiB、其他 20 MiB）。 */
export const REMOTE_ATTACHMENT_LIMITS = {
  maxPerTurn: 8,
  maxImageBytes: 10 * 1024 * 1024,
  maxFileBytes: 20 * 1024 * 1024,
  /** 单个分块解码后的最大字节数；编码为 base64 后仍远小于 iroh 单条消息上限。 */
  chunkSize: 128 * 1024,
  /** 未完成上传的有效期（从 begin 起）。 */
  uploadTtlMs: 10 * 60 * 1000,
  /** 同一设备同时存在的未完成上传数上限。 */
  maxPendingUploads: 8,
  /** 同一设备未完成上传的临时字节总量上限。 */
  maxPendingBytes: 64 * 1024 * 1024,
} as const

export interface RemoteAttachmentLimits {
  maxPerTurn: number
  maxImageBytes: number
  maxFileBytes: number
  chunkSize: number
  uploadTtlMs: number
  maxPendingUploads: number
  maxPendingBytes: number
}
export const REMOTE_LIST_LIMIT_MAX = 100
export const REMOTE_PAIRING_FAILURE_LIMIT = 5
/** 电脑名称与已配对设备名称的最大字符数。 */
export const REMOTE_NAME_MAX_LENGTH = 40

export interface RemoteConfig {
  enabled: boolean
  /** 电脑显示名称（显示在手机）；省略时使用系统主机名。 */
  desktopName?: string
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = { enabled: false }

function sanitizeRemoteName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return Array.from(trimmed).slice(0, REMOTE_NAME_MAX_LENGTH).join('')
}

export function sanitizeRemoteConfig(value: unknown): RemoteConfig {
  const raw = value as Partial<RemoteConfig> | null
  const desktopName = sanitizeRemoteName(raw?.desktopName)
  return {
    enabled: raw?.enabled === true,
    ...(desktopName ? { desktopName } : {}),
  }
}

/** 已配对设备；私钥只在手机端，桌面只保存公钥与指纹。配对后即可访问全部项目与对话。 */
export interface RemoteDevice {
  id: string
  name: string
  /** base64（raw 32 字节 Ed25519 公钥）。 */
  publicKey: string
  /** sha256 hex（公钥指纹，用于展示与审计）。 */
  fingerprint: string
  createdAt: number
  lastSeenAt?: number
  lastAddress?: string
}

/** 桌面身份指纹（配对二维码里带的是它，不是长期凭据）。 */
export interface RemoteIdentity {
  fingerprint: string
  /** base64（raw 32 字节 Ed25519 公钥）。 */
  publicKey: string
}

/** 短时一次性配对二维码载荷：不包含任何长期凭据。 */
export interface RemotePairingQr {
  v: 1
  sessionId: string
  /** 一次性配对码（短随机串，桌面校验并作废）。 */
  code: string
  desktopFingerprint: string
  /** 手机需用新生成的设备私钥对 nonce 签名，证明持有私钥。 */
  nonce: string
  expiresAt: number
  /** 桌面 iroh 端点（EndpointId + ticket）；手机据此连接，身份由 iroh 握手认证。 */
  endpoints?: RemoteEndpoint[]
}

/** 手机发起、等待桌面用户显式确认的配对请求。 */
export interface RemotePairingRequest {
  id: string
  sessionId: string
  name: string
  publicKey: string
  fingerprint: string
  requestedAt: number
  expiresAt: number
}

/** 桌面确认配对请求：只确认设备身份，确认后设备可访问全部项目与对话。 */
export interface RemotePairingConfirmInput {
  requestId: string
}

/** 最近一次远程请求（RPC 或配对）的诊断摘要：只记方法、结果、错误与耗时，不含参数/正文/密钥。 */
export interface RemoteRequestDiagnostic {
  at: number
  /** RPC 方法名，或 `pair`（配对请求）。 */
  method: string
  ok: boolean
  deviceId?: string
  deviceName?: string
  errorCode?: string
  errorMessage?: string
  durationMs: number
}

export interface RemoteDiagnostics {
  /** 最近请求，新的在前，最多 50 条（仅内存，不落盘）。 */
  recentRequests: RemoteRequestDiagnostic[]
}

/** iroh 连接线路：direct（点对点直连）、relay（经中继）或 unknown（尚未握手）。 */
export type RemotePathMode = 'direct' | 'relay' | 'unknown'

export interface RemotePeerPath {
  mode: RemotePathMode
  /** 直连地址（IP:port）或中继地址。 */
  addr?: string
  /** 当前路径往返时延（毫秒）。 */
  rttMs?: number
}

/** 桌面端 iroh 中继状态（默认 n0 公共中继或自托管中继）。 */
export interface RemoteRelayStatus {
  /** 中继 URL。 */
  url: string
  /** 当前是否已连上该中继；未连接时可连接性会受影响。 */
  connected: boolean
}

/** 已建立连接的手机节点（电脑端视角）。 */
export interface RemoteNetworkPeer {
  /** 设备显示名称（未匹配到已登记设备时用 EndpointId 简写）。 */
  name: string
  /** 手机 iroh EndpointId（hex）。 */
  id: string
  path: RemotePeerPath
}

export interface RemoteConfigSnapshot {
  config: RemoteConfig
  /** 是否正在监听（enabled 且本机服务已起）。 */
  running: boolean
  /** 电脑显示名称（电脑自定义名称或系统主机名）；手机展示与同步使用。 */
  desktopName: string
  /** iroh 网络状态。 */
  network: RemoteNetworkState
  error?: string
  identity: RemoteIdentity
  devices: RemoteDevice[]
  /** 当前有效的配对二维码；没有则 null。 */
  pairing: RemotePairingQr | null
  /** 等待桌面确认的配对请求。 */
  pendingPairings: RemotePairingRequest[]
  endpoints: RemoteEndpoint[]
  /** 内嵌网络当前在线的手机节点及直连/中继线路（电脑端视角）；没有在线手机时为空。 */
  peers: RemoteNetworkPeer[]
  /** 当前 iroh 中继及连接状态；未启用或尚未取得时为空。 */
  relays: RemoteRelayStatus[]
  /** 调试摘要：最近请求的结果与错误；网络/端点/配对状态可从本快照其他字段读取。 */
  diagnostics: RemoteDiagnostics
}

export type RemoteNetworkState = 'off' | 'connecting' | 'online' | 'error'

export interface RemoteEndpoint {
  kind: 'iroh'
  /** 桌面 iroh EndpointId（64 位十六进制 Ed25519 公钥）。 */
  endpointId: string
  /** 桌面 ticket：包含 EndpointId 与当前可用的直连/中继地址。 */
  ticket: string
}

export interface RemotePairStatusParams {
  sessionId: string
  /** 手机配对用的 Ed25519 公钥（base64 raw 32 字节）。 */
  publicKey: string
}

export interface RemotePairStatusResult {
  status: 'pending' | 'approved' | 'expired'
  device?: Pick<RemoteDevice, 'id' | 'name'>
}

/* ----------------------------- 审批风险模型 ----------------------------- */

export const REMOTE_APPROVAL_RISKS = ['normal', 'high', 'out_of_scope', 'denied'] as const
export type RemoteApprovalRisk = (typeof REMOTE_APPROVAL_RISKS)[number]

export const REMOTE_APPROVAL_RISK_LABELS: Record<RemoteApprovalRisk, string> = {
  normal: '普通风险',
  high: '高危',
  out_of_scope: '越界写入',
  denied: '策略禁止',
}

export interface RemoteApprovalItem {
  id: string
  ruleId: string
  ruleTitle: string
  /** 待批准的命令（若有）。 */
  command?: string
  cwd?: string
  /** 越界写入时的目标路径。 */
  targetPath?: string
  risk: RemoteApprovalRisk
  canApprove: boolean
  canReject: boolean
  /** 高危 / 越界写入需要长按确认。 */
  requiresLongPress: boolean
  /** 给用户的风险说明。 */
  note: string
}

/* --------------------------- 待处理交互（远程） --------------------------- */

export const REMOTE_INTERACTION_KINDS = ['approval', 'ask_user', 'plan', 'host_confirm'] as const
export type RemoteInteractionKind = (typeof REMOTE_INTERACTION_KINDS)[number]

export function isRemoteInteractionKind(value: unknown): value is RemoteInteractionKind {
  return typeof value === 'string' && (REMOTE_INTERACTION_KINDS as readonly string[]).includes(value)
}

export interface RemoteInteractionBase {
  /** 待处理交互 id（即桌面 interactionId）。 */
  id: string
  kind: RemoteInteractionKind
  sessionId: string
  runId: string
  projectId: string
  /** 桌面审批超时时间点；过期后由桌面按策略自动处理。 */
  expiresAt: number
  /** Worker 任务来源（普通项目对话里的交互没有）。 */
  taskId?: string
  taskTitle?: string
}

/** 命令 / 越界写入审批：`kind: 'approval'`。 */
export interface RemoteApprovalInteraction extends RemoteInteractionBase, RemoteApprovalItem {
  kind: 'approval'
  toolName?: string
  /** 桌面审批预览行（越界写入时包含授权目录差异）。 */
  preview?: string[]
}

/** Agent 提问：`kind: 'ask_user'`。 */
export interface RemoteAskUserInteraction extends RemoteInteractionBase {
  kind: 'ask_user'
  questions: AskUserQuestion[]
}

/** 执行方案确认：`kind: 'plan'`。 */
export interface RemotePlanInteraction extends RemoteInteractionBase {
  kind: 'plan'
  goal: string
  steps: string[]
  scope: string[]
  verification: string[]
  risks?: string[]
}

/**
 * 仅电脑可处理的事项：目录访问授权请求、系统软件安装 / 服务审批。
 *
 * 手机只能看到「请在电脑端确认」与停止操作，不能回应；`interactions/respond` 直接拒绝。
 */
export interface RemoteHostConfirmInteraction extends RemoteInteractionBase {
  kind: 'host_confirm'
  /** 需要电脑端处理的事项（不含命令参数、目录路径或凭据）。 */
  title: string
}

/** 待处理交互（`interactions/list` 与 `sessions/get`）；各类交互在同一列表里按 `kind` 区分。 */
export type RemoteInteractionEntry =
  | RemoteApprovalInteraction
  | RemoteAskUserInteraction
  | RemotePlanInteraction
  | RemoteHostConfirmInteraction

export interface RemoteInteractionsListParams {
  projectId?: string
  taskId?: string
  sessionId?: string
  /** 显式选择是否包含通用会话的待处理项；旧手机不传时只看项目会话。 */
  includeGeneral?: boolean
}

export const REMOTE_INTERACTION_DECISIONS = ['approve', 'deny', 'reject'] as const
export type RemoteInteractionDecision = (typeof REMOTE_INTERACTION_DECISIONS)[number]

export interface RemoteInteractionRespondParams {
  /** 待处理交互 id（即桌面 interactionId）。 */
  interactionId: string
  kind: RemoteInteractionKind
  /** 对话里的交互带上会话 id：桌面校验它仍属于当前活动运行。 */
  sessionId?: string
  /** approval：approve | deny；plan：approve | reject。 */
  decision?: RemoteInteractionDecision
  /** ask_user：每题一行，包含选中的选项与自定义输入。 */
  answers?: string[][]
  /** plan：调整意见（可选）。 */
  feedback?: string
}

export interface RemoteInteractionRespondResult {
  interactionId: string
  kind: RemoteInteractionKind
  decision?: RemoteInteractionDecision
  /** 桌面是否接受并应用了这次回应。 */
  accepted: boolean
  /** accepted=false 的原因：stale=项已失效/已过期/已由另一端处理。 */
  reason?: 'stale'
  taskId?: string
  taskStatus?: WorkerTaskStatus
}

/** 桌面交互通道（InteractionBroker）接受的远程回应：已按 kind 校验后的最终形状。 */
export type RemoteInteractionResponse =
  | { kind: 'approval'; decision: 'approve' | 'deny' }
  | { kind: 'ask_user'; answers: string[][] }
  | { kind: 'plan'; decision: 'approve' | 'reject'; feedback?: string }

/* ------------------------------- 远程 RPC ------------------------------- */

export interface RemoteConversation {
  id: string
  /** 项目会话是有效项目 ID；通用会话（scope=general）为空串。 */
  projectId: string
  /**
   * 会话范围（能力 `general-sessions`）。旧版电脑不返回，手机按 `project` 处理。
   * `general` 即 Chat 标签下的通用助手 / 旧纯对话。
   */
  scope?: SessionScope
  /** 通用会话的工具开关（auto / off）；项目会话省略。 */
  tools?: SessionToolMode
  /** 当前是否禁止切换工具开关（运行中 / 有待处理交互）；项目会话省略。 */
  toolsLocked?: boolean
  /** 工具开关被锁定的原因；未锁定时省略。 */
  toolsLockedReason?: RemoteToolsLockedReason
  /**
   * 完全自动模式当前是否开启（能力 `auto-mode`，仅项目会话）。
   * 只取消「问人」：审批、方案门禁与 Agent 提问自动通过，WorkspaceGrant 仍生效。
   */
  autoMode?: boolean
  /** 当前正在运行的轮次 id；空闲时省略。`sessions/stop` 必须带上它做精确匹配。 */
  activeRunId?: string
  /** 会话绑定的模型渠道与模型（能力 `model-select`）。 */
  channelId?: string
  modelId?: string
  title: string
  updatedAt: number
  running: boolean
  pendingInteractionId?: string
  lastRunId?: string
  /** 星标标记（纯标记，不影响顺序与归档）。 */
  starred?: boolean
  /** 手动归档标记（三态：true 归档 / false 取消归档 / 缺省按 30 天规则）。 */
  archived?: boolean
  /**
   * `lastRunId` 对应轮次的真实终态（能力 `run-status`）。
   * 旧版电脑不返回该字段，手机退回按「有新回复」提示。
   */
  lastRunStatus?: PersistedTurnStatus
  /**
   * `lastRunId` 对应轮次的结构化任务结果（能力 `task-result`）。
   * 不包含完整工具输出与文件路径；只提供区分完成/部分完成/失败/未验收/取消/中断的确定性字段。
   * 旧版电脑不返回，手机继续退回 `lastRunStatus`。
   */
  lastTaskResult?: RemoteTaskResult
  workerTaskId?: string
  /** 外部控制端自报的来源名（来自任务或设备）；缺省回退「外部」。 */
  workerLabel?: string
}

export interface RemoteTaskResult {
  kind: TaskResultKind
  lifecycle: TaskResultLifecycle
  succeeded: boolean
  verified: boolean
  verification: TurnOutcomeSummary['verification']
  unresolvedFailures: number
  /** 简短中文判定依据（不含工具输出正文/敏感路径）。 */
  reason: string
}

/** 将一轮已落盘记录转换为手机可见的结构化结果（不含路径/工具输出）。 */
export function toRemoteTaskResult(turn: {
  status: PersistedTurnStatus | 'running'
  text: string
  outcome?: TurnOutcomeSummary
  changes?: ReadonlyArray<{ path: string; added?: number; removed?: number }>
  deliverables?: ReadonlyArray<TurnDeliverable>
  error?: import('./run-error').RunErrorInfo
}): RemoteTaskResult {
  const result = resolveTaskResult({
    status: turn.status === 'interrupted' ? 'failed' : turn.status,
    ...(turn.outcome ? { outcome: turn.outcome } : {}),
    text: turn.text,
    ...(turn.changes ? { changes: turn.changes } : {}),
    ...(turn.deliverables ? { deliverables: turn.deliverables } : {}),
    ...(turn.error ? { error: turn.error } : {}),
    ...(turn.status === 'interrupted' && !turn.error ? { failureReason: '上次运行异常中断' } : {}),
  })
  return {
    kind: result.kind,
    lifecycle: result.lifecycle,
    succeeded: result.succeeded,
    verified: result.verified,
    verification: result.verification,
    unresolvedFailures: result.unresolvedFailures,
    // 原因文案可能包含路径/工具错误片段；手机端只用到分类与计数，这里做保守裁剪。
    reason: result.reason.replace(/[（(][^）)]*[）)]/g, '').slice(0, 120),
  }
}

/** 把结构化运行错误裁剪成手机端可见的脱敏版本（不含 raw / 工具参数）。 */
export function toRemoteRunError(
  error: import('./run-error').RunErrorInfo | undefined,
): RemoteRunError | undefined {
  if (!error) return undefined
  return {
    category: error.category,
    code: error.code,
    title: error.title,
    message: error.message.slice(0, 200),
    resumable: error.resumable,
  }
}

/** 兼容旧客户端的判定辅助：优先结构化结果，缺失时退回生命周期状态。 */
export function remoteRunSucceeded(input: {
  lastRunStatus?: PersistedTurnStatus
  lastTaskResult?: RemoteTaskResult
}): boolean {
  if (input.lastTaskResult) return input.lastTaskResult.succeeded
  return input.lastRunStatus === 'done'
}

export interface RemoteConversationGetParams {
  sessionId: string
  /** 带上上次响应的游标即可等待新事件。首次连接、断线恢复时取完整快照。 */
  cursor?: string
  liveRunId?: string
  /** 显式允许访问通用会话；不传时只接受项目会话。 */
  includeGeneral?: boolean
}

/** 排队中的一条消息（首版只追加文字）。 */
export interface RemoteQueueItem {
  /** 队列项 id（`sessions/enqueue` 返回的 queueId）。 */
  id: string
  text: string
  /** queued：等待发送；sending：电脑端正在发出这一条。 */
  status: 'queued' | 'sending'
}

/** 电脑端该会话当前的排队快照（与桌面共用同一个队列）。 */
export interface RemoteTurnQueue {
  items: RemoteQueueItem[]
  paused: boolean
}

/** `sessions/list` 结果：手机已配对的电脑上所有项目对话（含后续新建的）。 */
export interface RemoteConversationListResult {
  items: RemoteConversation[]
}

/** `sessions/list` 参数：旧手机不传时只返回项目会话。 */
export interface RemoteConversationListParams {
  /** 显式启用通用会话（Chat）；需要电脑声明 `general-sessions` 能力。 */
  includeGeneral?: boolean
}

/** 会话工具步骤：包含手机端可展示的安全输入摘要与输出摘要。 */
export interface RemoteConversationStep extends RemoteTaskProgressStep {
  durationMs?: number
  /** 工具参数摘要（命令 / 路径 / 模式等）；不返回原始参数对象。 */
  inputSummary?: string
  /** 工具输出摘要（已截断）；运行中尚无输出时缺省。 */
  output?: string
}

export interface RemoteConversationActivity {
  thinking?: string
  phase?: 'thinking' | 'writing' | 'tool' | 'waiting_approval' | 'idle'
  steps?: RemoteConversationStep[]
  decisions?: Array<{ title: string; approved: boolean }>
}

/** 当前会话的步骤计划项（`sessions/get.tasks`，能力 `session-tasks`）。 */
export interface RemoteSessionTaskItem {
  id: string
  text: string
  status: SessionTaskStatus
  order: number
  /** 仅 `blocked` 时有值。 */
  blockReason?: string
}

export interface RemoteSessionSetTaskStatusParams {
  sessionId: string
  taskId: string
  /** 手机端只允许勾选完成 / 取消完成；进行中与受阻由 Agent 更新。 */
  status: 'pending' | 'completed'
  /** 期望当前状态：与桌面记录不一致时返回 `REMOTE_STATE_CHANGED`，不写入。 */
  expectedStatus?: SessionTaskStatus
}

export interface RemoteSessionSetTaskStatusResult {
  item: RemoteSessionTaskItem
}

export interface RemoteConversationTurn extends RemoteConversationActivity {
  id: string
  input: string
  text: string
  status: 'done' | 'failed' | 'stopped' | 'interrupted' | 'running'
  /**
   * 本轮开始时间（epoch ms）；手机在消息下标注时间。
   * 旧版电脑不返回，手机按缺省隐藏时间标注。
   */
  startedAt?: number
  /** 本轮用户选中的附件（仅元信息：文件名、类型、大小）。 */
  attachments?: AttachmentInfo[]
  /** 本轮改动的轻量摘要（文件数与增删行数）；完整差异走 `changes/list`。 */
  changes?: RemoteTurnChangeSummary[]
  /**
   * 本轮中断的结构化原因（第二十一轮）：与桌面错误提示同源，手机端据此区分
   * 重复生成/输出截断/网络中断与是否可继续；不含原始错误与敏感细节。
   */
  error?: RemoteRunError
}

/** 手机端可见的脱敏中断信息：只有分类与用户可读文案，不含原始 Provider 细节。 */
export interface RemoteRunError {
  category: string
  code: string
  title: string
  message: string
  resumable: boolean
}

/** 一轮改动摘要：手机在每轮回复下展示文件数与增删行数。 */
export interface RemoteTurnChangeSummary {
  /** 项目相对路径。 */
  path: string
  added: number
  removed: number
  isNew?: boolean
  /** 该轮是否保存了可用差异。 */
  hasDiff: boolean
  /** 差异因体积上限被桌面截断。 */
  diffTruncated?: boolean
  reverted?: boolean
}

export interface RemoteConversationSend {
  /** 项目会话必填；新建通用会话不传（传空串也按非法参数拒绝）。 */
  projectId?: string
  sessionId?: string
  content: string
  /**
   * 会话范围：新建通用会话时显式传 `general`；项目请求沿用原参数（缺省按项目处理）。
   * 续聊时按宿主记录校验，不能通过 send 切换已存在会话的范围或工具状态。
   */
  scope?: SessionScope
  /** 新建通用会话的初始工具开关（缺省 `auto`）；已有会话不接受该参数。 */
  tools?: SessionToolMode
  /** 新建会话时选择的模型渠道与模型；已有会话切换模型走 `sessions/setModel`。 */
  channelId?: string
  modelId?: string
  /** 已上传附件的 id（`attachments/finish` 返回）；与桌面原有附件处理一致。 */
  attachmentIds?: string[]
  /** 新建会话的草稿标识：与 `attachments/begin.draftId` 一致，用于把草稿附件落到新会话。 */
  draftId?: string
}

/** 手机会话搜索：按范围/项目/归档过滤，标题与正文命中返回摘要。 */
export interface RemoteSessionSearchParams {
  query: string
  /** 当前标签范围：`general`（Chat）或 `project`（Agent）；省略表示两者都搜。 */
  scope?: SessionScope
  /** 只搜某个项目（仅项目会话）。 */
  projectId?: string
  /** 归档状态过滤：active（默认）/ archived / all。 */
  archived?: 'active' | 'archived' | 'all'
  /** 分页游标（上一页返回的 nextCursor）。 */
  cursor?: string
  /** 每页条数（上限 50）。 */
  limit?: number
  /** 显式允许返回通用会话的结果；旧手机不传时只搜项目会话。 */
  includeGeneral?: boolean
}

export interface RemoteSessionSearchItem {
  sessionId: string
  title: string
  scope: SessionScope
  projectId: string
  /** 命中的轮次 id（标题命中时可能省略）。 */
  turnId?: string
  /** 命中摘要（换行已折叠、限长；不含思维链与差异正文）。 */
  snippet: string
  updatedAt: number
  archived?: boolean
}

export interface RemoteSessionSearchResult {
  items: RemoteSessionSearchItem[]
  nextCursor?: string
}

/** 运行中追加：显式绑定会话、当前轮次、请求标识与文本。 */
export interface RemoteSessionEnqueueParams {
  sessionId: string
  /** 当前活跃轮次 id；与宿主当前轮次不一致时拒绝（不转成即时发送）。 */
  runId: string
  /** 幂等请求标识：重复请求返回同一队列项。 */
  requestId: string
  content: string
}

export interface RemoteSessionEnqueueResult {
  sessionId: string
  /** 队列项 id，对应 `sessions/get` 里 `queue.items[].id`。 */
  queueId: string
  /** 在队列中的位置（从 1 开始）；已离队（sent）时为 0。 */
  position: number
  /**
   * queued：排队中；sending：电脑端正在发出；sent：已发出并离队；
   * removed：已被电脑端从队列移除（未发送）。后两者不得再自动重新入队。
   */
  status: 'queued' | 'sending' | 'sent' | 'removed'
}

/** 手机可选的模型：只含渠道与模型标识、展示名与可用状态，不含 Key、地址或完整配置。 */
export interface RemoteModelOption {
  channelId: string
  channelLabel: string
  provider: string
  modelId: string
  label: string
  /** 该渠道当前可用（已配置凭据且模型仍在）。 */
  available: boolean
}

export interface RemoteModelsListResult {
  items: RemoteModelOption[]
}

/** 远程切换会话绑定的模型：只改指定会话，不动电脑全局默认，也不改工具状态。 */
export interface RemoteSessionSetModelParams {
  sessionId: string
  channelId: string
  modelId: string
  /** 期望的当前值：与宿主记录不一致时返回 `REMOTE_STATE_CHANGED`，不写入。 */
  expectedChannelId?: string
  expectedModelId?: string
}

/** 远程切换通用会话的工具开关（仅 general；幂等，按期望值校验后写入）。 */
export interface RemoteSessionSetToolsParams {
  sessionId: string
  tools: SessionToolMode
  /** 期望的当前值：与宿主实际状态不一致时返回 `REMOTE_STATE_CHANGED`，不写入。 */
  expectedTools?: SessionToolMode
}

/** 远程切换项目会话的完全自动模式（幂等，按期望值校验，不扩大 WorkspaceGrant）。 */
export interface RemoteSessionSetAutoModeParams {
  sessionId: string
  autoMode: boolean
  /** 期望的当前值：与宿主状态不一致时返回 `REMOTE_STATE_CHANGED`，不写入。 */
  expectedAutoMode?: boolean
}

/** 远程停止当前轮次：sessionId 与 runId 同时匹配才停止。 */
export interface RemoteSessionStopParams {
  sessionId: string
  runId: string
}

export interface RemoteSessionStopResult {
  sessionId: string
  runId: string
  /** 已发出停止；false 表示该轮次已不是当前活跃轮次。 */
  stopped: boolean
}

/** 远程重命名会话：只改显示名，对话内容、顺序与归档都不变。 */
export interface RemoteSessionRenameParams {
  sessionId: string
  title: string
}

export interface RemoteSessionRenameResult {
  sessionId: string
  title: string
}

/** 远程星标 / 取消星标会话：纯标记，不影响顺序与归档。 */
export interface RemoteSessionStarParams {
  sessionId: string
  starred: boolean
}

/** 远程归档 / 取消归档会话：只改分组标记，不删对话。 */
export interface RemoteSessionArchiveParams {
  sessionId: string
  archived: boolean
}

/** 远程删除会话：桌面端把名下子会话一并移除（只删索引，磁盘记录保留）。 */
export interface RemoteSessionRemoveParams {
  sessionId: string
}

export interface RemoteSessionRemoveResult {
  removed: string[]
}

/** 远程重命名项目：只改显示名，目录、授权与会话都不变。 */
export interface RemoteProjectRenameParams {
  projectId: string
  name: string
}

export const REMOTE_RPC_METHODS = [
  'hello',
  'projects/list',
  'projects/rename',
  'sessions/list',
  'sessions/get',
  'sessions/send',
  'models/list',
  'sessions/setModel',
  'sessions/enqueue',
  'sessions/search',
  'sessions/setTools',
  'sessions/setAutoMode',
  'sessions/setTaskStatus',
  'sessions/stop',
  'sessions/rename',
  'sessions/setStarred',
  'sessions/setArchived',
  'sessions/remove',
  'tasks/list',
  'tasks/get',
  'tasks/progress',
  'tasks/message',
  'tasks/submit',
  'tasks/cancel',
  'interactions/list',
  'interactions/respond',
  'profile/get',
  'profile/update',
  'attachments/begin',
  'attachments/chunk',
  'attachments/finish',
  'attachments/abort',
  'attachments/read',
  'changes/list',
  'changes/get',
] as const
export type RemoteRpcMethod = (typeof REMOTE_RPC_METHODS)[number]

export function isRemoteRpcMethod(value: unknown): value is RemoteRpcMethod {
  return typeof value === 'string' && (REMOTE_RPC_METHODS as readonly string[]).includes(value)
}

export interface RemoteHelloParams {
}

export interface RemoteHelloResult {
  /** 已配对设备缓存备用线路时，只接受与原配对证书指纹相同的地址。 */
  endpoints?: RemoteEndpoint[]
  protocolVersion: number
  methods: string[]
  limits: {
    listLimitMax: number
    submitMaxTtlMs: number
    /** 附件上限；未声明 `attachments` 能力时省略。 */
    attachments?: RemoteAttachmentLimits
  }
  /** 显式能力标记（见 REMOTE_CAPABILITIES）；旧版电脑不返回。 */
  capabilities?: string[]
}

/* ------------------------- 附件分块上传（远程） ------------------------- */

/** 上传目标：已有普通会话，或新会话的草稿标识（两者之一）。 */
export interface RemoteAttachmentBeginParams {
  /** 展示用文件名（原名仅用于展示，落盘名由桌面生成）。 */
  name: string
  /** 声明的 MIME（可省略；桌面按内容判断）。 */
  mimeType?: string
  /** 原始字节数。 */
  size: number
  projectId: string
  sessionId?: string
  /** 新建会话时的草稿标识（同一草稿的多个附件共享）。 */
  draftId?: string
}

export interface RemoteAttachmentBeginResult {
  uploadId: string
  chunkSize: number
  /** 上传会话过期时间（毫秒时间戳）。 */
  expiresAt: number
}

export interface RemoteAttachmentChunkParams {
  uploadId: string
  /** 从 0 开始的块序号。 */
  index: number
  /** base64 编码的分块字节。 */
  data: string
}

export interface RemoteAttachmentChunkResult {
  /** 桌面期望的下一个块序号。 */
  nextIndex: number
}

export interface RemoteAttachmentFinishParams {
  uploadId: string
  /** 整个文件的 sha256（hex 或 base64url）；省略时只校验长度。 */
  sha256?: string
}

export interface RemoteAttachmentFinishResult {
  attachment: AttachmentInfo
}

export interface RemoteAttachmentReadParams {
  sessionId: string
  turnId: string
  attachmentId: string
  offset: number
  /** 通用会话的历史附件需要显式允许；旧手机不传时只接受项目会话。 */
  includeGeneral?: boolean
}

export interface RemoteAttachmentReadResult {
  offset: number
  size: number
  data: string
}

export interface RemoteAttachmentAbortParams {
  uploadId: string
}

export interface RemoteAttachmentAbortResult {
  uploadId: string
  aborted: boolean
}

/* ------------------------- 按轮次改动（远程） ------------------------- */

export const REMOTE_CHANGE_OPERATIONS = ['added', 'modified', 'deleted'] as const
export type RemoteChangeOperation = (typeof REMOTE_CHANGE_OPERATIONS)[number]

export interface RemoteChangesListParams {
  sessionId: string
  turnId: string
  /** 分页游标（上一页返回的 nextCursor）。 */
  cursor?: string
}

/** 单个改动文件：标识、项目相对路径、操作类型、增删统计与差异可用性。 */
export interface RemoteTurnChangeItem {
  /** 轮次内的稳定改动标识（changes/get 用）。 */
  id: string
  /** 项目相对路径。 */
  path: string
  operation: RemoteChangeOperation
  /** 统计未知时省略（手机不显示为 0）。 */
  added?: number
  removed?: number
  hasDiff: boolean
  diffTruncated?: boolean
  reverted?: boolean
}

export interface RemoteChangesListResult {
  sessionId: string
  turnId: string
  /** 轮次状态（running 时可能尚无改动记录）。 */
  status: 'done' | 'failed' | 'stopped' | 'interrupted' | 'running'
  items: RemoteTurnChangeItem[]
  nextCursor?: string
  /** 该轮是否保存了按文件差异；false 时手机显示「本轮未保存差异」。 */
  diffRecorded: boolean
  /** 本轮真实自动验收记录（桌面自动验收命令的退出结果）；没有记录时为空。 */
  verification: RemoteVerificationItem[]
  /** 未执行/执行中/通过/失败的汇总；没有验收记录时为 not_run。 */
  verificationStatus: RemoteVerificationStatus
}

export type RemoteVerificationStatus = 'not_run' | 'running' | 'passed' | 'failed'

export interface RemoteVerificationItem {
  /** 验收命令名称（命令原文，单行）。 */
  command: string
  status: 'passed' | 'failed' | 'running'
  /** 失败摘要（截断）；通过时省略。 */
  detail?: string
}

export interface RemoteChangesGetParams {
  sessionId: string
  turnId: string
  changeId: string
  /** 分段游标（上一段返回的 nextCursor）。 */
  cursor?: string
}

export interface RemoteChangesGetResult {
  id: string
  path: string
  operation: RemoteChangeOperation
  added?: number
  removed?: number
  /** 本段统一 Diff 文本（按行分段；到末尾时 done=true）。 */
  diff: string
  /** 下一段游标；没有更多内容时省略。 */
  nextCursor?: string
  done: boolean
  /** 差异不可用或被截断的原因；正常时为省略。 */
  truncated?: 'desktop-cap' | 'record-missing'
}

/** 电脑与当前配对手机在电脑端保存的显示名称。 */
export interface RemoteProfileNames {
  desktopName: string
  deviceName: string
}

/** 修改显示名称：只传需要修改的字段；电脑端保存后另一端口同步看到。 */
export interface RemoteProfileUpdateParams {
  desktopName?: string
  deviceName?: string
}

export interface RemotePairRequestParams {
  sessionId: string
  code: string
  name: string
  /** base64 raw 32 字节 Ed25519 公钥。 */
  publicKey: string
  /** base64；对 nonce 字符串的 UTF-8 字节签名。 */
  signature: string
}

export interface RemotePairRequestResult {
  requestId: string
  /** 等待桌面用户在 Nioma 里确认。 */
  status: 'pending_confirmation'
}

export const REMOTE_SUBMIT_MODES = ['readonly', 'write'] as const
export type RemoteSubmitMode = (typeof REMOTE_SUBMIT_MODES)[number]

export function isRemoteSubmitMode(value: unknown): value is RemoteSubmitMode {
  return typeof value === 'string' && (REMOTE_SUBMIT_MODES as readonly string[]).includes(value)
}

/** 手机提交的任务信封。`mode` 省略时为只读；`write` 可修改项目文件，高危/越界操作仍走审批。 */
export interface RemoteSubmitParams {
  requestId: string
  projectId: string
  title: string
  description: string
  acceptanceCriteria?: string[]
  /** 首版默认只读；write 可修改项目文件，高危/越界操作仍走审批。 */
  mode?: RemoteSubmitMode
  /** 请求有效期绝对时间；超过桌面当前时间即拒绝。 */
  expiresAt: number
  /** 手机端自报的名字或缩写（如 App 名/设备简称）；缺省用配对设备名，仍为空回退「外部」。 */
  sourceLabel?: string
}

export interface RemoteTasksListParams {
  projectId?: string
  limit?: number
}

export interface RemoteProjectSummary {
  id: string
  name: string
}

export interface RemoteTaskGetParams {
  taskId: string
}

export interface RemoteTaskCancelParams {
  taskId: string
}

/** 执行中任务的实时进度（桌面按 RunSnapshotStore 的当前快照生成，不落盘）。 */
export const REMOTE_TASK_PROGRESS_PHASES = [
  'idle',
  'thinking',
  'writing',
  'tool',
  'waiting_approval',
] as const
export type RemoteTaskProgressPhase = (typeof REMOTE_TASK_PROGRESS_PHASES)[number]

export interface RemoteTaskProgressStep {
  name: string
  status: 'running' | 'ok' | 'error'
}

export interface RemoteTaskProgress {
  taskId: string
  status: WorkerTaskStatus
  phase: RemoteTaskProgressPhase
  /** 已流式输出的回答文本（尾部截断，最多 4000 字符）。 */
  text: string
  /** 思考文本（尾部截断，最多 1500 字符；桌面自身也有协议上限）。 */
  thinking?: string
  /** 正在运行的工具名（phase 为 tool 时）。 */
  activeTool?: string
  /** 最近的工具步骤（最多 5 条）。 */
  steps: RemoteTaskProgressStep[]
  /** 桌面生成该进度的时间。 */
  updatedAt: number
}

/** 向任务追加消息（同一会话继续 / 返工）。 */
export interface RemoteTaskMessageParams {
  taskId: string
  content: string
}

/**
 * 远程请求信封：由内嵌网络 转发，设备私钥对签名载荷签名。
 *
 * 桌面不信任信封里的 deviceId 本身：先按 deviceId 查已配对设备，
 * 再用其公钥校验签名；设备身份随请求一起进入授权检查。
 */
export interface RemoteRequestEnvelope {
  protocolVersion: number
  requestId: string
  deviceId: string
  method: RemoteRpcMethod
  params?: unknown
  issuedAt: number
  /** base64；对 remoteSigningPayload(...) 的 UTF-8 字节签名。 */
  signature: string
}

/** 签名原文：稳定序列化（键按字典序），避免不同实现序列化差异。 */
export function remoteSigningPayload(input: {
  requestId: string
  deviceId: string
  method: string
  params?: unknown
  issuedAt: number
}): string {
  return stableStringify({
    deviceId: input.deviceId,
    issuedAt: input.issuedAt,
    method: input.method,
    params: input.params ?? null,
    requestId: input.requestId,
  })
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

export interface RemoteErrorResult {
  code: string
  message: string
}

export type RemoteRpcResponse<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; error: RemoteErrorResult }
