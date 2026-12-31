import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REMOTE_PROTOCOL_VERSION,
  describeError,
  normalizeWorkerTaskInput,
  remoteSigningPayload,
  type ApprovalPayload,
  type AskUserPayload,
  type InteractionRequest,
  type PlanPayload,
  type RemoteInteractionEntry,
  type RemoteConversation,
  type RemoteInteractionResponse,
  type RemotePairStatusResult,
  type RemoteRpcMethod,
  type RemoteRpcResponse,
  type SessionTaskItem,
  type ToolStep,
  type WorkerTask,
  type WorkerTaskInput,
} from '@nioma/protocol'
import { RemoteConfigStore } from './remote-config-store'
import { RemoteIdentityStore, publicKeyHex } from './remote-identity'
import { RemoteInteractionStore } from './remote-interaction-store'
import { RemoteRequestStore } from './remote-request-store'
import {
  RemoteService,
  type RemoteInteractionPort,
  type RemoteRunSnapshot,
  type RemoteServiceDeps,
  type RemoteTurnDetail,
  type RemoteWorkerPort,
} from './remote-service'
import { classifyRemoteApproval } from './remote-approval-policy'
import { TurnQueueService } from '../turn-queue'
import { AttachmentService } from '../attachment-service'
import { RemoteAttachmentStore } from './remote-attachments'

function phoneKeyPair(): { publicKey: string; sign: (text: string) => string } {
  const pair = generateKeyPairSync('ed25519')
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' })
  const publicKey = spki.subarray(spki.length - 32).toString('base64')
  return {
    publicKey,
    sign: (text) => sign(null, Buffer.from(text, 'utf8'), pair.privateKey).toString('base64'),
  }
}

class FakeWorker implements RemoteWorkerPort {
  projects: Array<{ id: string; name: string; root: string }>
  tasks: WorkerTask[] = []
  sentMessages: Array<{ taskId: string; content: unknown }> = []
  createCalls = 0

  constructor(projects: Array<{ id: string; name: string }>) {
    this.projects = projects.map((project) => ({ ...project, root: `/tmp/${project.id}` }))
  }

  listProjects() {
    return this.projects
  }

  listTasks(filter: { projectId?: string; limit?: number } = {}) {
    let tasks = [...this.tasks].reverse()
    if (filter.projectId) tasks = tasks.filter((task) => task.projectId === filter.projectId)
    return tasks.slice(0, filter.limit ?? 20)
  }

  getTask(taskId: string) {
    const task = this.tasks.find((item) => item.id === taskId)
    if (!task) throw new Error(describeError('WORKER_TASK_NOT_FOUND', taskId))
    return task
  }

  findTaskByRunId(runId: string) {
    return this.tasks.find((task) => task.runId === runId)
  }

  createTask(raw: unknown, sourceLabel?: string) {
    const input = normalizeWorkerTaskInput(raw as WorkerTaskInput)
    if (!this.projects.some((project) => project.id === input.projectId)) {
      throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED'))
    }
    this.createCalls += 1
    const now = Date.now()
    const task: WorkerTask = {
      id: `wt-${this.createCalls}`,
      projectId: input.projectId,
      input,
      status: 'queued',
      attempt: 1,
      createdAt: now,
      messages: [],
      ...(sourceLabel ? { sourceLabel } : {}),
    }
    this.tasks.push(task)
    return task
  }

  cancelTask(taskId: string) {
    const task = this.getTask(taskId)
    task.status = 'cancelled'
    return task
  }

  sendMessage(taskId: string, content: unknown) {
    this.sentMessages.push({ taskId, content })
    const task = this.getTask(taskId)
    task.attempt += 1
    task.status = 'queued'
    return task
  }
}

let dir: string | undefined

function makeService(
  options: {
    conversations?: import('./remote-service').RemoteServiceDeps['conversations']
    online?: boolean
    network?: RemoteServiceDeps['network']
    peers?: import('@nioma/protocol').RemoteNetworkPeer[]
    hostname?: string
    sessionExists?: (id: string) => boolean
    projects?: Array<{ id: string; name: string }>
    now?: () => number
    interactions?: RemoteInteractionPort
    runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
    attachments?: boolean
    turnDetail?: (sessionId: string, turnId: string) => RemoteTurnDetail | undefined
    renameSession?: (sessionId: string, title: string) => { id: string; title: string }
    renameProject?: (projectId: string, name: string) => { id: string; name: string }
    setSessionStarred?: (sessionId: string, starred: boolean) => unknown
    setSessionArchived?: (sessionId: string, archived: boolean) => unknown
    removeSession?: (sessionId: string) => { removed: string[] }
    setSessionTools?: import('./remote-service').RemoteServiceDeps['setSessionTools']
    isSessionAutoMode?: import('./remote-service').RemoteServiceDeps['isSessionAutoMode']
    setSessionAutoMode?: import('./remote-service').RemoteServiceDeps['setSessionAutoMode']
    stopSession?: import('./remote-service').RemoteServiceDeps['stopSession']
    hostConfirms?: import('./remote-service').RemoteServiceDeps['hostConfirms']
    models?: import('./remote-service').RemoteServiceDeps['models']
    setSessionModel?: import('./remote-service').RemoteServiceDeps['setSessionModel']
    turnQueue?: import('./remote-service').RemoteServiceDeps['turnQueue']
    searchSessions?: import('./remote-service').RemoteServiceDeps['searchSessions']
    sessionTasks?: import('./remote-service').RemoteServiceDeps['sessionTasks']
  } = {},
) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-remote-test-'))
  const configStore = new RemoteConfigStore(join(dir, 'remote-config.json'))
  const requests = new RemoteRequestStore(join(dir, 'remote-requests.json'))
  const records = new RemoteInteractionStore(join(dir, 'remote-interactions.json'))
  const identity = new RemoteIdentityStore(join(dir, 'remote-identity.json'))
  const attachmentService = new AttachmentService(join(dir, 'sessions'))
  const attachments = options.attachments
    ? new RemoteAttachmentStore({
        dir: join(dir, 'remote-uploads'),
        attachmentService,
        ...(options.now ? { now: options.now } : {}),
      })
    : undefined
  const worker = new FakeWorker(
    options.projects ?? [
      { id: 'p1', name: '项目一' },
      { id: 'p2', name: '项目二' },
    ],
  )
  const service = new RemoteService({
    configStore,
    requests,
    records,
    ...(attachments ? { attachments } : {}),
    ...(options.network
      ? { network: options.network }
      : options.online
        ? {
            network: () => ({
              state: 'online' as const,
              endpoint: { kind: 'iroh' as const, endpointId: 'desktop-endpoint', ticket: 'desktop-ticket' },
              peers: options.peers ?? [],
              relays: [],
            }),
          }
        : {}),
    identity,
    worker,
    ...(options.conversations
      ? {
          conversations: options.turnDetail
            ? { ...options.conversations, turnDetail: options.turnDetail }
            : options.conversations,
        }
      : {}),
    ...(options.sessionExists ? { sessionExists: options.sessionExists } : {}),
    ...(options.interactions ? { interactions: options.interactions } : {}),
    ...(options.runSnapshot ? { runSnapshot: options.runSnapshot } : {}),
    ...(options.renameSession ? { renameSession: options.renameSession } : {}),
    ...(options.renameProject ? { renameProject: options.renameProject } : {}),
    ...(options.setSessionStarred ? { setSessionStarred: options.setSessionStarred } : {}),
    ...(options.setSessionArchived ? { setSessionArchived: options.setSessionArchived } : {}),
    ...(options.removeSession ? { removeSession: options.removeSession } : {}),
    ...(options.setSessionTools ? { setSessionTools: options.setSessionTools } : {}),
    ...(options.isSessionAutoMode ? { isSessionAutoMode: options.isSessionAutoMode } : {}),
    ...(options.setSessionAutoMode ? { setSessionAutoMode: options.setSessionAutoMode } : {}),
    ...(options.stopSession ? { stopSession: options.stopSession } : {}),
    ...(options.hostConfirms ? { hostConfirms: options.hostConfirms } : {}),
    ...(options.models ? { models: options.models } : {}),
    ...(options.setSessionModel ? { setSessionModel: options.setSessionModel } : {}),
    ...(options.turnQueue ? { turnQueue: options.turnQueue } : {}),
    ...(options.searchSessions ? { searchSessions: options.searchSessions } : {}),
    ...(options.sessionTasks ? { sessionTasks: options.sessionTasks } : {}),
    hostname: () => options.hostname ?? 'studio-mac.local',
    ...(options.now ? { now: options.now } : {}),
  })
  return { service, configStore, requests, records, identity, worker, attachments, attachmentService }
}

/** 内存版交互通道：模拟 InteractionBroker 的待处理列表与远端回应回写。 */
function fakeInteractions() {
  let worker: FakeWorker | undefined
  const pending: InteractionRequest[] = []
  const responded: Array<{
    interactionId: string
    response: RemoteInteractionResponse
    device: { id: string; name: string }
  }> = []
  const port: RemoteInteractionPort = {
    listPendingInteractions: () => pending.slice(),
    respondRemoteInteraction: (interactionId, response, device) => {
      const index = pending.findIndex((item) => item.interactionId === interactionId)
      if (index < 0) return false
      const [entry] = pending.splice(index, 1)
      if (!entry || entry.kind !== response.kind) {
        if (entry) pending.splice(index, 0, entry)
        return false
      }
      responded.push({ interactionId, response, device })
      // 模拟 broker 结算后 WorkerService.handleRunEvent(interaction.resolved) 把任务恢复 running。
      const runId =
        entry.kind === 'approval'
          ? entry.approval.runId
          : entry.kind === 'plan'
            ? entry.plan.runId
            : entry.askUser.runId
      const task = worker?.findTaskByRunId(runId)
      if (task && task.status === 'waiting_approval') task.status = 'running'
      return true
    },
  }
  return {
    port,
    pending,
    responded,
    attach: (target: FakeWorker) => {
      worker = target
    },
  }
}

function pushApproval(
  ia: ReturnType<typeof fakeInteractions>,
  interactionId: string,
  runId: string,
  overrides: Partial<ApprovalPayload> = {},
) {
  ia.pending.push({ interactionId, kind: 'approval', approval: approvalPayload(runId, overrides) })
}

function waitingTask(worker: FakeWorker, input: { projectId?: string; runId?: string; title?: string } = {}) {
  worker.createTask({
    projectId: input.projectId ?? 'p1',
    title: input.title ?? '待审批任务',
    description: '等待审批的写任务',
    mode: 'write',
  })
  const task = worker.tasks[worker.tasks.length - 1]!
  task.status = 'waiting_approval'
  task.runId = input.runId ?? 'run-1'
  task.sessionId = 's-1'
  return task
}

function approvalPayload(runId: string, overrides: Partial<ApprovalPayload> = {}): ApprovalPayload {
  return {
    sessionId: 's-1',
    runId,
    toolName: 'bash',
    command: 'rm -rf build',
    cwd: '/tmp/p1',
    signature: 'sig-1',
    rule: { id: 'rm-recursive', title: '递归删除', reason: '递归删除会不可逆移除目录' },
    preview: ['将递归删除 build 目录'],
    timeoutMs: 120_000,
    expiresAt: Date.now() + 120_000,
    ...overrides,
  }
}

function askUserPayload(runId: string, overrides: Partial<AskUserPayload> = {}): AskUserPayload {
  return {
    sessionId: 's-1',
    runId,
    questions: [
      { id: 'q1', header: '框架', question: '用哪个框架？', options: [{ label: 'Vue' }, { label: 'React' }] },
      { id: 'q2', header: '补充', question: '还有什么要求？', allowCustom: true },
    ],
    timeoutMs: 120_000,
    expiresAt: Date.now() + 120_000,
    ...overrides,
  }
}

function planPayload(runId: string, overrides: Partial<PlanPayload> = {}): PlanPayload {
  return {
    sessionId: 's-1',
    runId,
    goal: '给设置页加开关',
    steps: ['读现有设置结构', '加开关并持久化'],
    scope: ['src/components/SettingsView.tsx'],
    verification: ['bun run test'],
    risks: ['改错保存逻辑'],
    timeoutMs: 120_000,
    expiresAt: Date.now() + 120_000,
    ...overrides,
  }
}

function rpc(
  service: RemoteService,
  key: { publicKey: string; sign: (text: string) => string },
  deviceId: string,
  method: RemoteRpcMethod,
  params?: unknown,
  overrides: Partial<{ requestId: string; protocolVersion: number; issuedAt: number }> = {},
): RemoteRpcResponse {
  const requestId = overrides.requestId ?? `req-${Math.random().toString(36).slice(2, 8)}`
  const issuedAt = overrides.issuedAt ?? Date.now()
  const signature = key.sign(remoteSigningPayload({ requestId, deviceId, method, params, issuedAt }))
  return service.handleRpc({
    protocolVersion: overrides.protocolVersion ?? REMOTE_PROTOCOL_VERSION,
    requestId,
    deviceId,
    method,
    ...(params !== undefined ? { params } : {}),
    issuedAt,
    signature,
  })
}

/** 走完配对（只确认设备身份），返回设备 id 与手机密钥。 */
function pairDevice(
  service: RemoteService,
  name = '测试手机',
): { deviceId: string; key: ReturnType<typeof phoneKeyPair> } {
  const key = phoneKeyPair()
  const session = service.startPairing()
  const qr = session.pairing!
  const request = service.submitPairRequest({
    sessionId: qr.sessionId,
    code: qr.code,
    name,
    publicKey: key.publicKey,
    signature: key.sign(qr.nonce),
  })
  const snapshot = service.confirmPairing({ requestId: request.requestId })
  const device = snapshot.devices.find((item) => item.name === name)
  if (!device) throw new Error('pairing failed in test setup')
  return { deviceId: device.id, key }
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('remote pairing', () => {
  it('binds the iroh peer id to the phone public key for pairing', () => {
    const { service } = makeService()
    const qr = service.startPairing().pairing!
    const key = phoneKeyPair()
    const input = {
      sessionId: qr.sessionId,
      code: qr.code,
      name: '手机',
      publicKey: key.publicKey,
      signature: key.sign(qr.nonce),
    }
    expect(() => service.submitPairRequest(input, '0'.repeat(64))).toThrow(/REMOTE_DEVICE_MISMATCH/)
    expect(service.submitPairRequest(input, publicKeyHex(key.publicKey)).status).toBe('pending_confirmation')
    expect(service.snapshot().pendingPairings).toHaveLength(1)
  })

  it('rejects rpc whose iroh peer id does not match the device public key', () => {
    const { service } = makeService()
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true })
    const request = { protocolVersion: REMOTE_PROTOCOL_VERSION, requestId: 'r1', deviceId, method: 'hello' as const,
      issuedAt: Date.now(), signature: '' }
    request.signature = key.sign(remoteSigningPayload({ requestId: request.requestId, deviceId, method: 'hello', params: undefined, issuedAt: request.issuedAt }))
    expect(service.handleRpc(request, '0'.repeat(64))).toMatchObject({ ok: false, error: { code: 'REMOTE_DEVICE_MISMATCH' } })
    expect(service.handleRpc(request, publicKeyHex(key.publicKey))).toMatchObject({ ok: true })
  })

  it('is disabled by default and can enable listening', () => {
    const { service } = makeService()
    const snapshot = service.snapshot()
    expect(snapshot.config.enabled).toBe(false)
    expect(snapshot.running).toBe(false)
    expect(service.saveConfig({ enabled: true, port: 17891 }).config.enabled).toBe(true)
  })

  it('pairs once with a one-time QR, signature proof, and device confirmation only', () => {
    const { service } = makeService()
    const key = phoneKeyPair()
    const qr = service.startPairing().pairing!
    expect(qr.desktopFingerprint).toBe(service.snapshot().identity.fingerprint)

    // 错误签名 / 错误配对码被拒绝
    expect(() =>
      service.submitPairRequest({
        sessionId: qr.sessionId,
        code: qr.code,
        name: '手机',
        publicKey: key.publicKey,
        signature: key.sign('wrong nonce'),
      }),
    ).toThrow(/REMOTE_PAIRING_INVALID/)

    const good = service.submitPairRequest({
      sessionId: qr.sessionId,
      code: qr.code,
      name: '手机',
      publicKey: key.publicKey,
      signature: key.sign(qr.nonce),
    })
    expect(good.status).toBe('pending_confirmation')
    const pending = service.snapshot().pendingPairings
    expect(pending.map((request) => request.id)).toEqual([good.requestId])

    // 只确认设备身份：配对后没有按项目/权限的授权字段
    const confirmed = service.confirmPairing({ requestId: good.requestId })
    expect(confirmed.devices).toHaveLength(1)
    expect(confirmed.devices[0]).toMatchObject({ name: '手机', fingerprint: expect.any(String) })
    expect(confirmed.devices[0]).not.toHaveProperty('projectIds')
    expect(confirmed.devices[0]).not.toHaveProperty('permissions')
    // 一次性二维码：确认后会话作废
    expect(confirmed.pairing).toBeNull()
    expect(() => service.confirmPairing({ requestId: good.requestId })).toThrow(
      /REMOTE_PAIRING_INVALID/,
    )
  })

  it('keeps one pending QR request per session and reuses the same key', () => {
    const { service } = makeService()
    const qr = service.startPairing().pairing!
    const first = phoneKeyPair()
    const second = phoneKeyPair()
    const input = (key: ReturnType<typeof phoneKeyPair>) => ({
      sessionId: qr.sessionId,
      code: qr.code,
      name: '手机',
      publicKey: key.publicKey,
      signature: key.sign(qr.nonce),
    })
    const one = service.submitPairRequest(input(first))
    expect(service.submitPairRequest(input(first)).requestId).toBe(one.requestId)
    const two = service.submitPairRequest(input(second))
    expect(two.requestId).not.toBe(one.requestId)
    expect(service.snapshot().pendingPairings.map((item) => item.id)).toEqual([two.requestId])
    expect(service.pairStatus({ sessionId: qr.sessionId, publicKey: first.publicKey })).toEqual({
      status: 'expired',
    })
    expect(service.pairStatus({ sessionId: qr.sessionId, publicKey: second.publicKey })).toEqual({
      status: 'pending',
    })
    expect(() => service.confirmPairing({ requestId: one.requestId })).toThrow(
      /REMOTE_PAIRING_INVALID/,
    )
    const confirmed = service.confirmPairing({ requestId: two.requestId })
    expect(confirmed.devices).toHaveLength(1)
    expect(confirmed.devices[0]?.publicKey).toBe(second.publicKey)
  })

  it('locks pairing after repeated failed attempts and rejects duplicate fingerprint', () => {
    const { service } = makeService()
    const qr = service.startPairing().pairing!
    for (let i = 0; i < 5; i += 1) {
      try {
        service.submitPairRequest({
          sessionId: qr.sessionId,
          code: 'bad',
          name: '手机',
          publicKey: phoneKeyPair().publicKey,
          signature: 'bad',
        })
      } catch (error) {
        expect(String(error)).toMatch(/REMOTE_PAIRING_(LOCKED|INVALID)/)
      }
    }
    expect(() =>
      service.submitPairRequest({
        sessionId: qr.sessionId,
        code: qr.code,
        name: '手机',
        publicKey: phoneKeyPair().publicKey,
        signature: 'x',
      }),
    ).toThrow(/REMOTE_PAIRING_LOCKED/)

    // 已配对设备的指纹不能再次配对
    const { service: second } = makeService()
    const first = pairDevice(second, '手机 A')
    const session = second.startPairing().pairing!
    expect(first.deviceId).toBeTruthy()
    const device = second.snapshot().devices[0]!
    expect(() =>
      second.submitPairRequest({
        sessionId: session.sessionId,
        code: session.code,
        name: '手机 A 重配',
        publicKey: device.publicKey,
        signature: first.key.sign(session.nonce),
      }),
    ).toThrow(/该设备已配对/)
  })
})

describe('remote rpc authorization and sharing', () => {
  it('rejects unknown / unsigned / wrong version requests', () => {
    const { service } = makeService()
    const key = phoneKeyPair()
    expect(rpc(service, key, 'rd-unknown', 'hello')).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_DEVICE_UNKNOWN' },
    })

    const { deviceId, key: deviceKey } = pairDevice(service)
    service.saveConfig({ enabled: true, port: 17891 })

    const tampered = service.handleRpc({
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      requestId: 'r1',
      deviceId,
      method: 'hello',
      issuedAt: Date.now(),
      signature: 'AAAA',
    })
    expect(tampered).toMatchObject({ ok: false, error: { code: 'REMOTE_SIGNATURE_INVALID' } })

    expect(rpc(service, deviceKey, deviceId, 'hello', undefined, { protocolVersion: 99 })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_VERSION_UNSUPPORTED' },
    })
  })

  it('wakes a signed conversation request on live activity and scopes interactions to its active run', async () => {
    const ia = fakeInteractions()
    const live: RemoteRunSnapshot = {
      runId: 'run-live',
      text: '',
      thinking: '检查项目',
      steps: [],
      lastDeltaKind: 'thinking',
    }
    const { service } = makeService({
      interactions: ia.port,
      runSnapshot: () => live,
      conversations: {
        list: () => [{ id: 's-1', projectId: 'p1', title: '对话', updatedAt: 1, running: true }],
        turns: () => [{ id: 'run-live', input: '检查', text: '', status: 'interrupted' }],
        send: async () => ({ sessionId: 's-1', runId: 'run-live' }),
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    const viewer = pairDevice(service, '平板')
    service.saveConfig({ enabled: true, port: 17891 })
    const sessionId = 's-1'
    const first = rpc(service, key, deviceId, 'sessions/get', { sessionId })
    expect(first).toMatchObject({ result: { turns: [{ phase: 'thinking', thinking: '检查项目' }] } })
    if (!first.ok) throw new Error('missing initial snapshot')
    const params = { sessionId, cursor: (first.result as { cursor: string }).cursor, liveRunId: 'run-live' }
    const payload = { method: 'sessions/get' as const, deviceId, requestId: 'watch', issuedAt: Date.now(), params }
    const waiting = service.handleHttpRpc({
      ...payload,
      protocolVersion: 1,
      signature: key.sign(remoteSigningPayload(payload)),
    })
    live.steps.push({ id: 'step', name: 'bash', status: 'running', input: { secret: 'private' } })
    pushApproval(ia, 'other', 'wrong-run')
    pushApproval(ia, 'current', 'run-live')
    service.conversationChanged(sessionId)
    const reply = await waiting
    expect(reply).toMatchObject({
      result: {
        update: { phase: 'waiting_approval', steps: [{ name: 'bash' }] },
        interactions: [{ id: 'current', kind: 'approval', canApprove: true }],
      },
    })
    expect(JSON.stringify(reply)).not.toContain('private')

    // 对话交互必须绑定会话与活动运行：错误会话按已失效返回
    const wrongSession = rpc(service, key, deviceId, 'interactions/respond', {
      interactionId: 'current',
      kind: 'approval',
      sessionId: 'other',
      decision: 'approve',
    })
    expect(wrongSession).toMatchObject({ ok: true, result: { accepted: false, reason: 'stale' } })
    expect(ia.responded).toHaveLength(0)

    // 另一台已配对设备也可处理（同一用户的两个客户端）
    const decision = { interactionId: 'current', kind: 'approval', sessionId, decision: 'approve' }
    expect(rpc(service, viewer.key, viewer.deviceId, 'interactions/respond', decision)).toMatchObject({
      ok: true,
      result: { accepted: true, kind: 'approval', decision: 'approve' },
    })
    expect(ia.responded).toHaveLength(1)
  })

  it('shares every project conversation, sends once and refuses deleted or worker sessions', async () => {
    const base = { projectId: 'p1', updatedAt: 1, running: false, title: '项目对话' }
    const items = [
      { ...base, id: 's1' },
      { ...base, id: 's2', projectId: 'p2' },
      { ...base, id: 'sw', workerTaskId: 'wt' },
    ]
    const sent: string[] = []
    const { service } = makeService({
      conversations: {
        list: () => items,
        turns: (id) => [{ id, input: '问题', text: '回复', status: 'done' }],
        send: async ({ content }) => {
          sent.push(content)
          return { sessionId: 's1', runId: 'r1' }
        },
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    expect(rpc(service, key, deviceId, 'sessions/list')).toMatchObject({
      result: { items: [{ id: 's1' }, { id: 's2' }, { id: 'sw' }] },
    })
    expect(rpc(service, key, deviceId, 'sessions/get', { sessionId: 's2' })).toMatchObject({ ok: true })
    expect(rpc(service, key, deviceId, 'sessions/get', { sessionId: 's1' })).toMatchObject({
      result: { turns: [{ text: '回复' }] },
    })
    const send = (sessionId: string, requestId: string) => {
      const payload = {
        method: 'sessions/send' as const,
        deviceId,
        requestId,
        issuedAt: Date.now(),
        params: { sessionId, projectId: 'p1', content: '继续' },
      }
      return service.handleHttpRpc({
        ...payload,
        protocolVersion: 1,
        signature: key.sign(remoteSigningPayload(payload)),
      })
    }
    expect(await send('s1', 'a')).toMatchObject({ ok: true, result: { sessionId: 's1', runId: 'r1' } })
    // 发送超时后的重试：同请求标识 + 同内容返回原结果，不重复触发模型。
    expect(await send('s1', 'a')).toMatchObject({ ok: true, result: { sessionId: 's1', runId: 'r1' } })
    expect(await send('sw', 'b')).toMatchObject({ ok: false })
    items.shift()
    expect(await send('s1', 'c')).toMatchObject({ ok: false })
    expect(sent).toEqual(['继续'])
  })

  it('hides deleted sessions while retaining unassigned tasks', () => {
    const sessions = new Set(['s1'])
    const { service, worker } = makeService({ sessionExists: (id) => sessions.has(id) })
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    const task = worker.createTask({ projectId: 'p1', title: 'a', description: 'a' })
    task.sessionId = 's1'
    const queued = worker.createTask({ projectId: 'p1', title: 'b', description: 'b' })
    const params = { taskId: task.id }
    expect(rpc(service, key, deviceId, 'tasks/get', params)).toMatchObject({ ok: true })
    sessions.clear()
    expect(rpc(service, key, deviceId, 'tasks/list', {})).toMatchObject({ result: [queued] })
    for (const method of ['tasks/get', 'tasks/progress'] as const) {
      expect(rpc(service, key, deviceId, method, params)).toMatchObject({
        ok: false,
        error: { code: 'WORKER_TASK_NOT_FOUND' },
      })
    }
  })

  it('shares all desktop projects, including projects added later', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    worker.createTask({ projectId: 'p1', title: 'a', description: 'a' })
    worker.createTask({ projectId: 'p2', title: 'b', description: 'b' })

    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true, result: { protocolVersion: 1 } })
    if (hello.ok) expect((hello.result as { methods: string[] }).methods).toContain('interactions/list')

    expect(rpc(service, key, deviceId, 'projects/list')).toEqual({
      ok: true,
      result: [
        { id: 'p1', name: '项目一' },
        { id: 'p2', name: '项目二' },
      ],
    })

    const list = rpc(service, key, deviceId, 'tasks/list', {})
    expect(list.ok).toBe(true)
    if (list.ok) {
      expect((list.result as WorkerTask[]).map((task) => task.projectId).sort()).toEqual(['p1', 'p2'])
    }

    // 新增项目自动出现在同步列表里
    worker.projects.push({ id: 'p3', name: '新增项目', root: '/tmp/p3' })
    expect(rpc(service, key, deviceId, 'projects/list')).toEqual({
      ok: true,
      result: [
        { id: 'p1', name: '项目一' },
        { id: 'p2', name: '项目二' },
        { id: 'p3', name: '新增项目' },
      ],
    })

    // 未知项目仍然拒绝
    expect(rpc(service, key, deviceId, 'tasks/list', { projectId: 'missing' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PROJECT_NOT_ALLOWED' },
    })
  })

  it('reflects desktop project and session renames on the next phone sync', () => {
    const conversation = { id: 's1', projectId: 'p1', title: '原对话', updatedAt: 1, running: false }
    const { service, worker } = makeService({
      projects: [{ id: 'p1', name: '项目一' }],
      conversations: {
        list: () => [conversation],
        turns: () => [],
        send: async () => ({ sessionId: 's1', runId: 'r1' }),
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    expect(rpc(service, key, deviceId, 'projects/list')).toMatchObject({ result: [{ name: '项目一' }] })
    expect(rpc(service, key, deviceId, 'sessions/list')).toMatchObject({
      result: { items: [{ title: '原对话' }] },
    })

    // 桌面端改名后：手机下一次轮询拿到的就是新名字，不需要重新配对。
    worker.projects[0]!.name = '改名后的项目'
    conversation.title = '改名后的对话'
    expect(rpc(service, key, deviceId, 'projects/list')).toMatchObject({
      result: [{ name: '改名后的项目' }],
    })
    expect(rpc(service, key, deviceId, 'sessions/list')).toMatchObject({
      result: { items: [{ title: '改名后的对话' }] },
    })
  })

  it('renames projects and conversations from the phone and validates inputs', () => {
    const conversation = { id: 's1', projectId: 'p1', title: '原对话', updatedAt: 1, running: false }
    const worker = { id: 'sw', projectId: 'p1', title: '外部会话', updatedAt: 1, running: false, workerTaskId: 'wt' }
    const renamedSessions: Array<[string, string]> = []
    const renamedProjects: Array<[string, string]> = []
    const { service } = makeService({
      projects: [{ id: 'p1', name: '项目一' }],
      conversations: {
        list: () => [conversation, worker],
        turns: () => [],
        send: async () => ({ sessionId: 's1', runId: 'r1' }),
      },
      renameSession: (sessionId, title) => {
        renamedSessions.push([sessionId, title])
        return { id: sessionId, title }
      },
      renameProject: (projectId, name) => {
        renamedProjects.push([projectId, name])
        return { id: projectId, name }
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })

    // hello 声明了两个改名方法（手机据此决定是否显示入口）。
    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true })
    if (hello.ok) {
      const methods = (hello.result as { methods: string[] }).methods
      expect(methods).toContain('sessions/rename')
      expect(methods).toContain('projects/rename')
    }

    expect(rpc(service, key, deviceId, 'sessions/rename', { sessionId: 's1', title: '  新对话名  ' })).toEqual({
      ok: true,
      result: { sessionId: 's1', title: '新对话名' },
    })
    expect(renamedSessions).toEqual([['s1', '新对话名']])
    expect(rpc(service, key, deviceId, 'projects/rename', { projectId: 'p1', name: ' 新项目名 ' })).toEqual({
      ok: true,
      result: { id: 'p1', name: '新项目名' },
    })
    expect(renamedProjects).toEqual([['p1', '新项目名']])

    // 空名称 / 空 id 直接拒绝，不落到桌面存储。
    expect(rpc(service, key, deviceId, 'sessions/rename', { sessionId: 's1', title: '   ' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_INVALID_INPUT' },
    })
    expect(rpc(service, key, deviceId, 'projects/rename', { projectId: 'p1', name: '' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_INVALID_INPUT' },
    })

    // 外部任务会话不可从手机改名；未知项目与未知会话同样拒绝。
    expect(rpc(service, key, deviceId, 'sessions/rename', { sessionId: 'sw', title: '改不了' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_SESSION_UNAVAILABLE' },
    })
    expect(rpc(service, key, deviceId, 'sessions/rename', { sessionId: 'missing', title: '改不了' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_SESSION_UNAVAILABLE' },
    })
    expect(rpc(service, key, deviceId, 'projects/rename', { projectId: 'missing', name: '改名' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PROJECT_NOT_ALLOWED' },
    })
    expect(renamedSessions).toHaveLength(1)
    expect(renamedProjects).toHaveLength(1)
  })

  it('stars, archives and removes conversations from the phone', () => {
    const conversation: RemoteConversation = {
      id: 's1',
      projectId: 'p1',
      title: '原对话',
      updatedAt: 1,
      running: false,
    }
    const worker: RemoteConversation = {
      id: 'sw',
      projectId: 'p1',
      title: '外部会话',
      updatedAt: 1,
      running: false,
      workerTaskId: 'wt',
    }
    const calls: string[] = []
    const { service } = makeService({
      projects: [{ id: 'p1', name: '项目一' }],
      conversations: {
        list: () => [conversation, worker],
        turns: () => [],
        send: async () => ({ sessionId: 's1', runId: 'r1' }),
      },
      setSessionStarred: (sessionId, starred) => {
        calls.push(`star:${sessionId}:${starred}`)
        if (sessionId === 's1') conversation.starred = starred
      },
      setSessionArchived: (sessionId, archived) => {
        calls.push(`archive:${sessionId}:${archived}`)
        if (sessionId === 's1') conversation.archived = archived
      },
      removeSession: (sessionId) => {
        calls.push(`remove:${sessionId}`)
        return { removed: [sessionId, 'child-1'] }
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })

    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true })
    if (hello.ok) {
      const methods = (hello.result as { methods: string[] }).methods
      expect(methods).toContain('sessions/setStarred')
      expect(methods).toContain('sessions/setArchived')
      expect(methods).toContain('sessions/remove')
    }

    // 星标 / 归档返回更新后的会话摘要（桌面列表已包含标记）。
    expect(rpc(service, key, deviceId, 'sessions/setStarred', { sessionId: 's1', starred: true })).toMatchObject({
      ok: true,
      result: { id: 's1', starred: true },
    })
    expect(rpc(service, key, deviceId, 'sessions/setArchived', { sessionId: 's1', archived: true })).toMatchObject({
      ok: true,
      result: { id: 's1', archived: true },
    })
    expect(rpc(service, key, deviceId, 'sessions/remove', { sessionId: 's1' })).toEqual({
      ok: true,
      result: { removed: ['s1', 'child-1'] },
    })
    expect(calls).toEqual(['star:s1:true', 'archive:s1:true', 'remove:s1'])

    // 布尔值必须显式给出；外部任务会话与未知会话都拒绝。
    expect(rpc(service, key, deviceId, 'sessions/setStarred', { sessionId: 's1', starred: 'yes' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_INVALID_INPUT' },
    })
    expect(rpc(service, key, deviceId, 'sessions/setArchived', { sessionId: 's1' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_INVALID_INPUT' },
    })
    expect(rpc(service, key, deviceId, 'sessions/remove', { sessionId: 'sw' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_SESSION_UNAVAILABLE' },
    })
    expect(rpc(service, key, deviceId, 'sessions/setStarred', { sessionId: 'missing', starred: true })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_SESSION_UNAVAILABLE' },
    })
    expect(calls).toHaveLength(3)
  })

  it('hides the rename methods when the desktop cannot rename', () => {
    const { service } = makeService()
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true })
    if (hello.ok) {
      const methods = (hello.result as { methods: string[] }).methods
      expect(methods).not.toContain('sessions/rename')
      expect(methods).not.toContain('sessions/setStarred')
      expect(methods).not.toContain('sessions/setArchived')
      expect(methods).not.toContain('sessions/remove')
      expect(methods).not.toContain('projects/rename')
    }
    expect(rpc(service, key, deviceId, 'sessions/rename', { sessionId: 's1', title: '新名字' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_METHOD_UNKNOWN' },
    })
    expect(rpc(service, key, deviceId, 'sessions/setStarred', { sessionId: 's1', starred: true })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_METHOD_UNKNOWN' },
    })
    expect(rpc(service, key, deviceId, 'sessions/setArchived', { sessionId: 's1', archived: true })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_METHOD_UNKNOWN' },
    })
    expect(rpc(service, key, deviceId, 'sessions/remove', { sessionId: 's1' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_METHOD_UNKNOWN' },
    })
    expect(rpc(service, key, deviceId, 'projects/rename', { projectId: 'p1', name: '新名字' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_METHOD_UNKNOWN' },
    })
  })

  it('prefers the phone-reported sourceLabel over the paired device name', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '杨洋的 iPhone 15')
    service.saveConfig({ enabled: true, port: 17891 })
    const expiresAt = Date.now() + 60_000
    const submitted = rpc(
      service,
      key,
      deviceId,
      'tasks/submit',
      {
        requestId: 'label-1',
        projectId: 'p1',
        title: '检查',
        description: '检查项目',
        expiresAt,
        sourceLabel: '手机 App',
      },
      { requestId: 'label-1' },
    )
    expect(submitted.ok).toBe(true)
    const task = submitted.ok ? (submitted.result as WorkerTask) : undefined
    expect(task?.sourceLabel).toBe('手机 App')
    expect(worker.createCalls).toBe(1)
  })

  it('submits readonly tasks idempotently and rejects same-id different-content', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    const expiresAt = Date.now() + 60_000
    const params = {
      requestId: 'req-1',
      projectId: 'p1',
      title: '只读检查',
      description: '检查项目状态',
      expiresAt,
    }

    const first = rpc(service, key, deviceId, 'tasks/submit', params, { requestId: 'req-1' })
    expect(first.ok).toBe(true)
    const task = first.ok ? (first.result as WorkerTask) : undefined
    expect(task?.input.mode).toBe('readonly')
    // 未自报 sourceLabel 时回退配对设备名（手机端仍能看出是哪台设备下发的）。
    expect(task?.sourceLabel).toBe('手机')
    expect(worker.createCalls).toBe(1)

    // 同一设备重试相同请求：返回原 taskId，不再创建
    const retry = rpc(service, key, deviceId, 'tasks/submit', params, { requestId: 'req-1' })
    expect(retry).toMatchObject({ ok: true, result: { id: task?.id } })
    expect(worker.createCalls).toBe(1)

    // 同 ID 不同内容拒绝
    const altered = rpc(
      service,
      key,
      deviceId,
      'tasks/submit',
      { ...params, title: '另一个任务' },
      { requestId: 'req-1' },
    )
    expect(altered).toMatchObject({ ok: false, error: { code: 'REMOTE_REQUEST_DUPLICATE' } })

    // 过期请求拒绝
    const expired = rpc(
      service,
      key,
      deviceId,
      'tasks/submit',
      { ...params, requestId: 'req-2', expiresAt: Date.now() - 1 },
      { requestId: 'req-2' },
    )
    expect(expired).toMatchObject({ ok: false, error: { code: 'REMOTE_REQUEST_EXPIRED' } })

    // 不存在的项目拒绝
    const unknownProject = rpc(
      service,
      key,
      deviceId,
      'tasks/submit',
      { ...params, requestId: 'req-3', projectId: 'missing' },
      { requestId: 'req-3' },
    )
    expect(unknownProject).toMatchObject({ ok: false, error: { code: 'REMOTE_PROJECT_NOT_ALLOWED' } })
  })

  it('treats every paired device as the same user and revokes immediately', () => {
    const { service } = makeService()
    const a = pairDevice(service, '手机 A')
    const b = pairDevice(service, '手机 B')
    service.saveConfig({ enabled: true, port: 17891 })
    const submitted = rpc(
      service,
      a.key,
      a.deviceId,
      'tasks/submit',
      {
        requestId: 'ra-1',
        projectId: 'p1',
        title: '任务',
        description: '描述',
        expiresAt: Date.now() + 60_000,
      },
      { requestId: 'ra-1' },
    )
    expect(submitted.ok).toBe(true)
    const taskId = submitted.ok ? (submitted.result as WorkerTask).id : ''

    // B 也能看到并取消 A 提交的任务（同一个用户的另一个客户端）
    expect(rpc(service, b.key, b.deviceId, 'tasks/cancel', { taskId })).toMatchObject({
      ok: true,
      result: { status: 'cancelled' },
    })

    // 解除绑定后立即拒绝
    service.revokeDevice(a.deviceId)
    expect(rpc(service, a.key, a.deviceId, 'tasks/list', {})).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_DEVICE_UNKNOWN' },
    })
  })

  it('returns every live tool step with safe summaries and outputs', () => {
    const live: RemoteRunSnapshot = {
      runId: 'run-steps',
      text: '',
      thinking: '',
      steps: [],
    }
    for (let i = 0; i < 55; i += 1) {
      live.steps.push({
        id: `step-${i}`,
        name: 'bash',
        status: i === 54 ? 'running' : 'ok',
        input: { command: `echo ${i}`, secret: 'private' },
        output: `out-${i}`,
        durationMs: i,
      })
    }
    const { service } = makeService({
      runSnapshot: () => live,
      conversations: {
        list: () => [{ id: 's-1', projectId: 'p1', title: '对话', updatedAt: 1, running: true }],
        turns: () => [{ id: 'run-steps', input: '执行', text: '', status: 'running' }],
        send: async () => ({ sessionId: 's-1', runId: 'run-steps' }),
      },
    })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true, port: 17891 })
    const reply = rpc(service, key, deviceId, 'sessions/get', { sessionId: 's-1' })
    expect(reply).toMatchObject({ ok: true })
    if (!reply.ok) throw new Error('missing live conversation')
    const result = reply.result as { turns: Array<{ steps?: Array<Record<string, unknown>> }> }
    const steps = result.turns[0]?.steps ?? []
    expect(steps).toHaveLength(55)
    expect(steps[0]).toMatchObject({ name: 'bash', status: 'ok', inputSummary: 'echo 0', output: 'out-0', durationMs: 0 })
    expect(steps[54]).toMatchObject({ name: 'bash', status: 'running', inputSummary: 'echo 54', output: 'out-54', durationMs: 54 })
    expect(JSON.stringify(reply)).not.toContain('private')
  })
})

describe('remote approval policy', () => {
  it('classifies normal, high, out-of-scope and denied rules', () => {
    expect(classifyRemoteApproval({ id: 'i1', ruleId: 'rm-recursive', ruleTitle: '危险删除' })).toMatchObject({
      risk: 'normal',
      canApprove: true,
      canReject: true,
      requiresLongPress: false,
    })
    expect(classifyRemoteApproval({ id: 'i2', ruleId: 'sudo', ruleTitle: '管理员权限' })).toMatchObject({
      risk: 'high',
      canApprove: true,
      canReject: true,
      requiresLongPress: true,
    })
    expect(
      classifyRemoteApproval({ id: 'i4', ruleId: 'sandbox-write-scope', ruleTitle: '越界写入' }),
    ).toMatchObject({ risk: 'out_of_scope', canApprove: true, requiresLongPress: true })
    expect(
      classifyRemoteApproval({ id: 'i5', ruleId: 'rm-recursive', ruleTitle: 'x', verdict: 'deny' }),
    ).toMatchObject({
      risk: 'denied',
      canApprove: false,
      canReject: false,
    })
    // 未知规则默认收紧为高危
    expect(classifyRemoteApproval({ id: 'i6', ruleId: 'new-rule', ruleTitle: '新规则' })).toMatchObject({
      risk: 'high',
      requiresLongPress: true,
    })
  })
})

describe('remote interactions over rpc', () => {
  it('lists pending approvals across all projects with risk classification', () => {
    const ia = fakeInteractions()
    const { service, worker } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const { deviceId, key } = pairDevice(service, '手机 A')
    service.saveConfig({ enabled: true, port: 17891 })

    expect(rpc(service, key, deviceId, 'projects/list')).toEqual({
      ok: true,
      result: [
        { id: 'p1', name: '项目一' },
        { id: 'p2', name: '项目二' },
      ],
    })

    const task = waitingTask(worker, { runId: 'run-normal' })
    pushApproval(ia, 'int-normal', 'run-normal')

    // 已结束任务的交互项不可见
    waitingTask(worker, { projectId: 'p2', runId: 'run-p2', title: '其他项目任务' })
    pushApproval(ia, 'int-p2', 'run-p2')
    const doneTask = waitingTask(worker, { runId: 'run-done', title: '已结束任务' })
    doneTask.status = 'completed'
    pushApproval(ia, 'int-done', 'run-done')

    const list = rpc(service, key, deviceId, 'interactions/list', {})
    expect(list.ok).toBe(true)
    if (list.ok) {
      const entries = list.result as RemoteInteractionEntry[]
      expect(entries.map((entry) => entry.id).sort()).toEqual(['int-normal', 'int-p2'])
      const normal = entries.find((entry) => entry.id === 'int-normal')
      expect(normal).toMatchObject({
        kind: 'approval',
        taskId: task.id,
        taskTitle: '待审批任务',
        projectId: 'p1',
        ruleId: 'rm-recursive',
        command: 'rm -rf build',
        cwd: '/tmp/p1',
        risk: 'normal',
        canApprove: true,
        canReject: true,
        requiresLongPress: false,
      })
      expect(typeof normal?.expiresAt).toBe('number')
    }

    // 过滤：按项目 / 任务 / 会话
    const byProject = rpc(service, key, deviceId, 'interactions/list', { projectId: 'p2' })
    expect(byProject.ok && (byProject.result as RemoteInteractionEntry[]).map((entry) => entry.id)).toEqual(['int-p2'])
    const byTask = rpc(service, key, deviceId, 'interactions/list', { taskId: task.id })
    expect(byTask.ok && (byTask.result as RemoteInteractionEntry[]).map((entry) => entry.id)).toEqual(['int-normal'])
    expect(rpc(service, key, deviceId, 'interactions/list', { projectId: 'missing' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PROJECT_NOT_ALLOWED' },
    })

    // 高危与越界写入：可见可批但需长按确认；越界写入带目标路径与预览
    waitingTask(worker, { runId: 'run-sudo', title: '高危任务' })
    pushApproval(ia, 'int-sudo', 'run-sudo', {
      command: 'sudo rm -rf /tmp/x',
      signature: 'sig-sudo',
      rule: { id: 'sudo', title: '管理员权限命令', reason: '需要管理员权限' },
    })
    waitingTask(worker, { runId: 'run-write', title: '越界写入任务' })
    pushApproval(ia, 'int-write', 'run-write', {
      command: 'echo 1 > /etc/hosts',
      signature: 'write-scope:/etc/hosts',
      rule: { id: 'sandbox-write-scope', title: '写入授权目录之外', reason: '该路径不在授权范围' },
      preview: ['授权后临时允许写入：/etc/hosts', '命令涉及：/etc/hosts'],
    })
    const withRisks = rpc(service, key, deviceId, 'interactions/list', {})
    expect(withRisks.ok).toBe(true)
    if (withRisks.ok) {
      const entries = withRisks.result as RemoteInteractionEntry[]
      expect(entries.find((entry) => entry.id === 'int-sudo')).toMatchObject({
        kind: 'approval',
        risk: 'high',
        canApprove: true,
        canReject: true,
        requiresLongPress: true,
      })
      expect(entries.find((entry) => entry.id === 'int-write')).toMatchObject({
        kind: 'approval',
        risk: 'out_of_scope',
        targetPath: '/etc/hosts',
        canApprove: true,
        requiresLongPress: true,
        preview: ['授权后临时允许写入：/etc/hosts', '命令涉及：/etc/hosts'],
      })
    }

    // 策略禁止项：无批准、无拒绝入口
    waitingTask(worker, { runId: 'run-deny', title: '禁止项任务' })
    pushApproval(ia, 'int-deny', 'run-deny', {
      rule: { id: 'fork-bomb', title: 'Fork 炸弹', reason: '会耗尽进程资源' },
    })
    const withDenied = rpc(service, key, deviceId, 'interactions/list', {})
    expect(withDenied.ok).toBe(true)
    if (withDenied.ok) {
      const entries = withDenied.result as RemoteInteractionEntry[]
      expect(entries.find((entry) => entry.id === 'int-deny')).toMatchObject({
        kind: 'approval',
        risk: 'denied',
        canApprove: false,
        canReject: false,
        note: '桌面策略禁止该操作，无法批准',
      })
    }
  })

  it('applies approval responses idempotently, records the source device and refuses denied items', () => {
    const ia = fakeInteractions()
    const { service, worker, records } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const { deviceId, key } = pairDevice(service, '手机 A')
    service.saveConfig({ enabled: true, port: 17891 })
    const task = waitingTask(worker, { runId: 'run-1' })
    pushApproval(ia, 'int-1', 'run-1')

    const first = rpc(service, key, deviceId, 'interactions/respond', {
      interactionId: 'int-1',
      kind: 'approval',
      decision: 'approve',
    })
    expect(first).toMatchObject({
      ok: true,
      result: {
        interactionId: 'int-1',
        kind: 'approval',
        decision: 'approve',
        accepted: true,
        taskId: task.id,
        taskStatus: 'running',
      },
    })
    expect(ia.responded).toEqual([
      {
        interactionId: 'int-1',
        response: { kind: 'approval', decision: 'approve' },
        device: { id: deviceId, name: '手机 A' },
      },
    ])
    expect(records.find(deviceId, 'int-1')?.result).toMatchObject({ accepted: true, kind: 'approval' })

    // 重复同一回应：返回原结果，不重复回写交互通道
    const repeat = rpc(service, key, deviceId, 'interactions/respond', {
      interactionId: 'int-1',
      kind: 'approval',
      decision: 'approve',
    })
    expect(repeat).toEqual(first)
    expect(ia.responded).toHaveLength(1)

    // 已决议后反向决议：按已失效返回，并附当前任务状态
    const conflict = rpc(service, key, deviceId, 'interactions/respond', {
      interactionId: 'int-1',
      kind: 'approval',
      decision: 'deny',
    })
    expect(conflict).toMatchObject({
      ok: true,
      result: { accepted: false, reason: 'stale', taskId: task.id, taskStatus: 'running' },
    })

    // 不存在 / 已失效的项
    const stale = rpc(service, key, deviceId, 'interactions/respond', {
      interactionId: 'missing',
      kind: 'approval',
      decision: 'deny',
    })
    expect(stale).toMatchObject({
      ok: true,
      result: { interactionId: 'missing', kind: 'approval', decision: 'deny', accepted: false, reason: 'stale' },
    })

    // 策略禁止项（denied）：任何决议都被拒绝
    waitingTask(worker, { runId: 'run-deny' })
    pushApproval(ia, 'int-deny', 'run-deny', {
      rule: { id: 'fork-bomb', title: 'Fork 炸弹', reason: '会耗尽进程资源' },
    })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-deny',
        kind: 'approval',
        decision: 'approve',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_APPROVAL_NOT_ALLOWED' } })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-deny',
        kind: 'approval',
        decision: 'deny',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_APPROVAL_NOT_ALLOWED' } })

    // 回应形状校验
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-deny',
        kind: 'approval',
        decision: 'reject',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-deny',
        kind: 'plan',
        decision: 'approve',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
  })

  it('answers ask_user questions in a conversation with idempotent results', () => {
    const ia = fakeInteractions()
    const live: RemoteRunSnapshot = {
      runId: 'run-q',
      text: '',
      thinking: '需要确认框架',
      steps: [],
      lastDeltaKind: 'thinking',
    }
    const { service } = makeService({
      interactions: ia.port,
      conversations: {
        list: () => [{ id: 's-1', projectId: 'p1', title: '对话', updatedAt: 1, running: true, lastRunId: 'run-q' }],
        turns: () => [{ id: 'run-q', input: '做个页面', text: '', status: 'running' }],
        send: async () => ({ sessionId: 's-1', runId: 'run-q' }),
      },
      runSnapshot: () => live,
    })
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    ia.pending.push({ interactionId: 'int-q', kind: 'ask_user', askUser: askUserPayload('run-q') })

    // 对话详情带出该会话当前活动运行的待处理提问
    const detail = rpc(service, key, deviceId, 'sessions/get', { sessionId: 's-1' })
    expect(detail).toMatchObject({
      ok: true,
      result: {
        interactions: [
          {
            id: 'int-q',
            kind: 'ask_user',
            questions: [{ id: 'q1', header: '框架' }, { id: 'q2' }],
          },
        ],
        turns: [{ id: 'run-q', status: 'running', phase: 'waiting_approval' }],
      },
    })
    const listed = rpc(service, key, deviceId, 'interactions/list', { sessionId: 's-1' })
    expect(listed).toMatchObject({
      ok: true,
      result: [{ id: 'int-q', kind: 'ask_user', sessionId: 's-1', projectId: 'p1' }],
    })

    // 类型不匹配 / 回答格式不合法 / 缺少会话绑定
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-q',
        kind: 'approval',
        decision: 'approve',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-q',
        kind: 'ask_user',
        sessionId: 's-1',
        answers: 'x',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-q',
        kind: 'ask_user',
        answers: [['React']],
      }),
    ).toMatchObject({ ok: true, result: { accepted: false, reason: 'stale' } })

    const params = {
      interactionId: 'int-q',
      kind: 'ask_user' as const,
      sessionId: 's-1',
      answers: [['React'], ['要暗色主题']],
    }
    const first = rpc(service, key, deviceId, 'interactions/respond', params)
    expect(first).toMatchObject({
      ok: true,
      result: { interactionId: 'int-q', kind: 'ask_user', accepted: true },
    })
    expect(first).not.toHaveProperty('result.decision')
    expect(ia.responded).toEqual([
      {
        interactionId: 'int-q',
        response: { kind: 'ask_user', answers: [['React'], ['要暗色主题']] },
        device: { id: deviceId, name: '手机' },
      },
    ])

    // 重复同一回应幂等，不重复回写
    expect(rpc(service, key, deviceId, 'interactions/respond', params)).toEqual(first)
    expect(ia.responded).toHaveLength(1)

    // 不同回答按已失效处理
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        ...params,
        answers: [['Vue'], []],
      }),
    ).toMatchObject({ ok: true, result: { accepted: false, reason: 'stale' } })
  })

  it('lists and responds to a plan confirmation in a conversation', () => {
    const ia = fakeInteractions()
    const live: RemoteRunSnapshot = {
      runId: 'run-p',
      text: '',
      thinking: '',
      steps: [],
      lastDeltaKind: 'text',
    }
    const { service } = makeService({
      interactions: ia.port,
      conversations: {
        list: () => [{ id: 's-1', projectId: 'p1', title: '写代码', updatedAt: 1, running: true, lastRunId: 'run-p' }],
        turns: () => [],
        send: async () => ({ sessionId: 's-1', runId: 'run-p' }),
      },
      runSnapshot: () => live,
    })
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    ia.pending.push({ interactionId: 'int-plan', kind: 'plan', plan: planPayload('run-p') })

    expect(rpc(service, key, deviceId, 'interactions/list', { sessionId: 's-1' })).toMatchObject({
      ok: true,
      result: [
        {
          id: 'int-plan',
          kind: 'plan',
          goal: '给设置页加开关',
          steps: ['读现有设置结构', '加开关并持久化'],
          scope: ['src/components/SettingsView.tsx'],
          verification: ['bun run test'],
          risks: ['改错保存逻辑'],
        },
      ],
    })

    // 对话交互必须绑定会话
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-plan',
        kind: 'plan',
        decision: 'approve',
      }),
    ).toMatchObject({ ok: true, result: { accepted: false, reason: 'stale' } })

    // 方案只接受 approve / reject（不支持远程 skip-session）
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-plan',
        kind: 'plan',
        sessionId: 's-1',
        decision: 'skip-session',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })

    const rejectParams = {
      interactionId: 'int-plan',
      kind: 'plan' as const,
      sessionId: 's-1',
      decision: 'reject' as const,
      feedback: '别动配置文件',
    }
    const rejected = rpc(service, key, deviceId, 'interactions/respond', rejectParams)
    expect(rejected).toMatchObject({
      ok: true,
      result: { interactionId: 'int-plan', kind: 'plan', decision: 'reject', accepted: true },
    })
    expect(ia.responded).toEqual([
      {
        interactionId: 'int-plan',
        response: { kind: 'plan', decision: 'reject', feedback: '别动配置文件' },
        device: { id: deviceId, name: '手机' },
      },
    ])
    expect(rpc(service, key, deviceId, 'interactions/respond', rejectParams)).toEqual(rejected)

    // 方案批准路径（第二次交互）
    ia.pending.push({ interactionId: 'int-plan-2', kind: 'plan', plan: planPayload('run-p') })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-plan-2',
        kind: 'plan',
        sessionId: 's-1',
        decision: 'approve',
      }),
    ).toMatchObject({
      ok: true,
      result: { interactionId: 'int-plan-2', kind: 'plan', decision: 'approve', accepted: true },
    })
  })

  it('shows expired interactions as stale on respond', () => {
    const ia = fakeInteractions()
    const { service, worker } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    waitingTask(worker, { runId: 'run-exp' })
    pushApproval(ia, 'int-exp', 'run-exp', { expiresAt: Date.now() - 1 })
    expect(rpc(service, key, deviceId, 'interactions/list', {})).toMatchObject({ ok: true, result: [] })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'int-exp',
        kind: 'approval',
        decision: 'approve',
      }),
    ).toMatchObject({ ok: true, result: { accepted: false, reason: 'stale' } })
  })
})

describe('remote display names', () => {
  it('falls back to the hostname and renames a device from the desktop', () => {
    const { service } = makeService()
    expect(service.snapshot().desktopName).toBe('studio-mac')
    const { deviceId } = pairDevice(service, '旧手机')
    const renamed = service.renameDevice(deviceId, '  杨杨的 Pixel 9  ')
    expect(renamed.devices[0]?.name).toBe('杨杨的 Pixel 9')
    expect(() => service.renameDevice(deviceId, '   ')).toThrow(/REMOTE_INVALID_INPUT/)
    expect(() => service.renameDevice(deviceId, 'x'.repeat(41))).toThrow(/REMOTE_INVALID_INPUT/)
    expect(() => service.renameDevice('rd-missing', '新名字')).toThrow(/REMOTE_DEVICE_UNKNOWN/)
  })

  it('syncs phone and computer names through the signed profile RPC', () => {
    const { service } = makeService({ hostname: 'yangyang-mac.local' })
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true })
    expect(rpc(service, key, deviceId, 'profile/get')).toMatchObject({
      ok: true,
      result: { desktopName: 'yangyang-mac', deviceName: '手机' },
    })
    expect(
      rpc(service, key, deviceId, 'profile/update', {
        desktopName: '书房 MacBook',
        deviceName: '杨杨的 Pixel 9',
      }),
    ).toMatchObject({
      ok: true,
      result: { desktopName: '书房 MacBook', deviceName: '杨杨的 Pixel 9' },
    })
    expect(service.snapshot().desktopName).toBe('书房 MacBook')
    expect(service.snapshot().devices[0]?.name).toBe('杨杨的 Pixel 9')

    // 只切换开关、不带名称的保存不会抹掉已自定义的电脑名称。
    const toggled = service.saveConfig({ enabled: true })
    expect(toggled.desktopName).toBe('书房 MacBook')
    const desktopRenamed = service.saveConfig({ enabled: true, desktopName: '  新电脑名  ' })
    expect(desktopRenamed.desktopName).toBe('新电脑名')
    expect(rpc(service, key, deviceId, 'profile/get')).toMatchObject({
      ok: true,
      result: { desktopName: '新电脑名', deviceName: '杨杨的 Pixel 9' },
    })
    expect(rpc(service, key, deviceId, 'profile/update', { deviceName: '' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_INVALID_INPUT' },
    })
    expect(rpc(service, key, deviceId, 'profile/update', { desktopName: 'x'.repeat(41) })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_INVALID_INPUT' },
    })
  })
})

describe('remote pair status and embedded network', () => {
  it('reports pairing status until desktop confirmation', () => {
    const { service } = makeService()
    const key = phoneKeyPair()
    expect(service.pairStatus({ sessionId: 'x', publicKey: key.publicKey })).toEqual({
      status: 'expired',
    } satisfies RemotePairStatusResult)

    const qr = service.startPairing().pairing!
    const request = service.submitPairRequest({
      sessionId: qr.sessionId,
      code: qr.code,
      name: '手机',
      publicKey: key.publicKey,
      signature: key.sign(qr.nonce),
    })
    expect(service.pairStatus({ sessionId: qr.sessionId, publicKey: key.publicKey })).toEqual({
      status: 'pending',
    })
    service.confirmPairing({ requestId: request.requestId })
    const approved = service.pairStatus({ sessionId: qr.sessionId, publicKey: key.publicKey })
    expect(approved).toMatchObject({ status: 'approved', device: { name: '手机' } })
    expect(approved.device).toEqual({ id: expect.any(String), name: '手机' })
    expect(() => service.pairStatus({ sessionId: qr.sessionId, publicKey: 'bad' })).toThrow(
      /REMOTE_INVALID_INPUT/,
    )
  })

  it('uses only the embedded endpoint in pairing and hello', () => {
    const { service } = makeService({ online: true })
    service.saveConfig({ enabled: true })
    const { key, deviceId } = pairDevice(service)
    const endpoints = service.startPairing().pairing!.endpoints
    expect(endpoints).toEqual([
      { kind: 'iroh', endpointId: 'desktop-endpoint', ticket: 'desktop-ticket' },
    ])
    expect(rpc(service, key, deviceId, 'hello')).toMatchObject({ result: { endpoints } })
  })

  it('reads the latest endpoint ticket when generating a new pairing code', () => {
    let ticket = 'ticket-before-network-change'
    const { service } = makeService({
      network: () => ({
        state: 'online',
        endpoint: { kind: 'iroh', endpointId: 'desktop-endpoint', ticket },
        peers: [],
        relays: [],
      }),
    })
    service.saveConfig({ enabled: true })
    expect(service.startPairing().pairing!.endpoints).toEqual([
      { kind: 'iroh', endpointId: 'desktop-endpoint', ticket: 'ticket-before-network-change' },
    ])
    ticket = 'ticket-after-network-change'
    expect(service.startPairing().pairing!.endpoints).toEqual([
      { kind: 'iroh', endpointId: 'desktop-endpoint', ticket: 'ticket-after-network-change' },
    ])
  })

  it('exposes online phone peer paths from the iroh network', () => {
    const peers = [
      { name: 'nioma-phone', id: 'peer-1', path: { mode: 'direct' as const, addr: '192.168.1.8:41641', rttMs: 8 } },
      { name: 'nioma-phone-1', id: 'peer-2', path: { mode: 'relay' as const, addr: 'https://relay.example.', rttMs: 90 } },
    ]
    const { service } = makeService({ online: true, peers })
    expect(service.snapshot().peers).toEqual(peers)
    expect(makeService().service.snapshot().peers).toEqual([])
  })
})

describe('remote diagnostics', () => {
  it('records recent requests with result, device and duration but without params', () => {
    const { service } = makeService()
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    rpc(service, key, deviceId, 'hello')
    rpc(service, key, 'rd-unknown', 'hello')

    const entries = service.snapshot().diagnostics.recentRequests
    expect(entries[0]).toMatchObject({
      method: 'hello',
      ok: false,
      deviceId: 'rd-unknown',
      errorCode: 'REMOTE_DEVICE_UNKNOWN',
    })
    expect(entries[1]).toMatchObject({ method: 'hello', ok: true, deviceId, deviceName: '手机' })
    expect(typeof entries[0]?.durationMs).toBe('number')
    expect(entries.some((entry) => entry.method === 'pair' && entry.ok)).toBe(true)

    const serialized = JSON.stringify(service.snapshot().diagnostics)
    expect(serialized).not.toContain('signature')
    expect(serialized).not.toContain('params')
  })

  it('keeps at most 50 recent requests', () => {
    const { service } = makeService()
    const key = phoneKeyPair()
    for (let i = 0; i < 60; i += 1) rpc(service, key, 'rd-unknown', 'hello')
    expect(service.snapshot().diagnostics.recentRequests).toHaveLength(50)
  })
})

describe('remote task progress and follow-up', () => {
  it('reports live progress from the run snapshot and null without a live run', () => {
    const live: RemoteRunSnapshot = {
      text: '正在检查项目文件',
      thinking: '先读 package.json',
      steps: [
        { id: 's1', name: 'bash', input: {}, status: 'ok' },
        { id: 's2', name: 'read', input: {}, status: 'running' },
      ],
      lastDeltaKind: 'text',
    }
    let snapshot: RemoteRunSnapshot | undefined = live
    const { service, worker } = makeService({ runSnapshot: () => snapshot })
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    const task = waitingTask(worker, { runId: 'run-1' })
    task.status = 'running'
    task.sessionId = 's-1'

    expect(rpc(service, key, deviceId, 'tasks/progress', { taskId: task.id })).toMatchObject({
      ok: true,
      result: {
        taskId: task.id,
        status: 'running',
        phase: 'tool',
        activeTool: 'read',
        text: '正在检查项目文件',
        thinking: '先读 package.json',
        steps: [
          { name: 'bash', status: 'ok' },
          { name: 'read', status: 'running' },
        ],
      },
    })

    // 没有进行中的 run（排队 / 已结束）时返回 null
    snapshot = undefined
    expect(rpc(service, key, deviceId, 'tasks/progress', { taskId: task.id })).toEqual({
      ok: true,
      result: null,
    })
  })

  it('lets a paired device append messages to a task and continues the session', () => {
    const { service, worker } = makeService()
    const a = pairDevice(service, '手机 A')
    const b = pairDevice(service, '手机 B')
    service.saveConfig({ enabled: true, port: 17891 })
    const submitted = rpc(
      service,
      a.key,
      a.deviceId,
      'tasks/submit',
      {
        requestId: 'ra-msg',
        projectId: 'p1',
        title: '继续测试',
        description: '第一轮',
        expiresAt: Date.now() + 60_000,
      },
      { requestId: 'ra-msg' },
    )
    expect(submitted.ok).toBe(true)
    const task = (submitted.ok ? submitted.result : undefined) as WorkerTask
    worker.getTask(task.id).status = 'completed'
    worker.getTask(task.id).result = {
      summary: 'done',
      changedFiles: [],
      verification: [],
      durationSeconds: 1,
    }

    expect(
      rpc(service, a.key, a.deviceId, 'tasks/message', {
        taskId: task.id,
        content: '再检查一下测试',
      }),
    ).toMatchObject({ ok: true, result: { id: task.id, status: 'queued', attempt: 2 } })
    expect(worker.sentMessages).toEqual([{ taskId: task.id, content: '再检查一下测试' }])

    // 同一用户的另一台设备也能继续该任务
    worker.getTask(task.id).status = 'completed'
    expect(
      rpc(service, b.key, b.deviceId, 'tasks/message', { taskId: task.id, content: '换台手机继续' }),
    ).toMatchObject({ ok: true })

    // 空内容 / 未知任务
    expect(
      rpc(service, a.key, a.deviceId, 'tasks/message', { taskId: task.id, content: '   ' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
    expect(
      rpc(service, a.key, a.deviceId, 'tasks/message', { taskId: 'missing', content: 'x' }),
    ).toMatchObject({ ok: false, error: { code: 'WORKER_TASK_NOT_FOUND' } })
  })
})

describe('remote write task submission', () => {
  it('submits write tasks and hashes mode for idempotency', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    const expiresAt = Date.now() + 60_000
    const params = {
      requestId: 'rw-1',
      projectId: 'p1',
      title: '写任务',
      description: '创建测试文件',
      mode: 'write',
      expiresAt,
    }
    const first = rpc(service, key, deviceId, 'tasks/submit', params, { requestId: 'rw-1' })
    expect(first).toMatchObject({ ok: true, result: { input: { mode: 'write' } } })
    expect(worker.createCalls).toBe(1)

    // 同 requestId 同内容（含 mode）重试：返回原任务
    const retry = rpc(service, key, deviceId, 'tasks/submit', params, { requestId: 'rw-1' })
    expect(retry).toMatchObject({ ok: true, result: { id: (first as { result: WorkerTask }).result.id } })
    expect(worker.createCalls).toBe(1)

    // 同 requestId 但改成只读：内容 hash 不同，拒绝
    const changedMode = rpc(
      service,
      key,
      deviceId,
      'tasks/submit',
      { ...params, mode: 'readonly' },
      { requestId: 'rw-1' },
    )
    expect(changedMode).toMatchObject({ ok: false, error: { code: 'REMOTE_REQUEST_DUPLICATE' } })

    // 旧客户端省略 mode 仍按只读提交
    const readonly = rpc(
      service,
      key,
      deviceId,
      'tasks/submit',
      { requestId: 'rw-2', projectId: 'p1', title: '只读任务', description: '检查', expiresAt },
      { requestId: 'rw-2' },
    )
    expect(readonly).toMatchObject({ ok: true, result: { input: { mode: 'readonly' } } })

    // 非法 mode 拒绝
    expect(
      rpc(
        service,
        key,
        deviceId,
        'tasks/submit',
        { ...params, requestId: 'rw-3', mode: 'admin' },
        { requestId: 'rw-3' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
  })
})

describe('remote capabilities and hello limits', () => {
  it('declares explicit capabilities and filters methods the desktop cannot serve', () => {
    const { service } = makeService({ attachments: true })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true, result: { capabilities: ['run-status', 'task-result', 'attachments'] } })
    const result = (hello as { ok: true; result: { methods: string[]; limits: { attachments?: unknown } } }).result
    expect(result.methods).toContain('attachments/begin')
    expect(result.methods).not.toContain('changes/list')
    expect(result.limits.attachments).toMatchObject({ maxPerTurn: 8, chunkSize: 128 * 1024 })

    // 老电脑：没有附件存储与轮次改动端口，不列出也不声明对应能力。
    const legacy = makeService()
    const legacyPair = pairDevice(legacy.service)
    legacy.service.saveConfig({ enabled: true })
    const legacyHello = rpc(legacy.service, legacyPair.key, legacyPair.deviceId, 'hello')
    const legacyResult = (legacyHello as { ok: true; result: { methods: string[]; capabilities: string[]; limits: Record<string, unknown> } }).result
    expect(legacyResult.capabilities).toEqual(['run-status', 'task-result'])
    expect(legacyResult.methods).not.toContain('attachments/begin')
    expect(legacyResult.methods).not.toContain('changes/list')
    expect(legacyResult.limits.attachments).toBeUndefined()
  })

  it('rejects attachment and change RPCs when the desktop cannot serve them', () => {
    const { service } = makeService()
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    expect(
      rpc(service, key, deviceId, 'attachments/begin', { name: 'a.txt', size: 1, projectId: 'p1', draftId: 'd1' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_METHOD_UNKNOWN' } })
    expect(
      rpc(service, key, deviceId, 'changes/list', { sessionId: 's1', turnId: 't1' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_METHOD_UNKNOWN' } })
  })
})

describe('remote attachment uploads', () => {
  const session = { id: 's1', projectId: 'p1', title: '项目对话', updatedAt: 1, running: false }

  function conversations(sent: unknown[]) {
    return {
      list: () => [session],
      turns: () => [],
      send: async (input: { projectId: string; sessionId?: string; content: string; attachmentIds?: string[] }) => {
        sent.push(input)
        return { sessionId: input.sessionId ?? 's-new', runId: 'run-1' }
      },
    }
  }

  function sendRequest(
    service: RemoteService,
    key: ReturnType<typeof phoneKeyPair>,
    deviceId: string,
    requestId: string,
    params: Record<string, unknown>,
    issuedAt?: number,
  ) {
    const payload = {
      method: 'sessions/send' as const,
      deviceId,
      requestId,
      issuedAt: issuedAt ?? Date.now(),
      params,
    }
    return service.handleHttpRpc({
      ...payload,
      protocolVersion: 1,
      signature: key.sign(remoteSigningPayload(payload)),
    })
  }

  it('only reads chunks belonging to a visible turn and session', () => {
    const { service, attachmentService } = makeService({
      attachments: true,
      conversations: conversations([]),
      turnDetail: (_session, turn) => ({
        steps: [], changes: [], status: 'done',
        attachments: turn === 't' ? [file] : [],
      }),
    })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    const file = attachmentService.createFile('s1', Buffer.from('abcdef').toString('base64'), 'note.txt', 'text/plain')
    const read = (overrides = {}) => rpc(service, key, deviceId, 'attachments/read', {
      sessionId: 's1', turnId: 't', attachmentId: file.id, offset: 2, ...overrides,
    })
    expect(read()).toMatchObject({ ok: true, result: { offset: 2, size: 6, data: 'Y2RlZg==' } })
    for (const invalid of [{ offset: -1 }, { offset: 6 }, { turnId: 'other' }, { sessionId: 'other' }, { attachmentId: '../file' }]) {
      expect(read(invalid)).toMatchObject({ ok: false })
    }
  })

  it('uploads chunks idempotently, rejects conflicts, and sends the attachment with the message', async () => {
    const sent: Array<{ content: string; attachmentIds?: string[] }> = []
    const { service, attachmentService } = makeService({
      attachments: true,
      conversations: conversations(sent),
    })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    const content = Buffer.from('unique-marker-附件内容', 'utf8')
    const begin = rpc(service, key, deviceId, 'attachments/begin', {
      name: '截图说明.txt',
      size: content.length,
      projectId: 'p1',
      sessionId: 's1',
    })
    expect(begin).toMatchObject({ ok: true })
    const { uploadId, chunkSize } = (begin as { ok: true; result: { uploadId: string; chunkSize: number } }).result
    expect(chunkSize).toBe(128 * 1024)

    const data = content.toString('base64')
    expect(rpc(service, key, deviceId, 'attachments/chunk', { uploadId, index: 0, data })).toMatchObject({
      ok: true,
      result: { nextIndex: 1 },
    })
    // 同序号同内容重发：幂等返回下一个序号，不重复写入。
    expect(rpc(service, key, deviceId, 'attachments/chunk', { uploadId, index: 0, data })).toMatchObject({
      ok: true,
      result: { nextIndex: 1 },
    })
    // 同序号不同内容：冲突拒绝。
    expect(
      rpc(service, key, deviceId, 'attachments/chunk', {
        uploadId,
        index: 0,
        data: Buffer.from('other').toString('base64'),
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_CONFLICT' } })
    // 跳号拒绝。
    expect(
      rpc(service, key, deviceId, 'attachments/chunk', { uploadId, index: 2, data }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_CONFLICT' } })

    const finish = rpc(service, key, deviceId, 'attachments/finish', {
      uploadId,
      sha256: createHash('sha256').update(content).digest('hex'),
    })
    expect(finish).toMatchObject({ ok: true, result: { attachment: { name: '截图说明.txt', size: content.length } } })
    const attachmentId = (finish as { ok: true; result: { attachment: { id: string } } }).result.attachment.id
    expect(attachmentService.list('s1').map((item) => item.id)).toContain(attachmentId)

    const sentResult = await sendRequest(service, key, deviceId, 'send-1', {
      projectId: 'p1',
      sessionId: 's1',
      content: '请看截图',
      attachmentIds: [attachmentId],
    })
    expect(sentResult).toMatchObject({ ok: true, result: { sessionId: 's1', runId: 'run-1' } })
    expect(sent).toEqual([{ projectId: 'p1', sessionId: 's1', content: '请看截图', attachmentIds: [attachmentId] }])

    // 发送响应丢失后的重试：同请求标识 + 同附件列表返回原结果，不重复触发模型。
    const retry = await sendRequest(service, key, deviceId, 'send-1', {
      projectId: 'p1',
      sessionId: 's1',
      content: '请看截图',
      attachmentIds: [attachmentId],
    })
    expect(retry).toMatchObject({ ok: true, result: { sessionId: 's1', runId: 'run-1' } })
    // 同请求标识但附件列表不同：去重比较包含附件列表，拒绝。
    const conflict = await sendRequest(service, key, deviceId, 'send-1', {
      projectId: 'p1',
      sessionId: 's1',
      content: '请看截图',
      attachmentIds: [],
    })
    expect(conflict).toMatchObject({ ok: false, error: { code: 'REMOTE_REQUEST_DUPLICATE' } })
    expect(sent).toHaveLength(1)
  })

  it('enforces size, type, ownership, expiry, abort and revoke rules', async () => {
    const sent: unknown[] = []
    let now = 1_000_000
    const { service, attachments } = makeService({
      attachments: true,
      conversations: conversations(sent),
      now: () => now,
    })
    const { key, deviceId } = pairDevice(service)
    const other = pairDevice(service, '另一台手机')
    service.saveConfig({ enabled: true })

    // 超过 20 MiB 直接拒绝。
    expect(
      rpc(service, key, deviceId, 'attachments/begin', {
        name: 'big.bin',
        size: 20 * 1024 * 1024 + 1,
        projectId: 'p1',
        draftId: 'draft-1',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_TOO_LARGE' } })

    // 非图片字节声明 image/png：finish 拒绝。
    const fakeImage = Buffer.from('not-an-image', 'utf8')
    const fakeBegin = rpc(service, key, deviceId, 'attachments/begin', {
      name: 'fake.png',
      mimeType: 'image/png',
      size: fakeImage.length,
      projectId: 'p1',
      draftId: 'draft-1',
    })
    const fakeUpload = (fakeBegin as { ok: true; result: { uploadId: string } }).result.uploadId
    rpc(service, key, deviceId, 'attachments/chunk', {
      uploadId: fakeUpload,
      index: 0,
      data: fakeImage.toString('base64'),
    })
    expect(rpc(service, key, deviceId, 'attachments/finish', { uploadId: fakeUpload })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_ATTACHMENT_INVALID' },
    })

    // 草稿附件：完成上传后只有同一设备 + 同一草稿能引用发送。
    const content = Buffer.from('draft attachment', 'utf8')
    const draftBegin = rpc(service, key, deviceId, 'attachments/begin', {
      name: 'draft.txt',
      size: content.length,
      projectId: 'p1',
      draftId: 'draft-1',
    })
    const draftUpload = (draftBegin as { ok: true; result: { uploadId: string } }).result.uploadId
    // 另一台设备不能往这份上传里写数据。
    expect(
      rpc(service, other.key, other.deviceId, 'attachments/chunk', {
        uploadId: draftUpload,
        index: 0,
        data: content.toString('base64'),
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_MISSING' } })
    rpc(service, key, deviceId, 'attachments/chunk', {
      uploadId: draftUpload,
      index: 0,
      data: content.toString('base64'),
    })
    const draftFinish = rpc(service, key, deviceId, 'attachments/finish', { uploadId: draftUpload })
    const draftId = (draftFinish as { ok: true; result: { attachment: { id: string } } }).result.attachment.id
    expect(attachments?.draftCount()).toBe(1)

    // 错误的草稿标识：拒绝。
    expect(
      await sendRequest(service, key, deviceId, 'draft-wrong', {
        projectId: 'p1',
        content: '发送草稿',
        draftId: 'draft-2',
        attachmentIds: [draftId],
      }, now),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_MISSING' } })
    // 跨设备引用：拒绝。
    expect(
      await sendRequest(service, other.key, other.deviceId, 'draft-other', {
        projectId: 'p1',
        content: '跨设备',
        draftId: 'draft-1',
        attachmentIds: [draftId],
      }, now),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_MISSING' } })
    // 正确引用：通过，并把 draftId 与附件列表传给会话端口。
    expect(
      await sendRequest(service, key, deviceId, 'draft-ok', {
        projectId: 'p1',
        content: '发送草稿',
        draftId: 'draft-1',
        attachmentIds: [draftId],
      }, now),
    ).toMatchObject({ ok: true, result: { sessionId: 's-new' } })
    expect(sent).toHaveLength(1)

    // 第 9 个附件：拒绝。
    expect(
      await sendRequest(service, key, deviceId, 'draft-many', {
        projectId: 'p1',
        content: '太多附件',
        draftId: 'draft-1',
        attachmentIds: Array.from({ length: 9 }, (_, i) => `ra-${i}`),
      }, now),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_LIMIT' } })

    // 取消上传：临时文件清理，后续分块找不到该上传。
    const abortBegin = rpc(service, key, deviceId, 'attachments/begin', {
      name: 'aborted.txt',
      size: 4,
      projectId: 'p1',
      draftId: 'draft-3',
    })
    const abortedUpload = (abortBegin as { ok: true; result: { uploadId: string } }).result.uploadId
    expect(rpc(service, key, deviceId, 'attachments/abort', { uploadId: abortedUpload })).toMatchObject({
      ok: true,
      result: { aborted: true },
    })
    expect(
      rpc(service, key, deviceId, 'attachments/chunk', {
        uploadId: abortedUpload,
        index: 0,
        data: Buffer.from('data').toString('base64'),
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_MISSING' } })

    // 超时：过期后不能再分块。
    const expiredBegin = rpc(service, key, deviceId, 'attachments/begin', {
      name: 'expired.txt',
      size: 4,
      projectId: 'p1',
      draftId: 'draft-4',
    })
    const expiredUpload = (expiredBegin as { ok: true; result: { uploadId: string } }).result.uploadId
    now += 11 * 60 * 1000
    expect(
      rpc(service, key, deviceId, 'attachments/chunk', {
        uploadId: expiredUpload,
        index: 0,
        data: Buffer.from('data').toString('base64'),
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_MISSING' } })

    // 解绑设备：丢弃该设备未完成的上传与草稿附件。
    const revokeBegin = rpc(service, key, deviceId, 'attachments/begin', {
      name: 'revoked.txt',
      size: 4,
      projectId: 'p1',
      draftId: 'draft-5',
    })
    const revokedUpload = (revokeBegin as { ok: true; result: { uploadId: string } }).result.uploadId
    expect(attachments?.pendingCount()).toBeGreaterThan(0)
    service.revokeDevice(deviceId)
    expect(attachments?.pendingCount()).toBe(0)
    expect(attachments?.draftCount()).toBe(0)
    expect(revokedUpload).toBeTruthy()
  })

  it('rejects attachments that do not belong to the session', async () => {
    const sent: unknown[] = []
    const { service } = makeService({ attachments: true, conversations: conversations(sent) })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    expect(
      await sendRequest(service, key, deviceId, 'wrong-session', {
        projectId: 'p1',
        sessionId: 's1',
        content: '带附件',
        attachmentIds: ['ra-not-mine'],
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_MISSING' } })
    expect(sent).toHaveLength(0)
  })
})

describe('remote turn changes', () => {
  const session = { id: 's1', projectId: 'p1', title: '项目对话', updatedAt: 1, running: false }

  function changeService(detail: RemoteTurnDetail | undefined) {
    return makeService({
      conversations: {
        list: () => [session],
        turns: () => [],
        send: async () => ({ sessionId: 's1', runId: 'r1' }),
      },
      turnDetail: (sessionId, turnId) => (sessionId === 's1' && turnId === 't1' ? detail : undefined),
    })
  }

  it('lists project-relative changes with verification records from real tool steps', () => {
    const longDiff = ['--- a', '+++ b', ...Array.from({ length: 450 }, (_, i) => `+line ${i}`)].join('\n')
    const detail: RemoteTurnDetail = {
      status: 'failed',
      changes: [
        { path: '/tmp/p1/src/a.ts', added: 3, removed: 1, diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new' },
        { path: '/tmp/p1/src/new.ts', added: 2, removed: 0, isNew: true, diff: longDiff, diffTruncated: true },
        { path: '/tmp/p1/src/legacy.ts', added: 0, removed: 0 },
      ],
      steps: [
        { id: 'v1', name: '自动验收', input: { command: 'bun test' }, status: 'ok' },
        { id: 'v2', name: '自动验收', input: { command: 'bun run build' }, status: 'error', output: 'boom\nfailed' },
        { id: 't1', name: 'bash', input: { command: 'ls' }, status: 'ok' },
      ],
    }
    const { service } = changeService(detail)
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })

    const list = rpc(service, key, deviceId, 'changes/list', { sessionId: 's1', turnId: 't1' })
    expect(list).toMatchObject({
      ok: true,
      result: {
        status: 'failed',
        diffRecorded: true,
        verificationStatus: 'failed',
        verification: [
          { command: 'bun test', status: 'passed' },
          { command: 'bun run build', status: 'failed', detail: 'boom failed' },
        ],
        items: [
          { id: 'chg-0', path: 'src/a.ts', operation: 'modified', added: 3, removed: 1, hasDiff: true },
          { id: 'chg-1', path: 'src/new.ts', operation: 'added', added: 2, removed: 0, hasDiff: true, diffTruncated: true },
          { id: 'chg-2', path: 'src/legacy.ts', operation: 'modified', added: 0, removed: 0, hasDiff: false },
        ],
      },
    })

    // 差异分段：第一段 400 行 + 游标，第二段到末尾。
    const first = rpc(service, key, deviceId, 'changes/get', { sessionId: 's1', turnId: 't1', changeId: 'chg-1' })
    const firstResult = (first as { ok: true; result: { diff: string; nextCursor?: string; done: boolean; truncated?: string } }).result
    expect(firstResult.done).toBe(false)
    expect(firstResult.nextCursor).toBe('400')
    expect(firstResult.truncated).toBe('desktop-cap')
    expect(firstResult.diff.split('\n')).toHaveLength(400)
    const second = rpc(service, key, deviceId, 'changes/get', {
      sessionId: 's1',
      turnId: 't1',
      changeId: 'chg-1',
      cursor: firstResult.nextCursor,
    })
    expect(second).toMatchObject({ ok: true, result: { done: true } })
    expect((second as { ok: true; result: { nextCursor?: string } }).result.nextCursor).toBeUndefined()

    // 没有保存差异的文件：明确给出 record-missing，不冒充空差异。
    expect(
      rpc(service, key, deviceId, 'changes/get', { sessionId: 's1', turnId: 't1', changeId: 'chg-2' }),
    ).toMatchObject({ ok: true, result: { diff: '', done: true, truncated: 'record-missing' } })
  })

  it('rejects unknown sessions, turns, changes and non-agent conversations', () => {
    const { service } = changeService({ status: 'done', changes: [], steps: [] })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    expect(
      rpc(service, key, deviceId, 'changes/list', { sessionId: 'missing', turnId: 't1' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_SESSION_UNAVAILABLE' } })
    expect(
      rpc(service, key, deviceId, 'changes/list', { sessionId: 's1', turnId: 'missing' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_CHANGE_NOT_FOUND' } })
    expect(
      rpc(service, key, deviceId, 'changes/get', { sessionId: 's1', turnId: 't1', changeId: 'chg-9' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_CHANGE_NOT_FOUND' } })
  })

  it('reports not_run verification when no automatic verification step exists', () => {
    const detail: RemoteTurnDetail = { status: 'done', changes: [], steps: [] }
    const { service } = changeService(detail)
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })
    expect(
      rpc(service, key, deviceId, 'changes/list', { sessionId: 's1', turnId: 't1' }),
    ).toMatchObject({
      ok: true,
      result: { items: [], diffRecorded: false, verification: [], verificationStatus: 'not_run' },
    })
  })
})

describe('remote general sessions (28-A)', () => {
  type Conversation = RemoteConversation

  function generalConversation(overrides: Partial<Conversation> = {}): Conversation {
    return {
      id: 'g1',
      projectId: '',
      scope: 'general',
      tools: 'auto',
      toolsLocked: false,
      title: '新对话',
      updatedAt: 1,
      running: false,
      ...overrides,
    }
  }

  function projectConversation(overrides: Partial<Conversation> = {}): Conversation {
    return {
      id: 's1',
      projectId: 'p1',
      scope: 'project',
      title: '项目对话',
      updatedAt: 1,
      running: false,
      ...overrides,
    }
  }

  function serviceWithGeneral(
    options: {
      items?: Conversation[]
      setSessionTools?: import('./remote-service').RemoteServiceDeps['setSessionTools']
      stopSession?: import('./remote-service').RemoteServiceDeps['stopSession']
      hostConfirms?: import('./remote-service').RemoteServiceDeps['hostConfirms']
      interactions?: RemoteInteractionPort
      runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
      send?: (input: { projectId?: string; scope?: string; tools?: string; sessionId?: string; content: string }) => Promise<{ sessionId: string; runId: string }>
    } = {},
  ) {
    const items = options.items ?? [projectConversation(), generalConversation()]
    const sent: Array<{ projectId?: string; scope?: string; tools?: string; sessionId?: string; content: string }> = []
    const made = makeService({
      conversations: {
        list: () => items,
        turns: () => [],
        send: async (input) => {
          sent.push({
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
            ...(input.tools !== undefined ? { tools: input.tools } : {}),
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            content: input.content,
          })
          return (options.send ?? (async () => ({ sessionId: input.sessionId ?? 'g-new', runId: 'r-1' })))(input as never)
        },
      },
      ...(options.setSessionTools ? { setSessionTools: options.setSessionTools } : {}),
      ...(options.stopSession ? { stopSession: options.stopSession } : {}),
      ...(options.hostConfirms ? { hostConfirms: options.hostConfirms } : {}),
      ...(options.interactions ? { interactions: options.interactions } : {}),
      ...(options.runSnapshot ? { runSnapshot: options.runSnapshot } : {}),
    })
    made.service.saveConfig({ enabled: true })
    return { ...made, items, sent }
  }

  function httpRpc(
    service: RemoteService,
    key: { publicKey: string; sign: (text: string) => string },
    deviceId: string,
    method: RemoteRpcMethod,
    params: unknown,
    requestId = `req-${Math.random().toString(36).slice(2, 8)}`,
  ) {
    const issuedAt = Date.now()
    const payload = { requestId, deviceId, method, params, issuedAt }
    return service.handleHttpRpc({
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      requestId,
      deviceId,
      method,
      params,
      issuedAt,
      signature: key.sign(remoteSigningPayload(payload)),
    })
  }

  it('negotiates the general-sessions capability and its methods', () => {
    const { service } = serviceWithGeneral({
      setSessionTools: () => undefined,
      stopSession: () => true,
    })
    const { key, deviceId } = pairDevice(service, '新手机')
    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true })
    if (hello.ok) {
      const result = hello.result as { capabilities: string[]; methods: string[] }
      expect(result.capabilities).toContain('general-sessions')
      expect(result.methods).toEqual(expect.arrayContaining(['sessions/setTools', 'sessions/stop']))
    }
    // 没接工具开关 / 停止能力的电脑不声明对应方法
    const { service: bare } = makeService()
    const pair = pairDevice(bare, '旧手机')
    bare.saveConfig({ enabled: true })
    const legacy = rpc(bare, pair.key, pair.deviceId, 'hello')
    if (legacy.ok) {
      const result = legacy.result as { methods: string[] }
      expect(result.methods).not.toContain('sessions/setTools')
      expect(result.methods).not.toContain('sessions/stop')
    }
  })

  it('lists general sessions only when includeGeneral is explicit (old phone keeps the old scope)', () => {
    const { service } = serviceWithGeneral({
      items: [
        projectConversation(),
        generalConversation(),
        generalConversation({ id: 'g2', projectId: 'p1' }), // 矛盾组合：general 却有项目
        generalConversation({ id: 'g3', title: '旧电脑会话' }),
      ],
    })
    const { key, deviceId } = pairDevice(service, '手机')
    // 旧手机不传 includeGeneral：只得到项目会话
    expect(rpc(service, key, deviceId, 'sessions/list')).toMatchObject({
      result: { items: [{ id: 's1' }] },
    })
    // 新手机显式 includeGeneral：包含无项目通用会话，但不包含矛盾组合（g2 projectId 非空）
    const list = rpc(service, key, deviceId, 'sessions/list', { includeGeneral: true })
    expect(list.ok).toBe(true)
    if (list.ok) {
      const ids = (list.result as { items: Array<{ id: string }> }).items.map((item) => item.id)
      expect(ids).toEqual(['s1', 'g1', 'g3'])
    }
    // 通用会话详情需要显式 includeGeneral；不传时不可见
    expect(rpc(service, key, deviceId, 'sessions/get', { sessionId: 'g1' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_SESSION_UNAVAILABLE' },
    })
    expect(
      rpc(service, key, deviceId, 'sessions/get', { sessionId: 'g1', includeGeneral: true }),
    ).toMatchObject({ ok: true })
  })

  it('creates and continues general conversations through sessions/send', async () => {
    const { service, sent } = serviceWithGeneral()
    const { key, deviceId } = pairDevice(service, '手机')

    const created = await httpRpc(service, key, deviceId, 'sessions/send', {
      scope: 'general',
      tools: 'auto',
      content: '查看电脑上的 Node 版本',
    })
    expect(created).toMatchObject({ ok: true, result: { sessionId: 'g-new', runId: 'r-1' } })
    expect(sent[0]?.scope).toBe('general')
    expect(sent[0]?.tools).toBe('auto')
    expect(sent[0]?.projectId).toBeUndefined()

    const again = await httpRpc(service, key, deviceId, 'sessions/send', {
      scope: 'general',
      sessionId: 'g1',
      content: '还有其他版本吗？',
    })
    expect(again).toMatchObject({ ok: true, result: { sessionId: 'g1', runId: 'r-1' } })
    expect(sent[1]?.scope).toBe('general')
    expect(sent[1]?.sessionId).toBe('g1')

    // 同请求标识 + 同内容的重试返回原结果，不重复发送
    const retry = await httpRpc(
      service, key, deviceId, 'sessions/send',
      { scope: 'general', sessionId: 'g1', content: '还有其他版本吗？' },
      'same-request',
    )
    const retryAgain = await httpRpc(
      service, key, deviceId, 'sessions/send',
      { scope: 'general', sessionId: 'g1', content: '还有其他版本吗？' },
      'same-request',
    )
    expect(retry).toMatchObject({ ok: true })
    expect(retryAgain).toEqual(retry)
    expect(sent).toHaveLength(3)
  })

  it('rejects conflicting scopes, tool switching through send and attachments on general sessions', async () => {
    const { service, sent } = serviceWithGeneral()
    const { key, deviceId } = pairDevice(service, '手机')

    // 通用会话带 projectId 或对项目会话传 general：范围矛盾
    expect(
      await httpRpc(service, key, deviceId, 'sessions/send', {
        scope: 'general', projectId: 'p1', content: '你好',
      }),
    ).toMatchObject({ ok: false, error: { code: 'SCOPE_INVALID' } })
    expect(
      await httpRpc(service, key, deviceId, 'sessions/send', {
        scope: 'general', sessionId: 's1', content: '你好',
      }),
    ).toMatchObject({ ok: false, error: { code: 'SCOPE_INVALID' } })
    // 已有会话不能通过 send 切工具开关
    expect(
      await httpRpc(service, key, deviceId, 'sessions/send', {
        scope: 'general', sessionId: 'g1', tools: 'off', content: '你好',
      }),
    ).toMatchObject({ ok: false, error: { code: 'SCOPE_INVALID' } })
    // 通用会话首版不支持上传附件
    expect(
      await httpRpc(service, key, deviceId, 'sessions/send', {
        scope: 'general', content: '你好', attachmentIds: ['a1'],
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ATTACHMENT_INVALID' } })
    // 旧手机缺 projectId 的项目发送仍按非法参数拒绝
    expect(
      await httpRpc(service, key, deviceId, 'sessions/send', { content: '你好' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
    expect(sent).toHaveLength(0)
  })

  it('refuses to send into a running conversation with a distinguishable busy error', async () => {
    const running = generalConversation({ running: true, activeRunId: 'r-live' })
    const { service, sent } = serviceWithGeneral({ items: [running] })
    const { key, deviceId } = pairDevice(service, '手机')
    expect(
      await httpRpc(service, key, deviceId, 'sessions/send', {
        scope: 'general', sessionId: 'g1', content: '继续',
      }),
    ).toMatchObject({ ok: false, error: { code: 'SESSION_BUSY' } })
    expect(sent).toHaveLength(0)
  })

  it('sets general tools idempotently and reports state conflicts without writing', () => {
    const items: Conversation[] = [projectConversation(), generalConversation()]
    const applied: Array<{ sessionId: string; tools: string; expected?: string }> = []
    const { service } = serviceWithGeneral({
      items,
      setSessionTools: (sessionId, value, options) => {
        applied.push({ sessionId, tools: value, ...(options.expectedTools ? { expected: options.expectedTools } : {}) })
        // 桌面存储写入后，下一次读到的摘要就是新值
        const index = items.findIndex((item) => item.id === sessionId)
        if (index >= 0) items[index] = generalConversation({ id: sessionId, tools: value })
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')

    expect(
      rpc(service, key, deviceId, 'sessions/setTools', {
        sessionId: 'g1', tools: 'off', expectedTools: 'auto',
      }),
    ).toMatchObject({ ok: true, result: { id: 'g1', tools: 'off' } })
    expect(applied).toEqual([{ sessionId: 'g1', tools: 'off', expected: 'auto' }])

    // expectedTools 与宿主状态不一致：拒绝写入并要求刷新
    expect(
      rpc(service, key, deviceId, 'sessions/setTools', {
        sessionId: 'g1', tools: 'off', expectedTools: 'auto',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })
    expect(applied).toHaveLength(1)

    // 项目会话不能切换工具开关
    expect(
      rpc(service, key, deviceId, 'sessions/setTools', { sessionId: 's1', tools: 'off' }),
    ).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE' } })
    // 非法参数
    expect(
      rpc(service, key, deviceId, 'sessions/setTools', { sessionId: 'g1', tools: 'maybe' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
  })

  it('does not advertise sessions/setTools when the host has no service', () => {
    const { service } = serviceWithGeneral()
    const { key, deviceId } = pairDevice(service, '手机')
    expect(
      rpc(service, key, deviceId, 'sessions/setTools', { sessionId: 'g1', tools: 'off' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_METHOD_UNKNOWN' } })
  })

  it('stops only the matching run and refuses stale run ids', () => {
    const calls: Array<[string, string]> = []
    const items: Conversation[] = [generalConversation({ running: true, activeRunId: 'r-current' })]
    const { service } = serviceWithGeneral({
      items,
      stopSession: (sessionId, runId) => {
        calls.push([sessionId, runId])
        return runId === 'r-current'
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    // 旧轮次的停止请求不影响当前轮次
    expect(
      rpc(service, key, deviceId, 'sessions/stop', { sessionId: 'g1', runId: 'r-old' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_RUN_STALE' } })
    expect(calls).toHaveLength(0)
    expect(
      rpc(service, key, deviceId, 'sessions/stop', { sessionId: 'g1', runId: 'r-current' }),
    ).toMatchObject({ ok: true, result: { sessionId: 'g1', runId: 'r-current', stopped: true } })
    expect(calls).toEqual([['g1', 'r-current']])
    // 空闲会话没有可停止的轮次
    items.length = 0
    items.push(generalConversation())
    expect(
      rpc(service, key, deviceId, 'sessions/stop', { sessionId: 'g1', runId: 'r-current' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_RUN_STALE' } })
  })

  it('shows general interactions only with includeGeneral and refuses host-only confirmations', () => {
    const ia = fakeInteractions()
    const askUser = askUserPayload('r-1', { sessionId: 'g1' })
    ia.pending.push({ interactionId: 'ask-g1', kind: 'ask_user', askUser })
    const hostConfirm = approvalPayload('r-1', {
      sessionId: 'g1',
      signature: 'system-operation:appr-1',
      rule: { id: 'system-operation', title: '安装软件包', reason: '安装受控软件包' },
    })
    ia.pending.push({ interactionId: 'sys-g1', kind: 'approval', approval: hostConfirm })
    const { service } = serviceWithGeneral({
      interactions: ia.port,
      runSnapshot: (sessionId) =>
        sessionId === 'g1' ? { runId: 'r-1', text: '', thinking: '', steps: [] } : undefined,
      hostConfirms: () => [
        { id: 'dg-1', sessionId: 'g1', runId: 'r-1', title: '请求访问本机目录', expiresAt: Date.now() + 60_000 },
      ],
    })
    const { key, deviceId } = pairDevice(service, '手机')

    // 旧手机不传 includeGeneral：看不到通用会话的待处理项
    expect(rpc(service, key, deviceId, 'interactions/list')).toMatchObject({ result: [] })

    const list = rpc(service, key, deviceId, 'interactions/list', { includeGeneral: true })
    expect(list.ok).toBe(true)
    const entries = list.ok ? (list.result as RemoteInteractionEntry[]) : []
    const kinds = new Map(entries.map((entry) => [entry.id, entry.kind]))
    expect(kinds.get('ask-g1')).toBe('ask_user')
    // 系统安装审批与目录授权都只显示「请在电脑端确认」的 host_confirm，而不是普通审批
    expect(kinds.get('sys-g1')).toBe('host_confirm')
    expect(kinds.get('dg-1')).toBe('host_confirm')
    const systemEntry = entries.find((entry) => entry.id === 'sys-g1')
    expect(systemEntry?.kind === 'host_confirm' ? systemEntry.title : '').toBe('安装软件包')

    // 直接调用 interactions/respond 回应 host_confirm：宿主直接拒绝，不产生任何回应
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'sys-g1', kind: 'approval', sessionId: 'g1', decision: 'approve',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_HOST_ONLY' } })
    expect(
      rpc(service, key, deviceId, 'interactions/respond', {
        interactionId: 'dg-1', kind: 'approval', sessionId: 'g1', decision: 'approve',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_HOST_ONLY' } })
    expect(ia.responded).toHaveLength(0)

    // 普通问答仍是普通交互，通用会话里也能按范围校验回应
    const answered = rpc(service, key, deviceId, 'interactions/respond', {
      interactionId: 'ask-g1', kind: 'ask_user', sessionId: 'g1', answers: [['Vue'], ['补充']],
    })
    expect(answered).toMatchObject({ ok: true, result: { accepted: true } })
  })

  it('rejects changes for general sessions instead of exposing project diffs', () => {
    const detail: RemoteTurnDetail = { status: 'done', changes: [], steps: [] }
    const items = [generalConversation()]
    const { service } = makeService({
      conversations: {
        list: () => items,
        turns: () => [],
        send: async () => ({ sessionId: 'g1', runId: 'r-1' }),
      },
      turnDetail: () => detail,
    })
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true })
    expect(
      rpc(service, key, deviceId, 'changes/list', { sessionId: 'g1', turnId: 't1' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_SESSION_UNAVAILABLE' } })
    expect(
      rpc(service, key, deviceId, 'changes/list', { sessionId: 'g1', turnId: 't1', includeGeneral: true }),
    ).toMatchObject({ ok: false })
  })
})

describe('remote model selection and queue append (28-B)', () => {
  const models = [
    { channelId: 'ch-1', channelLabel: '渠道甲', provider: 'openai', modelId: 'gpt-x', label: 'gpt-x', available: true },
    { channelId: 'ch-2', channelLabel: '渠道乙', provider: 'deepseek', modelId: 'gpt-x', label: 'gpt-x', available: true },
    { channelId: 'ch-3', channelLabel: '停用渠道', provider: 'openai', modelId: 'm-off', label: 'm-off', available: false },
  ]

  function modelService(options: {
    items?: RemoteConversation[]
    onSet?: (sessionId: string, channelId: string, modelId: string, extra: unknown) => void
  } = {}) {
    const items = options.items ?? [
      {
        id: 'g1',
        projectId: '',
        scope: 'general',
        tools: 'auto',
        toolsLocked: false,
        channelId: 'ch-1',
        modelId: 'gpt-x',
        title: '新对话',
        updatedAt: 1,
        running: false,
      },
      { id: 's1', projectId: 'p1', scope: 'project', channelId: 'ch-1', modelId: 'gpt-x', title: '项目对话', updatedAt: 1, running: false },
      { id: 'g-busy', projectId: '', scope: 'general', tools: 'auto', title: '忙', updatedAt: 1, running: true, activeRunId: 'r-live', channelId: 'ch-1', modelId: 'gpt-x' },
    ]
    const applied: Array<{ sessionId: string; channelId: string; modelId: string; extra: unknown }> = []
    const { service } = makeService({
      conversations: {
        list: () => items,
        turns: () => [],
        send: async () => ({ sessionId: 'g-new', runId: 'r1' }),
      },
      models: () => models,
      setSessionModel: (sessionId, channelId, modelId, extra) => {
        applied.push({ sessionId, channelId, modelId, extra })
        const index = items.findIndex((item) => item.id === sessionId)
        if (index >= 0) items[index] = { ...items[index]!, channelId, modelId }
        options.onSet?.(sessionId, channelId, modelId, extra)
      },
    })
    service.saveConfig({ enabled: true })
    return { service, applied, items }
  }

  it('lists available models with channel identity and no credentials', () => {
    const { service } = modelService()
    const { key, deviceId } = pairDevice(service, '手机')
    const hello = rpc(service, key, deviceId, 'hello')
    if (hello.ok) {
      const result = hello.result as { capabilities: string[]; methods: string[] }
      expect(result.capabilities).toContain('model-select')
      expect(result.methods).toEqual(expect.arrayContaining(['models/list', 'sessions/setModel']))
    }
    const list = rpc(service, key, deviceId, 'models/list')
    expect(list).toMatchObject({ ok: true })
    if (list.ok) {
      const items = (list.result as { items: Array<Record<string, unknown>> }).items
      // 同名模型按渠道区分，且不含任何密钥字段
      expect(items.filter((item) => item.modelId === 'gpt-x').map((item) => item.channelId)).toEqual(['ch-1', 'ch-2'])
      for (const item of items) {
        expect(item).not.toHaveProperty('apiKey')
        expect(item).not.toHaveProperty('baseUrl')
      }
    }
    // 不同电脑不声明能力时不提供方法
    const legacy = makeService()
    const pair = pairDevice(legacy.service, '旧手机')
    legacy.service.saveConfig({ enabled: true })
    expect(rpc(legacy.service, pair.key, pair.deviceId, 'models/list')).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_METHOD_UNKNOWN' },
    })
  })

  it('switches the model of one session only and reports conflicts without writing', () => {
    const { service, applied, items } = modelService()
    const { key, deviceId } = pairDevice(service, '手机')
    const switched = rpc(service, key, deviceId, 'sessions/setModel', {
      sessionId: 's1',
      channelId: 'ch-2',
      modelId: 'gpt-x',
      expectedChannelId: 'ch-1',
      expectedModelId: 'gpt-x',
    })
    expect(switched).toMatchObject({ ok: true, result: { id: 's1', channelId: 'ch-2', modelId: 'gpt-x' } })
    expect(applied).toEqual([
      { sessionId: 's1', channelId: 'ch-2', modelId: 'gpt-x', extra: { expectedChannelId: 'ch-1', expectedModelId: 'gpt-x' } },
    ])
    // 另一端已切换：期望值不一致，拒绝写入并提示刷新
    expect(
      rpc(service, key, deviceId, 'sessions/setModel', {
        sessionId: 's1',
        channelId: 'ch-1',
        modelId: 'gpt-x',
        expectedChannelId: 'ch-1',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })
    expect(applied).toHaveLength(1)
    // 运行中禁止切换
    expect(
      rpc(service, key, deviceId, 'sessions/setModel', { sessionId: 'g-busy', channelId: 'ch-2', modelId: 'gpt-x' }),
    ).toMatchObject({ ok: false, error: { code: 'SESSION_BUSY' } })
    // 已下架 / 不可用模型：报错刷新，不静默换成别的模型
    expect(
      rpc(service, key, deviceId, 'sessions/setModel', { sessionId: 's1', channelId: 'ch-3', modelId: 'm-off' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })
    expect(
      rpc(service, key, deviceId, 'sessions/setModel', { sessionId: 's1', channelId: 'ch-9', modelId: 'none' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })
    // 工具状态没有被模型切换改动
    expect(items[0]).toMatchObject({ tools: 'auto' })
    // 未知会话
    expect(
      rpc(service, key, deviceId, 'sessions/setModel', { sessionId: 'missing', channelId: 'ch-1', modelId: 'gpt-x' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_SESSION_UNAVAILABLE' } })
  })

  it('creates a conversation with the chosen model and refuses changing it through send', async () => {
    const { service } = modelService()
    const { key, deviceId } = pairDevice(service, '手机')
    const payload = (params: Record<string, unknown>, requestId = `req-${Math.random().toString(36).slice(2, 7)}`) => {
      const issuedAt = Date.now()
      return service.handleHttpRpc({
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        requestId,
        deviceId,
        method: 'sessions/send',
        params,
        issuedAt,
        signature: key.sign(remoteSigningPayload({ requestId, deviceId, method: 'sessions/send', params, issuedAt })),
      })
    }
    // 新建 Chat 时选定渠道二的同名模型
    expect(
      await payload({ scope: 'general', tools: 'auto', channelId: 'ch-2', modelId: 'gpt-x', content: '你好' }),
    ).toMatchObject({ ok: true })
    // 已有会话不能通过 send 换模型
    expect(
      await payload({ scope: 'general', sessionId: 'g1', channelId: 'ch-2', modelId: 'gpt-x', content: '继续' }),
    ).toMatchObject({ ok: false, error: { code: 'SCOPE_INVALID' } })
    // 已下架/不可用的模型新建：拒绝，不静默换成别的
    expect(
      await payload({ scope: 'general', channelId: 'ch-3', modelId: 'm-off', content: '你好' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })
  })

  it('appends to the shared queue only for the current run and dedupes repeated requests', () => {
    const enqueued: Array<{ sessionId: string; text: string; requestId: string }> = []
    const seen = new Map<string, { queueId: string; position: number; status: 'queued' }>()
    const snapshots = new Map<string, { items: Array<{ id: string; text: string }>; paused: boolean; sending: boolean }>()
    const items: RemoteConversation[] = [
      { id: 'g1', projectId: '', scope: 'general', tools: 'auto', title: 'Chat', updatedAt: 1, running: true, activeRunId: 'r-live' },
      { id: 's1', projectId: 'p1', scope: 'project', title: '项目', updatedAt: 1, running: false },
    ]
    const { service } = makeService({
      conversations: { list: () => items, turns: () => [], send: async () => ({ sessionId: 'g1', runId: 'r-live' }) },
      turnQueue: {
        snapshot: (sessionId) => snapshots.get(sessionId) ?? { items: [], paused: false, sending: false },
        enqueue: (sessionId, text, requestId) => {
          // 与真实队列一致：同一 requestId 重复入队返回原队列项，不重复追加。
          const key = `${sessionId}:${requestId}`
          const existing = seen.get(key)
          if (existing) return { ...existing }
          enqueued.push({ sessionId, text, requestId })
          const current = snapshots.get(sessionId) ?? { items: [], paused: false, sending: false }
          current.items = [...current.items, { id: `q-${current.items.length + 1}`, text }]
          snapshots.set(sessionId, current)
          const result = {
            queueId: current.items[current.items.length - 1]!.id,
            position: current.items.length,
            status: 'queued' as const,
          }
          seen.set(key, result)
          return result
        },
      },
    })
    service.saveConfig({ enabled: true })
    const { key, deviceId } = pairDevice(service, '手机')
    const hello = rpc(service, key, deviceId, 'hello')
    if (hello.ok) {
      const result = hello.result as { capabilities: string[]; methods: string[] }
      expect(result.capabilities).toContain('queue-append')
      expect(result.methods).toContain('sessions/enqueue')
    }
    const first = rpc(service, key, deviceId, 'sessions/enqueue', {
      sessionId: 'g1', runId: 'r-live', requestId: 'q-req-1', content: '追加一句',
    })
    expect(first).toMatchObject({ ok: true, result: { sessionId: 'g1', queueId: 'q-1', position: 1, status: 'queued' } })
    // 重复请求：返回同一队列项，不重复入队
    const again = rpc(service, key, deviceId, 'sessions/enqueue', {
      sessionId: 'g1', runId: 'r-live', requestId: 'q-req-1', content: '追加一句',
    })
    expect(again).toMatchObject({ ok: true, result: { queueId: 'q-1', position: 1 } })
    expect(enqueued).toHaveLength(1)
    // 旧轮次的追加：拒绝并保留草稿，不转成即时发送
    expect(
      rpc(service, key, deviceId, 'sessions/enqueue', {
        sessionId: 'g1', runId: 'r-old', requestId: 'q-req-2', content: '旧轮次',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_RUN_STALE' } })
    // 空闲会话没有可绑定的活跃轮次
    expect(
      rpc(service, key, deviceId, 'sessions/enqueue', {
        sessionId: 's1', runId: 'r-live', requestId: 'q-req-3', content: '空闲',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_RUN_STALE' } })
    // 通用会话详情返回排队快照与状态
    const detail = rpc(service, key, deviceId, 'sessions/get', { sessionId: 'g1', includeGeneral: true })
    expect(detail).toMatchObject({
      ok: true,
      result: {
        queue: { paused: false, items: [{ id: 'q-1', text: '追加一句', status: 'queued' }] },
      },
    })
  })
})

describe('queue state gates model/tools and dedupes by real queue (review fixes)', () => {
  type Conversation = RemoteConversation
  const models = [
    { channelId: 'ch-1', channelLabel: '渠道甲', provider: 'openai', modelId: 'gpt-x', label: 'gpt-x', available: true },
    { channelId: 'ch-2', channelLabel: '渠道乙', provider: 'deepseek', modelId: 'gpt-x', label: 'gpt-x', available: true },
  ]

  function queueRig(options: { pausedQueue?: boolean } = {}) {
    const items: Conversation[] = [
      { id: 'g1', projectId: '', scope: 'general', tools: 'auto', toolsLocked: true, toolsLockedReason: 'queued', channelId: 'ch-1', modelId: 'gpt-x', title: 'Chat', updatedAt: 1, running: true, activeRunId: 'r-live' },
      { id: 's1', projectId: 'p1', scope: 'project', channelId: 'ch-1', modelId: 'gpt-x', title: '项目', updatedAt: 1, running: false },
    ]
    const tempDir = mkdtempSync(join(tmpdir(), 'nioma-remote-queue-'))
    const turnQueue = new TurnQueueService({
      file: join(tempDir, 'turn-queues.json'),
      isRunning: (sessionId) => sessionId === 'g1',
      sessionExists: () => true,
      send: async () => 'run',
    })
    const appliedTools: string[] = []
    const appliedModels: string[] = []
    const { service } = makeService({
      conversations: { list: () => items, turns: () => [], send: async () => ({ sessionId: 'g1', runId: 'r-live' }) },
      models: () => models,
      setSessionModel: (sessionId, channelId, modelId) => {
        appliedModels.push(`${sessionId}:${channelId}:${modelId}`)
        const index = items.findIndex((item) => item.id === sessionId)
        if (index >= 0) items[index] = { ...items[index]!, channelId, modelId }
      },
      setSessionTools: (sessionId, tools) => {
        appliedTools.push(`${sessionId}:${tools}`)
      },
      turnQueue,
    })
    service.saveConfig({ enabled: true })
    let cleanupDir: string | null = tempDir
    return {
      service,
      turnQueue,
      appliedTools,
      appliedModels,
      cleanup: () => {
        if (cleanupDir) rmSync(cleanupDir, { recursive: true, force: true })
        cleanupDir = null
      },
    }
  }

  it('refuses model switching while the queue still has pending messages (even paused)', () => {
    const rig = queueRig()
    try {
      const { key, deviceId } = pairDevice(rig.service, '手机')
      // 会话不运行，但队列已有排队消息（暂停状态）
      const queued = rig.turnQueue.enqueue('s1', '还要发的', 'req-q1')
      rig.turnQueue.setPaused('s1', true)
      expect(queued.status).toBe('queued')
      expect(
        rpc(rig.service, key, deviceId, 'sessions/setModel', {
          sessionId: 's1', channelId: 'ch-2', modelId: 'gpt-x', expectedChannelId: 'ch-1', expectedModelId: 'gpt-x',
        }),
      ).toMatchObject({ ok: false, error: { code: 'SESSION_BUSY' } })
      expect(rig.appliedModels).toEqual([])
      // 队列清空后才能切换
      rig.turnQueue.clear('s1')
      expect(
        rpc(rig.service, key, deviceId, 'sessions/setModel', {
          sessionId: 's1', channelId: 'ch-2', modelId: 'gpt-x', expectedChannelId: 'ch-1', expectedModelId: 'gpt-x',
        }),
      ).toMatchObject({ ok: true, result: { id: 's1', channelId: 'ch-2' } })
      expect(rig.appliedModels).toEqual(['s1:ch-2:gpt-x'])
    } finally {
      rig.cleanup()
    }
  })

  it('refuses tool toggle while queue has pending messages (paused included)', () => {
    const rig = queueRig()
    try {
      const { key, deviceId } = pairDevice(rig.service, '手机')
      rig.turnQueue.enqueue('g1', '排队中的', 'req-q2')
      rig.turnQueue.setPaused('g1', true)
      expect(
        rpc(rig.service, key, deviceId, 'sessions/setTools', { sessionId: 'g1', tools: 'off', expectedTools: 'auto' }),
      ).toMatchObject({ ok: false, error: { code: 'SESSION_BUSY' } })
      expect(rig.appliedTools).toEqual([])
      rig.turnQueue.clear('g1')
      expect(
        rpc(rig.service, key, deviceId, 'sessions/setTools', { sessionId: 'g1', tools: 'off', expectedTools: 'auto' }),
      ).toMatchObject({ ok: true })
      expect(rig.appliedTools).toEqual(['g1:off'])
    } finally {
      rig.cleanup()
    }
  })

  it('reports enqueue dedupe status from the real queue (queued position / removed)', async () => {
    const rig = queueRig()
    try {
      const { key, deviceId } = pairDevice(rig.service, '手机')
      const call = (requestId: string, content = '追加一句') =>
        rpc(rig.service, key, deviceId, 'sessions/enqueue', {
          sessionId: 'g1', runId: 'r-live', requestId, content,
        })
      const first = call('rq-1')
      expect(first).toMatchObject({ ok: true, result: { queueId: expect.any(String), position: 1, status: 'queued' } })
      // 桌面（同一队列）又追加一条：手机重试同一请求返回真实位置 1，不重复入队
      rig.turnQueue.append('g1', '桌面追加')
      const retry = call('rq-1')
      const firstQueueId = first.ok ? (first.result as { queueId: string }).queueId : ''
      expect(retry).toMatchObject({ ok: true, result: { queueId: firstQueueId, position: 1, status: 'queued' } })
      expect(rig.turnQueue.snapshot('g1').items.map((item) => item.text)).toEqual(['追加一句', '桌面追加'])
      // 桌面移除这条手机消息后，手机重试返回 removed（不是 sent/queued）且不会重新入队
      rig.turnQueue.remove('g1', firstQueueId)
      expect(call('rq-1')).toMatchObject({ ok: true, result: { queueId: firstQueueId, position: 0, status: 'removed' } })
      expect(rig.turnQueue.snapshot('g1').items.map((item) => item.text)).toEqual(['桌面追加'])
    } finally {
      rig.cleanup()
    }
  })
})

describe('remote session search (async index path)', () => {
  const searchItem = {
    sessionId: 's1',
    title: '会话标题',
    scope: 'project' as const,
    projectId: 'p1',
    turnId: 't1',
    snippet: '命中片段',
    updatedAt: 1,
  }

  function signedSearch(
    service: RemoteService,
    key: ReturnType<typeof phoneKeyPair>,
    deviceId: string,
    params: Record<string, unknown>,
  ) {
    const payload = {
      requestId: `search-${Math.random().toString(36).slice(2, 8)}`,
      deviceId,
      method: 'sessions/search' as const,
      params,
      issuedAt: Date.now(),
    }
    return service.handleHttpRpc({
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      ...payload,
      signature: key.sign(remoteSigningPayload(payload)),
    })
  }

  it('awaits an async searchSessions dependency through handleHttpRpc', async () => {
    const calls: unknown[] = []
    const result = { items: [searchItem] }
    const { service } = makeService({
      searchSessions: async (input) => {
        calls.push(input)
        return result
      },
    })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true })

    const response = await signedSearch(service, key, deviceId, { query: '  缓存  ', limit: 99 })
    expect(response).toEqual({ ok: true, result })
    expect(calls).toEqual([
      { query: '缓存', archived: 'active', includeGeneral: false, offset: 0, limit: 50 },
    ])
  })

  it('still supports a synchronous searchSessions result and reports async errors', async () => {
    const sync = makeService({ searchSessions: () => ({ items: [] }) })
    const syncDevice = pairDevice(sync.service)
    sync.service.saveConfig({ enabled: true })
    await expect(
      signedSearch(sync.service, syncDevice.key, syncDevice.deviceId, { query: '缓存' }),
    ).resolves.toEqual({ ok: true, result: { items: [] } })

    const failing = makeService({
      searchSessions: async () => {
        throw new Error('index exploded')
      },
    })
    const failDevice = pairDevice(failing.service)
    failing.service.saveConfig({ enabled: true })
    const failed = await signedSearch(failing.service, failDevice.key, failDevice.deviceId, {
      query: '缓存',
    })
    expect(failed).toMatchObject({ ok: false, error: { message: 'index exploded' } })

    // 参数校验（空 query）在异步路径里同样拒绝并记录诊断。
    const invalid = await signedSearch(
      sync.service,
      syncDevice.key,
      syncDevice.deviceId,
      { query: '   ' },
    )
    expect(invalid).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
  })
})

describe('remote auto mode contract', () => {
  function setup(autoModeSupported = true) {
    const state = new Map<string, boolean>()
    const items: RemoteConversation[] = [
      { id: 'p-session', projectId: 'p1', scope: 'project', title: '项目会话', updatedAt: 1, running: false },
      { id: 'g-session', projectId: '', scope: 'general', tools: 'auto', toolsLocked: false, title: '通用会话', updatedAt: 1, running: false },
    ]
    const applied: Array<{ sessionId: string; enabled: boolean }> = []
    const made = makeService({
      conversations: {
        list: () =>
          items.map((item) => ({
            ...item,
            ...(item.scope === 'project' ? { autoMode: state.get(item.id) ?? false } : {}),
          })),
        turns: () => [],
        send: async () => ({ sessionId: 'p-session', runId: 'r-1' }),
      },
      ...(autoModeSupported
        ? {
            isSessionAutoMode: (sessionId: string) => state.get(sessionId) ?? false,
            setSessionAutoMode: (sessionId: string, enabled: boolean) => {
              applied.push({ sessionId, enabled })
              if (enabled) state.set(sessionId, true)
              else state.delete(sessionId)
              return enabled
            },
          }
        : {}),
    })
    made.service.saveConfig({ enabled: true })
    const { key, deviceId } = pairDevice(made.service, '手机')
    return { ...made, key, deviceId, state, applied }
  }

  it('advertises the auto-mode capability and setAutoMode method only when supported', () => {
    const supported = setup()
    const hello = rpc(supported.service, supported.key, supported.deviceId, 'hello')
    expect(hello.ok).toBe(true)
    if (hello.ok) {
      const result = hello.result as { capabilities: string[]; methods: string[] }
      expect(result.capabilities).toContain('auto-mode')
      expect(result.methods).toContain('sessions/setAutoMode')
    }
    // 无宿主开关的旧电脑不声明能力也不列出方法
    const bare = setup(false)
    const legacy = rpc(bare.service, bare.key, bare.deviceId, 'hello')
    if (legacy.ok) {
      const result = legacy.result as { capabilities: string[]; methods: string[] }
      expect(result.capabilities).not.toContain('auto-mode')
      expect(result.methods).not.toContain('sessions/setAutoMode')
    }
    const rejected = rpc(bare.service, bare.key, bare.deviceId, 'sessions/setAutoMode', {
      sessionId: 'p-session',
      autoMode: true,
    })
    expect(rejected).toMatchObject({ ok: false, error: { code: 'REMOTE_METHOD_UNKNOWN' } })
  })

  it('lists autoMode on project sessions only', () => {
    const { service, key, deviceId } = setup()
    const response = rpc(service, key, deviceId, 'sessions/list', { includeGeneral: true })
    expect(response.ok).toBe(true)
    if (response.ok) {
      const items = (response.result as { items: RemoteConversation[] }).items
      const project = items.find((item) => item.id === 'p-session')
      const general = items.find((item) => item.id === 'g-session')
      expect(project?.autoMode).toBe(false)
      expect(general).not.toHaveProperty('autoMode')
    }
  })

  it('toggles auto mode idempotently and returns the updated conversation', () => {
    const { service, key, deviceId, applied, state } = setup()
    const on = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'p-session',
      autoMode: true,
      expectedAutoMode: false,
    })
    expect(on.ok).toBe(true)
    if (on.ok) expect((on.result as RemoteConversation).autoMode).toBe(true)
    expect(applied).toEqual([{ sessionId: 'p-session', enabled: true }])
    expect(state.get('p-session')).toBe(true)

    // 幂等：重复写同一目标值仍成功且返回当前状态
    const again = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'p-session',
      autoMode: true,
      expectedAutoMode: true,
    })
    expect(again.ok).toBe(true)

    const off = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'p-session',
      autoMode: false,
    })
    expect(off.ok).toBe(true)
    if (off.ok) expect((off.result as RemoteConversation).autoMode).toBe(false)
  })

  it('rejects stale expected values, general sessions and invalid inputs', () => {
    const { service, key, deviceId, applied } = setup()
    const conflict = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'p-session',
      autoMode: true,
      expectedAutoMode: true,
    })
    expect(conflict).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })

    const general = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'g-session',
      autoMode: true,
    })
    expect(general).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE' } })

    const missing = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'nope',
      autoMode: true,
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'REMOTE_SESSION_UNAVAILABLE' } })

    const invalid = rpc(service, key, deviceId, 'sessions/setAutoMode', {
      sessionId: 'p-session',
      autoMode: 'yes',
    })
    expect(invalid).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
    expect(applied).toEqual([])
  })

  it('refreshes the session detail cursor when auto mode changes', () => {
    const { service, key, deviceId, state } = setup()
    const first = rpc(service, key, deviceId, 'sessions/get', { sessionId: 'p-session' })
    expect(first.ok).toBe(true)
    const firstCursor = first.ok ? (first.result as { cursor: string }).cursor : ''
    // 未变化：带旧游标返回 unchanged
    const unchanged = rpc(service, key, deviceId, 'sessions/get', {
      sessionId: 'p-session',
      cursor: firstCursor,
    })
    expect(unchanged.ok && (unchanged.result as { unchanged?: boolean }).unchanged).toBe(true)
    // 模拟桌面端开启全自动后，摘要与游标都变
    state.set('p-session', true)
    const changed = rpc(service, key, deviceId, 'sessions/get', { sessionId: 'p-session' })
    expect(changed.ok).toBe(true)
    if (changed.ok) {
      const detail = changed.result as { cursor: string; session: RemoteConversation }
      expect(detail.session.autoMode).toBe(true)
      expect(detail.cursor).not.toBe(firstCursor)
    }
  })
})

describe('remote session task plan', () => {
  function makeTask(overrides: Partial<SessionTaskItem> = {}): SessionTaskItem {
    return {
      id: 't1',
      sessionId: 's1',
      text: '读代码',
      status: 'in_progress',
      order: 0,
      createdAt: 1,
      updatedAt: 2,
      completedInTurnId: 'run-1',
      ...overrides,
    }
  }

  function setup(running = false) {
    const tasks = [
      makeTask(),
      makeTask({
        id: 't2',
        text: '跑测试',
        status: 'blocked',
        order: 1,
        blockReason: '缺少凭据',
      }),
    ]
    const writes: Array<{ sessionId: string; taskId: string; status: string }> = []
    const { service } = makeService({
      sessionTasks: {
        list: () => tasks,
        setStatus: (sessionId, taskId, status) => {
          writes.push({ sessionId, taskId, status })
          const index = tasks.findIndex((item) => item.id === taskId)
          if (index < 0) throw new Error('任务步骤不存在')
          const updated = { ...tasks[index]!, sessionId, status, updatedAt: 3 }
          tasks[index] = updated
          return updated
        },
      },
      conversations: {
        list: () => [
          {
            id: 's1',
            projectId: 'p1',
            title: '任务对话',
            updatedAt: 1,
            running,
          },
          {
            id: 'g1',
            projectId: '',
            scope: 'general',
            title: 'Chat',
            updatedAt: 1,
            running: false,
          },
        ],
        turns: () => [],
        send: async () => ({ sessionId: 's1', runId: 'run-2' }),
      },
    })
    const { key, deviceId } = pairDevice(service, '手机')
    service.saveConfig({ enabled: true, port: 17891 })
    return { service, key, deviceId, tasks, writes }
  }

  it('declares the session-tasks capability and returns trimmed tasks on sessions/get', () => {
    const { service, key, deviceId } = setup()
    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({
      ok: true,
      result: {
        capabilities: expect.arrayContaining(['session-tasks']),
        methods: expect.arrayContaining(['sessions/setTaskStatus']),
      },
    })

    const detail = rpc(service, key, deviceId, 'sessions/get', { sessionId: 's1' })
    expect(detail).toMatchObject({
      ok: true,
      result: {
        tasks: [
          { id: 't1', text: '读代码', status: 'in_progress', order: 0 },
          { id: 't2', text: '跑测试', status: 'blocked', order: 1, blockReason: '缺少凭据' },
        ],
      },
    })
    if (!detail.ok) throw new Error('missing detail')
    const tasks = (detail.result as { tasks: Array<Record<string, unknown>> }).tasks
    expect(tasks[0]).not.toHaveProperty('completedInTurnId')
    expect(tasks[0]).not.toHaveProperty('createdAt')

    const general = rpc(service, key, deviceId, 'sessions/get', {
      sessionId: 'g1',
      includeGeneral: true,
    })
    expect(general).toMatchObject({ ok: true, result: { tasks: [] } })
  })

  it('changes the cursor when tasks change even without an explicit conversationChanged', () => {
    const { service, key, deviceId, tasks } = setup()
    const first = rpc(service, key, deviceId, 'sessions/get', { sessionId: 's1' })
    if (!first.ok) throw new Error('missing initial detail')
    const cursor = (first.result as { cursor: string }).cursor

    tasks[0] = { ...tasks[0]!, status: 'completed' }
    const next = rpc(service, key, deviceId, 'sessions/get', { sessionId: 's1', cursor })
    expect(next).toMatchObject({
      ok: true,
      result: {
        tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'blocked' }],
      },
    })
    if (!next.ok) throw new Error('missing changed detail')
    const detail = next.result as { cursor: string; unchanged?: boolean }
    expect(detail.unchanged).toBeUndefined()
    expect(detail.cursor).not.toBe(cursor)
  })

  it('toggles task status when idle and rejects stale, running, general or invalid requests', () => {
    const { service, key, deviceId, writes } = setup()
    const toggled = rpc(service, key, deviceId, 'sessions/setTaskStatus', {
      sessionId: 's1',
      taskId: 't1',
      status: 'completed',
      expectedStatus: 'in_progress',
    })
    expect(toggled).toEqual({
      ok: true,
      result: { item: { id: 't1', text: '读代码', status: 'completed', order: 0 } },
    })
    expect(writes).toEqual([{ sessionId: 's1', taskId: 't1', status: 'completed' }])

    const stale = rpc(service, key, deviceId, 'sessions/setTaskStatus', {
      sessionId: 's1',
      taskId: 't1',
      status: 'pending',
      expectedStatus: 'in_progress',
    })
    expect(stale).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })

    const invalid = rpc(service, key, deviceId, 'sessions/setTaskStatus', {
      sessionId: 's1',
      taskId: 't1',
      status: 'in_progress',
    })
    expect(invalid).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })

    const missing = rpc(service, key, deviceId, 'sessions/setTaskStatus', {
      sessionId: 's1',
      taskId: 'missing',
      status: 'completed',
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })

    const general = rpc(service, key, deviceId, 'sessions/setTaskStatus', {
      sessionId: 'g1',
      taskId: 't1',
      status: 'completed',
    })
    expect(general).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE' } })
    expect(writes).toHaveLength(1)

    const running = setup(true)
    const busy = rpc(running.service, running.key, running.deviceId, 'sessions/setTaskStatus', {
      sessionId: 's1',
      taskId: 't1',
      status: 'completed',
    })
    expect(busy).toMatchObject({ ok: false, error: { code: 'REMOTE_STATE_CHANGED' } })
    expect(running.writes).toEqual([])
  })

  it('does not expose task fields or methods when the desktop has no task store', () => {
    const { service } = makeService({
      conversations: {
        list: () => [{ id: 's1', projectId: 'p1', title: '对话', updatedAt: 1, running: false }],
        turns: () => [],
        send: async () => ({ sessionId: 's1', runId: 'r1' }),
      },
    })
    const { key, deviceId } = pairDevice(service)
    service.saveConfig({ enabled: true, port: 17891 })
    const hello = rpc(service, key, deviceId, 'hello')
    if (!hello.ok) throw new Error('hello failed')
    const result = hello.result as { capabilities: string[]; methods: string[] }
    expect(result.capabilities).not.toContain('session-tasks')
    expect(result.methods).not.toContain('sessions/setTaskStatus')
    expect(
      rpc(service, key, deviceId, 'sessions/setTaskStatus', {
        sessionId: 's1',
        taskId: 't1',
        status: 'completed',
      }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_METHOD_UNKNOWN' } })
  })
})
