/**
 * 移动远控接入层（Remote Mode）：手机 App 经桌面 Bridge 访问本机已授权的 Worker 任务。
 *
 * 公开 Nioma 只提供版本化本机接口、远程连接设置、设备授权与任务状态；
 * Bridge / App / Relay 在私有仓库。本文件同时被设置页 IPC、远程协议 RPC 与测试使用。
 */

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
  'cancel',
  'approve',
  'approveHighRisk',
] as const
export type RemotePermission = (typeof REMOTE_PERMISSIONS)[number]

export const REMOTE_PERMISSION_LABELS: Record<RemotePermission, string> = {
  view: '查看任务',
  submit: '提交只读任务',
  cancel: '取消自己提交的任务',
  approve: '审批普通交互项',
  approveHighRisk: '批准高危项',
}

/** 首版设备默认权限：查看、只读提交、取消自己的任务、普通审批 + 高危审批。 */
export const DEFAULT_REMOTE_PERMISSIONS: RemotePermission[] = [
  'view',
  'submit',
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
  /** 当前有效的配对二维码；没有则 null。 */
  pairing: RemotePairingQr | null
  /** 等待桌面确认的配对请求。 */
  pendingPairings: RemotePairingRequest[]
  /** 是否有 Bridge 在在线窗口内。 */
  bridgeOnline: boolean
  /** 可供设备授权的项目（当前 Worker 已授权且仍存在）。 */
  availableProjects: Array<{ id: string; name: string }>
}

export interface RemoteBridgeCreateResult {
  client: RemoteBridgeClient
  /** 明文 token，只在创建时返回一次。 */
  token: string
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

/* ------------------------------- 远程 RPC ------------------------------- */

export const REMOTE_RPC_METHODS = [
  'hello',
  'tasks/list',
  'tasks/get',
  'tasks/submit',
  'tasks/cancel',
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

/** 手机提交的只读任务信封。 */
export interface RemoteSubmitParams {
  requestId: string
  projectId: string
  title: string
  description: string
  acceptanceCriteria?: string[]
  /** 请求有效期绝对时间；超过桌面当前时间即拒绝。 */
  expiresAt: number
}

export interface RemoteTasksListParams {
  projectId?: string
  limit?: number
}

export interface RemoteTaskGetParams {
  taskId: string
}

export interface RemoteTaskCancelParams {
  taskId: string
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
