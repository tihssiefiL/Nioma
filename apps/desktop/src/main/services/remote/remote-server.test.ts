import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REMOTE_PROTOCOL_VERSION } from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import { RemoteBridgeAuth } from './remote-auth'
import { RemoteConfigStore } from './remote-config-store'
import { RemoteIdentityStore } from './remote-identity'
import { RemoteRequestStore } from './remote-request-store'
import { RemoteHttpServer } from './remote-server'
import { RemoteService } from './remote-service'

let dir: string | undefined
let server: RemoteHttpServer | undefined

function makeAll() {
  dir = mkdtempSync(join(tmpdir(), 'nioma-remote-server-test-'))
  const service = new RemoteService({
    configStore: new RemoteConfigStore(join(dir, 'remote-config.json')),
    requests: new RemoteRequestStore(join(dir, 'remote-requests.json')),
    auth: new RemoteBridgeAuth(new MemorySecretStore()),
    identity: new RemoteIdentityStore(join(dir, 'remote-identity.json')),
    worker: {
      listAllowedProjects: () => [{ id: 'p1', name: '项目一', root: '/tmp/p1' }],
      listTasks: () => [],
      getTask: () => {
        throw new Error('no task')
      },
      findTaskByRunId: () => undefined,
      createTask: () => {
        throw new Error('not used')
      },
      cancelTask: () => {
        throw new Error('not used')
      },
      sendMessage: () => {
        throw new Error('not used')
      },
    },
  })
  service.saveConfig({ enabled: true, port: 17891 })
  server = new RemoteHttpServer(service)
  return { service }
}

afterEach(async () => {
  await server?.stop()
  server = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('remote http server', () => {
  it('only listens on loopback and requires a bridge token', async () => {
    const { service } = makeAll()
    await server!.start(0)
    const base = server!.status().address.replace(/\/remote$/, '')
    expect(server!.status().address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/remote$/)

    const notFound = await fetch(`${base}/other`, { method: 'POST' })
    expect(notFound.status).toBe(404)

    const noToken = await fetch(`${base}/remote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(noToken.status).toBe(401)

    const created = service.createBridge('测试 Bridge')
    const badToken = await fetch(`${base}/remote`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(badToken.status).toBe(401)

    const hello = await fetch(`${base}/remote`, {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        requestId: 'r1',
        deviceId: 'rd-unknown',
        method: 'hello',
        issuedAt: Date.now(),
        signature: 'x',
      }),
    })
    expect(hello.status).toBe(200)
    const payload = (await hello.json()) as { ok: boolean; error?: { code: string } }
    expect(payload.ok).toBe(false)
    expect(payload.error?.code).toBe('REMOTE_DEVICE_UNKNOWN')
  })

  it('accepts a signed pairing request through /remote/pair', async () => {
    const { service } = makeAll()
    await server!.start(0)
    const base = server!.status().address.replace(/\/remote$/, '')
    const created = service.createBridge('测试 Bridge')
    const qr = service.startPairing().pairing!
    const pair = generateKeyPairSync('ed25519')
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' })
    const publicKey = spki.subarray(spki.length - 32).toString('base64')
    const signature = sign(null, Buffer.from(qr.nonce, 'utf8'), pair.privateKey).toString('base64')

    const response = await fetch(`${base}/remote/pair`, {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: qr.sessionId,
        code: qr.code,
        name: '测试手机',
        publicKey,
        signature,
      }),
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; result?: { status: string } }
    expect(body.ok).toBe(true)
    expect(body.result?.status).toBe('pending_confirmation')
    expect(service.snapshot().pendingPairings).toHaveLength(1)
  })

  it('handles bridge heartbeat and pairing status polling', async () => {
    const { service } = makeAll()
    await server!.start(0)
    const base = server!.status().address.replace(/\/remote$/, '')
    const created = service.createBridge('测试 Bridge')
    const headers = { authorization: `Bearer ${created.token}`, 'content-type': 'application/json' }

    const heartbeat = await fetch(`${base}/remote/bridge/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        version: '1.0.0',
        endpoints: [
          { kind: 'lan', url: 'https://192.168.1.20:17892', certFingerprint: 'fp-1' },
        ],
      }),
    })
    expect(heartbeat.status).toBe(200)
    const hb = (await heartbeat.json()) as { ok: boolean; result?: { deviceIds: string[] } }
    expect(hb).toMatchObject({ ok: true, result: { deviceIds: [] } })
    expect(service.snapshot().endpoints).toEqual([
      { kind: 'lan', url: 'https://192.168.1.20:17892', certFingerprint: 'fp-1' },
    ])

    const qr = service.startPairing().pairing!
    expect(qr.endpoints?.[0]?.url).toBe('https://192.168.1.20:17892')
    const pair = generateKeyPairSync('ed25519')
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' })
    const publicKey = spki.subarray(spki.length - 32).toString('base64')
    const signature = sign(null, Buffer.from(qr.nonce, 'utf8'), pair.privateKey).toString('base64')
    const paired = await fetch(`${base}/remote/pair`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: qr.sessionId, code: qr.code, name: '测试手机', publicKey, signature }),
    })
    const pairBody = (await paired.json()) as { ok: boolean; result?: { requestId: string } }
    expect(pairBody.ok).toBe(true)

    const poll = async () => {
      const response = await fetch(`${base}/remote/pair/status`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId: qr.sessionId, publicKey }),
      })
      expect(response.status).toBe(200)
      return (await response.json()) as { ok: boolean; result?: Record<string, unknown> }
    }
    expect(await poll()).toMatchObject({ ok: true, result: { status: 'pending' } })

    service.confirmPairing({ requestId: pairBody.result!.requestId, projectIds: ['p1'] })
    expect(await poll()).toMatchObject({
      ok: true,
      result: { status: 'approved', device: { name: '测试手机', projectIds: ['p1'] } },
    })
  })
})
