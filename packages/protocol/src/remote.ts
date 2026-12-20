/**
 * 移动远控接入层（Remote Mode）：手机 App 经桌面 Bridge 访问本机已授权的 Worker 任务。
 *
 * 公开 Nioma 只提供版本化本机接口、远程连接设置、设备授权与任务状态；
 * Bridge / App / Relay 在私有仓库。本文件同时被设置页 IPC、远程协议 RPC 与测试使用。
 */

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
  /** (input) → RemoteConfigSnapshot：更新设备的授权项目与权限 */
  UPDATE_DEVICE: 'remote:device:update',
  /** (deviceId) → RemoteConfigSnapshot：撤销设备（立即拒绝后续请求） */
  REVOKE_DEVICE: 'remote:device:revoke',
  /** (name?) → { client, token }：新建一个 Bridge 接入凭据，明文只返回一次 */
  CREATE_BRIDGE: 'remote:bridge:create',
  /** (bridgeId) → RemoteConfigSnapshot */
  REVOKE_BRIDGE: 'remote:bridge:revoke',
  /** → RemoteConfigSnapshot：启动托管的桌面 Bridge 子进程 */
  START_BRIDGE: 'remote:bridge:start',
  /** → RemoteConfigSnapshot：停止托管的桌面 Bridge 子进程 */
  STOP_BRIDGE: 'remote:bridge:stop',
} as const

/** main → renderer：配置、设备、配对或监听状态变化。 */
export const REMOTE_PUSH = {
  CHANGED: 'remote:changed',
} as const

export const DEFAULT_REMOTE_PORT = 17891
export const MIN_REMOTE_PORT = 1024
export const MAX_REMOTE_PORT = 65535
/** 配对会话 / 二维码有效期。 */
export const REMOTE_PAIRING_TTL_MS = 5 * 60 * 1000
/** 待确认配对请求的有效期（不超过会话本身）。 */
export const REMOTE_PAIRING_REQUEST_TTL_MS = 2 * 60 * 1000
/** Bridge 最近一次心跳 / 请求在此时长内视为在线。 */
export const REMOTE_BRIDGE_ONLINE_WINDOW_MS = 30 * 1000
/** 单次提交请求允许的最长有效期（从 issuedAt 起）。 */
export const REMOTE_SUBMIT_MAX_TTL_MS = 5 * 60 * 1000
export const REMOTE_LIST_LIMIT_MAX = 100
export const REMOTE_PAIRING_FAILURE_LIMIT = 5

export const REMOTE_PERMISSIONS = [
  'view',
  'submit',
  'submitWrite',
  'cancel',
  'approve',
  'approveHighRisk',
] as const
export type RemotePermission = (typeof REMOTE_PERMISSIONS)[number]

export const REMOTE_PERMISSION_LABELS: Record<RemotePermission, string> = {
  view: '查看任务',
  submit: '提交只读任务',
  submitWrite: '提交写任务',
  cancel: '取消自己提交的任务',
  approve: '审批普通交互项',
  approveHighRisk: '批准高危项',
}

/** 设备默认权限：查看、只读提交、提交写任务、取消自己的任务、普通审批 + 高危审批。 */
export const DEFAULT_REMOTE_PERMISSIONS: RemotePermission[] = [
  'view',
  'submit',
  'submitWrite',
  'cancel',
  'approve',
  'approveHighRisk',
]

export function isRemotePermission(value: unknown): value is RemotePermission {
  return typeof value === 'string' && (REMOTE_PERMISSIONS as readonly string[]).includes(value)
}

export interface RemoteConfig {
  enabled: boolean
  port: number
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = {
  enabled: false,
  port: DEFAULT_REMOTE_PORT,
}

export function sanitizeRemoteConfig(value: unknown): RemoteConfig {
  const raw = (value ?? {}) as Record<string, unknown>
  const port =
    typeof raw.port === 'number' && Number.isFinite(raw.port) ? Math.round(raw.port) : DEFAULT_REMOTE_PORT
  return {
    enabled: raw.enabled === true,
    port,
  }
}

export function validateRemoteConfig(config: RemoteConfig): string | null {
  if (!Number.isInteger(config.port) || config.port < MIN_REMOTE_PORT || config.port > MAX_REMOTE_PORT) {
    return `端口需为 ${MIN_REMOTE_PORT}–${MAX_REMOTE_PORT} 之间的整数`
  }
  return null
}

/** 已配对设备；私钥只在手机端，桌面只保存公钥与指纹。 */
export interface RemoteDevice {
  id: string
  name: string
  /** base64（raw 32 字节 Ed25519 公钥）。 */
  publicKey: string
  /** sha256 hex（公钥指纹，用于展示与审计）。 */
  fingerprint: string
  /** 该设备可访问的项目；默认空，需在桌面显式勾选。 */
  projectIds: string[]
  permissions: RemotePermission[]
  createdAt: number
  lastSeenAt?: number
  lastAddress?: string
}

/** Bridge 接入凭据的元数据；token 只在创建时返回一次，存 SecretStore。 */
export interface RemoteBridgeClient {
  id: string
  name: string
  createdAt: number
  lastUsedAt?: number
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
  /** Bridge 心跳上报的直连端点；手机按端点 certFingerprint 固定连接。 */
  endpoints?: RemoteBridgeEndpoint[]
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

/** 桌面确认配对时指定的项目与权限；省略时用默认权限并要求显式勾选项目。 */
export interface RemotePairingConfirmInput {
  requestId: string
  projectIds: string[]
  permissions?: RemotePermission[]
}

export interface RemoteDeviceUpdateInput {
  deviceId: string
  name?: string
  projectIds?: string[]
  permissions?: RemotePermission[]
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

export interface RemoteConfigSnapshot {
  config: RemoteConfig
  /** 是否正在监听（enabled 且本机服务已起）。 */
  running: boolean
  /** 如 http://127.0.0.1:17891/remote；未运行时仍给出按配置计算的地址。 */
  address: string
  error?: string
  identity: RemoteIdentity
  devices: RemoteDevice[]
  bridges: RemoteBridgeClient[]
  /** 由 Nioma 托管的 desktop-bridge 子进程状态。 */
  managedBridge: RemoteManagedBridgeStatus
  /** 当前有效的配对二维码；没有则 null。 */
  pairing: RemotePairingQr | null
  /** 等待桌面确认的配对请求。 */
  pendingPairings: RemotePairingRequest[]
  /** 是否有 Bridge 在在线窗口内。 */
  bridgeOnline: boolean
  /** Bridge 最近心跳上报的直连端点（局域网 / Tailscale）；无 Bridge 时为空。 */
  endpoints: RemoteBridgeEndpoint[]
  /** 调试摘要：最近请求的结果与错误；心跳/端点/配对状态可从本快照其他字段读取。 */
  diagnostics: RemoteDiagnostics
  /** 可供设备授权的项目（当前 Worker 已授权且仍存在）。 */
  availableProjects: Array<{ id: string; name: string }>
}

/** Bridge 上报的直连端点类型：局域网与 Tailscale 同一直连协议；relay 仅 P2 预留。 */
export const REMOTE_ENDPOINT_KINDS = ['lan', 'tailscale', 'relay'] as const
export type RemoteEndpointKind = (typeof REMOTE_ENDPOINT_KINDS)[number]

export interface RemoteBridgeEndpoint {
  kind: RemoteEndpointKind
  /** 手机直连地址，例如 https://192.168.1.20:17892。 */
  url: string
  /** 服务器证书 sha256(DER) base64url（无填充）；手机按它固定桌面连接。 */
  certFingerprint: string
}

/** Bridge 周期心跳：上报在线端点，换回当前有效设备 ID 以清理已撤销设备的连接。 */
export interface RemoteBridgeHeartbeatParams {
  version?: string
  endpoints: RemoteBridgeEndpoint[]
}

export interface RemoteBridgeHeartbeatResult {
  serverTime: number
  /** 当前仍有效的已配对设备 ID。 */
  deviceIds: string[]
}

/** 手机配对后轮询桌面确认结果（经 Bridge 转发，Bridge token 鉴权）。 */
export interface RemotePairStatusParams {
  sessionId: string
  /** 手机配对用的 Ed25519 公钥（base64 raw 32 字节）。 */
  publicKey: string
}

export interface RemotePairStatusResult {
  status: 'pending' | 'approved' | 'expired'
  device?: Pick<RemoteDevice, 'id' | 'name' | 'projectIds' | 'permissions'>
}

export interface RemoteBridgeCreateResult {
  client: RemoteBridgeClient
  /** 明文 token，只在创建时返回一次。 */
  token: string
}

/** 由 Nioma 桌面端托管的 desktop-bridge 子进程状态（不含 Token）。 */
export interface RemoteManagedBridgeStatus {
  /** 本机是否找到可用的 desktop-bridge 可执行文件。 */
  available: boolean
  /** 托管子进程是否正在运行。 */
  running: boolean
  /** 找到的程序路径。 */
  binaryPath?: string
  /** 托管进程正在使用的 Bridge 凭据 ID。 */
  bridgeId?: string
  pid?: number
  /** 未找到程序或子进程异常退出时的提示。 */
  error?: string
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

/** 待审批项（`approvals/list`）：在风险分级之外带上任务与桌面超时信息。 */
export interface RemoteApprovalEntry extends RemoteApprovalItem {
  taskId: string
  taskTitle: string
  projectId: string
  toolName?: string
  /** 桌面审批预览行（越界写入时包含授权目录差异）。 */
  preview?: string[]
  /** 桌面审批超时时间点；过期后自动拒绝。 */
  expiresAt: number
  /** 该任务由其他设备提交：本设备可见但不能代批。 */
  otherDeviceTask?: boolean
}

export interface RemoteApprovalsListParams {
  projectId?: string
  taskId?: string
}

export const REMOTE_APPROVAL_DECISIONS = ['approve', 'deny'] as const
export type RemoteApprovalDecision = (typeof REMOTE_APPROVAL_DECISIONS)[number]

export interface RemoteApprovalDecideParams {
  /** 待审批项 id（即桌面 interactionId）。 */
  interactionId: string
  decision: RemoteApprovalDecision
}

export interface RemoteApprovalDecideResult {
  interactionId: string
  decision: RemoteApprovalDecision
  /** 桌面是否接受并应用了这次决议。 */
  accepted: boolean
  /** accepted=false 的原因：stale=项已失效/已过期/已由另一端处理；other_device=其他设备提交的任务。 */
  reason?: 'stale' | 'other_device'
  taskId?: string
  taskStatus?: WorkerTaskStatus
}

/* ------------------------------- 远程 RPC ------------------------------- */

export const REMOTE_RPC_METHODS = [
  'hello',
  'projects/list',
  'tasks/list',
  'tasks/get',
  'tasks/progress',
  'tasks/message',
  'tasks/submit',
  'tasks/cancel',
  'approvals/list',
  'approvals/decide',
] as const
export type RemoteRpcMethod = (typeof REMOTE_RPC_METHODS)[number]

export function isRemoteRpcMethod(value: unknown): value is RemoteRpcMethod {
  return typeof value === 'string' && (REMOTE_RPC_METHODS as readonly string[]).includes(value)
}

export interface RemoteHelloParams {
  bridgeVersion?: string
}

export interface RemoteHelloResult {
  protocolVersion: number
  methods: string[]
  limits: {
    listLimitMax: number
    submitMaxTtlMs: number
  }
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

/** 手机提交的任务信封。`mode` 省略时为只读；`write` 需要设备的「提交写任务」权限。 */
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
 * 远程请求信封：由桌面 Bridge 转发，设备私钥对签名载荷签名。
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
