import { generateKeyPairSync, sign } from 'node:crypto'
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
  type RemoteInteractionResponse,
  type RemotePairStatusResult,
  type RemoteRpcMethod,
  type RemoteRpcResponse,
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
  type RemoteWorkerPort,
} from './remote-service'
import { classifyRemoteApproval } from './remote-approval-policy'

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

  createTask(raw: unknown) {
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
    peers?: import('@nioma/protocol').RemoteNetworkPeer[]
    hostname?: string
    sessionExists?: (id: string) => boolean
    projects?: Array<{ id: string; name: string }>
    now?: () => number
    interactions?: RemoteInteractionPort
    runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
  } = {},
) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-remote-test-'))
  const configStore = new RemoteConfigStore(join(dir, 'remote-config.json'))
  const requests = new RemoteRequestStore(join(dir, 'remote-requests.json'))
  const records = new RemoteInteractionStore(join(dir, 'remote-interactions.json'))
  const identity = new RemoteIdentityStore(join(dir, 'remote-identity.json'))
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
    ...(options.online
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
    ...(options.conversations ? { conversations: options.conversations } : {}),
    ...(options.sessionExists ? { sessionExists: options.sessionExists } : {}),
    ...(options.interactions ? { interactions: options.interactions } : {}),
    ...(options.runSnapshot ? { runSnapshot: options.runSnapshot } : {}),
    hostname: () => options.hostname ?? 'studio-mac.local',
    ...(options.now ? { now: options.now } : {}),
  })
  return { service, configStore, requests, records, identity, worker }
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
    expect(await send('s1', 'a')).toMatchObject({ ok: true })
    expect(await send('s1', 'a')).toMatchObject({ ok: false })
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
