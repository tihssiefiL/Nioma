import { createHash } from 'node:crypto'
import {
  DEFAULT_REMOTE_PERMISSIONS,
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
  normalizeWorkerTaskInput,
  remoteSigningPayload,
  stableStringify,
  validateWorkerTaskInput,
  type ErrorCode,
  type RemoteBridgeClient,
  type RemoteBridgeCreateResult,
  type RemoteConfigSnapshot,
  type RemoteDevice,
  type RemoteDeviceUpdateInput,
  type RemoteHelloResult,
  type RemotePairRequestParams,
  type RemotePairRequestResult,
  type RemotePairingConfirmInput,
  type RemotePairingQr,
  type RemotePairingRequest,
  type RemotePermission,
  type RemoteRequestEnvelope,
  type RemoteRpcResponse,
  type RemoteSubmitParams,
  type WorkerTask,
} from '@nioma/protocol'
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
  createTask(input: unknown): WorkerTask
  cancelTask(taskId: string): WorkerTask
}

export interface RemoteServiceDeps {
  configStore: RemoteConfigStore
  requests: RemoteRequestStore
  auth: RemoteBridgeAuth
  identity: { get(): { fingerprint: string; publicKey: string } }
  worker: RemoteWorkerPort
  serverStatus?: () => { running: boolean; address?: string; error?: string }
  now?: () => number
  onChanged?: () => void
}

interface PairingSession {
  qr: RemotePairingQr
  failures: number
}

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

function hashSubmitContent(input: {
  projectId: string
  title: string
  description: string
  acceptanceCriteria?: string[]
}): string {
  return createHash('sha256')
    .update(
      stableStringify({
        projectId: input.projectId,
        title: input.title,
        description: input.description,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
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
      pairing: this.pairing ? { ...this.pairing.qr } : null,
      pendingPairings: this.pending.filter((request) => request.expiresAt > this.now()).map((r) => ({ ...r })),
      bridgeOnline: this.deps.configStore.anyBridgeOnline(this.now()),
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
    try {
      const result = this.dispatchRpc(raw)
      return { ok: true, result }
    } catch (error) {
      if (error instanceof RemoteError) return { ok: false, error: { code: error.code, message: error.message } }
      const message = error instanceof Error ? error.message : String(error)
      const code = errorCodeOf(message)
      return { ok: false, error: { code, message } }
    }
  }

  private dispatchRpc(raw: unknown): unknown {
    const envelope = this.parseEnvelope(raw)
    const device = this.authenticateDevice(envelope)
    const config = this.deps.configStore.getConfig()
    if (!config.enabled) throw new RemoteError('REMOTE_DISABLED')
    switch (envelope.method) {
      case 'hello':
        return this.hello()
      case 'tasks/list':
        return this.listTasks(device, envelope.params)
      case 'tasks/get':
        return this.getTask(device, envelope.params)
      case 'tasks/submit':
        return this.submitTask(device, envelope)
      case 'tasks/cancel':
        return this.cancelTask(device, envelope.params)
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
    if (!this.hasPermission(device, 'submit')) throw new RemoteError('REMOTE_PERMISSION_DENIED', 'submit')
    const params = (envelope.params ?? {}) as Partial<RemoteSubmitParams>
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
    }
    const inputError = validateWorkerTaskInput(candidate)
    if (inputError) throw new RemoteError('REMOTE_INVALID_INPUT', inputError)
    const normalized = normalizeWorkerTaskInput(candidate)
    const contentHash = hashSubmitContent(normalized)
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
    // 首版只接受只读任务：强制 readonly，不接受写模式或更宽权限。
    const task = this.deps.worker.createTask({ ...normalized, mode: 'readonly' })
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
