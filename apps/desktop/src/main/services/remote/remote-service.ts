import { createHash } from 'node:crypto'
import { hostname as systemHostname } from 'node:os'
import {
  REMOTE_ATTACHMENT_LIMITS,
  REMOTE_CAPABILITIES,
  REMOTE_LIST_LIMIT_MAX,
  REMOTE_PAIRING_FAILURE_LIMIT,
  REMOTE_PAIRING_REQUEST_TTL_MS,
  REMOTE_PAIRING_TTL_MS,
  REMOTE_NAME_MAX_LENGTH,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RPC_METHODS,
  REMOTE_SUBMIT_MAX_TTL_MS,
  isRemoteInteractionKind,
  isRemoteRpcMethod,
  isRemoteSubmitMode,
  isTerminalWorkerStatus,
  normalizeWorkerTaskInput,
  remoteSigningPayload,
  sanitizeRemoteConfig,
  sanitizeWorkerSourceLabel,
  stableStringify,
  validateWorkerTaskInput,
  type ApprovalPayload,
  type InteractionRequest,
  type RemoteApprovalItem,
  type RemoteAttachmentAbortResult,
  type RemoteAttachmentReadParams,
  type AttachmentInfo,
  type RemoteAttachmentBeginResult,
  type RemoteAttachmentChunkResult,
  type RemoteAttachmentFinishResult,
  type RemoteChangeOperation,
  type RemoteChangesGetResult,
  type RemoteChangesListResult,
  type RemoteConfigSnapshot,
  type RemoteConversation,
  type RemoteConversationActivity,
  type RemoteConversationGetParams,
  type RemoteConversationListParams,
  type RemoteConversationListResult,
  type RemoteModelOption,
  type RemoteModelsListResult,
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
  type RemoteRelayStatus,
  type RemotePairingQr,
  type RemotePairingRequest,
  type RemoteProfileNames,
  type RemoteProfileUpdateParams,
  type RemoteProjectRenameParams,
  type RemoteProjectSummary,
  type RemoteSessionArchiveParams,
  type RemoteSessionRemoveResult,
  type RemoteSessionRenameParams,
  type RemoteSessionRenameResult,
  type RemoteSessionEnqueueParams,
  type RemoteSessionEnqueueResult,
  type RemoteSessionSearchParams,
  type RemoteSessionSearchResult,
  type RemoteSessionSetModelParams,
  type RemoteSessionSetAutoModeParams,
  type RemoteSessionSetTaskStatusParams,
  type RemoteSessionSetTaskStatusResult,
  type RemoteSessionTaskItem,
  type RemoteSessionSetToolsParams,
  type RemoteSessionStarParams,
  type RemoteSessionStopParams,
  type RemoteSessionStopResult,
  type SessionScope,
  type SessionTaskItem,
  type SessionTaskStatus,
  type SessionToolMode,
  type RemoteRequestDiagnostic,
  type RemoteRequestEnvelope,
  type RemoteRpcResponse,
  type RemoteSubmitMode,
  type RemoteSubmitParams,
  type RemoteTaskMessageParams,
  type RemoteTaskProgress,
  type RemoteTaskProgressPhase,
  type RemoteTaskProgressStep,
  type RemoteTurnChangeItem,
  type RemoteVerificationItem,
  type RemoteVerificationStatus,
  type ChangedFile,
  type ToolStep,
  type WorkerTask,
} from '@nioma/protocol'
import { classifyRemoteApproval } from './remote-approval-policy'
import type { RemoteConfigStore } from './remote-config-store'
import { fingerprintOfPublicKey, isValidDevicePublicKey, publicKeyHex, verifyDeviceSignature } from './remote-identity'
import type { RemoteInteractionStore } from './remote-interaction-store'
import type { RemoteRequestStore } from './remote-request-store'
import { RemoteError } from './remote-error'
import { toRemoteConversationSteps } from './remote-steps'
import type { RemoteAttachmentStore } from './remote-attachments'

export { RemoteError } from './remote-error'

export interface RemoteWorkerPort {
  /** 电脑上的所有项目（含之后新增的）；外部接管的可授权项目仍由 Worker 管理。 */
  listProjects(): Array<{ id: string; name: string; root: string }>
  listTasks(filter?: { status?: string; projectId?: string; limit?: number }): WorkerTask[]
  getTask(taskId: string): WorkerTask
  /** 按运行 id 找外部任务（审批项只带 runId，不带 taskId）。 */
  findTaskByRunId(runId: string): WorkerTask | undefined
  createTask(input: unknown, sourceLabel?: string): WorkerTask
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

/** 某一轮保存的改动与工具步骤（来自会话日志的轮次记录）。 */
export interface RemoteTurnDetail {
  attachments?: AttachmentInfo[]
  status: 'done' | 'failed' | 'stopped' | 'interrupted' | 'running'
  /** 桌面保存的改动（绝对路径；相对路径由本服务换算）。 */
  changes: ChangedFile[]
  /** 本轮工具步骤（包含「自动验收」命令记录）。 */
  steps: ToolStep[]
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

/** 仅电脑可处理的事项（目录授权请求）：手机只展示「请在电脑端确认」与停止。 */
export interface RemoteHostConfirm {
  id: string
  sessionId: string
  runId: string
  /** 事项类别（不含目录路径、命令参数或凭据）。 */
  title: string
  expiresAt: number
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
    /** 某一轮保存的改动与步骤（按轮次记录）；没有该轮记录时返回 undefined。 */
    turnDetail?(sessionId: string, turnId: string): RemoteTurnDetail | undefined
  }
  /**
   * 通用会话工具开关：与桌面 `session:setTools` 同一套服务（主进程重新校验空闲状态）。
   * 未提供时 `sessions/setTools` 不声明。
   */
  setSessionTools?: (
    sessionId: string,
    tools: SessionToolMode,
    options: { expectedTools?: SessionToolMode },
  ) => unknown
  /** 当前会话的步骤计划（与桌面 SessionTaskPanel 同一份存储）。 */
  sessionTasks?: {
    list(sessionId: string): SessionTaskItem[]
    /** 用户手动切换完成状态（调用方需已校验空闲与期望状态）。 */
    setStatus(sessionId: string, taskId: string, status: 'pending' | 'completed'): SessionTaskItem
  }
  /** 项目会话现在是否开启完全自动模式（InteractionBroker.isAutoMode）。 */
  isSessionAutoMode?: (sessionId: string) => boolean
  /**
   * 切换项目会话的完全自动模式（InteractionBroker.setAutoMode）；返回开关后的状态。
   * 未提供时 `sessions/setAutoMode` 不声明。
   */
  setSessionAutoMode?: (sessionId: string, enabled: boolean) => boolean
  /** 停止普通会话的当前轮次（sessionId + runId 精确匹配）；返回是否真的发起了停止。 */
  stopSession?: (sessionId: string, runId: string) => boolean
  /** 当前可用模型列表（只含渠道/模型展示信息，不含 Key 与完整配置）。 */
  models?: () => RemoteModelOption[]
  /** 切换会话绑定的模型：只改指定会话，不动全局默认，也不改工具开关。 */
  setSessionModel?: (
    sessionId: string,
    channelId: string,
    modelId: string,
    options: { expectedChannelId?: string; expectedModelId?: string },
  ) => unknown
  /** 等待电脑端处理的目录授权请求（只作展示，不允许远程回应）。 */
  hostConfirms?: () => RemoteHostConfirm[]
  /**
   * 检索电脑上的会话标题与已落盘正文（范围、项目、归档过滤后分页）。
   * 可返回 Promise：电脑端优先走搜索索引，失败时自行回退扫描。
   */
  searchSessions?: (input: {
    query: string
    scope?: SessionScope
    projectId?: string
    archived: 'active' | 'archived' | 'all'
    includeGeneral: boolean
    offset: number
    limit: number
  }) => RemoteSessionSearchResult | Promise<RemoteSessionSearchResult>
  /** 会话排队（桌面与手机共用；主进程唯一调度）。 */
  turnQueue?: {
    snapshot(sessionId: string): {
      items: Array<{ id: string; text: string }>
      paused: boolean
      sending: boolean
    }
    enqueue(
      sessionId: string,
      text: string,
      requestId: string,
    ): { queueId: string; position: number; status: 'queued' | 'sending' | 'sent' | 'removed' }
  }
  /** 远程附件上传临时存储；未提供时不上报 attachments 能力。 */
  attachments?: RemoteAttachmentStore
  /**
   * 远程改名（已配对设备与电脑同权）：只改显示名，对话内容、顺序与归档都不变。
   * 未提供时对应 RPC 在 hello 里不声明，调用返回 REMOTE_METHOD_UNKNOWN。
   */
  renameSession?: (sessionId: string, title: string) => { id: string; title: string }
  renameProject?: (projectId: string, name: string) => { id: string; name: string }
  /** 星标 / 归档 / 删除（与桌面侧栏同一套存储操作）；未提供时对应 RPC 不声明。 */
  setSessionStarred?: (sessionId: string, starred: boolean) => unknown
  setSessionArchived?: (sessionId: string, archived: boolean) => unknown
  removeSession?: (sessionId: string) => { removed: string[] }
  sessionExists?: (id: string) => boolean
  /** 进行中 run 的实时快照（RunSnapshotStore.forSession）。 */
  runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
  network?: () => {
    state: RemoteNetworkState
    endpoint?: RemoteEndpoint
    peers?: RemoteNetworkPeer[]
    relays?: RemoteRelayStatus[]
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
      network: status?.state ?? 'off',
      ...(status?.error ? { error: status.error } : {}),
      identity,
      devices: this.deps.configStore.listDevices(),
      pairing: this.pairing ? { ...this.pairing.qr } : null,
      pendingPairings: this.pending.filter((request) => request.expiresAt > this.now()).map((r) => ({ ...r })),
      endpoints: this.endpoints(),
      peers: status?.peers ?? [],
      relays: status?.relays ?? [],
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
    this.pending = []
    this.emitChanged()
    return this.snapshot()
  }

  cancelPairing(): RemoteConfigSnapshot {
    this.pairing = undefined
    this.pending = []
    this.emitChanged()
    return this.snapshot()
  }

  /** 手机通过内嵌网络 发起的配对请求（尚未有设备身份，靠一次性配对码 + 新私钥签名证明）。 */
  submitPairRequest(input: RemotePairRequestParams, peerId?: string): RemotePairRequestResult {
    const startedAt = this.now()
    const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 60) : ''
    try {
      const result = this.submitPairRequestInternal(input, peerId)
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

  private submitPairRequestInternal(input: RemotePairRequestParams, peerId?: string): RemotePairRequestResult {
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
    // 配对请求的设备公钥必须就是发起连接的 iroh EndpointId，避免冒用他人公钥登记。
    if (peerId && isValidDevicePublicKey(publicKey) && publicKeyHex(publicKey) !== peerId.toLowerCase()) {
      throw new RemoteError('REMOTE_DEVICE_MISMATCH')
    }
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
    const existing = this.pending.find((request) => request.fingerprint === fingerprint && request.sessionId === sessionId)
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
    // 一次性二维码会话只保留最新一把设备密钥的待确认请求（同一指纹重试已在上方幂等返回），
    // 避免手机反复重试时桌面待确认列表堆积多条记录。
    this.pending = [
      ...this.pending.filter((item) => item.expiresAt > now && item.sessionId !== sessionId),
      request,
    ]
    this.emitChanged()
    this.deps.onPairRequest?.()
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
    this.pairing = undefined
    this.pending = this.pending.filter((item) => item.sessionId !== request.sessionId && item.fingerprint !== request.fingerprint)
    this.emitChanged()
    return this.snapshot()
  }

  revokeDevice(deviceId: unknown): RemoteConfigSnapshot {
    const id = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!id) throw new RemoteError('REMOTE_INVALID_INPUT', 'deviceId')
    if (!this.deps.configStore.revokeDevice(id)) throw new RemoteError('REMOTE_DEVICE_UNKNOWN')
    this.deps.attachments?.revoke(id)
    this.deps.onRevoked?.(id)
    this.emitChanged()
    return this.snapshot()
  }

  /** 已登记设备的显示名称；未登记返回 undefined（网络层显示在线对端用）。 */
  deviceNameById(deviceId: string): string | undefined {
    return this.deps.configStore.getDevice(deviceId)?.name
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
    // 变化标识覆盖范围、工具开关、锁定状态、待处理状态、活跃轮次与排队：
    // 手机或电脑任一端切换后，不需要再发消息也能刷新。
    const queue = this.deps.turnQueue?.snapshot(session.id)
    const tasks = this.deps.sessionTasks?.list(session.id)
    const taskFingerprint = tasks
      ? createHash('sha256')
          .update(JSON.stringify(tasks.map((item) => [item.id, item.status, item.order, item.text, item.blockReason ?? ''])))
          .digest('hex')
          .slice(0, 16)
      : null
    return JSON.stringify([this.revisions.get(session.id), session.updatedAt, session.running,
      session.lastRunId, session.pendingInteractionId, session.scope, session.tools,
      session.autoMode ?? false,
      session.toolsLocked ?? false, session.toolsLockedReason ?? '', session.activeRunId ?? '',
      session.channelId ?? '', session.modelId ?? '', taskFingerprint,
      queue ? [queue.items.map((item) => item.id), queue.paused, queue.sending] : null])
  }

  private async waitForChange(raw: unknown, peerId?: string): Promise<void> {
    const envelope = this.parseEnvelope(raw)
    this.authenticateDevice(envelope, peerId)
    const params = envelope.params as RemoteConversationGetParams
    const { sessionId, cursor } = params
    const session = this.visibleConversations(params?.includeGeneral === true).find((item) => item.id === sessionId)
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

  /**
   * 手机可见的对话：电脑上所有仍存在项目里的普通 Agent 会话（含之后新建的）。
   * 通用会话（Chat）只在请求显式 `includeGeneral` 时加入；旧手机不传，保持旧范围。
   */
  private visibleConversations(includeGeneral = false): RemoteConversation[] {
    if (!this.deps.conversations) return []
    const known = this.projectIds()
    return this.deps.conversations.list().filter((session) => {
      if (session.scope === 'general') {
        // 通用会话必须没有项目；矛盾组合直接排除。
        return includeGeneral && session.projectId === ''
      }
      return known.has(session.projectId)
    })
  }

  private conversationDetail(params: RemoteConversationGetParams) {
    const includeGeneral = params?.includeGeneral === true
    const session = this.visibleConversations(includeGeneral).find((item) => item.id === params?.sessionId)
    const port = this.deps.conversations
    if (!session || !port) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    const cursor = this.cursor(session)
    if (cursor === params.cursor) return { cursor, unchanged: true }
    const live = this.deps.runSnapshot?.(session.id)
    // 该对话当前活动运行里的待处理交互（审批 / 提问 / 方案）。
    const interactions = !session.workerTaskId && live?.runId
      ? this.interactionEntries().filter((entry) => entry.sessionId === session.id && entry.runId === live.runId)
      : []
    const queue = this.deps.turnQueue?.snapshot(session.id)
    const remoteQueue = queue
      ? {
          paused: queue.paused,
          items: queue.items.map((item, index) => ({
            id: item.id,
            text: item.text,
            status: (queue.sending && index === 0 ? 'sending' : 'queued') as 'queued' | 'sending',
          })),
        }
      : undefined
    const base = {
      session,
      cursor,
      interactions,
      ...(remoteQueue ? { queue: remoteQueue } : {}),
      ...(this.deps.sessionTasks ? { tasks: this.sessionTasksOf(session) } : {}),
    }
    if (!live?.runId) return { ...base, turns: port.turns(session.id) }
    const phase: RemoteConversationActivity['phase'] = interactions.length ? 'waiting_approval'
      : live.steps.some((s) => s.status === 'running') ? 'tool'
      : live.lastDeltaKind === 'thinking' ? 'thinking' : live.lastDeltaKind === 'text' ? 'writing' : 'idle'
    const update = {
      id: live.runId, text: live.text, status: 'running' as const, phase,
      thinking: live.thinking.slice(-12000),
      steps: toRemoteConversationSteps(live.steps),
    }
    if (params.cursor && params.liveRunId === live.runId) return { ...base, update }
    const turns = port.turns(session.id).map((t) => t.id === live.runId ? { ...t, ...update } : t)
    return { ...base, turns }
  }

  async handleHttpRpc(raw: unknown, peerId?: string): Promise<RemoteRpcResponse> {
    const request = raw as Partial<RemoteRequestEnvelope> | null
    if (request?.method === 'sessions/get' && (request.params as RemoteConversationGetParams)?.cursor) {
      try {
        await this.waitForChange(raw, peerId)
      } catch (error) {
        if (error instanceof RemoteError) return { ok: false, error: { code: error.code, message: error.message } }
        throw error
      }
    }
    if (request?.method === 'sessions/search') return this.handleSearchRpc(raw, peerId)
    if (request?.method !== 'sessions/send') return this.handleRpc(raw, peerId)
    const start = this.now()
    try {
      const envelope = this.parseEnvelope(raw)
      const device = this.authenticateDevice(envelope, peerId)
      const port = this.deps.conversations
      if (!port) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
      const { projectId, sessionId, content, attachmentIds, draftId, scope, tools, channelId, modelId } =
        (envelope.params ?? {}) as Partial<RemoteConversationSend>
      if (typeof content !== 'string' || !content.trim() || content.length > 32000 ||
          (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId)) ||
          (draftId !== undefined && (typeof draftId !== 'string' || !draftId)) ||
          (projectId !== undefined && typeof projectId !== 'string') ||
          (scope !== undefined && scope !== 'general' && scope !== 'project') ||
          (tools !== undefined && tools !== 'auto' && tools !== 'off') ||
          (channelId !== undefined && (typeof channelId !== 'string' || !channelId)) ||
          (modelId !== undefined && (typeof modelId !== 'string' || !modelId))) {
        throw new RemoteError('REMOTE_INVALID_INPUT')
      }
      // 缺省 scope 的旧请求按原项目逻辑处理；通用会话必须显式声明 scope=general。
      const requestedScope: SessionScope = scope ?? 'project'
      const project = typeof projectId === 'string' ? projectId : ''
      if (requestedScope === 'general') {
        // 新建通用会话不分配虚拟项目，也不回退到第一个项目。
        if (project) throw new RemoteError('SCOPE_INVALID', '通用会话不能绑定项目')
      } else {
        if (!project) throw new RemoteError('REMOTE_INVALID_INPUT', 'projectId')
        this.assertProjectKnown(project)
      }
      if (Math.abs(start - envelope.issuedAt) > REMOTE_SUBMIT_MAX_TTL_MS) throw new RemoteError('REMOTE_REQUEST_EXPIRED')
      const current = sessionId
        ? this.visibleConversations(true).find((s) => s.id === sessionId)
        : undefined
      if (sessionId) {
        if (!current || current.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
        const currentScope = current.scope ?? 'project'
        // 不能用 send 把已有会话换成另一个范围，也不能用 tools 改已有会话的开关。
        if (currentScope !== requestedScope) throw new RemoteError('SCOPE_INVALID')
        if (requestedScope === 'project' && current.projectId !== project) {
          throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
        }
        if (requestedScope === 'general' && tools !== undefined && tools !== (current.tools ?? 'auto')) {
          throw new RemoteError('SCOPE_INVALID', '工具开关请使用 sessions/setTools')
        }
        if (
          (channelId !== undefined && channelId !== current.channelId) ||
          (modelId !== undefined && modelId !== current.modelId)
        ) {
          throw new RemoteError('SCOPE_INVALID', '模型请使用 sessions/setModel 切换')
        }
      }
      // 新建会话时选择的模型必须仍可用：下架/失效时明确报错刷新，不静默换成别的模型。
      let initialModel: { channelId?: string; modelId?: string } = {}
      if (!sessionId && (channelId !== undefined || modelId !== undefined)) {
        const option = this.availableModels().find(
          (item) => item.channelId === channelId && item.modelId === modelId,
        )
        if (!option || !option.available) throw new RemoteError('REMOTE_STATE_CHANGED', '所选模型已不可用，请刷新后重试')
        initialModel = { channelId: option.channelId, modelId: option.modelId }
      }
      const hasAttachments = attachmentIds !== undefined && attachmentIds !== null &&
        !(Array.isArray(attachmentIds) && attachmentIds.length === 0)
      if (requestedScope === 'general' && hasAttachments) {
        // 首版明确不支持通用会话上传：不借用当前项目的上传链路。
        throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '通用会话暂不支持上传附件')
      }
      let resolvedAttachmentIds: string[] = []
      if (hasAttachments) {
        const store = this.deps.attachments
        if (!store) throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '电脑端不支持发送附件')
        resolvedAttachmentIds = sessionId
          ? store.assertSessionAttachments(sessionId, attachmentIds)
          : store.assertDraftAttachments(device.id, draftId, attachmentIds)
      }
      const trimmed = content.trim()
      const newGeneralTools = requestedScope === 'general' && !sessionId ? tools ?? 'auto' : undefined
      const contentHash = hashSessionSend({
        projectId: project,
        sessionId: sessionId ?? null,
        content: trimmed,
        attachmentIds: resolvedAttachmentIds,
        ...(requestedScope === 'general' ? { scope: requestedScope } : {}),
        ...(newGeneralTools ? { tools: newGeneralTools } : {}),
        ...(initialModel.channelId ? { channelId: initialModel.channelId } : {}),
        ...(initialModel.modelId ? { modelId: initialModel.modelId } : {}),
      })
      const requestId = 'session:' + envelope.requestId
      const lock = sessionId ?? device.id + ':' + requestId
      const existing = this.deps.requests.find(device.id, requestId)
      if (existing) {
        // 发送超时后的重试：同请求标识 + 同内容（含附件列表）返回原结果；不一致才拒绝。
        if (existing.contentHash === contentHash && existing.sessionId && existing.taskId.startsWith('run:')) {
          return { ok: true, result: { sessionId: existing.sessionId, runId: existing.taskId.slice(4) } }
        }
        throw new RemoteError('REMOTE_REQUEST_DUPLICATE')
      }
      if (this.pendingSends.has(lock)) throw new RemoteError('REMOTE_REQUEST_DUPLICATE')
      if (current?.running) throw new RemoteError('SESSION_BUSY', '请等当前回复结束')
      this.pendingSends.add(lock)
      try {
        const result = await port.send({
          ...(project ? { projectId: project } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(requestedScope === 'general' ? { scope: 'general' as const } : {}),
          ...(newGeneralTools ? { tools: newGeneralTools } : {}),
          content: trimmed,
          ...(resolvedAttachmentIds.length
            ? { attachmentIds: resolvedAttachmentIds, ...(draftId ? { draftId } : {}) }
            : {}),
        })
        this.conversationChanged(result.sessionId)
        this.deps.requests.record({ deviceId: device.id, requestId, projectId: project, taskId: 'run:' + result.runId,
          contentHash, sessionId: result.sessionId, createdAt: start, expiresAt: start + REMOTE_SUBMIT_MAX_TTL_MS })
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

  handleRpc(raw: unknown, peerId?: string): RemoteRpcResponse {
    const startedAt = this.now()
    const input = (raw ?? {}) as Record<string, unknown>
    const method = typeof input.method === 'string' ? input.method.slice(0, 64) : 'unknown'
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.slice(0, 128) : undefined
    const device = deviceId ? { deviceId, ...this.deviceNameOf(deviceId) } : {}
    try {
      const result = this.dispatchRpc(raw, peerId)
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

  private dispatchRpc(raw: unknown, peerId?: string): unknown {
    const envelope = this.parseEnvelope(raw)
    const device = this.authenticateDevice(envelope, peerId)
    const config = this.deps.configStore.getConfig()
    if (!config.enabled) throw new RemoteError('REMOTE_DISABLED')
    switch (envelope.method) {
      case 'hello':
        return this.hello()
      case 'projects/list':
        return this.listProjects()
      case 'projects/rename':
        return this.renameProject(envelope.params)
      case 'sessions/list': {
        const input = (envelope.params ?? {}) as Partial<RemoteConversationListParams>
        const result: RemoteConversationListResult = {
          items: this.visibleConversations(input.includeGeneral === true),
        }
        return result
      }
      case 'sessions/get':
        return this.conversationDetail(envelope.params as RemoteConversationGetParams)
      case 'models/list':
        return this.listModels()
      case 'sessions/setModel':
        return this.setConversationModel(envelope.params)
      case 'sessions/enqueue':
        return this.enqueueConversation(envelope.params)
      case 'sessions/setTools':
        return this.setConversationTools(envelope.params)
      case 'sessions/setAutoMode':
        return this.setConversationAutoMode(envelope.params)
      case 'sessions/setTaskStatus':
        return this.setSessionTaskStatus(envelope.params)
      case 'sessions/stop':
        return this.stopConversation(envelope.params)
      case 'sessions/rename':
        return this.renameConversation(envelope.params)
      case 'sessions/setStarred':
        return this.setConversationStarred(envelope.params)
      case 'sessions/setArchived':
        return this.setConversationArchived(envelope.params)
      case 'sessions/remove':
        return this.removeConversation(envelope.params)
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
      case 'attachments/read': {
        const store = this.requireAttachments()
        if (!this.deps.conversations?.turnDetail) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
        const input = (envelope.params ?? {}) as Partial<RemoteAttachmentReadParams>
        const { session, detail } = this.turnContext(envelope.params, input.includeGeneral === true)
        const { attachmentId, offset } = envelope.params as RemoteAttachmentReadParams
        const item = detail.attachments?.find((entry) => entry.id === attachmentId)
        if (!item) throw new RemoteError('REMOTE_ATTACHMENT_MISSING')
        return store.readChunk(session.id, item, offset)
      }
      case 'attachments/begin':
        return this.beginAttachment(device, envelope.params)
      case 'attachments/chunk':
        return this.chunkAttachment(device, envelope.params)
      case 'attachments/finish':
        return this.finishAttachment(device, envelope.params)
      case 'attachments/abort':
        return this.abortAttachment(device, envelope.params)
      case 'changes/list':
        if (!this.deps.conversations?.turnDetail) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
        return this.listChanges(envelope.params)
      case 'changes/get':
        if (!this.deps.conversations?.turnDetail) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
        return this.getChange(envelope.params)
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

  private authenticateDevice(envelope: RemoteRequestEnvelope, peerId?: string): RemoteDevice {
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
    // 经 iroh 连接到达的请求：连接对端 EndpointId 必须等于设备登记的公钥。
    if (peerId && publicKeyHex(device.publicKey) !== peerId.toLowerCase()) {
      throw new RemoteError('REMOTE_DEVICE_MISMATCH')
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

  /* ---------------------------- 远程改名 / 会话操作 ---------------------------- */

  /** 会话操作的公共校验：存在、手机可见，且不是外部任务会话。 */
  private requireRemoteSession(params: unknown): string {
    const input = (params ?? {}) as { sessionId?: unknown }
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    if (!sessionId) throw new RemoteError('REMOTE_INVALID_INPUT')
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    return sessionId
  }

  /** 变更后重新取会话摘要（列表实时读桌面存储，能看到新标题 / 标记）。 */
  private requireConversationAfter(id: string): RemoteConversation {
    const updated = this.visibleConversations(true).find((item) => item.id === id)
    if (!updated) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    return updated
  }

  /**
   * 重命名会话：只改显示名。
   *
   * 名称合法性（空、过长）由桌面存储统一校验，出错会以 REMOTE_INVALID_INPUT 带原因返回。
   */
  private renameConversation(params: unknown): RemoteSessionRenameResult {
    const rename = this.deps.renameSession
    if (!rename) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionRenameParams>
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title) throw new RemoteError('REMOTE_INVALID_INPUT')
    const sessionId = this.requireRemoteSession(params)
    const updated = rename(sessionId, title)
    // 手机端可能同时在等这个会话的变更：改名后唤醒订阅。
    this.conversationChanged(sessionId)
    return { sessionId: updated.id, title: updated.title }
  }

  /** 星标 / 取消星标：纯标记，不动 updatedAt、顺序与归档。 */
  private setConversationStarred(params: unknown): RemoteConversation {
    const apply = this.deps.setSessionStarred
    if (!apply) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionStarParams>
    if (typeof input.starred !== 'boolean') throw new RemoteError('REMOTE_INVALID_INPUT')
    const sessionId = this.requireRemoteSession(params)
    apply(sessionId, input.starred)
    this.conversationChanged(sessionId)
    return this.requireConversationAfter(sessionId)
  }

  /** 归档 / 取消归档：只改分组标记，对话与磁盘记录保留。 */
  private setConversationArchived(params: unknown): RemoteConversation {
    const apply = this.deps.setSessionArchived
    if (!apply) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionArchiveParams>
    if (typeof input.archived !== 'boolean') throw new RemoteError('REMOTE_INVALID_INPUT')
    const sessionId = this.requireRemoteSession(params)
    apply(sessionId, input.archived)
    this.conversationChanged(sessionId)
    return this.requireConversationAfter(sessionId)
  }

  /** 移除会话（桌面端级联子会话，只删索引）；返回真实被移除的 id 列表。 */
  private removeConversation(params: unknown): RemoteSessionRemoveResult {
    const remove = this.deps.removeSession
    if (!remove) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const sessionId = this.requireRemoteSession(params)
    const result = remove(sessionId)
    return { removed: result.removed }
  }

  /** 会话排队里是否还有未发出的消息（含已暂停的队列）。 */
  private hasQueuedMessages(sessionId: string): boolean {
    return (this.deps.turnQueue?.snapshot(sessionId).items.length ?? 0) > 0
  }

  private availableModels(): RemoteModelOption[] {
    return this.deps.models?.() ?? []
  }

  private listModels(): RemoteModelsListResult {
    if (!this.deps.models) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    return { items: this.availableModels() }
  }

  /** 切换会话模型：只改指定会话；运行中/等待交互拒绝；期望值不一致要求刷新。 */
  private setConversationModel(params: unknown): RemoteConversation {
    const apply = this.deps.setSessionModel
    if (!apply) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionSetModelParams>
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const channelId = typeof input.channelId === 'string' ? input.channelId : ''
    const modelId = typeof input.modelId === 'string' ? input.modelId : ''
    if (!sessionId || !channelId || !modelId) throw new RemoteError('REMOTE_INVALID_INPUT')
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    if (session.running || session.pendingInteractionId) {
      throw new RemoteError('SESSION_BUSY', '当前轮次结束或处理完弹窗后再切换模型')
    }
    // 有排队消息（含暂停状态）时同样不能切换模型：排队已按旧模型快照入队。
    if (this.hasQueuedMessages(sessionId)) {
      throw new RemoteError('SESSION_BUSY', '还有排队的消息，处理完再切换模型')
    }
    if (
      (input.expectedChannelId !== undefined && input.expectedChannelId !== (session.channelId ?? '')) ||
      (input.expectedModelId !== undefined && input.expectedModelId !== (session.modelId ?? ''))
    ) {
      throw new RemoteError('REMOTE_STATE_CHANGED')
    }
    const option = this.availableModels().find(
      (item) => item.channelId === channelId && item.modelId === modelId,
    )
    if (!option || !option.available) throw new RemoteError('REMOTE_STATE_CHANGED', '所选模型已不可用，请刷新后重试')
    apply(sessionId, channelId, modelId, {
      ...(input.expectedChannelId !== undefined ? { expectedChannelId: input.expectedChannelId } : {}),
      ...(input.expectedModelId !== undefined ? { expectedModelId: input.expectedModelId } : {}),
    })
    this.conversationChanged(sessionId)
    return this.requireConversationAfter(sessionId)
  }

  /**
   * `sessions/search` 的异步分派：`searchSessions` 依赖可返回 Promise（电脑端
   * 优先走搜索索引），不能放进同步的 `handleRpc`。鉴权、开关校验与诊断记录
   * 与 `handleRpc` 保持一致。
   */
  private async handleSearchRpc(raw: unknown, peerId?: string): Promise<RemoteRpcResponse> {
    const startedAt = this.now()
    const input = (raw ?? {}) as Record<string, unknown>
    const method = typeof input.method === 'string' ? input.method.slice(0, 64) : 'unknown'
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.slice(0, 128) : undefined
    const device = deviceId ? { deviceId, ...this.deviceNameOf(deviceId) } : {}
    try {
      const envelope = this.parseEnvelope(raw)
      this.authenticateDevice(envelope, peerId)
      if (!this.deps.configStore.getConfig().enabled) throw new RemoteError('REMOTE_DISABLED')
      const result = await this.searchConversations(envelope.params)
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

  /** 会话搜索：只搜该设备可访问的会话标题与已落盘正文，按范围/项目/归档过滤并分页。 */
  private async searchConversations(params: unknown): Promise<RemoteSessionSearchResult> {
    const search = this.deps.searchSessions
    if (!search) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionSearchParams>
    const query = typeof input.query === 'string' ? input.query.trim() : ''
    if (!query || query.length > 200) throw new RemoteError('REMOTE_INVALID_INPUT', 'query')
    const scope = input.scope === 'general' || input.scope === 'project' ? input.scope : undefined
    const archived: 'active' | 'archived' | 'all' =
      input.archived === 'archived' || input.archived === 'all' ? input.archived : 'active'
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    if (projectId) this.assertProjectKnown(projectId)
    const limit =
      typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.min(Math.max(Math.round(input.limit), 1), 50)
        : 20
    const offset = parseCursor(input.cursor)
    return search({
      query,
      ...(scope ? { scope } : {}),
      ...(projectId ? { projectId } : {}),
      archived,
      includeGeneral: input.includeGeneral === true,
      offset,
      limit,
    })
  }

  /** 运行中追加：显式绑定会话与当前轮次，交由电脑端唯一队列调度；重复请求返回同一队列项。 */
  private enqueueConversation(params: unknown): RemoteSessionEnqueueResult {
    const queue = this.deps.turnQueue
    if (!queue) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionEnqueueParams>
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const runId = typeof input.runId === 'string' ? input.runId : ''
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!sessionId || !runId || !requestId || !content || content.length > 32000) {
      throw new RemoteError('REMOTE_INVALID_INPUT')
    }
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    // 绑定的轮次必须仍是该会话当前活跃轮次：旧请求不误发，也不转成即时发送。
    if (!session.activeRunId || session.activeRunId !== runId) {
      throw new RemoteError('REMOTE_RUN_STALE')
    }
    const result = queue.enqueue(sessionId, content, requestId)
    this.conversationChanged(sessionId)
    return { sessionId, ...result }
  }

  /**
   * 项目会话完全自动模式：与桌面输入栏的「全自动」同一个 broker 开关。
   * 只取消「问人」（审批 / 方案门禁 / 提问自动通过），不扩大 WorkspaceGrant；
   * 运行中也可以切换（紧急免问正是在跑的时候需要）。
   */
  private setConversationAutoMode(params: unknown): RemoteConversation {
    const apply = this.deps.setSessionAutoMode
    if (!apply || !this.deps.isSessionAutoMode) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionSetAutoModeParams>
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    if (!sessionId) throw new RemoteError('REMOTE_INVALID_INPUT', 'sessionId')
    if (typeof input.autoMode !== 'boolean') throw new RemoteError('REMOTE_INVALID_INPUT', 'autoMode')
    if (input.expectedAutoMode !== undefined && typeof input.expectedAutoMode !== 'boolean') {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'expectedAutoMode')
    }
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    if ((session.scope ?? 'project') !== 'project') {
      throw new RemoteError('CAPABILITY_UNAVAILABLE', '只有项目会话可以切换全自动模式')
    }
    const current = session.autoMode ?? this.deps.isSessionAutoMode(sessionId)
    if (input.expectedAutoMode !== undefined && input.expectedAutoMode !== current) {
      // 不写入：把冲突当作状态已变返回，手机重新读一次宿主状态。
      throw new RemoteError('REMOTE_STATE_CHANGED')
    }
    apply(sessionId, input.autoMode)
    this.conversationChanged(sessionId)
    return this.requireConversationAfter(sessionId)
  }

  private sessionTasksOf(session: RemoteConversation): RemoteSessionTaskItem[] {
    if (!this.deps.sessionTasks || (session.scope ?? 'project') === 'general') return []
    return this.deps.sessionTasks.list(session.id).map(toRemoteSessionTaskItem)
  }

  /** 手机端切换步骤完成状态：仅空闲会话与待办/完成之间切换，冲突时提示刷新。 */
  private setSessionTaskStatus(params: unknown): RemoteSessionSetTaskStatusResult {
    const store = this.deps.sessionTasks
    if (!store) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionSetTaskStatusParams>
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!sessionId || !taskId) throw new RemoteError('REMOTE_INVALID_INPUT')
    if (input.status !== 'pending' && input.status !== 'completed') {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'status')
    }
    const expected = input.expectedStatus
    if (expected !== undefined && !['pending', 'in_progress', 'completed', 'blocked'].includes(expected)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'expectedStatus')
    }
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    if ((session.scope ?? 'project') === 'general') {
      throw new RemoteError('CAPABILITY_UNAVAILABLE', '通用会话没有步骤计划')
    }
    // 运行中的 turn 已经按旧计划在动作，改状态会和它抢状态（与桌面面板一致）。
    if (session.running) throw new RemoteError('REMOTE_STATE_CHANGED', '这一轮还在运行，等结束再改步骤')
    const current = store.list(sessionId).find((item) => item.id === taskId)
    if (!current) throw new RemoteError('REMOTE_STATE_CHANGED', '任务步骤不存在或计划已被替换')
    if (expected !== undefined && current.status !== expected) throw new RemoteError('REMOTE_STATE_CHANGED')
    const updated = store.setStatus(sessionId, taskId, input.status)
    this.conversationChanged(sessionId)
    return { item: toRemoteSessionTaskItem(updated) }
  }

  /** 通用会话工具开关：与桌面共用同一套服务，幂等设置目标值，冲突时返回最新状态提示刷新。 */
  private setConversationTools(params: unknown): RemoteConversation {
    const apply = this.deps.setSessionTools
    if (!apply) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionSetToolsParams>
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    if (!sessionId) throw new RemoteError('REMOTE_INVALID_INPUT', 'sessionId')
    if (input.tools !== 'auto' && input.tools !== 'off') {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'tools')
    }
    if (input.expectedTools !== undefined && input.expectedTools !== 'auto' && input.expectedTools !== 'off') {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'expectedTools')
    }
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    if ((session.scope ?? 'project') !== 'general') {
      throw new RemoteError('CAPABILITY_UNAVAILABLE', '只有通用会话可以切换工具开关')
    }
    if (input.expectedTools !== undefined && input.expectedTools !== (session.tools ?? 'auto')) {
      // 不写入：把冲突当作状态已变返回，手机重新读一次宿主状态。
      throw new RemoteError('REMOTE_STATE_CHANGED')
    }
    // 有排队消息（含暂停状态）时不能切换工具开关：宿主服务也会再校验一次。
    if (this.hasQueuedMessages(sessionId)) {
      throw new RemoteError('SESSION_BUSY', '还有排队的消息，处理完再切换')
    }
    apply(sessionId, input.tools, {
      ...(input.expectedTools !== undefined ? { expectedTools: input.expectedTools } : {}),
    })
    this.conversationChanged(sessionId)
    return this.requireConversationAfter(sessionId)
  }

  /** 停止普通会话的当前轮次：sessionId 与 runId 同时匹配才停止，旧轮次不会影响新一轮。 */
  private stopConversation(params: unknown): RemoteSessionStopResult {
    const stop = this.deps.stopSession
    if (!stop) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteSessionStopParams>
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const runId = typeof input.runId === 'string' ? input.runId : ''
    if (!sessionId || !runId) throw new RemoteError('REMOTE_INVALID_INPUT')
    const session = this.visibleConversations(true).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    // 目标轮次已经结束、已换成另一轮或不属于该会话：不误停新轮次。
    if (!session.activeRunId || session.activeRunId !== runId) {
      throw new RemoteError('REMOTE_RUN_STALE')
    }
    const stopped = stop(sessionId, runId)
    if (!stopped) throw new RemoteError('REMOTE_RUN_STALE')
    this.conversationChanged(sessionId)
    return { sessionId, runId, stopped: true }
  }


  private renameProject(params: unknown): RemoteProjectSummary {
    const rename = this.deps.renameProject
    if (!rename) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    const input = (params ?? {}) as Partial<RemoteProjectRenameParams>
    const projectId = typeof input.projectId === 'string' ? input.projectId : ''
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!projectId || !name) throw new RemoteError('REMOTE_INVALID_INPUT')
    this.assertProjectKnown(projectId)
    const updated = rename(projectId, name)
    return { id: updated.id, name: updated.name }
  }

  /* ---------------------------- 远程附件上传 ---------------------------- */

  private requireAttachments(): RemoteAttachmentStore {
    if (!this.deps.attachments) throw new RemoteError('REMOTE_METHOD_UNKNOWN')
    return this.deps.attachments
  }

  private beginAttachment(device: RemoteDevice, params: unknown): RemoteAttachmentBeginResult {
    const store = this.requireAttachments()
    return store.begin(device, params, {
      assertProject: (projectId) => this.assertProjectKnown(projectId),
      assertSession: (sessionId, projectId) => {
        const session = this.visibleConversations().find((item) => item.id === sessionId)
        if (!session || session.workerTaskId || session.projectId !== projectId) {
          throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
        }
      },
    })
  }

  private chunkAttachment(device: RemoteDevice, params: unknown): RemoteAttachmentChunkResult {
    return this.requireAttachments().chunk(device.id, params)
  }

  private finishAttachment(device: RemoteDevice, params: unknown): RemoteAttachmentFinishResult {
    return this.requireAttachments().finish(device.id, params)
  }

  private abortAttachment(device: RemoteDevice, params: unknown): RemoteAttachmentAbortResult {
    const uploadId = (params as { uploadId?: unknown } | null)?.uploadId
    return this.requireAttachments().abort(device.id, uploadId)
  }

  /* ---------------------------- 按轮次改动 ---------------------------- */

  private turnContext(
    params: unknown,
    includeGeneral = false,
  ): { session: RemoteConversation; turnId: string; detail: RemoteTurnDetail } {
    const input = (params ?? {}) as { sessionId?: unknown; turnId?: unknown }
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const turnId = typeof input.turnId === 'string' ? input.turnId : ''
    if (!sessionId || !turnId) throw new RemoteError('REMOTE_INVALID_INPUT')
    const session = this.visibleConversations(includeGeneral).find((item) => item.id === sessionId)
    if (!session || session.workerTaskId) throw new RemoteError('REMOTE_SESSION_UNAVAILABLE')
    // 通用会话没有项目：不进入项目改动链路（Chat 隐藏项目改动入口）。
    if ((session.scope ?? 'project') !== 'project') throw new RemoteError('CAPABILITY_UNAVAILABLE')
    this.assertProjectKnown(session.projectId)
    const detail = this.deps.conversations?.turnDetail?.(sessionId, turnId)
    if (!detail) throw new RemoteError('REMOTE_CHANGE_NOT_FOUND')
    return { session, turnId, detail }
  }

  private projectRoot(projectId: string): string | undefined {
    return this.deps.worker.listProjects().find((project) => project.id === projectId)?.root
  }

  /** 把桌面记录的绝对路径换算成项目相对路径（相对路径直接保留）。 */
  private relativePath(root: string | undefined, path: string): string {
    const normalized = path.replace(/\\/g, '/')
    if (!root) return normalized
    const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normalized === normalizedRoot) return ''
    if (normalized.startsWith(`${normalizedRoot}/`)) return normalized.slice(normalizedRoot.length + 1)
    return normalized
  }

  private listChanges(params: unknown): RemoteChangesListResult {
    const { session, turnId, detail } = this.turnContext(params)
    const input = (params ?? {}) as { cursor?: unknown }
    const root = this.projectRoot(session.projectId)
    const items: RemoteTurnChangeItem[] = detail.changes.map((change, index) => ({
      id: `chg-${index}`,
      path: this.relativePath(root, change.path),
      operation: change.isNew ? 'added' : 'modified',
      ...(typeof change.added === 'number' ? { added: change.added } : {}),
      ...(typeof change.removed === 'number' ? { removed: change.removed } : {}),
      hasDiff: typeof change.diff === 'string' && change.diff.length > 0,
      ...(change.diffTruncated ? { diffTruncated: true } : {}),
      ...(change.reverted ? { reverted: true } : {}),
    }))
    const pageSize = 50
    const offset = parseCursor(input.cursor)
    const page = items.slice(offset, offset + pageSize)
    const next = offset + pageSize < items.length ? String(offset + pageSize) : undefined
    const verification = verificationOf(detail.steps)
    return {
      sessionId: session.id,
      turnId,
      status: detail.status,
      items: page,
      ...(next ? { nextCursor: next } : {}),
      diffRecorded: detail.changes.some((change) => typeof change.diff === 'string' && change.diff.length > 0),
      verification: verification.items,
      verificationStatus: verification.status,
    }
  }

  private getChange(params: unknown): RemoteChangesGetResult {
    const { session, detail } = this.turnContext(params)
    const input = (params ?? {}) as { changeId?: unknown; cursor?: unknown }
    const changeId = typeof input.changeId === 'string' ? input.changeId : ''
    const match = /^chg-(\d+)$/.exec(changeId)
    const change = match ? detail.changes[Number(match[1])] : undefined
    if (!change) throw new RemoteError('REMOTE_CHANGE_NOT_FOUND')
    const root = this.projectRoot(session.projectId)
    const operation: RemoteChangeOperation = change.isNew ? 'added' : 'modified'
    const base = {
      id: changeId,
      path: this.relativePath(root, change.path),
      operation,
      ...(typeof change.added === 'number' ? { added: change.added } : {}),
      ...(typeof change.removed === 'number' ? { removed: change.removed } : {}),
    }
    const diff = typeof change.diff === 'string' ? change.diff : ''
    if (!diff) return { ...base, diff: '', done: true, truncated: 'record-missing' }
    const lines = diff.split('\n')
    const offset = parseCursor(input.cursor)
    const limit = 400
    const slice = lines.slice(offset, offset + limit)
    const nextOffset = offset + slice.length
    const done = nextOffset >= lines.length
    return {
      ...base,
      diff: slice.join('\n'),
      done,
      ...(done ? {} : { nextCursor: String(nextOffset) }),
      ...(change.diffTruncated ? { truncated: 'desktop-cap' as const } : {}),
    }
  }

  private assertProjectKnown(projectId: string): void {
    if (!this.projectIds().has(projectId)) throw new RemoteError('REMOTE_PROJECT_NOT_ALLOWED')
  }

  private hello(): RemoteHelloResult {
    const capabilities: string[] = [REMOTE_CAPABILITIES.RUN_STATUS, REMOTE_CAPABILITIES.TASK_RESULT]
    if (this.deps.attachments) capabilities.push(REMOTE_CAPABILITIES.ATTACHMENTS)
    const canRead = Boolean(this.deps.attachments && this.deps.conversations?.turnDetail)
    if (canRead) capabilities.push(REMOTE_CAPABILITIES.ATTACHMENT_READ)
    if (this.deps.conversations?.turnDetail) capabilities.push(REMOTE_CAPABILITIES.TURN_CHANGES)
    // 通用会话（Chat）：会话列表/详情/发送支持 scope=general；工具开关与停止各自有方法。
    if (this.deps.conversations) capabilities.push(REMOTE_CAPABILITIES.GENERAL_SESSIONS)
    if (this.deps.models && this.deps.setSessionModel) capabilities.push(REMOTE_CAPABILITIES.MODEL_SELECT)
    if (this.deps.turnQueue) capabilities.push(REMOTE_CAPABILITIES.QUEUE_APPEND)
    if (this.deps.searchSessions) capabilities.push(REMOTE_CAPABILITIES.SESSION_SEARCH)
    if (this.deps.conversations && this.deps.setSessionAutoMode && this.deps.isSessionAutoMode) {
      capabilities.push(REMOTE_CAPABILITIES.AUTO_MODE)
    }
    if (this.deps.conversations && this.deps.sessionTasks) {
      capabilities.push(REMOTE_CAPABILITIES.SESSION_TASKS)
    }
    // 未配置的能力不列出方法：老手机据此隐藏入口或提示升级。
    const methods = REMOTE_RPC_METHODS.filter((method) => {
      if (method === 'attachments/read') return canRead
      if (method.startsWith('attachments/')) return Boolean(this.deps.attachments)
      if (method.startsWith('changes/')) return Boolean(this.deps.conversations?.turnDetail)
      if (method === 'sessions/setTools') return Boolean(this.deps.conversations && this.deps.setSessionTools)
      if (method === 'sessions/setAutoMode') {
        return Boolean(this.deps.conversations && this.deps.setSessionAutoMode && this.deps.isSessionAutoMode)
      }
      if (method === 'sessions/setTaskStatus') return Boolean(this.deps.conversations && this.deps.sessionTasks)
      if (method === 'sessions/stop') return Boolean(this.deps.conversations && this.deps.stopSession)
      if (method === 'models/list') return Boolean(this.deps.models)
      if (method === 'sessions/setModel') return Boolean(this.deps.models && this.deps.setSessionModel)
      if (method === 'sessions/enqueue') return Boolean(this.deps.conversations && this.deps.turnQueue)
      if (method === 'sessions/search') return Boolean(this.deps.searchSessions)
      if (method === 'sessions/rename') return Boolean(this.deps.renameSession)
      if (method === 'sessions/setStarred') return Boolean(this.deps.setSessionStarred)
      if (method === 'sessions/setArchived') return Boolean(this.deps.setSessionArchived)
      if (method === 'sessions/remove') return Boolean(this.deps.removeSession)
      if (method === 'projects/rename') return Boolean(this.deps.renameProject)
      return true
    })
    return {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      methods,
      endpoints: this.endpoints(),
      limits: {
        listLimitMax: REMOTE_LIST_LIMIT_MAX,
        submitMaxTtlMs: REMOTE_SUBMIT_MAX_TTL_MS,
        ...(this.deps.attachments ? { attachments: this.attachmentLimits() } : {}),
      },
      capabilities,
    }
  }

  private attachmentLimits() {
    return this.deps.attachments?.limits() ?? { ...REMOTE_ATTACHMENT_LIMITS }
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
    // 来源标注：手机端自报缩写优先，未自报时回退配对设备名，仍为空由界面显示「外部」。
    const sourceLabel = sanitizeWorkerSourceLabel(params.sourceLabel) ?? sanitizeWorkerSourceLabel(device.name)
    const task = this.deps.worker.createTask(
      { ...normalized, mode: normalized.mode ?? mode },
      sourceLabel,
    )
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

  /** 当前所有待处理交互（审批 / 提问 / 方案 + 仅电脑可处理的确认）：按桌面交互通道的实时列表生成。 */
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
      // 未展示/暂停的交互没有 expiresAt，按主进程冻结的剩余预算显示，
      // 不能用完整 timeoutMs 掩盖已消耗的时间。
      const expiresAt =
        typeof payload.expiresAt === 'number'
          ? payload.expiresAt
          : now + (typeof payload.remainingMs === 'number' ? payload.remainingMs : payload.timeoutMs)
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
        if (!session || session.workerTaskId) continue
        // 与列表同一套可见性：项目会话要求项目仍存在；通用会话（Chat）必须没有项目。
        const visible = session.scope === 'general'
          ? session.projectId === ''
          : known.has(session.projectId)
        if (!visible) continue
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
    // 目录访问授权请求等仅电脑可处理的事项：手机只展示「请在电脑端确认」，不能回应。
    for (const confirm of this.deps.hostConfirms?.() ?? []) {
      if (confirm.expiresAt <= now) continue
      const session = sessions.get(confirm.sessionId)
      if (!session || session.workerTaskId) continue
      const visible = session.scope === 'general'
        ? session.projectId === ''
        : known.has(session.projectId)
      if (!visible) continue
      entries.push({
        id: confirm.id,
        kind: 'host_confirm',
        sessionId: confirm.sessionId,
        runId: confirm.runId,
        projectId: session.projectId,
        expiresAt: confirm.expiresAt,
        title: confirm.title,
      })
    }
    return entries.sort((a, b) => a.expiresAt - b.expiresAt)
  }

  private buildInteraction(base: RemoteInteractionBase, request: InteractionRequest): RemoteInteractionEntry {
    if (request.kind === 'approval') {
      const approval = request.approval
      // 系统软件安装 / 服务启动审批：只能在电脑端确认，手机不复用普通命令批准按钮。
      if (approval.signature.startsWith('system-operation:')) {
        return {
          ...base,
          kind: 'host_confirm',
          title: approval.rule.title || '系统操作审批',
        }
      }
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

  /** 待处理交互列表（`interactions/list`）：电脑上所有项目与对话，通用会话需显式选择。 */
  private listInteractions(params: unknown): RemoteInteractionEntry[] {
    const input = (params ?? {}) as Partial<RemoteInteractionsListParams>
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    const taskId = typeof input.taskId === 'string' && input.taskId ? input.taskId : undefined
    const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : undefined
    const includeGeneral = input.includeGeneral === true
    if (projectId) this.assertProjectKnown(projectId)
    return this.interactionEntries().filter(
      (entry) =>
        // 旧手机不传 includeGeneral：不返回通用会话的待处理项。
        (includeGeneral || entry.projectId !== '' || entry.taskId !== undefined) &&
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
    // 仅电脑可处理的事项（目录授权 / 系统操作）：远程不能回应。
    if (input.kind === 'host_confirm') throw new RemoteError('REMOTE_HOST_ONLY')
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
    // 目录授权请求与系统软件安装 / 服务审批：只能在电脑端确认，远程回应直接拒绝。
    if (entry.kind === 'host_confirm') throw new RemoteError('REMOTE_HOST_ONLY')
    if (entry.kind !== kind) throw new RemoteError('REMOTE_INVALID_INPUT', 'kind')
    if (entry.expiresAt <= this.now()) return stale(entry.taskId)
    if (entry.taskId) {
      // Worker 任务交互不绑定会话；带上 sessionId 的回应视为过期操作。
      if (input.sessionId !== undefined) return stale(entry.taskId)
    } else {
      // 对话交互必须绑定会话与当前活动运行，防止旧会话的交互被迟到回应。
      const session = input.sessionId !== undefined
        ? this.visibleConversations(true).find((item) => item.id === input.sessionId)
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

/** 游标：非负整数偏移；非法值当作从头开始。 */
function parseCursor(value: unknown): number {
  if (typeof value !== 'string') return 0
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/** 会话发送的幂等比较内容（包含附件列表；通用会话额外含范围与初始工具开关）。 */
function hashSessionSend(input: {
  projectId: string
  sessionId: string | null
  content: string
  attachmentIds: string[]
  scope?: SessionScope
  tools?: SessionToolMode
}): string {
  return createHash('sha256').update(stableStringify(input)).digest('base64url')
}

function toRemoteSessionTaskItem(item: SessionTaskItem): RemoteSessionTaskItem {
  return {
    id: item.id,
    text: item.text,
    status: item.status,
    order: item.order,
    ...(item.blockReason ? { blockReason: item.blockReason } : {}),
  }
}

/** 桌面自动验收命令在轮次步骤里的工具名（见 runtime/agent.ts）。 */
const VERIFICATION_STEP_NAME = '自动验收'

/** 从轮次步骤中提取真实自动验收记录；Agent 回复完成不代表验收通过。 */
function verificationOf(steps: ToolStep[]): {
  items: RemoteVerificationItem[]
  status: RemoteVerificationStatus
} {
  const items: RemoteVerificationItem[] = []
  for (const step of steps) {
    if (step.name !== VERIFICATION_STEP_NAME) continue
    const raw = (step.input as { command?: unknown } | null)?.command
    const command = typeof raw === 'string' ? raw.split(/\r?\n/)[0]!.trim().slice(0, 300) : '自动验收'
    const status = step.status === 'ok' ? 'passed' : step.status === 'error' ? 'failed' : 'running'
    items.push({
      command,
      status,
      ...(status === 'failed' && step.output ? { detail: summarizeFailure(step.output) } : {}),
    })
  }
  if (!items.length) return { items, status: 'not_run' }
  if (items.some((item) => item.status === 'failed')) return { items, status: 'failed' }
  if (items.some((item) => item.status === 'running')) return { items, status: 'running' }
  return { items, status: 'passed' }
}

/** 失败摘要：压成单行并截尾，避免把整段输出带回手机。 */
function summarizeFailure(output: string): string {
  const single = output.replace(/\s+/g, ' ').trim()
  return single.length > 400 ? `…${single.slice(-400)}` : single
}
