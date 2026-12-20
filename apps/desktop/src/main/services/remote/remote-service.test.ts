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
  type RemoteApprovalDecideResult,
  type RemoteApprovalDecision,
  type RemoteApprovalEntry,
  type RemoteBridgeHeartbeatResult,
  type RemotePairStatusResult,
  type RemoteProjectSummary,
  type RemoteRpcMethod,
  type RemoteRpcResponse,
  type ToolStep,
  type WorkerTask,
  type WorkerTaskInput,
} from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import { RemoteApprovalStore } from './remote-approval-store'
import { RemoteBridgeAuth } from './remote-auth'
import { RemoteConfigStore } from './remote-config-store'
import { RemoteIdentityStore } from './remote-identity'
import { RemoteRequestStore } from './remote-request-store'
import {
  RemoteService,
  type RemoteInteractionPort,
  type RemotePendingApproval,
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

  listAllowedProjects() {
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
    projects?: Array<{ id: string; name: string }>
    now?: () => number
    interactions?: RemoteInteractionPort
    runSnapshot?: (sessionId: string) => RemoteRunSnapshot | undefined
  } = {},
) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-remote-test-'))
  const configStore = new RemoteConfigStore(join(dir, 'remote-config.json'))
  const requests = new RemoteRequestStore(join(dir, 'remote-requests.json'))
  const approvals = new RemoteApprovalStore(join(dir, 'remote-approvals.json'))
  const auth = new RemoteBridgeAuth(new MemorySecretStore())
  const identity = new RemoteIdentityStore(join(dir, 'remote-identity.json'))
  const worker = new FakeWorker(options.projects ?? [{ id: 'p1', name: '项目一' }, { id: 'p2', name: '项目二' }])
  const service = new RemoteService({
    configStore,
    requests,
    approvals,
    auth,
    identity,
    worker,
    ...(options.interactions ? { interactions: options.interactions } : {}),
    ...(options.runSnapshot ? { runSnapshot: options.runSnapshot } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  return { service, configStore, requests, approvals, auth, identity, worker }
}

/** 内存版交互通道：模拟 InteractionBroker 的待审批列表与远端裁决回写。 */
function fakeInteractions() {
  let worker: FakeWorker | undefined
  const pending: RemotePendingApproval[] = []
  const responded: Array<{
    interactionId: string
    decision: RemoteApprovalDecision
    device: { id: string; name: string }
  }> = []
  const port: RemoteInteractionPort = {
    listPendingApprovals: () => pending.map((item) => ({ ...item })),
    respondRemoteApproval: (interactionId, decision, device) => {
      const index = pending.findIndex((item) => item.interactionId === interactionId)
      if (index < 0) return false
      const [entry] = pending.splice(index, 1)
      responded.push({ interactionId, decision, device })
      // 模拟 broker 结算后 WorkerService.handleRunEvent(interaction.resolved) 把任务恢复 running。
      const task = entry && worker ? worker.findTaskByRunId(entry.approval.runId) : undefined
      if (task && task.status === 'waiting_approval') task.status = 'running'
      return true
    },
  }
  return { port, pending, responded, attach: (target: FakeWorker) => { worker = target } }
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

/** 走完配对，返回设备 id 与手机密钥。 */
function pairDevice(
  service: RemoteService,
  name = '测试手机',
  options: { permissions?: string[]; projectIds?: string[] } = {},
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
  const snapshot = service.confirmPairing({
    requestId: request.requestId,
    projectIds: options.projectIds ?? ['p1'],
    ...(options.permissions ? { permissions: options.permissions as never } : {}),
  })
  const device = snapshot.devices.find((item) => item.name === name)
  if (!device) throw new Error('pairing failed in test setup')
  return { deviceId: device.id, key }
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('remote pairing', () => {
  it('is disabled by default and can enable listening', () => {
    const { service } = makeService()
    const snapshot = service.snapshot()
    expect(snapshot.config.enabled).toBe(false)
    expect(snapshot.running).toBe(false)
    expect(service.saveConfig({ enabled: true, port: 17891 }).config.enabled).toBe(true)
  })

  it('pairs once with a one-time QR, signature proof, and explicit confirmation', () => {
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

    const confirmed = service.confirmPairing({ requestId: good.requestId, projectIds: ['p1', 'unknown'] })
    expect(confirmed.devices).toHaveLength(1)
    expect(confirmed.devices[0]?.projectIds).toEqual(['p1'])
    expect(confirmed.devices[0]?.permissions).toContain('approveHighRisk')
    // 一次性二维码：确认后会话作废
    expect(confirmed.pairing).toBeNull()
    expect(() => service.confirmPairing({ requestId: good.requestId, projectIds: [] })).toThrow(
      /REMOTE_PAIRING_INVALID/,
    )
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

describe('remote bridge auth', () => {
  it('creates a one-time token, verifies it, and rejects after revoke', () => {
    const { service } = makeService()
    const created = service.createBridge('我的 Bridge')
    expect(created.token).toBeTruthy()
    expect(service.verifyBridgeToken(created.token)).toBe(created.client.id)
    expect(service.verifyBridgeToken('wrong')).toBeUndefined()
    expect(service.snapshot().bridgeOnline).toBe(true)
    service.revokeBridge(created.client.id)
    expect(service.verifyBridgeToken(created.token)).toBeUndefined()
  })
})

describe('remote rpc authorization and dedupe', () => {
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

  it('negotiates capabilities and hides tasks from unauthorized projects', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '手机', { projectIds: ['p1'] })
    service.saveConfig({ enabled: true, port: 17891 })
    worker.createTask({ projectId: 'p1', title: 'a', description: 'a' })
    worker.createTask({ projectId: 'p2', title: 'b', description: 'b' })

    const hello = rpc(service, key, deviceId, 'hello')
    expect(hello).toMatchObject({ ok: true, result: { protocolVersion: 1 } })

    const list = rpc(service, key, deviceId, 'tasks/list', {})
    expect(list.ok).toBe(true)
    if (list.ok) {
      const tasks = list.result as WorkerTask[]
      expect(tasks.map((task) => task.projectId)).toEqual(['p1'])
    }

    expect(rpc(service, key, deviceId, 'tasks/list', { projectId: 'p2' })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PROJECT_NOT_ALLOWED' },
    })
    const p2Task = worker.tasks.find((task) => task.projectId === 'p2')!
    expect(rpc(service, key, deviceId, 'tasks/get', { taskId: p2Task.id })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PROJECT_NOT_ALLOWED' },
    })
  })

  it('submits readonly tasks idempotently and rejects same-id different-content', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '手机', { projectIds: ['p1'] })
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
  })

  it('enforces permissions and only allows cancelling own submitted tasks', () => {
    const { service, worker } = makeService()
    const a = pairDevice(service, '手机 A', { projectIds: ['p1'] })
    const b = pairDevice(service, '手机 B', { projectIds: ['p1'] })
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

    // B 不能取消 A 提交的任务
    expect(rpc(service, b.key, b.deviceId, 'tasks/cancel', { taskId })).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PERMISSION_DENIED' },
    })
    // A 可以取消
    expect(rpc(service, a.key, a.deviceId, 'tasks/cancel', { taskId })).toMatchObject({
      ok: true,
      result: { status: 'cancelled' },
    })

    // 去掉 B 的 view 权限后不能列表
    service.updateDevice({ deviceId: b.deviceId, permissions: ['submit'] })
    expect(rpc(service, b.key, b.deviceId, 'tasks/list', {})).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PERMISSION_DENIED' },
    })

    // 撤销后立即拒绝
    service.revokeDevice(a.deviceId)
    expect(rpc(service, a.key, a.deviceId, 'tasks/list', {})).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_DEVICE_UNKNOWN' },
    })
    expect(worker.tasks.length).toBe(1)
  })
})

describe('remote approval policy', () => {
  it('classifies normal, high, out-of-scope and denied rules', () => {
    const all = ['approve', 'approveHighRisk'] as const
    expect(classifyRemoteApproval({ id: 'i1', ruleId: 'rm-recursive', ruleTitle: '危险删除' }, all)).toMatchObject({
      risk: 'normal',
      canApprove: true,
      requiresLongPress: false,
    })
    expect(classifyRemoteApproval({ id: 'i2', ruleId: 'sudo', ruleTitle: '管理员权限' }, all)).toMatchObject({
      risk: 'high',
      canApprove: true,
      requiresLongPress: true,
    })
    expect(classifyRemoteApproval({ id: 'i3', ruleId: 'sudo', ruleTitle: '管理员权限' }, ['approve'])).toMatchObject({
      risk: 'high',
      canApprove: false,
    })
    expect(
      classifyRemoteApproval({ id: 'i4', ruleId: 'sandbox-write-scope', ruleTitle: '越界写入' }, all),
    ).toMatchObject({ risk: 'out_of_scope', canApprove: true, requiresLongPress: true })
    expect(classifyRemoteApproval({ id: 'i5', ruleId: 'rm-recursive', ruleTitle: 'x', verdict: 'deny' }, all)).toMatchObject({
      risk: 'denied',
      canApprove: false,
      canReject: false,
    })
    // 未知规则默认收紧为高危
    expect(classifyRemoteApproval({ id: 'i6', ruleId: 'new-rule', ruleTitle: '新规则' }, all)).toMatchObject({
      risk: 'high',
      requiresLongPress: true,
    })
  })
})

describe('remote approvals over rpc', () => {
  it('lists only authorized pending approvals with risk classification', () => {
    const ia = fakeInteractions()
    const { service, worker } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const { deviceId, key } = pairDevice(service, '手机 A', { projectIds: ['p1'] })
    service.saveConfig({ enabled: true, port: 17891 })

    const projects = rpc(service, key, deviceId, 'projects/list')
    expect(projects).toEqual({ ok: true, result: [{ id: 'p1', name: '项目一' }] })

    const task = waitingTask(worker, { runId: 'run-normal' })
    ia.pending.push({ interactionId: 'int-normal', approval: approvalPayload('run-normal') })

    // 未授权项目与已结束任务的审批项不可见
    waitingTask(worker, { projectId: 'p2', runId: 'run-p2', title: '其他项目任务' })
    ia.pending.push({ interactionId: 'int-p2', approval: approvalPayload('run-p2') })
    const doneTask = waitingTask(worker, { runId: 'run-done', title: '已结束任务' })
    doneTask.status = 'completed'
    ia.pending.push({ interactionId: 'int-done', approval: approvalPayload('run-done') })

    const list = rpc(service, key, deviceId, 'approvals/list', {})
    expect(list.ok).toBe(true)
    if (list.ok) {
      const entries = list.result as RemoteApprovalEntry[]
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        id: 'int-normal',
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
      expect(typeof entries[0]?.expiresAt).toBe('number')
    }

    // 高危与越界写入：默认可批但需长按确认；越界写入带目标路径与预览
    waitingTask(worker, { runId: 'run-sudo', title: '高危任务' })
    ia.pending.push({
      interactionId: 'int-sudo',
      approval: approvalPayload('run-sudo', {
        command: 'sudo rm -rf /tmp/x',
        signature: 'sig-sudo',
        rule: { id: 'sudo', title: '管理员权限命令', reason: '需要管理员权限' },
      }),
    })
    waitingTask(worker, { runId: 'run-write', title: '越界写入任务' })
    ia.pending.push({
      interactionId: 'int-write',
      approval: approvalPayload('run-write', {
        command: 'echo 1 > /etc/hosts',
        signature: 'write-scope:/etc/hosts',
        rule: { id: 'sandbox-write-scope', title: '写入授权目录之外', reason: '该路径不在授权范围' },
        preview: ['授权后临时允许写入：/etc/hosts', '命令涉及：/etc/hosts'],
      }),
    })

    const withRisks = rpc(service, key, deviceId, 'approvals/list', {})
    expect(withRisks.ok).toBe(true)
    if (withRisks.ok) {
      const entries = withRisks.result as RemoteApprovalEntry[]
      expect(entries.find((entry) => entry.id === 'int-sudo')).toMatchObject({
        risk: 'high',
        canApprove: true,
        canReject: true,
        requiresLongPress: true,
      })
      expect(entries.find((entry) => entry.id === 'int-write')).toMatchObject({
        risk: 'out_of_scope',
        targetPath: '/etc/hosts',
        canApprove: true,
        requiresLongPress: true,
        preview: ['授权后临时允许写入：/etc/hosts', '命令涉及：/etc/hosts'],
      })
    }

    // 关闭设备的「高危可批」权限：高危与越界写入可见可拒，但不可批
    service.updateDevice({ deviceId, permissions: ['view', 'submit', 'cancel', 'approve'] })
    const restricted = rpc(service, key, deviceId, 'approvals/list', {})
    expect(restricted.ok).toBe(true)
    if (restricted.ok) {
      const entries = restricted.result as RemoteApprovalEntry[]
      expect(entries.find((entry) => entry.id === 'int-normal')).toMatchObject({ canApprove: true })
      expect(entries.find((entry) => entry.id === 'int-sudo')).toMatchObject({
        risk: 'high',
        canApprove: false,
        canReject: true,
        requiresLongPress: true,
      })
      expect(entries.find((entry) => entry.id === 'int-write')).toMatchObject({
        risk: 'out_of_scope',
        canApprove: false,
        canReject: true,
      })
    }

    // 策略禁止项：无批准入口，按桌面策略不可驳回（由任务自行失败/终止）
    waitingTask(worker, { runId: 'run-deny', title: '禁止项任务' })
    ia.pending.push({
      interactionId: 'int-deny',
      approval: approvalPayload('run-deny', {
        rule: { id: 'fork-bomb', title: 'Fork 炸弹', reason: '会耗尽进程资源' },
      }),
    })
    const withDenied = rpc(service, key, deviceId, 'approvals/list', {})
    expect(withDenied.ok).toBe(true)
    if (withDenied.ok) {
      const entries = withDenied.result as RemoteApprovalEntry[]
      expect(entries.find((entry) => entry.id === 'int-deny')).toMatchObject({
        risk: 'denied',
        canApprove: false,
        canReject: false,
        note: '桌面策略禁止该操作，无法批准',
      })
    }
  })

  it('applies decisions idempotently and records the source device', () => {
    const ia = fakeInteractions()
    const { service, worker, approvals } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const { deviceId, key } = pairDevice(service, '手机 A', { projectIds: ['p1'] })
    service.saveConfig({ enabled: true, port: 17891 })
    const task = waitingTask(worker, { runId: 'run-1' })
    ia.pending.push({ interactionId: 'int-1', approval: approvalPayload('run-1') })

    const first = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'int-1',
      decision: 'approve',
    })
    expect(first).toMatchObject({
      ok: true,
      result: {
        interactionId: 'int-1',
        decision: 'approve',
        accepted: true,
        taskId: task.id,
        taskStatus: 'running',
      },
    })
    expect(ia.responded).toEqual([
      { interactionId: 'int-1', decision: 'approve', device: { id: deviceId, name: '手机 A' } },
    ])
    expect(approvals.find(deviceId, 'int-1')).toMatchObject({ decision: 'approve' })
    const stored = approvals.find(deviceId, 'int-1')?.result as RemoteApprovalDecideResult
    expect(stored.accepted).toBe(true)

    // 重复同一决议：返回原结果，不重复回写审批通道
    const repeat = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'int-1',
      decision: 'approve',
    })
    expect(repeat).toEqual(first)
    expect(ia.responded).toHaveLength(1)

    // 已决议后反向决议：按已失效返回，并附当前任务状态
    const conflict = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'int-1',
      decision: 'deny',
    })
    expect(conflict).toMatchObject({
      ok: true,
      result: { accepted: false, reason: 'stale', taskId: task.id, taskStatus: 'running' },
    })

    // 不存在 / 已失效的项
    const stale = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'missing',
      decision: 'deny',
    })
    expect(stale).toMatchObject({
      ok: true,
      result: { interactionId: 'missing', decision: 'deny', accepted: false, reason: 'stale' },
    })
  })

  it('requires approveHighRisk for high risk approvals while deny still works', () => {
    const ia = fakeInteractions()
    const { service, worker } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const { deviceId, key } = pairDevice(service, '手机', {
      projectIds: ['p1'],
      permissions: ['view', 'approve'],
    })
    service.saveConfig({ enabled: true, port: 17891 })
    waitingTask(worker, { runId: 'run-sudo' })
    ia.pending.push({
      interactionId: 'int-sudo',
      approval: approvalPayload('run-sudo', {
        command: 'sudo rm -rf /tmp/x',
        signature: 'sig-sudo',
        rule: { id: 'sudo', title: '管理员权限命令', reason: '需要管理员权限' },
      }),
    })

    const forbidden = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'int-sudo',
      decision: 'approve',
    })
    expect(forbidden).toMatchObject({ ok: false, error: { code: 'REMOTE_APPROVAL_NOT_ALLOWED' } })

    const rejected = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'int-sudo',
      decision: 'deny',
    })
    expect(rejected).toMatchObject({ ok: true, result: { accepted: true, decision: 'deny' } })
    expect(ia.responded).toEqual([
      { interactionId: 'int-sudo', decision: 'deny', device: { id: deviceId, name: '手机' } },
    ])

    // 策略禁止项：连拒绝也不提供入口（canReject=false）
    waitingTask(worker, { runId: 'run-deny' })
    ia.pending.push({
      interactionId: 'int-deny',
      approval: approvalPayload('run-deny', {
        rule: { id: 'fork-bomb', title: 'Fork 炸弹', reason: '会耗尽进程资源' },
      }),
    })
    const denied = rpc(service, key, deviceId, 'approvals/decide', {
      interactionId: 'int-deny',
      decision: 'deny',
    })
    expect(denied).toMatchObject({ ok: false, error: { code: 'REMOTE_APPROVAL_NOT_ALLOWED' } })
  })

  it('blocks deciding other devices tasks and revoked devices', () => {
    const ia = fakeInteractions()
    const { service, worker } = makeService({ interactions: ia.port })
    ia.attach(worker)
    const a = pairDevice(service, '手机 A', { projectIds: ['p1'] })
    const b = pairDevice(service, '手机 B', { projectIds: ['p1'] })
    service.saveConfig({ enabled: true, port: 17891 })
    const submitted = rpc(
      service,
      a.key,
      a.deviceId,
      'tasks/submit',
      {
        requestId: 'ra-1',
        projectId: 'p1',
        title: 'A 的任务',
        description: '写任务',
        expiresAt: Date.now() + 60_000,
      },
      { requestId: 'ra-1' },
    )
    expect(submitted.ok).toBe(true)
    const task = submitted.ok ? (submitted.result as WorkerTask) : undefined
    task!.status = 'waiting_approval'
    task!.runId = 'run-a'
    task!.sessionId = 's-a'
    ia.pending.push({ interactionId: 'int-a', approval: approvalPayload('run-a') })

    const listB = rpc(service, b.key, b.deviceId, 'approvals/list', {})
    expect(listB).toMatchObject({
      ok: true,
      result: [{ id: 'int-a', otherDeviceTask: true, canApprove: false, canReject: false }],
    })
    const decideB = rpc(service, b.key, b.deviceId, 'approvals/decide', {
      interactionId: 'int-a',
      decision: 'approve',
    })
    expect(decideB).toMatchObject({
      ok: true,
      result: { accepted: false, reason: 'other_device' },
    })
    expect(ia.responded).toHaveLength(0)

    // A 批准后被撤销：撤销设备后续请求全部拒绝（决议无效）
    const decideA = rpc(service, a.key, a.deviceId, 'approvals/decide', {
      interactionId: 'int-a',
      decision: 'approve',
    })
    expect(decideA).toMatchObject({ ok: true, result: { accepted: true } })
    service.revokeDevice(a.deviceId)
    const afterRevoke = rpc(service, a.key, a.deviceId, 'approvals/decide', {
      interactionId: 'int-a',
      decision: 'approve',
    })
    expect(afterRevoke).toMatchObject({ ok: false, error: { code: 'REMOTE_DEVICE_UNKNOWN' } })
  })
})

describe('remote pair status and bridge endpoints', () => {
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
    service.confirmPairing({ requestId: request.requestId, projectIds: ['p1'] })
    const approved = service.pairStatus({ sessionId: qr.sessionId, publicKey: key.publicKey })
    expect(approved).toMatchObject({
      status: 'approved',
      device: { name: '手机', projectIds: ['p1'], permissions: ['view', 'submit', 'submitWrite', 'cancel', 'approve', 'approveHighRisk'] },
    })
    expect(approved.device?.id).toBeTruthy()
    expect(() => service.pairStatus({ sessionId: qr.sessionId, publicKey: 'bad' })).toThrow(
      /REMOTE_INVALID_INPUT/,
    )
  })

  it('collects bridge heartbeat endpoints and exposes them in pairing QR', () => {
    const { service } = makeService()
    const bridge = service.createBridge('桌面 Bridge')
    const verified = service.verifyBridgeToken(bridge.token)
    expect(verified).toBe(bridge.client.id)
    const heart: RemoteBridgeHeartbeatResult = service.bridgeHeartbeat(verified!, {
      endpoints: [
        { kind: 'lan', url: 'https://192.168.1.20:17892', certFingerprint: 'fp-lan' },
        { kind: 'tailscale', url: 'https://100.101.102.103:17892', certFingerprint: 'fp-lan' },
        { kind: 'lan', url: 'http://insecure:17892', certFingerprint: 'fp-bad' },
        { kind: 'weird', url: 'https://x:1', certFingerprint: 'fp-weird' },
      ] as never,
    })
    expect(heart.deviceIds).toEqual([])
    expect(service.snapshot().endpoints.map((endpoint) => endpoint.url)).toEqual([
      'https://192.168.1.20:17892',
      'https://100.101.102.103:17892',
    ])
    expect(service.snapshot().bridgeOnline).toBe(true)
    expect(service.startPairing().pairing?.endpoints?.map((endpoint) => endpoint.url)).toEqual([
      'https://192.168.1.20:17892',
      'https://100.101.102.103:17892',
    ])
    service.revokeBridge(bridge.client.id)
    expect(service.snapshot().endpoints).toEqual([])
  })
})

describe('remote diagnostics', () => {
  it('records recent requests with result, device and duration but without params', () => {
    const { service } = makeService()
    const { deviceId, key } = pairDevice(service, '手机', { projectIds: ['p1'] })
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
    const { deviceId, key } = pairDevice(service, '手机', { projectIds: ['p1'] })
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

  it('lets a device append messages to its own task only and continues the session', () => {
    const { service, worker } = makeService()
    const a = pairDevice(service, '手机 A', { projectIds: ['p1'] })
    const b = pairDevice(service, '手机 B', { projectIds: ['p1'] })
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
    const created = submitted.ok ? (submitted.result as WorkerTask) : undefined
    const task = created!
    const finishedTask = worker.getTask(task.id)
    finishedTask.status = 'completed'
    finishedTask.result = { summary: 'done', changedFiles: [], verification: [], durationSeconds: 1 }

    expect(
      rpc(service, a.key, a.deviceId, 'tasks/message', { taskId: task.id, content: '再检查一下测试' }),
    ).toMatchObject({ ok: true, result: { id: task.id, status: 'queued', attempt: 2 } })
    expect(worker.sentMessages).toEqual([{ taskId: task.id, content: '再检查一下测试' }])

    // 其他设备不能操作该任务
    expect(
      rpc(service, b.key, b.deviceId, 'tasks/message', { taskId: task.id, content: '代发' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'REMOTE_PERMISSION_DENIED', message: expect.stringContaining('只能对自己提交的任务追加消息') },
    })

    // 设备没有 submit 权限
    service.updateDevice({ deviceId: a.deviceId, permissions: ['view'] })
    expect(
      rpc(service, a.key, a.deviceId, 'tasks/message', { taskId: task.id, content: 'x' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_PERMISSION_DENIED' } })

    // 空内容
    service.updateDevice({ deviceId: a.deviceId, permissions: ['view', 'submit'] })
    expect(
      rpc(service, a.key, a.deviceId, 'tasks/message', { taskId: task.id, content: '   ' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_INVALID_INPUT' } })
  })
})

describe('remote write task submission', () => {
  it('submits write tasks with submitWrite permission and hashes mode for idempotency', () => {
    const { service, worker } = makeService()
    const { deviceId, key } = pairDevice(service, '手机', { projectIds: ['p1'] })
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

  it('requires submitWrite for write tasks and submit for readonly tasks', () => {
    const { service } = makeService()
    const noWrite = pairDevice(service, '手机 A', {
      projectIds: ['p1'],
      permissions: ['view', 'submit', 'cancel', 'approve', 'approveHighRisk'],
    })
    const writeOnly = pairDevice(service, '手机 B', {
      projectIds: ['p1'],
      permissions: ['view', 'submitWrite'],
    })
    service.saveConfig({ enabled: true, port: 17891 })
    const expiresAt = Date.now() + 60_000
    const base = { projectId: 'p1', title: '任务', description: '说明', expiresAt }

    expect(
      rpc(
        service,
        noWrite.key,
        noWrite.deviceId,
        'tasks/submit',
        { ...base, requestId: 'nw-1', mode: 'write' },
        { requestId: 'nw-1' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_PERMISSION_DENIED' } })

    expect(
      rpc(
        service,
        writeOnly.key,
        writeOnly.deviceId,
        'tasks/submit',
        { ...base, requestId: 'wo-1', mode: 'readonly' },
        { requestId: 'wo-1' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_PERMISSION_DENIED' } })

    expect(
      rpc(
        service,
        writeOnly.key,
        writeOnly.deviceId,
        'tasks/submit',
        { ...base, requestId: 'wo-2', mode: 'write' },
        { requestId: 'wo-2' },
      ),
    ).toMatchObject({ ok: true, result: { input: { mode: 'write' } } })
  })
})
