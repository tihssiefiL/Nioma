import { join } from 'node:path'
import { createRequire } from 'node:module'
import type {
  RemoteEndpoint,
  RemoteNetworkPeer,
  RemoteNetworkState,
  RemotePairRequestParams,
  RemotePairStatusParams,
} from '@nioma/protocol'
import { RemoteError, type RemoteService } from './remote-service'

interface NetworkStatus {
  state: RemoteNetworkState
  endpoint?: RemoteEndpoint
  /** 已上线的手机节点与线路（电脑端视角）。 */
  peers?: RemoteNetworkPeer[]
  error?: string
}

type NetworkEvent = NetworkStatus & { login?: string } | { id: number; path: string; data: unknown }

export interface NativeNetwork {
  start(dir: string): Promise<void>
  stop(): Promise<void>
  next(): Promise<NetworkEvent | null>
  reply(json: string): void
  revoke(id: string): void
}

export function loadNetwork(resources: string): NativeNetwork {
  const extension = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so'
  const path = join(resources, 'network', `nioma-${process.platform}-${process.arch}.${extension}`)
  const koffi = createRequire(__filename)('koffi') as typeof import('koffi')
  const lib = koffi.load(path)
  const start = lib.func('int NiomaStart(const char *dir)')
  const stop = lib.func('void NiomaStop()')
  const free = lib.func('void NiomaFree(void *p)')
  const next = lib.func('NiomaNext', koffi.disposable('str', free), [])
  const reply = lib.func('void NiomaReply(const char *json)')
  const revoke = lib.func('void NiomaRevoke(const char *id)')
  return {
    start: (dir) => new Promise((resolve, reject) => start.async(dir, (err: Error | null, result: number) => {
      if (err || result !== 0) reject(err ?? new Error('无法载入设备证书'))
      else resolve()
    })),
    stop: () => new Promise((resolve, reject) => stop.async((err: Error | null) => err ? reject(err) : resolve())),
    next: async () => {
      const json = await new Promise<string | null>((resolve, reject) =>
        next.async((err: Error | null, value: string | null) => err ? reject(err) : resolve(value)))
      return json ? JSON.parse(json) : null
    },
    reply: (json) => reply(json),
    revoke: (id) => revoke(id),
  }
}

export class EmbeddedNetwork {
  private native?: NativeNetwork
  private generation = 0
  private active = false
  private login?: string
  private transition = Promise.resolve()
  private status: NetworkStatus = { state: 'off' }

  constructor(private load: () => NativeNetwork, private dir: string, private changed: () => void) {}

  snapshot(): NetworkStatus { return { ...this.status } }
  loginURL(): string {
    if (!this.login) throw new Error('请等待 Tailscale 登录链接就绪')
    const url = new URL(this.login)
    if (url.origin !== 'https://login.tailscale.com' || url.username || url.password || !url.pathname.startsWith('/a/')) {
      throw new Error('Tailscale 登录地址无效')
    }
    return url.href
  }

  revoke(id: string): void { if (this.active) this.native?.revoke(id) }

  sync(service: RemoteService, enabled = service.getConfig().enabled): Promise<void> {
    this.transition = this.transition.then(async () => {
      if (enabled === this.active && this.status.state !== 'error') return
      const generation = ++this.generation
      this.login = undefined
      if (this.active) {
        this.active = false
        await this.native?.stop()
      }
      this.status = { state: enabled ? 'connecting' : 'off' }
      this.changed()
      if (!enabled) return
      const native = this.native ??= this.load()
      await native.start(this.dir)
      this.active = true
      void this.receive(native, service, generation)
    }).catch(() => {
      this.status = { state: 'error', error: '内嵌网络启动失败，请检查原生库及设备证书。' }
      this.changed()
    })
    return this.transition
  }

  private async receive(native: NativeNetwork, service: RemoteService, generation: number): Promise<void> {
    try {
      while (generation === this.generation) {
        const event = await native.next()
        if (!event || generation !== this.generation) return
        if ('id' in event) {
          // Long-polling for one conversation must not block the other devices.
          void dispatchMobile(service, event.path, event.data).then((response) => {
            if (generation === this.generation) native.reply(JSON.stringify({ id: event.id, ...response }))
          }).catch(() => { /* native caller also enforces a request deadline */ })
        } else {
          this.login = event.state === 'login' ? event.login : undefined
          this.status = {
            state: event.state,
            endpoint: event.endpoint,
            ...(event.peers?.length ? { peers: event.peers } : {}),
          }
          this.changed()
        }
      }
    } catch {
      if (generation === this.generation) {
        this.status = { state: 'error', error: '内嵌网络异常，请重新启用远程连接。' }
        this.changed()
      }
    }
  }
}

export async function dispatchMobile(service: RemoteService, path: string, data: unknown) {
  try {
    if (!service.getConfig().enabled) throw new RemoteError('REMOTE_DISABLED')
    let result: unknown
    switch (path) {
      case '': return { code: 200, body: await service.handleHttpRpc(data) }
      case '/pair': result = service.submitPairRequest(data as RemotePairRequestParams); break
      case '/pair/status': result = service.pairStatus(data as RemotePairStatusParams); break
      case '/pair/invite': result = service.tailnetInvite(); break
      default: throw new RemoteError('REMOTE_INVALID_INPUT')
    }
    return { code: 200, body: { ok: true, result } }
  } catch (error) {
    const e = error instanceof RemoteError ? error : new RemoteError('REMOTE_INVALID_INPUT')
    return { code: e.code === 'REMOTE_PAIRING_LOCKED' ? 429 : 400,
      body: { ok: false, error: { code: e.code, message: e.message } } }
  }
}
