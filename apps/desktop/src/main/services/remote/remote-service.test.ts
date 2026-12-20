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
  type RemoteRpcMethod,
  type RemoteRpcResponse,
  type WorkerTask,
  type WorkerTaskInput,
} from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import { RemoteBridgeAuth } from './remote-auth'
import { RemoteConfigStore } from './remote-config-store'
import { RemoteIdentityStore } from './remote-identity'
import { RemoteRequestStore } from './remote-request-store'
import { RemoteService, type RemoteWorkerPort } from './remote-service'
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
}

let dir: string | undefined

function makeService(options: { projects?: Array<{ id: string; name: string }>; now?: () => number } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-remote-test-'))
  const configStore = new RemoteConfigStore(join(dir, 'remote-config.json'))
  const requests = new RemoteRequestStore(join(dir, 'remote-requests.json'))
  const auth = new RemoteBridgeAuth(new MemorySecretStore())
  const identity = new RemoteIdentityStore(join(dir, 'remote-identity.json'))
  const worker = new FakeWorker(options.projects ?? [{ id: 'p1', name: '项目一' }, { id: 'p2', name: '项目二' }])
  const service = new RemoteService({
    configStore,
    requests,
    auth,
    identity,
    worker,
    ...(options.now ? { now: options.now } : {}),
  })
  return { service, configStore, requests, auth, identity, worker }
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
