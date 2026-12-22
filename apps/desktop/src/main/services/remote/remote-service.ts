import { createHash } from 'node:crypto'
import { hostname as systemHostname } from 'node:os'
import {
  REMOTE_LIST_LIMIT_MAX,
  REMOTE_PAIRING_FAILURE_LIMIT,
  REMOTE_PAIRING_REQUEST_TTL_MS,
  REMOTE_PAIRING_TTL_MS,
  REMOTE_NAME_MAX_LENGTH,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RPC_METHODS,
  REMOTE_SUBMIT_MAX_TTL_MS,
  describeError,
  isRemoteInteractionKind,
  isRemoteRpcMethod,
  isRemoteSubmitMode,
  isTerminalWorkerStatus,
  normalizeWorkerTaskInput,
  remoteSigningPayload,
  sanitizeRemoteConfig,
  stableStringify,
  validateWorkerTaskInput,
  type ApprovalPayload,
  type ErrorCode,
  type InteractionRequest,
  type RemoteApprovalItem,
  type RemoteConfigSnapshot,
  type RemoteConversation,
  type RemoteConversationActivity,
  type RemoteConversationGetParams,
  type RemoteConversationListResult,
  type RemoteConversationSend,
  type RemoteConversationTurn,
  type RemoteDevice,
  type RemoteEndpoint,
  type RemoteHelloResult,
  type RemoteInteractionDecision,
  type RemoteInteractionEntry,
  type RemoteInteractionBase,
  type RemoteInteractionKind,
  type RemoteInteractionRespondParams,
  type RemoteInteractionRespondResult,
  type RemoteInteractionResponse,
  type RemoteInteractionsListParams,
  type RemoteNetworkPeer,
  type RemoteNetworkState,
  type RemotePairRequestParams,
  type RemotePairRequestResult,
  type RemotePairStatusParams,
  type RemotePairStatusResult,
  type RemotePairingConfirmInput,
  type RemotePairingQr,
  type RemotePairingRequest,
  type RemoteProfileNames,
  type RemoteProfileUpdateParams,
  type RemoteProjectSummary,
  type RemoteRequestDiagnostic,
  type RemoteRequestEnvelope,
  type RemoteRpcResponse,
  type RemoteSubmitMode,
  type RemoteSubmitParams,
  type RemoteTaskMessageParams,
  type RemoteTaskProgress,
  type RemoteTaskProgressPhase,
  type RemoteTaskProgressStep,
  type ToolStep,
  type WorkerTask,
} from '@nioma/protocol'
import { classifyRemoteApproval } from './remote-approval-policy'
import type { RemoteConfigStore } from './remote-config-store'
import { fingerprintOfPublicKey, isValidDevicePublicKey, verifyDeviceSignature } from './remote-identity'
import type { RemoteInteractionStore } from './remote-interaction-store'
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
  /** 电脑上的所有项目（含之后新增的）；外部接管的可授权项目仍由 Worker 管理。 */
  listProjects(): Array<{ id: string; name: string; root: string }>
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
  runId?: string
  text: string
  thinking: string
  steps: ToolStep[]
  lastDeltaKind?: 'text' | 'thinking'
}

/**
 * 远控适配层到现有交互通道的窄接口：
 * 待处理交互（审批 / 提问 / 方案）经 InteractionBroker 透传给远控适配层，
 * 回应回写同一个交互通道；判定权仍在桌面。
 */
export interface RemoteInteractionPort {
  listPendingInteractions(): InteractionRequest[]
  respondRemoteInteraction(
    interactionId: string,
    response: RemoteInteractionResponse,
    device: { id: string; name: string },
  ): boolean
}

export interface RemoteServiceDeps {
  configStore: RemoteConfigStore
  requests: RemoteRequestStore
  identity: { get(): { fingerprint: string; publicKey: string } }
  worker: RemoteWorkerPort
  /** 远程交互回应幂等表；省略时不做持久去重。 */
  records?: RemoteInteractionStore
  /** 交互通道（InteractionBroker）；未提供时 interactions/* 返回空列表与不可用。 */
  interactions?: RemoteInteractionPort
  conversations?: {
    list(): RemoteConversation[]
    turns(id: string): RemoteConversationTurn[]
    send(input: RemoteConversationSend): Promise<{ sessionId: string; runId: string }>
  }
  sessionExists?: (id: string) => boolean
  /** 进行中 run 的实时快照（RunSnapshotStore.forSession）。 */
  runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
  network?: () => {
    state: RemoteNetworkState
    endpoint?: RemoteEndpoint
    peers?: RemoteNetworkPeer[]
    error?: string
  }
  onRevoked?: (deviceId: string) => void
  /** 默认电脑名称来源；未提供时用系统主机名。 */
  hostname?: () => string
  now?: () => number
  onChanged?: () => void
  onPairRequest?: () => void
}

interface PairingSession {
  qr: RemotePairingQr
  failures: number
}

/** 调试摘要保留的最近请求条数（内存环形）。 */
const DIAGNOSTIC_LIMIT = 50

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
 * 移动远控接入层的本机服务：设备配对、解除绑定、共享项目与对话、交互回应（审批 / 提问 / 方案）。
 *
 * 手机与电脑同为 Nioma 客户端：配对只确认一次设备身份，确认后自动共享电脑上的所有项目
 * （含之后新增的项目）与项目对话；不再按项目或权限位逐个授权，解绑后立即拒绝后续请求。
 * 任务执行复用 WorkerService（窄适配层），文件写入 / 命令执行仍走桌面原有审批策略。
 * 设备身份随请求进入本服务校验（查已配对设备 + 验签），不信任请求体里的 deviceId。
 */
export class RemoteService {
  private pairing: PairingSession | undefined
  private readonly invites = new Map<string, PairingSession>()
  private pending: RemotePairingRequest[] = []
  private readonly now: () => number
  private readonly hostname: () => string
  private readonly recentRequests: RemoteRequestDiagnostic[] = []

  constructor(private readonly deps: RemoteServiceDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.hostname = deps.hostname ?? systemHostname
  }

  getConfig() {
    return this.deps.configStore.getConfig()
  }

  saveConfig(input: unknown): RemoteConfigSnapshot {
    const current = this.getConfig()
    const next = sanitizeRemoteConfig(input)
    // 只切换开关的旧调用不携带 desktopName：保留已经自定义的电脑名称。
    this.deps.configStore.saveConfig(
      !next.desktopName && current.desktopName ? { ...next, desktopName: current.desktopName } : next,
    )
    if (!this.getConfig().enabled) {
      this.invites.clear()
      this.pending = []
      this.pairing = undefined
    }
    this.emitChanged()
    return this.snapshot()
  }

  snapshot(): RemoteConfigSnapshot {
    const config = this.deps.configStore.getConfig()
    const status = this.deps.network?.()
    this.prunePairing()
    const identity = this.deps.identity.get()
    return {
      config,
      running: status?.state === 'online',
      desktopName: this.desktopDisplayName(),
      tailscale: status?.state ?? 'off',
      ...(status?.error ? { error: status.error } : {}),
      identity,
      devices: this.deps.configStore.listDevices(),
      pairing: this.pairing ? { ...this.pairing.qr } : null,
      pendingPairings: this.pending.filter((request) => request.expiresAt > this.now()).map((r) => ({ ...r })),
      endpoints: this.endpoints(),
      peers: status?.peers ?? [],
      diagnostics: { recentRequests: this.recentRequests.map((entry) => ({ ...entry })) },
    }
  }

  private endpoints(): RemoteEndpoint[] {
    const endpoint = this.deps.network?.().endpoint
    return endpoint ? [{ ...endpoint }] : []
  }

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
        device: { id: device.id, name: device.name },
      }
    }
    this.prunePairing()
    if (this.pending.some((request) => request.fingerprint === fingerprint && request.sessionId === sessionId)) {
      return { status: 'pending' }
    }
    return { status: 'expired' }
  }

  /* ------------------------------- 配对 ------------------------------- */

  /** Each selected peer gets its own short-lived challenge, independent of the visible QR. */
  tailnetInvite(): RemotePairingQr {
    this.prunePairing()
    if (this.invites.size >= 16) throw new RemoteError('REMOTE_PAIRING_LOCKED')
    const qr: RemotePairingQr = {
      v: 1, sessionId: 'tn-' + randomNonce(), code: randomCode(), nonce: randomNonce(),
      desktopFingerprint: this.deps.identity.get().fingerprint,
      expiresAt: this.now() + REMOTE_PAIRING_REQUEST_TTL_MS,
    }
    this.invites.set(qr.sessionId, { qr, failures: 0 })
    return qr
  }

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
      endpoints: this.endpoints(),
    }
    this.pairing = { qr, failures: 0 }
    // 新二维码作废旧会话的待确认请求。
    this.pending = this.pending.filter((request) => request.viaTailnet)
    this.emitChanged()
    return this.snapshot()
  }

  cancelPairing(): RemoteConfigSnapshot {
    this.pairing = undefined
    this.pending = this.pending.filter((request) => request.viaTailnet)
    this.emitChanged()
    return this.snapshot()
  }

  /** 手机通过内嵌网络 发起的配对请求（尚未有设备身份，靠一次性配对码 + 新私钥签名证明）。 */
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
    const invite = this.invites.get(input?.sessionId)
    const session = invite ?? (typeof input?.sessionId === 'string' && input.sessionId.startsWith('tn-') ? undefined : this.pairing)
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
    if (invite && this.pending.some((item) => item.sessionId === sessionId && item.fingerprint !== fingerprint)) {
      throw new RemoteError('REMOTE_PAIRING_INVALID')
    }
    const existing = this.pending.find((request) => request.fingerprint === fingerprint && request.sessionId === sessionId)
    if (existing && existing.expiresAt > now) {
      return { requestId: existing.id, status: 'pending_confirmation' }
    }
    const request: RemotePairingRequest = {
      ...(invite ? { viaTailnet: true } : {}),
      id: `rpr-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      sessionId: session.qr.sessionId,
      name,
      publicKey,
      fingerprint,
      requestedAt: now,
      expiresAt: Math.min(session.qr.expiresAt, now + REMOTE_PAIRING_REQUEST_TTL_MS),
    }
    // 一次性二维码会话只保留最新一把设备密钥的待确认请求（同一指纹重试已在上方幂等返回），
    // 避免手机反复重试时桌面待确认列表堆积多条记录。Tailscale 邀请会话保持其他指纹拒绝。
    this.pending = [
      ...this.pending.filter(
        (item) => item.expiresAt > now && (invite || item.sessionId !== sessionId),
      ),
      request,
    ]
    this.emitChanged()
    if (invite) this.deps.onPairRequest?.()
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
    const device: RemoteDevice = {
      id: `rd-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: request.name,
      publicKey: request.publicKey,
      fingerprint: request.fingerprint,
      createdAt: now,
    }
    this.deps.configStore.addDevice(device)
    // 一次性二维码：确认一台设备后作废会话与同会话其他待确认请求。
    if (request.viaTailnet) this.invites.delete(request.sessionId)
    else this.pairing = undefined
    this.pending = this.pending.filter((item) => item.sessionId !== request.sessionId && item.fingerprint !== request.fingerprint)
    this.emitChanged()
    return this.snapshot()
  }

  revokeDevice(deviceId: unknown): RemoteConfigSnapshot {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) throw new RemoteError('REMOTE_INVALID_INPUT', 'deviceId')
    if (!this.deps.configStore.revokeDevice(id)) throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    this.deps.onRevoked?.(id)
    this.emitChanged()
    return this.snapshot()
  }

  /** 从电脑端设置页修改已配对手机的名称；手机在下一次轮询时同步。 */
  renameDevice(deviceId: unknown, name: unknown): RemoteConfigSnapshot {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) throw new RemoteError('REMOTE_INVALID_INPUT', 'deviceId')
    const next = normalizeRemoteName(name, 'deviceName')
    if (!this.deps.configStore.renameDevice(id, next)) throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    this.emitChanged()
    return this.snapshot()
  }

  /* ------------------------------ 远程 RPC ------------------------------ */

  private readonly pendingSends = new Set<string>()

  // 事件只通知有变化。响应始终在重新校验权限后从当前快照生成。
  private sequence = 0
  private readonly revisions = new Map<string, number>()
  private readonly listeners = new Map<string, Set<() => void>>()

  conversationChanged(id: string): void {
    this.revisions.delete(id)
    this.revisions.set(id, ++this.sequence)
    if (this.revisions.size > 512) this.revisions.delete(this.revisions.keys().next().value!)
    for (const wake of this.listeners.get(id) ?? []) wake()
  }

  private cursor(session: RemoteConversation): string {
    return JSON.stringify([this.revisions.get(session.id), session.updatedAt, session.running,
      session.lastRunId, session.pendingInteractionId])
  }

  private async waitForChange(raw: unknown): Promise<void> {
    const envelope = this.parseEnvelope(raw)
    this.authenticateDevice(envelope)
    const { sessionId, cursor } = envelope.params as RemoteConversationGetParams
    const session = this.visibleConversations().find((item) => item.id === sessionId)
    if (!session || cursor !== this.cursor(session)) return
    const listeners = this.listeners.get(sessionId) ?? new Set<() => void>()
    if (listeners.size >= 16) throw new RemoteError('REMOTE_INVALID_INPUT', '会话订阅数已达上限')
    this.listeners.set(sessionId, listeners)
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        listeners.delete(wake)
        if (!listeners.size) this.listeners.delete(sessionId)
        resolve()
      }
      const timer = setTimeout(wake, session.running ? 6000 : 2000)
      listeners.add(wake)
    })
    // 合并同一小段时间里的流式字符，避免每个字都发起一次签名请求。
    if (session.running) await new Promise((resolve) => setTimeout(resolve, 100))
  }

  /** 手机可见的项目对话：电脑上所有仍存在项目里的普通 Agent 会话（含之后新建的）。 */
  private visibleConversations(): RemoteConversation[] {
    if (!this.deps.conversations) return []
    const known = this.projectIds()
    return this.deps.conversations.list().filter((session) => known.has(session.projectId))
  }

  private conversationDetail(params: RemoteConversationGetParams) {
    const session = this.visibleConversations().find((item) => item.id === params?.sessionId)
    const port = this.deps.conversations
    if (!session || !port) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    const cursor = this.cursor(session)
    if (cursor === params.cursor) return { cursor, unchanged: true }
    const live = this.deps.runSnapshot?.(session.id)
    // 该对话当前活动运行里的待处理交互（审批 / 提问 / 方案）。
    const interactions = !session.workerTaskId && live?.runId
      ? this.interactionEntries().filter((entry) => entry.sessionId === session.id && entry.runId === live.runId)
      : []
    const base = { session, cursor, interactions }
    if (!live?.runId) return { ...base, turns: port.turns(session.id) }
    const phase: RemoteConversationActivity['phase'] = interactions.length ? 'waiting_approval'
      : live.steps.some((s) => s.status === 'running') ? 'tool'
      : live.lastDeltaKind === 'thinking' ? 'thinking' : live.lastDeltaKind === 'text' ? 'writing' : 'idle'
    const update = {
      id: live.runId, text: live.text, status: 'running' as const, phase,
      thinking: live.thinking.slice(-12000),
      steps: live.steps.slice(-40).map(({ name, status, durationMs }) => ({ name, status, durationMs })),
    }
    if (params.cursor && params.liveRunId === live.runId) return { ...base, update }
    const turns = port.turns(session.id).map((t) => t.id === live.runId ? { ...t, ...update } : t)
    return { ...base, turns }
  }

  async handleHttpRpc(raw: unknown): Promise<RemoteRpcResponse> {
    const request = raw as Partial<RemoteRequestEnvelope> | null
    if (request?.method === 'sessions/get' && (request.params as RemoteConversationGetParams)?.cursor) {
      try {
        await this.waitForChange(raw)
      } catch (error) {
        if (error instanceof RemoteError) return { ok: false, error: { code: error.code, message: error.message } }
        throw error
      }
    }
    if (request?.method !== 'sessions/send') return this.handleRpc(raw)
    const start = this.now()
    try {
      const envelope = this.parseEnvelope(raw)
      const device = this.authenticateDevice(envelope)
      const port = this.deps.conversations
      if (!port) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
      const { projectId, sessionId, content } = (envelope.params ?? {}) as Partial<RemoteConversationSend>
      if (typeof projectId !== 'string' || !projectId || typeof content !== 'string' ||
          !content.trim() || content.length > 32000 || (sessionId !== undefined &&
          (typeof sessionId !== 'string' || !sessionId))) throw new RemoteError('REMOTE_INVALID_INPUT')
      this.assertProjectKnown(projectId)
      if (Math.abs(start - envelope.issuedAt) > REMOTE_SUBMIT_MAX_TTL_MS) throw new RemoteError('REMOTE_REQUEST_EXPIRED')
      const current = sessionId ? port.list().find((s) => s.id === sessionId) : undefined
      if (sessionId && (!current || current.projectId !== projectId || current.workerTaskId)) {
        throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
      }
      const requestId = 'session:' + envelope.requestId
      const lock = sessionId ?? device.id + ':' + requestId
      if (this.deps.requests.find(device.id, requestId) || this.pendingSends.has(lock)) {
        throw new RemoteError('REMOTE_REQUEST_DUPLICATE')
      }
      if (current?.running) throw new RemoteError('REMOTE_INVALID_INPUT', '请等当前回复结束')
      this.pendingSends.add(lock)
      try {
        const result = await port.send({ projectId, ...(sessionId ? { sessionId } : {}), content: content.trim() })
        this.conversationChanged(result.sessionId)
        this.deps.requests.record({ deviceId: device.id, requestId, projectId, taskId: 'run:' + result.runId,
          contentHash: 'session', createdAt: start, expiresAt: start + REMOTE_SUBMIT_MAX_TTL_MS })
        this.recordDiagnostic({ at: start, method: envelope.method, deviceId: device.id, ok: true, durationMs: this.now() - start })
        return { ok: true, result }
      } finally {
        this.pendingSends.delete(lock)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof RemoteError ? error.code : errorCodeOf(message)
      this.recordDiagnostic({ at: start, method: 'sessions/send', ok: false, errorCode: code, durationMs: this.now() - start })
      return { ok: false, error: { code, message } }
    }
  }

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
        return this.listProjects()
      case 'sessions/list': {
        const result: RemoteConversationListResult = { items: this.visibleConversations() }
        return result
      }
      case 'sessions/get':
        return this.conversationDetail(envelope.params as RemoteConversationGetParams)
      case 'tasks/list':
        return this.listTasks(envelope.params)
      case 'tasks/get':
        return this.getTask(envelope.params)
      case 'tasks/progress':
        return this.taskProgress(envelope.params)
      case 'tasks/message':
        return this.messageTask(envelope.params)
      case 'tasks/submit':
        return this.submitTask(device, envelope)
      case 'tasks/cancel':
        return this.cancelTask(envelope.params)
      case 'interactions/list':
        return this.listInteractions(envelope.params)
      case 'interactions/respond':
        return this.respondInteraction(device, envelope.params)
      case 'profile/get':
        return this.profileNames(device)
      case 'profile/update':
        return this.updateProfileNames(device, envelope.params)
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

  /** 电脑上所有项目 id（含之后新增的）。 */
  private projectIds(): Set<string> {
    return new Set(this.deps.worker.listProjects().map((project) => project.id))
  }

  private desktopDisplayName(): string {
    const custom = this.getConfig().desktopName?.trim()
    if (custom) return custom
    const raw = this.hostname().trim().replace(/\.(local|lan|localdomain)$/i, '')
    const chars = Array.from(raw)
    return chars.slice(0, REMOTE_NAME_MAX_LENGTH).join('') || '我的电脑'
  }

  private profileNames(device: RemoteDevice): RemoteProfileNames {
    return { desktopName: this.desktopDisplayName(), deviceName: device.name }
  }

  /** 手机端修改电脑名称和/或自己的设备名称；只更新传入字段，返回最新名称。 */
  private updateProfileNames(device: RemoteDevice, params: unknown): RemoteProfileNames {
    const input = (params ?? {}) as Partial<RemoteProfileUpdateParams>
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'params')
    }
    const desktopName =
      input.desktopName !== undefined ? normalizeRemoteName(input.desktopName, 'desktopName') : undefined
    const deviceName =
      input.deviceName !== undefined ? normalizeRemoteName(input.deviceName, 'deviceName') : undefined
    if (desktopName !== undefined) {
      this.deps.configStore.saveConfig({ ...this.getConfig(), desktopName })
    }
    if (deviceName !== undefined && !this.deps.configStore.renameDevice(device.id, deviceName)) {
      throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    }
    if (desktopName !== undefined || deviceName !== undefined) this.emitChanged()
    const current = this.deps.configStore.getDevice(device.id)
    return { desktopName: this.desktopDisplayName(), deviceName: current?.name ?? device.name }
  }

  private assertProjectKnown(projectId: string): void {
    if (!this.projectIds().has(projectId)) throw new RemoteError('REMOTE_PROJECT_NOT_ALLOWED')
  }

  private hello(): RemoteHelloResult {
    return {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      methods: [...REMOTE_RPC_METHODS],
      endpoints: this.endpoints(),
      limits: {
        listLimitMax: REMOTE_LIST_LIMIT_MAX,
        submitMaxTtlMs: REMOTE_SUBMIT_MAX_TTL_MS,
      },
    }
  }

  private sessionPresent(task: WorkerTask): boolean {
    // 排队中的任务可能尚未分配会话。已删除会话的任务只保留在本地 Worker 记录中。
    return !task.sessionId || (this.deps.sessionExists?.(task.sessionId) ?? true)
  }

  private visibleTask(id: string): WorkerTask {
    const task = this.deps.worker.getTask(id)
    if (!this.sessionPresent(task)) throw new RemoteError('WORKER_TASK_NOT_FOUND')
    return task
  }

  private listTasks(params: unknown): WorkerTask[] {
    const input = (params ?? {}) as Record<string, unknown>
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    const known = this.projectIds()
    if (projectId && !known.has(projectId)) throw new RemoteError('REMOTE_PROJECT_NOT_ALLOWED')
    const limit =
      typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.min(Math.max(Math.round(input.limit), 1), REMOTE_LIST_LIMIT_MAX)
        : 20
    const tasks = this.deps.worker.listTasks({ ...(projectId ? { projectId } : {}), limit: REMOTE_LIST_LIMIT_MAX })
    return tasks.filter((task) => known.has(task.projectId) && this.sessionPresent(task)).slice(0, limit)
  }

  private getTask(params: unknown): WorkerTask {
    const taskId = this.readTaskId(params)
    const task = this.visibleTask(taskId)
    this.assertProjectKnown(task.projectId)
    return task
  }

  private submitTask(device: RemoteDevice, envelope: RemoteRequestEnvelope): WorkerTask {
    const params = (envelope.params ?? {}) as Partial<RemoteSubmitParams>
    const rawMode = params.mode
    if (rawMode !== undefined && !isRemoteSubmitMode(rawMode)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'mode')
    }
    const mode: RemoteSubmitMode = rawMode === 'write' ? 'write' : 'readonly'
    if (typeof params.requestId !== 'string' || !params.requestId.trim()) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'requestId')
    }
    if (params.requestId !== envelope.requestId) {
      throw new RemoteError('REMOTE_INVALID_INPUT', '信封与提交的 requestId 不一致')
    }
    if (typeof params.projectId !== 'string' || !params.projectId) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'projectId')
    }
    this.assertProjectKnown(params.projectId)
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
      return this.visibleTask(existing.taskId)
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

  private cancelTask(params: unknown): WorkerTask {
    const taskId = this.readTaskId(params)
    const task = this.visibleTask(taskId)
    this.assertProjectKnown(task.projectId)
    return this.deps.worker.cancelTask(taskId)
  }

  /** 当前进行中任务的实时进度；没有进行中的 run（排队/终态）返回 null。 */
  private taskProgress(params: unknown): RemoteTaskProgress | null {
    const taskId = this.readTaskId(params)
    const task = this.visibleTask(taskId)
    this.assertProjectKnown(task.projectId)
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

  /** 向任务追加消息：复用 WorkerService.sendMessage；已配对设备与桌面同权。 */
  private messageTask(params: unknown): WorkerTask {
    const input = (params ?? {}) as Partial<RemoteTaskMessageParams>
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!taskId) throw new RemoteError('REMOTE_INVALID_INPUT', 'taskId')
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!content) throw new RemoteError('REMOTE_INVALID_INPUT', '消息内容不能为空')
    const task = this.visibleTask(taskId)
    this.assertProjectKnown(task.projectId)
    return this.deps.worker.sendMessage(taskId, content)
  }

  private listProjects(): RemoteProjectSummary[] {
    return this.deps.worker.listProjects().map((project) => ({ id: project.id, name: project.name }))
  }

  private classifyFor(interactionId: string, approval: ApprovalPayload): RemoteApprovalItem {
    const targetPath = targetPathOfApproval(approval)
    return classifyRemoteApproval({
      id: interactionId,
      ruleId: approval.rule.id,
      ruleTitle: approval.rule.title,
      ...(approval.command ? { command: approval.command } : {}),
      ...(approval.cwd ? { cwd: approval.cwd } : {}),
      ...(targetPath ? { targetPath } : {}),
    })
  }

  /** 当前所有待处理交互（审批 / 提问 / 方案）：按桌面交互通道的实时列表生成。 */
  private interactionEntries(): RemoteInteractionEntry[] {
    const port = this.deps.interactions
    if (!port) return []
    const now = this.now()
    const known = this.projectIds()
    const sessions = new Map(
      (this.deps.conversations?.list() ?? []).map((session) => [session.id, session] as const),
    )
    const entries: RemoteInteractionEntry[] = []
    for (const request of port.listPendingInteractions()) {
      const payload = request.kind === 'approval' ? request.approval
        : request.kind === 'plan' ? request.plan : request.askUser
      const expiresAt = typeof payload.expiresAt === 'number' ? payload.expiresAt : now + payload.timeoutMs
      if (expiresAt <= now) continue
      const task = this.deps.worker.findTaskByRunId(payload.runId)
      let base: RemoteInteractionBase
      if (task) {
        // Worker 任务交互：任务未结束、会话仍存在、项目仍存在时才可见。
        if (isTerminalWorkerStatus(task.status) || !this.sessionPresent(task) || !known.has(task.projectId)) continue
        base = {
          id: request.interactionId,
          kind: request.kind,
          sessionId: payload.sessionId,
          runId: payload.runId,
          projectId: task.projectId,
          expiresAt,
          taskId: task.id,
          taskTitle: task.input.title,
        }
      } else {
        const session = sessions.get(payload.sessionId)
        if (!session || session.workerTaskId || !known.has(session.projectId)) continue
        base = {
          id: request.interactionId,
          kind: request.kind,
          sessionId: payload.sessionId,
          runId: payload.runId,
          projectId: session.projectId,
          expiresAt,
        }
      }
      entries.push(this.buildInteraction(base, request))
    }
    return entries.sort((a, b) => a.expiresAt - b.expiresAt)
  }

  private buildInteraction(base: RemoteInteractionBase, request: InteractionRequest): RemoteInteractionEntry {
    if (request.kind === 'approval') {
      const approval = request.approval
      const item = this.classifyFor(request.interactionId, approval)
      return {
        ...base,
        ...item,
        kind: 'approval',
        ...(approval.toolName ? { toolName: approval.toolName } : {}),
        ...(approval.preview.length > 0 ? { preview: approval.preview.slice(0, 8) } : {}),
      }
    }
    if (request.kind === 'ask_user') {
      return {
        ...base,
        kind: 'ask_user',
        questions: request.askUser.questions.map((question) => ({ ...question })),
      }
    }
    const plan = request.plan
    return {
      ...base,
      kind: 'plan',
      goal: plan.goal,
      steps: [...plan.steps],
      scope: [...plan.scope],
      verification: [...plan.verification],
      ...(plan.risks && plan.risks.length > 0 ? { risks: [...plan.risks] } : {}),
    }
  }

  /** 待处理交互列表（`interactions/list`）：电脑上所有项目与对话，不再按设备授权过滤。 */
  private listInteractions(params: unknown): RemoteInteractionEntry[] {
    const input = (params ?? {}) as Partial<RemoteInteractionsListParams>
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    const taskId = typeof input.taskId === 'string' && input.taskId ? input.taskId : undefined
    const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : undefined
    if (projectId) this.assertProjectKnown(projectId)
    return this.interactionEntries().filter(
      (entry) =>
        (!projectId || entry.projectId === projectId) &&
        (!taskId || entry.taskId === taskId) &&
        (!sessionId || entry.sessionId === sessionId),
    )
  }

  /**
   * 远程交互回应（审批 / 提问 / 方案）：判定权仍在桌面。
   *
   * - 同一设备重复提交同一回应：返回桌面当时接受的原结果（幂等）；
   * - 项已失效 / 已由另一端处理：accepted=false, reason=stale，尽量带上当前任务状态；
   * - 桌面策略禁止的审批项（denied）不提供任何决议：抛 REMOTE_APPROVAL_NOT_ALLOWED；
   * - 通过后回写现有 InteractionBroker，来源记为 remote + 设备名。
   */
  private respondInteraction(device: RemoteDevice, params: unknown): RemoteInteractionRespondResult {
    const input = (params ?? {}) as Partial<RemoteInteractionRespondParams>
    const interactionId = typeof input.interactionId === 'string' ? input.interactionId.trim() : ''
    if (!interactionId) throw new RemoteError('REMOTE_INVALID_INPUT', 'interactionId')
    if (!isRemoteInteractionKind(input.kind)) throw new RemoteError('REMOTE_INVALID_INPUT', 'kind')
    const kind = input.kind
    const rawDecision = input.decision
    const feedback = typeof input.feedback === 'string' && input.feedback.trim()
      ? input.feedback.trim().slice(0, 1000)
      : undefined

    let response: RemoteInteractionResponse
    if (kind === 'approval') {
      if (rawDecision !== 'approve' && rawDecision !== 'deny') {
        throw new RemoteError('REMOTE_INVALID_INPUT', 'decision')
      }
      response = { kind, decision: rawDecision }
    } else if (kind === 'plan') {
      if (rawDecision !== 'approve' && rawDecision !== 'reject') {
        throw new RemoteError('REMOTE_INVALID_INPUT', 'decision')
      }
      response = { kind, decision: rawDecision, ...(feedback ? { feedback } : {}) }
    } else {
      const rows = input.answers
      if (
        !Array.isArray(rows) ||
        rows.length > 50 ||
        !rows.every(
          (row) => Array.isArray(row) && row.length <= 50 && row.every((item) => typeof item === 'string'),
        )
      ) {
        throw new RemoteError('REMOTE_INVALID_INPUT', 'answers')
      }
      response = { kind, answers: rows.map((row) => row.map((item) => item.slice(0, 2000))) }
    }
    const decision: RemoteInteractionDecision | undefined =
      response.kind === 'approval' || response.kind === 'plan' ? response.decision : undefined
    const responseHash = this.hashResponse(response)
    const stale = (taskId?: string): RemoteInteractionRespondResult => {
      const taskStatus = taskId ? this.tryTaskStatus(taskId) : undefined
      return {
        interactionId,
        kind,
        ...(decision ? { decision } : {}),
        accepted: false,
        reason: 'stale',
        ...(taskId ? { taskId } : {}),
        ...(taskStatus ? { taskStatus } : {}),
      }
    }

    const stored = this.deps.records?.find(device.id, interactionId)
    if (stored) {
      if (stored.responseHash === responseHash) return { ...stored.result }
      return stale(stored.result.taskId)
    }
    const entry = this.interactionEntries().find((item) => item.id === interactionId)
    if (!entry) return stale()
    if (entry.kind !== kind) throw new RemoteError('REMOTE_INVALID_INPUT', 'kind')
    if (entry.expiresAt <= this.now()) return stale(entry.taskId)
    if (entry.taskId) {
      // Worker 任务交互不绑定会话；带上 sessionId 的回应视为过期操作。
      if (input.sessionId !== undefined) return stale(entry.taskId)
    } else {
      // 对话交互必须绑定会话与当前活动运行，防止旧会话的交互被迟到回应。
      const session = input.sessionId !== undefined
        ? this.visibleConversations().find((item) => item.id === input.sessionId)
        : undefined
      const live = input.sessionId !== undefined ? this.deps.runSnapshot?.(input.sessionId)?.runId : undefined
      if (!session || session.workerTaskId || input.sessionId !== entry.sessionId || live !== entry.runId) {
        return stale()
      }
    }
    if (entry.kind === 'approval') {
      const allowed =
        response.kind === 'approval' && response.decision === 'approve'
          ? entry.canApprove
          : entry.canReject
      if (!allowed) throw new RemoteError('REMOTE_APPROVAL_NOT_ALLOWED', entry.note)
    }
    const accepted = this.deps.interactions?.respondRemoteInteraction(interactionId, response, {
      id: device.id,
      name: device.name,
    }) === true
    if (!accepted) return stale(entry.taskId)
    if (!entry.taskId) this.conversationChanged(entry.sessionId)
    const taskStatus = entry.taskId ? this.tryTaskStatus(entry.taskId) : undefined
    const result: RemoteInteractionRespondResult = {
      interactionId,
      kind,
      ...(decision ? { decision } : {}),
      accepted: true,
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(taskStatus ? { taskStatus } : {}),
    }
    this.deps.records?.record({ deviceId: device.id, interactionId, responseHash, result, at: this.now() })
    return result
  }

  private hashResponse(response: RemoteInteractionResponse): string {
    return createHash('sha256').update(stableStringify(response)).digest('base64url')
  }

  private tryGetTask(taskId: string): WorkerTask | undefined {
    try {
      return this.visibleTask(taskId)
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
    for (const [id, session] of this.invites) {
      if (session.qr.expiresAt <= now) this.invites.delete(id)
    }
    if (this.pairing && this.pairing.qr.expiresAt <= now) this.pairing = undefined
    this.pending = this.pending.filter((request) => request.expiresAt > now)
  }

  private emitChanged(): void {
    this.deps.onChanged?.()
  }
}

function normalizeRemoteName(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new RemoteError('REMOTE_INVALID_INPUT', field)
  const name = value.trim()
  const length = Array.from(name).length
  if (length === 0 || length > REMOTE_NAME_MAX_LENGTH) {
    throw new RemoteError('REMOTE_INVALID_INPUT', `${field} 需为 1-${REMOTE_NAME_MAX_LENGTH} 个字符`)
  }
  return name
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
