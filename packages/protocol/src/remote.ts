/**
 * 移动远控接入层（Remote Mode）：手机是与电脑同级的 Nioma 客户端，经内嵌网络共享电脑上的项目与对话。
 *
 * 配对只确认一次设备身份：确认后手机可访问电脑上的所有项目（含后续新增）与对话，
 * 发起任务、继续对话并处理审批（含提问与方案确认）；文件与命令审批仍由桌面策略决定。
 * 公开 Nioma 只提供版本化本机接口、远程连接设置与设备管理；原生网络库和手机 App 在私有仓库。
 */

import type { AskUserQuestion } from './interaction'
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

export const REMOTE_INTERACTION_KINDS = ['approval', 'ask_user', 'plan'] as const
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

/** 待处理交互（`interactions/list` 与 `sessions/get`）；三类交互在同一列表里按 `kind` 区分。 */
export type RemoteInteractionEntry =
  | RemoteApprovalInteraction
  | RemoteAskUserInteraction
  | RemotePlanInteraction

export interface RemoteInteractionsListParams {
  projectId?: string
  taskId?: string
  sessionId?: string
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
  projectId: string
  title: string
  updatedAt: number
  running: boolean
  pendingInteractionId?: string
  lastRunId?: string
  workerTaskId?: string
}

export interface RemoteConversationGetParams {
  sessionId: string
  /** 带上上次响应的游标即可等待新事件。首次连接、断线恢复时取完整快照。 */
  cursor?: string
  liveRunId?: string
}

/** `sessions/list` 结果：手机已配对的电脑上所有项目对话（含后续新建的）。 */
export interface RemoteConversationListResult {
  items: RemoteConversation[]
}

export interface RemoteConversationActivity {
  thinking?: string
  phase?: 'thinking' | 'writing' | 'tool' | 'waiting_approval' | 'idle'
  steps?: Array<RemoteTaskProgressStep & { durationMs?: number }>
  decisions?: Array<{ title: string; approved: boolean }>
}

export interface RemoteConversationTurn extends RemoteConversationActivity {
  id: string
  input: string
  text: string
  status: 'done' | 'failed' | 'stopped' | 'interrupted' | 'running'
}

export interface RemoteConversationSend {
  projectId: string
  sessionId?: string
  content: string
}

export const REMOTE_RPC_METHODS = [
  'hello',
  'projects/list',
  'sessions/list',
  'sessions/get',
  'sessions/send',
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
  }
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
