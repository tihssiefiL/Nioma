import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  RemoteEndpoint,
  RemoteNetworkPeer,
  RemoteNetworkState,
  RemotePairRequestParams,
  RemotePairStatusParams,
  RemotePeerPath,
  RemoteRelayStatus,
} from '@nioma/protocol'
import { RemoteError, type RemoteService } from './remote-service'
import { acquireIrohIdentityLock, endpointIdOfSecret } from './iroh-identity-lock'

/** 与手机端约定的 ALPN。 */
export const IROH_ALPN = 'nioma/remote/1'

interface NetworkStatus {
  state: RemoteNetworkState
  endpoint?: RemoteEndpoint
  /** 当前建立的手机连接与线路（电脑端视角）。 */
  peers?: RemoteNetworkPeer[]
  /** 当前 iroh 中继及连接状态。 */
  relays?: RemoteRelayStatus[]
  error?: string
}

/** 每条连接上的请求：`{ path, data }`，回包与旧 HTTP 路由一致（`{ code, body }`）。 */
export interface MobileMessage {
  path: string
  data: unknown
}

export interface IrohConn {
  remoteId: string
  paths(): RemotePeerPath[]
  serve(handler: (message: MobileMessage) => Promise<unknown>): void
  close(): void
  onClosed?(callback: (reason: string) => void): void
}

export interface IrohEndpointHandle {
  endpointId: string
  ticket: string
  /** 读取当前 ticket（直连地址与中继会随网络变化；真实端点提供，省略时沿用 ticket）。 */
  freshTicket?(): string
  bound: string[]
  accept(): Promise<IrohConn | null>
  /** 可选中继状态读取（真实 iroh 端点提供）。 */
  relays?(): Promise<RemoteRelayStatus[]>
  close(): Promise<void>
}

/* ------------------------------ 真实 iroh 绑定 ------------------------------ */

interface IdentityFile {
  version: 1
  /** iroh Endpoint 密钥（64 位十六进制，32 字节 Ed25519）。 */
  secretKey: string
}

function loadOrCreateSecret(dir: string): Uint8Array {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'iroh-identity.json')
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<IdentityFile>
      if (typeof parsed.secretKey === 'string' && /^[0-9a-f]{64}$/.test(parsed.secretKey)) {
        return Buffer.from(parsed.secretKey, 'hex')
      }
    } catch { /* 损坏时重新生成 */ }
  }
  const secret = randomBytes(32)
  writeFileSync(file, JSON.stringify({ version: 1, secretKey: secret.toString('hex') } satisfies IdentityFile), { mode: 0o600 })
  return secret
}

function mapPaths(paths: Array<{ isSelected: boolean; isIp: boolean; isRelay: boolean; remoteAddr: string; rttMs: number }>): RemotePeerPath[] {
  const ordered = [...paths].sort((a, b) => Number(b.isSelected) - Number(a.isSelected))
  return ordered.map((path) => ({
    mode: path.isIp ? 'direct' as const : path.isRelay ? 'relay' as const : 'unknown' as const,
    addr: path.remoteAddr,
    rttMs: Math.round(path.rttMs),
  }))
}

function wrapConnection(conn: import('@number0/iroh').Connection): IrohConn {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const closedHandlers: Array<(reason: string) => void> = []
  conn.closed().then((reason) => {
    for (const callback of closedHandlers) callback(reason)
  }).catch(() => { /* 已关闭 */ })

  const handle: IrohConn = {
    remoteId: conn.remoteId().toString(),
    paths: () => mapPaths(conn.paths()),
    serve: (handler) => {
      void (async () => {
        for (;;) {
          let stream
          try {
            stream = await conn.acceptBi()
          } catch {
            return
          }
          void (async () => {
            try {
              const raw = await stream.recv.readToEnd(1 << 20)
              const message = JSON.parse(decoder.decode(raw)) as MobileMessage
              const reply = await handler(message)
              await stream.send.writeAll(encoder.encode(JSON.stringify(reply)))
              await stream.send.finish()
            } catch {
              await stream.send.reset(BigInt(1)).catch(() => { /* 对端已关闭 */ })
            }
          })()
        }
      })()
    },
    close: () => {
      try { conn.close(BigInt(1), encoder.encode('revoked')) } catch { /* 已关闭 */ }
    },
    onClosed: (callback) => { closedHandlers.push(callback) },
  }
  return handle
}

/** 用 @number0/iroh 在主进程内绑定桌面端点：n0 预设（公共中继 + 发现），无需账号。 */
export async function bindIrohEndpoint(dir: string): Promise<IrohEndpointHandle> {
  const secret = loadOrCreateSecret(dir)
  // 同一个 iroh 身份只允许一个进程监听：复制配置目录或重复启动时，两个实例共用
  // 同一 EndpointId 会让手机连到设备列表不同的那个实例。
  const lock = acquireIrohIdentityLock(endpointIdOfSecret(secret))
  try {
    const iroh = await import('@number0/iroh')
    const builder = iroh.Endpoint.builder()
    iroh.presetN0(builder)
    builder.secretKey(secret)
    builder.alpns([new TextEncoder().encode(IROH_ALPN)])
    const endpoint = await builder.bind()
    const currentTicket = () => iroh.EndpointTicket.fromAddr(endpoint.addr()).toString()
    return {
      endpointId: endpoint.id().toString(),
      ticket: currentTicket(),
      freshTicket: currentTicket,
      bound: endpoint.boundSockets(),
      accept: async () => {
        const incoming = await endpoint.acceptNext()
        if (!incoming) return null
        const accepting = await incoming.accept()
        const conn = await accepting.connect()
        return wrapConnection(conn)
      },
      relays: async () =>
        (await endpoint.homeRelayStatus()).map((relay) => ({
          url: relay.url,
          connected: relay.isConnected,
        })),
      close: async () => {
        try {
          await endpoint.close()
        } finally {
          lock.release()
        }
      },
    }
  } catch (error) {
    lock.release()
    throw error
  }
}

/* --------------------------------- 网络层 --------------------------------- */

/**
 * 桌面端 iroh 网络层：启用时绑定端点、接受手机连接，把每条双向流上的 JSON 消息交给
 * RemoteService；未启用时不加载原生绑定、不监听。
 */
export class IrohNetwork {
  private endpoint?: IrohEndpointHandle
  private generation = 0
  private active = false
  private transition = Promise.resolve()
  private status: NetworkStatus = { state: 'off' }
  private readonly connections = new Map<string, Set<IrohConn>>()

  constructor(private bind: (dir: string) => Promise<IrohEndpointHandle>, private dir: string, private changed: () => void) {}

  snapshot(): NetworkStatus {
    this.refreshTicket()
    return {
      ...this.status,
      ...(this.status.peers ? { peers: this.status.peers.map((peer) => ({ ...peer, path: { ...peer.path } })) } : {}),
    }
  }

  /** 直连地址和中继连接会变化，读取快照（含生成配对二维码）前刷新 ticket，避免复用绑定时的旧地址。 */
  private refreshTicket(): void {
    const endpoint = this.endpoint
    if (!endpoint?.freshTicket || !this.status.endpoint) return
    try {
      const ticket = endpoint.freshTicket()
      if (ticket && ticket !== this.status.endpoint.ticket) {
        this.status = { ...this.status, endpoint: { ...this.status.endpoint, ticket } }
      }
    } catch {
      // 端点关闭或底层暂不可用：保留上一次可用 ticket，后续读取再试。
    }
  }

  /** 撤销设备：关闭它当前的全部连接；后续连接因未登记而只能走配对接口。 */
  revoke(id: string): void {
    for (const conn of this.connections.get(id) ?? []) conn.close()
    this.connections.delete(id)
  }

  sync(service: RemoteService, enabled = service.getConfig().enabled): Promise<void> {
    this.transition = this.transition.then(async () => {
      if (enabled === this.active && this.status.state !== 'error') return
      const generation = ++this.generation
      if (this.active) {
        this.active = false
        const previous = this.endpoint
        this.endpoint = undefined
        this.connections.clear()
        await previous?.close()
      }
      this.setStatus(enabled ? { state: 'connecting' } : { state: 'off' })
      if (!enabled) return
      const endpoint = await this.bind(this.dir)
      if (generation !== this.generation) {
        await endpoint.close()
        return
      }
      this.endpoint = endpoint
      this.active = true
      this.setStatus({
        state: 'online',
        endpoint: { kind: 'iroh', endpointId: endpoint.endpointId, ticket: endpoint.ticket },
      })
      void this.receive(endpoint, service, generation)
      void this.pollRelays(endpoint, generation)
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      console.error('[remote] iroh network failed to start:', error)
      this.setStatus({ state: 'error', error: `Iroh 网络启动失败：${reason}` })
    })
    return this.transition
  }

  private setStatus(status: NetworkStatus): void {
    this.status = status
    this.changed()
  }

  private async receive(endpoint: IrohEndpointHandle, service: RemoteService, generation: number): Promise<void> {
    let failures = 0
    while (generation === this.generation && this.endpoint === endpoint) {
      let conn: IrohConn | null
      try {
        conn = await endpoint.accept()
        failures = 0
      } catch {
        // 单次接受失败（对端半开、网络抖动）不能让网络层停止服务：短暂退避后继续接受新连接。
        if (generation !== this.generation || this.endpoint !== endpoint) return
        failures += 1
        await new Promise((resolve) => setTimeout(resolve, Math.min(5000, 300 * failures)))
        continue
      }
      if (!conn) return
      if (generation !== this.generation) {
        conn.close()
        return
      }
      this.track(conn, service, generation)
    }
  }

  /** 定时读取 iroh 中继连接状态；只在状态变化时通知界面刷新。 */
  private async pollRelays(endpoint: IrohEndpointHandle, generation: number): Promise<void> {
    if (!endpoint.relays) return
    while (generation === this.generation && this.endpoint === endpoint) {
      try {
        const relays = await endpoint.relays()
        if (generation !== this.generation || this.endpoint !== endpoint) return
        const changed = JSON.stringify(this.status.relays ?? []) !== JSON.stringify(relays)
        this.status = { ...this.status, relays }
        if (changed) this.changed()
      } catch {
        // 读不到中继状态不影响服务；下一轮重试。
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4000)
        timer.unref?.()
      })
    }
  }

  private track(conn: IrohConn, service: RemoteService, generation: number): void {
    const set = this.connections.get(conn.remoteId) ?? new Set<IrohConn>()
    set.add(conn)
    this.connections.set(conn.remoteId, set)
    const refresh = () => {
      if (generation !== this.generation) return
      const peer: RemoteNetworkPeer = {
        id: conn.remoteId,
        name: service.deviceNameById(conn.remoteId) ?? conn.remoteId.slice(0, 12),
        path: conn.paths()[0] ?? { mode: 'unknown' },
      }
      const others = (this.status.peers ?? []).filter((item) => item.id !== conn.remoteId)
      this.status = { ...this.status, peers: [...others, peer] }
      this.changed()
    }
    refresh()
    const timer = setInterval(refresh, 3000)
    timer.unref?.()
    const forget = () => {
      clearInterval(timer)
      set.delete(conn)
      if (!set.size) this.connections.delete(conn.remoteId)
      const rest = (this.status.peers ?? []).filter((item) => item.id !== conn.remoteId)
      this.status = { ...this.status, ...(rest.length ? { peers: rest } : { peers: undefined }) }
      this.changed()
    }
    conn.onClosed?.(forget)
    conn.serve((message) => dispatchMobile(service, message, conn.remoteId))
  }
}

export async function dispatchMobile(service: RemoteService, raw: unknown, peerId?: string) {
  try {
    if (!service.getConfig().enabled) throw new RemoteError('REMOTE_DISABLED')
    const message = (raw ?? {}) as Partial<MobileMessage>
    const path = typeof message.path === 'string' ? message.path : ''
    let result: unknown
    switch (path) {
      case '': return { code: 200, body: await service.handleHttpRpc(message.data, peerId) }
      case '/pair': result = service.submitPairRequest(message.data as RemotePairRequestParams, peerId); break
      case '/pair/status': result = service.pairStatus(message.data as RemotePairStatusParams); break
      default: throw new RemoteError('REMOTE_INVALID_INPUT')
    }
    return { code: 200, body: { ok: true, result } }
  } catch (error) {
    const e = error instanceof RemoteError ? error : new RemoteError('REMOTE_INVALID_INPUT')
    return { code: e.code === 'REMOTE_PAIRING_LOCKED' ? 429 : 400,
      body: { ok: false, error: { code: e.code, message: e.message } } }
  }
}
