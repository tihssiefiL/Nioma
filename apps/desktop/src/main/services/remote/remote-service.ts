import { createHash } from 'node:crypto'
import {
  DEFAULT_REMOTE_PERMISSIONS,
  REMOTE_ENDPOINT_KINDS,
  REMOTE_LIST_LIMIT_MAX,
  REMOTE_PAIRING_FAILURE_LIMIT,
  REMOTE_PAIRING_REQUEST_TTL_MS,
  REMOTE_PAIRING_TTL_MS,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RPC_METHODS,
  REMOTE_SUBMIT_MAX_TTL_MS,
  describeError,
  isRemotePermission,
  isRemoteRpcMethod,
  isRemoteSubmitMode,
  isTerminalWorkerStatus,
  normalizeWorkerTaskInput,
  remoteSigningPayload,
  stableStringify,
  validateWorkerTaskInput,
  type ApprovalPayload,
  type ErrorCode,
  type RemoteApprovalDecideParams,
  type RemoteApprovalDecideResult,
  type RemoteApprovalDecision,
  type RemoteApprovalEntry,
  type RemoteApprovalsListParams,
  type RemoteBridgeClient,
  type RemoteBridgeCreateResult,
  type RemoteBridgeEndpoint,
  type RemoteBridgeHeartbeatResult,
  type RemoteConfigSnapshot,
  type RemoteDevice,
  type RemoteDeviceUpdateInput,
  type RemoteEndpointKind,
  type RemoteHelloResult,
  type RemoteManagedBridgeStatus,
  type RemotePairRequestParams,
  type RemotePairRequestResult,
  type RemotePairStatusParams,
  type RemotePairStatusResult,
  type RemotePairingConfirmInput,
  type RemotePairingQr,
  type RemotePairingRequest,
  type RemotePermission,
  type RemoteProjectSummary,
  type RemoteRequestDiagnostic,
  type RemoteTaskMessageParams,
  type RemoteTaskProgress,
  type RemoteTaskProgressPhase,
  type RemoteTaskProgressStep,
  type RemoteRequestEnvelope,
  type RemoteRpcResponse,
  type RemoteSubmitMode,
  type RemoteSubmitParams,
  type ToolStep,
  type WorkerTask,
} from '@nioma/protocol'
import { classifyRemoteApproval } from './remote-approval-policy'
import type { RemoteApprovalStore } from './remote-approval-store'
import type { RemoteBridgeAuth } from './remote-auth'
import type { RemoteConfigStore } from './remote-config-store'
import { fingerprintOfPublicKey, isValidDevicePublicKey, verifyDeviceSignature } from './remote-identity'
import type { RemoteRequestStore } from './remote-request-store'

export class RemoteError extends Error {
  constructor(
    readonly code: ErrorCode,
    detail?: string,
  ) {
    super(describeError(code, detail))
    this.name = 'RemoteError'
  }
}

export interface RemoteWorkerPort {
  listAllowedProjects(): Array<{ id: string; name: string; root: string }>
  listTasks(filter?: { status?: string; projectId?: string; limit?: number }): WorkerTask[]
  getTask(taskId: string): WorkerTask
  /** 按运行 id 找外部任务（审批项只带 runId，不带 taskId）。 */
  findTaskByRunId(runId: string): WorkerTask | undefined
  createTask(input: unknown): WorkerTask
  cancelTask(taskId: string): WorkerTask
  /** 向任务追加消息（同一会话继续 / 返工）。 */
  sendMessage(taskId: string, content: unknown): WorkerTask
}

/** 主进程运行快照（RunSnapshotStore 的只读投影），供远控进度 RPC 使用。 */
export interface RemoteRunSnapshot {
  text: string
  thinking: string
  steps: ToolStep[]
  lastDeltaKind?: 'text' | 'thinking'
}

/** 待审批项：来自 InteractionBroker 的实时待处理列表（仅 approval 类交互）。 */
export interface RemotePendingApproval {
  interactionId: string
  approval: ApprovalPayload
}

/**
 * 远控适配层到现有交互通道的窄接口：
 * 待审批事件经 InteractionBroker 透传给远控适配层，决议回写同一个审批通道。
 */
export interface RemoteInteractionPort {
  listPendingApprovals(): RemotePendingApproval[]
  respondRemoteApproval(
    interactionId: string,
    decision: RemoteApprovalDecision,
    device: { id: string; name: string },
  ): boolean
}

export interface RemoteServiceDeps {
  configStore: RemoteConfigStore
  requests: RemoteRequestStore
  auth: RemoteBridgeAuth
  identity: { get(): { fingerprint: string; publicKey: string } }
  worker: RemoteWorkerPort
  /** 远程审批决议幂等表；省略时只做内存去重。 */
  approvals?: RemoteApprovalStore
  /** 交互通道（InteractionBroker）；未提供时 approvals/* 返回空列表与不可用。 */
  interactions?: RemoteInteractionPort
  /** 进行中 run 的实时快照（RunSnapshotStore.forSession）。 */
  runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
  serverStatus?: () => { running: boolean; address?: string; error?: string }
  /** 托管 desktop-bridge 子进程状态（由主进程子进程管理器提供）。 */
  managedBridge?: () => RemoteManagedBridgeStatus
  now?: () => number
  onChanged?: () => void
}

interface PairingSession {
  qr: RemotePairingQr
  failures: number
}

/** 调试摘要保留的最近请求条数（内存环形）。 */
const DIAGNOSTIC_LIMIT = 50

export interface RemoteBridgeStatus {
  running: boolean
  address: string
  error?: string
}

function sanitizeProjectIds(value: unknown, availableIds: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && availableIds.has(id)))]
}

function sanitizePermissions(value: unknown, fallback: RemotePermission[]): RemotePermission[] {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) return [...fallback]
  return [...new Set(value.filter(isRemotePermission))]
}

/** 校验并规范化 Bridge 上报的直连端点：只收 https 地址，去重、限长、限个数。 */
function sanitizeBridgeEndpoints(value: unknown): RemoteBridgeEndpoint[] {
  if (!Array.isArray(value)) return []
  const kinds = new Set<string>(REMOTE_ENDPOINT_KINDS)
  const seen = new Set<string>()
  const result: RemoteBridgeEndpoint[] = []
  for (const item of value.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const kind =
      typeof record.kind === 'string' && kinds.has(record.kind)
        ? (record.kind as RemoteEndpointKind)
        : undefined
    const url = typeof record.url === 'string' ? record.url.trim().slice(0, 300) : ''
    const certFingerprint =
      typeof record.certFingerprint === 'string' ? record.certFingerprint.trim().slice(0, 200) : ''
    if (!kind || !url || !certFingerprint || seen.has(url)) continue
    try {
      if (new URL(url).protocol !== 'https:') continue
    } catch {
      continue
    }
    seen.add(url)
    result.push({ kind, url, certFingerprint })
  }
  return result
}

/** 越界写入审批的目标路径：写在签名 `write-scope:<路径>` 里（见 granted-bash）。 */
function targetPathOfApproval(approval: ApprovalPayload): string | undefined {
  if (!approval.signature.startsWith('write-scope:')) return undefined
  const value = approval.signature.slice('write-scope:'.length).trim()
  return value || undefined
}

function hashSubmitContent(input: {
  projectId: string
  title: string
  description: string
  acceptanceCriteria?: string[]
  mode: RemoteSubmitMode
}): string {
  return createHash('sha256')
    .update(
      stableStringify({
        projectId: input.projectId,
        title: input.title,
        description: input.description,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        mode: input.mode,
      }),
    )
    .digest('base64url')
}

/**
 * 移动远控接入层的本机服务：设备配对、设备/项目授权、只读任务提交（幂等）与取消。
 *
 * 任务执行完全复用 WorkerService（窄适配层）：不另造任务引擎，也不绕过其项目授权。
 * 设备身份随请求进入本服务校验（查已配对设备 + 验签），不信任请求体里的 deviceId。
 */
export class RemoteService {
  private pairing: PairingSession | undefined
  private pending: RemotePairingRequest[] = []
  private readonly now: () => number
  private readonly recentRequests: RemoteRequestDiagnostic[] = []

  constructor(private readonly deps: RemoteServiceDeps) {
    this.now = deps.now ?? (() => Date.now())
  }

  getConfig() {
    return this.deps.configStore.getConfig()
  }

  saveConfig(input: unknown): RemoteConfigSnapshot {
    this.deps.configStore.saveConfig(input)
    this.emitChanged()
    return this.snapshot()
  }

  snapshot(): RemoteConfigSnapshot {
    const config = this.deps.configStore.getConfig()
    const status = this.deps.serverStatus?.()
    this.prunePairing()
    const identity = this.deps.identity.get()
    const projects = this.deps.worker.listAllowedProjects()
    return {
      config,
      running: status?.running ?? false,
      address: status?.address ?? `http://127.0.0.1:${config.port}/remote`,
      ...(status?.error ? { error: status.error } : {}),
      identity,
      devices: this.deps.configStore.listDevices(),
      bridges: this.deps.configStore.listBridges(),
      managedBridge: this.deps.managedBridge?.() ?? { available: false, running: false },
      pairing: this.pairing ? { ...this.pairing.qr } : null,
      pendingPairings: this.pending.filter((request) => request.expiresAt > this.now()).map((r) => ({ ...r })),
      bridgeOnline: this.deps.configStore.anyBridgeOnline(this.now()),
      endpoints: this.deps.configStore.activeEndpoints(this.now()),
      diagnostics: { recentRequests: this.recentRequests.map((entry) => ({ ...entry })) },
      availableProjects: projects.map((project) => ({ id: project.id, name: project.name })),
    }
  }

  /* ---------------------------- Bridge 凭据 ---------------------------- */

  createBridge(nameInput?: unknown): RemoteBridgeCreateResult {
    const name = typeof nameInput === 'string' ? nameInput : ''
    const client = this.deps.configStore.addBridge(name, this.now())
    const token = this.deps.auth.setToken(client.id)
    this.emitChanged()
    return { client, token }
  }

  revokeBridge(bridgeId: unknown): RemoteConfigSnapshot {
    const id = typeof bridgeId === 'string' ? bridgeId.trim() : ''
    if (!id) throw new RemoteError('REMOTE_INVALID_INPUT', 'bridgeId')
    this.deps.auth.revokeToken(id)
    this.deps.configStore.revokeBridge(id)
    this.emitChanged()
    return this.snapshot()
  }

  /** 校验 Bridge token；成功后记录使用时间（在线判定）。 */
  verifyBridgeToken(token: string): string | undefined {
    const ids = this.deps.configStore.listBridges().map((bridge) => bridge.id)
    const matched = this.deps.auth.verify(token, ids)
    if (!matched) return undefined
    this.deps.configStore.touchBridge(matched, this.now())
    return matched
  }

  /** Bridge 周期心跳：上报直连端点，返回当前有效设备 ID（供 Bridge 清理已撤销设备连接）。 */
  bridgeHeartbeat(bridgeId: string, input: unknown): RemoteBridgeHeartbeatResult {
    const payload = (input ?? {}) as Record<string, unknown>
    const endpoints = sanitizeBridgeEndpoints(payload.endpoints)
    this.deps.configStore.setBridgeEndpoints(bridgeId, endpoints)
    this.emitChanged()
    return {
      serverTime: this.now(),
      deviceIds: this.deps.configStore.listDevices().map((device) => device.id),
    }
  }

  /** 手机轮询桌面确认结果（经 Bridge 用 Bridge token 调用）。 */
  pairStatus(input: RemotePairStatusParams): RemotePairStatusResult {
    const payload = (input ?? {}) as unknown as Record<string, unknown>
    const publicKey = payload.publicKey
    if (!isValidDevicePublicKey(publicKey)) throw new RemoteError('REMOTE_INVALID_INPUT', 'publicKey')
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
    const fingerprint = fingerprintOfPublicKey(publicKey)
    const device = this.deps.configStore.listDevices().find((item) => item.fingerprint === fingerprint)
    if (device) {
      return {
        status: 'approved',
        device: {
          id: device.id,
          name: device.name,
          projectIds: [...device.projectIds],
          permissions: [...device.permissions],
        },
      }
    }
    this.prunePairing()
    if (this.pending.some((request) => request.fingerprint === fingerprint && request.sessionId === sessionId)) {
      return { status: 'pending' }
    }
    return { status: 'expired' }
  }

  /* ------------------------------- 配对 ------------------------------- */

  startPairing(): RemoteConfigSnapshot {
    const now = this.now()
    const sessionId = `rp-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const qr: RemotePairingQr = {
      v: 1,
      sessionId,
      code: randomCode(),
      nonce: randomNonce(),
      desktopFingerprint: this.deps.identity.get().fingerprint,
      expiresAt: now + REMOTE_PAIRING_TTL_MS,
      endpoints: this.deps.configStore.activeEndpoints(now),
    }
    this.pairing = { qr, failures: 0 }
    // 新二维码作废旧会话的待确认请求。
    this.pending = this.pending.filter((request) => request.sessionId === sessionId)
    this.emitChanged()
    return this.snapshot()
  }

  cancelPairing(): RemoteConfigSnapshot {
    this.pairing = undefined
    this.pending = []
    this.emitChanged()
    return this.snapshot()
  }

  /** 手机通过 Bridge 发起的配对请求（尚未有设备身份，靠一次性配对码 + 新私钥签名证明）。 */
  submitPairRequest(input: RemotePairRequestParams): RemotePairRequestResult {
    const startedAt = this.now()
    const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 60) : ''
    try {
      const result = this.submitPairRequestInternal(input)
      this.recordDiagnostic({
        at: startedAt,
        method: 'pair',
        ok: true,
        ...(name ? { deviceName: name } : {}),
        durationMs: Math.max(0, this.now() - startedAt),
      })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof RemoteError ? error.code : errorCodeOf(message)
      this.recordDiagnostic({
        at: startedAt,
        method: 'pair',
        ok: false,
        ...(name ? { deviceName: name } : {}),
        errorCode: code,
        errorMessage: message.slice(0, 200),
        durationMs: Math.max(0, this.now() - startedAt),
      })
      throw error
    }
  }

  private submitPairRequestInternal(input: RemotePairRequestParams): RemotePairRequestResult {
    this.prunePairing()
    const session = this.pairing
    if (!session) throw new RemoteError('REMOTE_PAIRING_INVALID', '配对码无效或已过期')
    if (session.failures >= REMOTE_PAIRING_FAILURE_LIMIT) {
      throw new RemoteError('REMOTE_PAIRING_LOCKED')
    }
    const now = this.now()
    const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 60) : ''
    const code = typeof input?.code === 'string' ? input.code : ''
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
    const publicKey = input?.publicKey
    const signature = typeof input?.signature === 'string' ? input.signature : ''
    const valid =
      !!name &&
      sessionId === session.qr.sessionId &&
      timingSafeEqualString(code, session.qr.code) &&
      isValidDevicePublicKey(publicKey) &&
      verifyDeviceSignature(publicKey, session.qr.nonce, signature)
    if (!valid) {
      session.failures += 1
      if (session.failures >= REMOTE_PAIRING_FAILURE_LIMIT) {
        throw new RemoteError('REMOTE_PAIRING_LOCKED')
      }
      throw new RemoteError('REMOTE_PAIRING_INVALID')
    }
    const fingerprint = fingerprintOfPublicKey(publicKey)
    if (this.deps.configStore.listDevices().some((device) => device.fingerprint === fingerprint)) {
      throw new RemoteError('REMOTE_PAIRING_INVALID', '该设备已配对，如需重配请先在桌面撤销')
    }
    const existing = this.pending.find((request) => request.fingerprint === fingerprint)
    if (existing && existing.expiresAt > now) {
      return { requestId: existing.id, status: 'pending_confirmation' }
    }
    const request: RemotePairingRequest = {
      id: `rpr-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      sessionId: session.qr.sessionId,
      name,
      publicKey,
      fingerprint,
      requestedAt: now,
      expiresAt: Math.min(session.qr.expiresAt, now + REMOTE_PAIRING_REQUEST_TTL_MS),
    }
    this.pending = [...this.pending.filter((item) => item.expiresAt > now), request]
    this.emitChanged()
    return { requestId: request.id, status: 'pending_confirmation' }
  }

  confirmPairing(input: RemotePairingConfirmInput): RemoteConfigSnapshot {
    const now = this.now()
    this.prunePairing()
    const requestId = typeof input?.requestId === 'string' ? input.requestId : ''
    const request = this.pending.find((item) => item.id === requestId)
    if (!request || request.expiresAt <= now) {
      throw new RemoteError('REMOTE_PAIRING_INVALID')
    }
    const available = new Set(this.deps.worker.listAllowedProjects().map((project) => project.id))
    const device: RemoteDevice = {
      id: `rd-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: request.name,
      publicKey: request.publicKey,
      fingerprint: request.fingerprint,
      projectIds: sanitizeProjectIds(input.projectIds, available),
      permissions: sanitizePermissions(input.permissions, DEFAULT_REMOTE_PERMISSIONS),
      createdAt: now,
    }
    this.deps.configStore.addDevice(device)
    // 一次性二维码：确认一台设备后作废会话与同会话其他待确认请求。
    this.pairing = undefined
    this.pending = this.pending.filter((item) => item.sessionId !== request.sessionId)
    this.emitChanged()
    return this.snapshot()
  }

  updateDevice(input: RemoteDeviceUpdateInput): RemoteConfigSnapshot {
    const id = typeof input?.deviceId === 'string' ? input.deviceId : ''
    if (!this.deps.configStore.getDevice(id)) throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    const available = new Set(this.deps.worker.listAllowedProjects().map((project) => project.id))
    const patch: { name?: string; projectIds?: string[]; permissions?: RemotePermission[] } = {}
    if (typeof input.name === 'string' && input.name.trim()) patch.name = input.name.trim().slice(0, 60)
    if (input.projectIds !== undefined) patch.projectIds = sanitizeProjectIds(input.projectIds, available)
    if (input.permissions !== undefined) {
      patch.permissions = Array.isArray(input.permissions)
        ? sanitizePermissions(input.permissions, [])
        : []
    }
    this.deps.configStore.writeDevice(id, patch)
    this.emitChanged()
    return this.snapshot()
  }

  revokeDevice(deviceId: unknown): RemoteConfigSnapshot {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) throw new RemoteError('REMOTE_INVALID_INPUT', 'deviceId')
    if (!this.deps.configStore.revokeDevice(id)) throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    this.emitChanged()
    return this.snapshot()
  }

  /* ------------------------------ 远程 RPC ------------------------------ */

  handleRpc(raw: unknown): RemoteRpcResponse {
    const startedAt = this.now()
    const input = (raw ?? {}) as Record<string, unknown>
    const method = typeof input.method === 'string' ? input.method.slice(0, 64) : 'unknown'
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.slice(0, 128) : undefined
    const device = deviceId ? { deviceId, ...this.deviceNameOf(deviceId) } : {}
    try {
      const result = this.dispatchRpc(raw)
      this.recordDiagnostic({
        at: startedAt,
        method,
        ok: true,
        ...device,
        durationMs: Math.max(0, this.now() - startedAt),
      })
      return { ok: true, result }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof RemoteError ? error.code : errorCodeOf(message)
      this.recordDiagnostic({
        at: startedAt,
        method,
        ok: false,
        ...device,
        errorCode: code,
        errorMessage: message.slice(0, 200),
        durationMs: Math.max(0, this.now() - startedAt),
      })
      return { ok: false, error: { code, message } }
    }
  }

  private recordDiagnostic(entry: RemoteRequestDiagnostic): void {
    this.recentRequests.unshift(entry)
    if (this.recentRequests.length > DIAGNOSTIC_LIMIT) {
      this.recentRequests.length = DIAGNOSTIC_LIMIT
    }
  }

  private deviceNameOf(deviceId: string): { deviceName?: string } {
    const name = this.deps.configStore.getDevice(deviceId)?.name
    return name ? { deviceName: name } : {}
  }

  private dispatchRpc(raw: unknown): unknown {
    const envelope = this.parseEnvelope(raw)
    const device = this.authenticateDevice(envelope)
    const config = this.deps.configStore.getConfig()
    if (!config.enabled) throw new RemoteError('REMOTE_DISABLED')
    switch (envelope.method) {
      case 'hello':
        return this.hello()
      case 'projects/list':
        return this.listProjects(device)
      case 'tasks/list':
        return this.listTasks(device, envelope.params)
      case 'tasks/get':
        return this.getTask(device, envelope.params)
      case 'tasks/progress':
        return this.taskProgress(device, envelope.params)
      case 'tasks/message':
        return this.messageTask(device, envelope.params)
      case 'tasks/submit':
        return this.submitTask(device, envelope)
      case 'tasks/cancel':
        return this.cancelTask(device, envelope.params)
      case 'approvals/list':
        return this.listApprovals(device, envelope.params)
      case 'approvals/decide':
        return this.decideApproval(device, envelope.params)
      default:
        throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    }
  }

  private parseEnvelope(raw: unknown): RemoteRequestEnvelope {
    const input = (raw ?? {}) as Record<string, unknown>
    if (typeof input.protocolVersion !== 'number') throw new RemoteError('REMOTE_INVALID_INPUT', 'protocolVersion')
    if (input.protocolVersion !== REMOTE_PROTOCOL_VERSION) throw new RemoteError('REMOTE_VERSION_UNSUPPORTED')
    if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'requestId')
    }
    if (typeof input.deviceId !== 'string' || !input.deviceId.trim()) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'deviceId')
    }
    if (!isRemoteRpcMethod(input.method)) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    if (typeof input.issuedAt !== 'number' || !Number.isFinite(input.issuedAt)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'issuedAt')
    }
    if (typeof input.signature !== 'string' || !input.signature) {
      throw new RemoteError('REMOTE_SIGNATURE_INVALID')
    }
    return {
      protocolVersion: input.protocolVersion,
      requestId: input.requestId,
      deviceId: input.deviceId,
      method: input.method,
      ...(input.params !== undefined ? { params: input.params } : {}),
      issuedAt: input.issuedAt,
      signature: input.signature,
    }
  }

  private authenticateDevice(envelope: RemoteRequestEnvelope): RemoteDevice {
    const device = this.deps.configStore.getDevice(envelope.deviceId)
    if (!device) throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    if (!this.deps.configStore.getConfig().enabled) throw new RemoteError('REMOTE_DISABLED')
    const payload = remoteSigningPayload({
      requestId: envelope.requestId,
      deviceId: envelope.deviceId,
      method: envelope.method,
      params: envelope.params,
      issuedAt: envelope.issuedAt,
    })
    if (!verifyDeviceSignature(device.publicKey, payload, envelope.signature)) {
      throw new RemoteError('REMOTE_SIGNATURE_INVALID')
    }
    this.deps.configStore.touchDevice(device.id, { lastSeenAt: this.now() })
    return device
  }

  private hasPermission(device: RemoteDevice, permission: RemotePermission): boolean {
    return device.permissions.includes(permission)
  }

  private assertProjectAllowed(device: RemoteDevice, projectId: string): void {
    if (!device.projectIds.includes(projectId)) throw new RemoteError('REMOTE_PROJECT_NOT_ALLOWED')
  }

  private hello(): RemoteHelloResult {
    return {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      methods: [...REMOTE_RPC_METHODS],
      limits: {
        listLimitMax: REMOTE_LIST_LIMIT_MAX,
        submitMaxTtlMs: REMOTE_SUBMIT_MAX_TTL_MS,
      },
    }
  }

  private listTasks(device: RemoteDevice, params: unknown): WorkerTask[] {
    if (!this.hasPermission(device, 'view')) throw new RemoteError('REMOTE_PERMISSION_DENIED', 'view')
    const input = (params ?? {}) as Record<string, unknown>
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    if (projectId) this.assertProjectAllowed(device, projectId)
    const limit =
      typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.min(Math.max(Math.round(input.limit), 1), REMOTE_LIST_LIMIT_MAX)
        : 20
    const tasks = this.deps.worker.listTasks({ ...(projectId ? { projectId } : {}), limit: REMOTE_LIST_LIMIT_MAX })
    return tasks.filter((task) => device.projectIds.includes(task.projectId)).slice(0, limit)
  }

  private getTask(device: RemoteDevice, params: unknown): WorkerTask {
    if (!this.hasPermission(device, 'view')) throw new RemoteError('REMOTE_PERMISSION_DENIED', 'view')
    const taskId = this.readTaskId(params)
    const task = this.deps.worker.getTask(taskId)
    this.assertProjectAllowed(device, task.projectId)
    return task
  }

  private submitTask(device: RemoteDevice, envelope: RemoteRequestEnvelope): WorkerTask {
    const params = (envelope.params ?? {}) as Partial<RemoteSubmitParams>
    const rawMode = params.mode
    if (rawMode !== undefined && !isRemoteSubmitMode(rawMode)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'mode')
    }
    const mode: RemoteSubmitMode = rawMode === 'write' ? 'write' : 'readonly'
    if (mode === 'write') {
      if (!this.hasPermission(device, 'submitWrite')) {
        throw new RemoteError('REMOTE_PERMISSION_DENIED', 'submitWrite')
      }
    } else if (!this.hasPermission(device, 'submit')) {
      throw new RemoteError('REMOTE_PERMISSION_DENIED', 'submit')
    }
    if (typeof params.requestId !== 'string' || !params.requestId.trim()) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'requestId')
    }
    if (params.requestId !== envelope.requestId) {
      throw new RemoteError('REMOTE_INVALID_INPUT', '信封与提交的 requestId 不一致')
    }
    if (typeof params.projectId !== 'string' || !params.projectId) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'projectId')
    }
    this.assertProjectAllowed(device, params.projectId)
    if (typeof params.expiresAt !== 'number' || !Number.isFinite(params.expiresAt)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'expiresAt')
    }
    const candidate = {
      projectId: params.projectId,
      title: typeof params.title === 'string' ? params.title : '',
      description: typeof params.description === 'string' ? params.description : '',
      ...(params.acceptanceCriteria !== undefined ? { acceptanceCriteria: params.acceptanceCriteria } : {}),
      mode,
    }
    const inputError = validateWorkerTaskInput(candidate)
    if (inputError) throw new RemoteError('REMOTE_INVALID_INPUT', inputError)
    const normalized = normalizeWorkerTaskInput(candidate)
    const contentHash = hashSubmitContent({ ...normalized, mode: normalized.mode ?? mode })
    const existing = this.deps.requests.find(device.id, params.requestId)
    if (existing) {
      if (existing.contentHash !== contentHash) throw new RemoteError('REMOTE_REQUEST_DUPLICATE')
      return this.deps.worker.getTask(existing.taskId)
    }
    const now = this.now()
    if (params.expiresAt <= now) throw new RemoteError('REMOTE_REQUEST_EXPIRED')
    if (params.expiresAt - now > REMOTE_SUBMIT_MAX_TTL_MS) {
      throw new RemoteError('REMOTE_INVALID_INPUT', '请求有效期过长')
    }
    // 写任务复用 Worker 的 restricted_auto 审批：普通命令自动放行，高危/越界写入进入待审批。
    const task = this.deps.worker.createTask({ ...normalized, mode: normalized.mode ?? mode })
    this.deps.requests.record({
      requestId: params.requestId,
      deviceId: device.id,
      taskId: task.id,
      projectId: task.projectId,
      contentHash,
      createdAt: now,
      expiresAt: params.expiresAt,
    })
    return task
  }

  private cancelTask(device: RemoteDevice, params: unknown): WorkerTask {
    if (!this.hasPermission(device, 'cancel')) throw new RemoteError('REMOTE_PERMISSION_DENIED', 'cancel')
    const taskId = this.readTaskId(params)
    const task = this.deps.worker.getTask(taskId)
    this.assertProjectAllowed(device, task.projectId)
    const record = this.deps.requests.findByTask(taskId)
    if (!record || record.deviceId !== device.id) {
      throw new RemoteError('REMOTE_PERMISSION_DENIED', '只能取消自己提交的任务')
    }
    return this.deps.worker.cancelTask(taskId)
  }

  /** 当前进行中任务的实时进度；没有进行中的 run（排队/终态）返回 null。 */
  private taskProgress(device: RemoteDevice, params: unknown): RemoteTaskProgress | null {
    if (!this.hasPermission(device, 'view')) throw new RemoteError('REMOTE_PERMISSION_DENIED', 'view')
    const taskId = this.readTaskId(params)
    const task = this.deps.worker.getTask(taskId)
    this.assertProjectAllowed(device, task.projectId)
    const live = task.sessionId ? this.deps.runSnapshot?.(task.sessionId) : undefined
    if (!live) return null
    const steps: RemoteTaskProgressStep[] = live.steps.slice(-5).map((step) => ({
      name: step.name,
      status: step.status,
    }))
    const running = [...live.steps].reverse().find((step) => step.status === 'running')
    let phase: RemoteTaskProgressPhase = 'idle'
    if (task.status === 'waiting_approval') phase = 'waiting_approval'
    else if (running) phase = 'tool'
    else if (live.lastDeltaKind === 'thinking') phase = 'thinking'
    else if (live.lastDeltaKind === 'text') phase = 'writing'
    const text = live.text.length > 4000 ? live.text.slice(-4000) : live.text
    const thinking = live.thinking.length > 1500 ? live.thinking.slice(-1500) : live.thinking
    return {
      taskId: task.id,
      status: task.status,
      phase,
      text,
      ...(thinking ? { thinking } : {}),
      ...(running ? { activeTool: running.name } : {}),
      steps,
      updatedAt: this.now(),
    }
  }

  /** 向任务追加消息：复用 WorkerService.sendMessage；只允许对自己提交的任务操作。 */
  private messageTask(device: RemoteDevice, params: unknown): WorkerTask {
    if (!this.hasPermission(device, 'submit')) throw new RemoteError('REMOTE_PERMISSION_DENIED', 'submit')
    const input = (params ?? {}) as Partial<RemoteTaskMessageParams>
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!taskId) throw new RemoteError('REMOTE_INVALID_INPUT', 'taskId')
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!content) throw new RemoteError('REMOTE_INVALID_INPUT', '消息内容不能为空')
    const task = this.deps.worker.getTask(taskId)
    this.assertProjectAllowed(device, task.projectId)
    const record = this.deps.requests.findByTask(taskId)
    if (!record || record.deviceId !== device.id) {
      throw new RemoteError('REMOTE_PERMISSION_DENIED', '只能对自己提交的任务追加消息')
    }
    return this.deps.worker.sendMessage(taskId, content)
  }

  private listProjects(device: RemoteDevice): RemoteProjectSummary[] {
    if (!this.hasPermission(device, 'view') && !this.hasPermission(device, 'submit')) {
      throw new RemoteError('REMOTE_PERMISSION_DENIED', 'view')
    }
    return this.deps.worker
      .listAllowedProjects()
      .filter((project) => device.projectIds.includes(project.id))
      .map((project) => ({ id: project.id, name: project.name }))
  }

  private classifyFor(device: RemoteDevice, interactionId: string, approval: ApprovalPayload) {
    const targetPath = targetPathOfApproval(approval)
    return classifyRemoteApproval(
      {
        id: interactionId,
        ruleId: approval.rule.id,
        ruleTitle: approval.rule.title,
        ...(approval.command ? { command: approval.command } : {}),
        ...(approval.cwd ? { cwd: approval.cwd } : {}),
        ...(targetPath ? { targetPath } : {}),
      },
      device.permissions,
    )
  }

  /** 当前设备可见的待审批项：仅限授权项目内、仍未结束任务的 approval 类交互。 */
  private approvalEntries(device: RemoteDevice): RemoteApprovalEntry[] {
    const port = this.deps.interactions
    if (!port) return []
    const now = this.now()
    const entries: RemoteApprovalEntry[] = []
    for (const pending of port.listPendingApprovals()) {
      const approval = pending.approval
      const task = this.deps.worker.findTaskByRunId(approval.runId)
      if (!task || isTerminalWorkerStatus(task.status)) continue
      if (!device.projectIds.includes(task.projectId)) continue
      const item = this.classifyFor(device, pending.interactionId, approval)
      const submitter = this.deps.requests.findByTask(task.id)
      const otherDeviceTask = !!submitter && submitter.deviceId !== device.id
      const expiresAt =
        typeof approval.expiresAt === 'number' ? approval.expiresAt : now + approval.timeoutMs
      entries.push({
        ...item,
        canApprove: item.canApprove && !otherDeviceTask,
        canReject: item.canReject && !otherDeviceTask,
        note: otherDeviceTask ? '该任务由其他设备提交，本设备不能代为审批' : item.note,
        taskId: task.id,
        taskTitle: task.input.title,
        projectId: task.projectId,
        toolName: approval.toolName,
        ...(approval.preview && approval.preview.length > 0
          ? { preview: approval.preview.slice(0, 8) }
          : {}),
        expiresAt,
        ...(otherDeviceTask ? { otherDeviceTask: true } : {}),
      })
    }
    return entries
  }

  private listApprovals(device: RemoteDevice, params: unknown): RemoteApprovalEntry[] {
    if (
      !this.hasPermission(device, 'view') &&
      !this.hasPermission(device, 'approve') &&
      !this.hasPermission(device, 'approveHighRisk')
    ) {
      throw new RemoteError('REMOTE_PERMISSION_DENIED', 'view')
    }
    const input = (params ?? {}) as RemoteApprovalsListParams
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    if (projectId) this.assertProjectAllowed(device, projectId)
    const taskId = typeof input.taskId === 'string' && input.taskId ? input.taskId : undefined
    return this.approvalEntries(device)
      .filter((entry) => (!projectId || entry.projectId === projectId) && (!taskId || entry.taskId === taskId))
      .sort((a, b) => a.expiresAt - b.expiresAt)
  }

  /**
   * 远程审批决议：判定权仍在桌面。
   *
   * - 同一设备重复提交同一决议：返回当时接受的原结果（幂等）；
   * - 项已失效 / 已由另一端处理 / 任务已结束：accepted=false，并尽量带上当前任务状态；
   * - 不能批准：抛 REMOTE_APPROVAL_NOT_ALLOWED（权限、高危权限位或 deny 策略）；
   * - 其他设备提交的任务：accepted=false, reason=other_device；
   * - 通过后回写现有 InteractionBroker 审批通道，来源记为 remote + 设备名。
   */
  private decideApproval(device: RemoteDevice, params: unknown): RemoteApprovalDecideResult {
    const input = (params ?? {}) as Partial<RemoteApprovalDecideParams>
    const interactionId = typeof input.interactionId === 'string' ? input.interactionId.trim() : ''
    const decision = input.decision
    if (!interactionId) throw new RemoteError('REMOTE_INVALID_INPUT', 'interactionId')
    if (decision !== 'approve' && decision !== 'deny') {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'decision')
    }
    const stored = this.deps.approvals?.find(device.id, interactionId)
    if (stored) {
      if (stored.decision === decision) return { ...stored.result }
      const task = stored.result.taskId ? this.tryGetTask(stored.result.taskId) : undefined
      return {
        interactionId,
        decision,
        accepted: false,
        reason: 'stale',
        ...(task ? { taskId: task.id, taskStatus: task.status } : {}),
      }
    }
    const pending = this.deps.interactions
      ?.listPendingApprovals()
      .find((item) => item.interactionId === interactionId)
    if (!pending) return { interactionId, decision, accepted: false, reason: 'stale' }
    const approval = pending.approval
    const task = this.deps.worker.findTaskByRunId(approval.runId)
    if (!task || isTerminalWorkerStatus(task.status)) {
      return {
        interactionId,
        decision,
        accepted: false,
        reason: 'stale',
        ...(task ? { taskId: task.id, taskStatus: task.status } : {}),
      }
    }
    this.assertProjectAllowed(device, task.projectId)
    const submitter = this.deps.requests.findByTask(task.id)
    if (submitter && submitter.deviceId !== device.id) {
      return {
        interactionId,
        decision,
        accepted: false,
        reason: 'other_device',
        taskId: task.id,
        taskStatus: task.status,
      }
    }
    const item = this.classifyFor(device, interactionId, approval)
    if (decision === 'approve' && !item.canApprove) {
      throw new RemoteError(
        'REMOTE_APPROVAL_NOT_ALLOWED',
        item.risk === 'denied' ? item.note : '当前设备无权批准该审批项',
      )
    }
    if (decision === 'deny' && !item.canReject) {
      throw new RemoteError('REMOTE_APPROVAL_NOT_ALLOWED', item.note)
    }
    const accepted =
      this.deps.interactions?.respondRemoteApproval(interactionId, decision, {
        id: device.id,
        name: device.name,
      }) === true
    const taskStatus = this.tryTaskStatus(task.id)
    if (!accepted) {
      return {
        interactionId,
        decision,
        accepted: false,
        reason: 'stale',
        taskId: task.id,
        ...(taskStatus ? { taskStatus } : {}),
      }
    }
    const result: RemoteApprovalDecideResult = {
      interactionId,
      decision,
      accepted: true,
      taskId: task.id,
      ...(taskStatus ? { taskStatus } : {}),
    }
    this.deps.approvals?.record({
      deviceId: device.id,
      interactionId,
      decision,
      result,
      at: this.now(),
    })
    return result
  }

  private tryGetTask(taskId: string): WorkerTask | undefined {
    try {
      return this.deps.worker.getTask(taskId)
    } catch {
      return undefined
    }
  }

  private tryTaskStatus(taskId: string): WorkerTask['status'] | undefined {
    return this.tryGetTask(taskId)?.status
  }

  private readTaskId(params: unknown): string {
    const input = (params ?? {}) as Record<string, unknown>
    if (typeof input.taskId !== 'string' || !input.taskId.trim()) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'taskId')
    }
    return input.taskId.trim()
  }

  private prunePairing(): void {
    const now = this.now()
    if (this.pairing && this.pairing.qr.expiresAt <= now) this.pairing = undefined
    this.pending = this.pending.filter((request) => request.expiresAt > now)
  }

  private emitChanged(): void {
    this.deps.onChanged?.()
  }
}

function randomCode(): string {
  const bytes = new Uint8Array(12)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function randomNonce(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** 从 WorkerService 抛出的 `CODE: 说明` 文本还原错误码（无匹配时归为 REMOTE_INVALID_INPUT）。 */
function errorCodeOf(message: string): string {
  const match = /^([A-Z][A-Z_]+):/.exec(message)
  return match?.[1] ?? 'REMOTE_INVALID_INPUT'
}
