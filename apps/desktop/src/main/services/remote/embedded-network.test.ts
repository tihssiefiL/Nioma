import { describe, expect, it, vi } from 'vitest'
import { dispatchMobile, EmbeddedNetwork, type NativeNetwork } from './embedded-network'
import type { RemoteService } from './remote-service'

function setup() {
  const service = {
    getConfig: () => ({ enabled: true }),
    handleHttpRpc: vi.fn(async () => ({ ok: true, result: 1 })),
    tailnetInvite: () => ({sessionId:'test'}),
    pairStatus: () => ({status:'pending'}),
    submitPairRequest: vi.fn(() => ({requestId:'r'})),
  }
  return service as unknown as RemoteService
}

describe('embedded Tailscale', () => {
  it('accepts only the pairing and authenticated RPC entry points', async () => {
    const service = setup()
    expect(await dispatchMobile(service,'/pair/invite',{})).toMatchObject({code:200,body:{result:{sessionId:'test'}}})
    expect(await dispatchMobile(service,'/pair/status',{})).toMatchObject({body:{result:{status:'pending'}}})
    expect(await dispatchMobile(service,'/pair',{})).toMatchObject({body:{result:{requestId:'r'}}})
    expect(await dispatchMobile(service,'/bridge/heartbeat',{})).toMatchObject({code:400})
    expect(service.handleHttpRpc).not.toHaveBeenCalled()
    expect(await dispatchMobile(service,'',{})).toMatchObject({body:{ok:true,result:1}})
    service.getConfig = () => ({enabled:false})
    expect(await dispatchMobile(service,'',{})).toMatchObject({body:{ok:false,error:{code:'REMOTE_DISABLED'}}})
    expect(service.handleHttpRpc).toHaveBeenCalledTimes(1)
  })

  it('tracks online peer paths from embedded network status events', async () => {
    const service = setup()
    const peers = [
      { name: 'nioma-phone', ip: '100.64.3.4', path: { mode: 'direct' as const, addr: '192.168.1.8:41641' } },
    ]
    const native: NativeNetwork = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      next: vi.fn()
        .mockResolvedValueOnce({
          state: 'online',
          endpoint: { kind: 'tailscale' as const, url: 'https://100.80.1.20:17892', certFingerprint: 'fp' },
          peers,
        })
        .mockImplementation(() => new Promise(() => {})),
      reply: vi.fn(),
      revoke: vi.fn(),
    }
    const network = new EmbeddedNetwork(() => native, '/test', vi.fn())
    await network.sync(service, true)
    await vi.waitFor(() => expect(network.snapshot().state).toBe('online'))
    expect(network.snapshot().peers).toEqual(peers)
    expect(network.snapshot().endpoint?.url).toBe('https://100.80.1.20:17892')
  })

  it('loads only after enable and never sends a login link to the renderer',async () => {
    const service = setup()
    const native: NativeNetwork = {
      start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      next: vi.fn().mockResolvedValueOnce({state:'login',login:'https://login.tailscale.com/a/test'})
        .mockResolvedValueOnce({id:1,path:'',data:{}}).mockImplementation(() => new Promise(() => {})),
      reply:vi.fn(), revoke:vi.fn(),
    }
    const load = vi.fn(() => native)
    const network = new EmbeddedNetwork(load,'/test',vi.fn())
    await network.sync(service,false)
    expect(load).not.toHaveBeenCalled()
    await Promise.all([network.sync(service),network.sync(service)])
    await vi.waitFor(()=>expect(native.reply).toHaveBeenCalled())
    expect(native.start).toHaveBeenCalledTimes(1)
    expect(network.snapshot()).toEqual({state:'login'})
    expect(network.loginURL()).toBe('https://login.tailscale.com/a/test')
    network.revoke('id')
    expect(native.revoke).toHaveBeenCalledWith('id')
    await network.sync(service,false)
    expect(native.stop).toHaveBeenCalledOnce()
    expect(network.snapshot().state).toBe('off')
    expect(()=>network.loginURL()).toThrow()
  })
})
