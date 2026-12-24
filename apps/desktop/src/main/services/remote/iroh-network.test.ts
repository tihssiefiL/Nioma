import { describe, expect, it, vi } from 'vitest'
import { dispatchMobile, IrohNetwork, type IrohConn, type IrohEndpointHandle } from './iroh-network'
import type { RemoteService } from './remote-service'

function serviceStub() {
  const service = {
    getConfig: () => ({ enabled: true }),
    handleHttpRpc: vi.fn(async () => ({ ok: true, result: 1 })),
    pairStatus: vi.fn(() => ({ status: 'pending' })),
    submitPairRequest: vi.fn(() => ({ requestId: 'r' })),
    deviceNameById: vi.fn(() => '手机 A'),
  }
  return service as unknown as RemoteService & typeof service
}

function fakeConn(remoteId: string, paths: IrohConn['paths']): IrohConn {
  return {
    remoteId,
    paths,
    serve: vi.fn(),
    close: vi.fn(),
    onClosed: vi.fn(),
  }
}

describe('iroh network', () => {
  it('accepts only pairing and authenticated RPC entry points, forwarding the peer id', async () => {
    const service = serviceStub()
    expect(await dispatchMobile(service, { path: '/pair/status', data: {} }, 'peer-1')).toMatchObject({
      code: 200,
      body: { result: { status: 'pending' } },
    })
    expect(await dispatchMobile(service, { path: '/pair', data: {} }, 'peer-1')).toMatchObject({
      body: { result: { requestId: 'r' } },
    })
    expect(service.submitPairRequest).toHaveBeenCalledWith({}, 'peer-1')
    expect(await dispatchMobile(service, { path: '/bridge/heartbeat', data: {} })).toMatchObject({ code: 400 })
    expect(await dispatchMobile(service, { path: '', data: {} }, 'peer-1')).toMatchObject({
      body: { ok: true, result: 1 },
    })
    expect(service.handleHttpRpc).toHaveBeenCalledWith({}, 'peer-1')
    service.getConfig = () => ({ enabled: false })
    expect(await dispatchMobile(service, { path: '', data: {} })).toMatchObject({
      body: { ok: false, error: { code: 'REMOTE_DISABLED' } },
    })
    expect(service.handleHttpRpc).toHaveBeenCalledTimes(1)
  })

  it('stays off without binding the endpoint until enabled', async () => {
    const service = serviceStub()
    const bind = vi.fn()
    const network = new IrohNetwork(bind, '/test', vi.fn())
    await network.sync(service, false)
    expect(bind).not.toHaveBeenCalled()
    expect(network.snapshot()).toEqual({ state: 'off' })
  })

  it('publishes iroh endpoint, tracks peers and closes connections on revoke', async () => {
    const service = serviceStub()
    const changed = vi.fn()
    const conn = fakeConn('peer-1', () => [{ mode: 'direct', addr: '192.168.1.8:41641', rttMs: 8 }])
    const endpoint: IrohEndpointHandle = {
      endpointId: 'desktop-id',
      ticket: 'ticket',
      bound: ['0.0.0.0:0'],
      accept: vi.fn()
        .mockResolvedValueOnce(conn)
        .mockImplementation(() => new Promise(() => {})),
      close: vi.fn(async () => {}),
    }
    const network = new IrohNetwork(async () => endpoint, '/test', changed)
    await network.sync(service, true)
    await vi.waitFor(() => expect(network.snapshot().peers?.length).toBe(1))
    expect(network.snapshot()).toMatchObject({
      state: 'online',
      endpoint: { kind: 'iroh', endpointId: 'desktop-id', ticket: 'ticket' },
      peers: [{ id: 'peer-1', name: '手机 A', path: { mode: 'direct', addr: '192.168.1.8:41641', rttMs: 8 } }],
    })
    network.revoke('peer-1')
    expect(conn.close).toHaveBeenCalled()
    await network.sync(service, false)
    expect(endpoint.close).toHaveBeenCalled()
    expect(network.snapshot().state).toBe('off')
  })

  it('refreshes the published ticket when snapshots are read so new pairing codes use current addresses', async () => {
    const service = serviceStub()
    const freshTicket = vi.fn()
      .mockReturnValueOnce('ticket-bind-time')
      .mockReturnValue('ticket-current')
    const endpoint: IrohEndpointHandle = {
      endpointId: 'desktop-id',
      ticket: 'ticket-bind-time',
      freshTicket,
      bound: [],
      accept: vi.fn().mockImplementation(() => new Promise(() => {})),
      close: vi.fn(async () => {}),
    }
    const network = new IrohNetwork(async () => endpoint, '/test', vi.fn())
    await network.sync(service, true)
    expect(network.snapshot().endpoint).toEqual({
      kind: 'iroh',
      endpointId: 'desktop-id',
      ticket: 'ticket-bind-time',
    })
    expect(network.snapshot().endpoint?.ticket).toBe('ticket-current')
    expect(freshTicket).toHaveBeenCalled()
    await network.sync(service, false)
  })

  it('surfaces the underlying bind error when iroh fails to start', async () => {
    const service = serviceStub()
    const network = new IrohNetwork(async () => {
      throw new Error('cannot load @number0/iroh-win32-x64')
    }, '/test', vi.fn())
    await network.sync(service, true)
    expect(network.snapshot()).toMatchObject({
      state: 'error',
      error: expect.stringContaining('cannot load @number0/iroh-win32-x64'),
    })
  })

  it('reports iroh relay connection state in snapshots', async () => {
    const service = serviceStub()
    const endpoint: IrohEndpointHandle = {
      endpointId: 'desktop-id',
      ticket: 'ticket',
      bound: [],
      accept: vi.fn().mockImplementation(() => new Promise(() => {})),
      relays: vi.fn(async () => [
        { url: 'https://aps1-1.relay.n0.iroh.link./', connected: false },
      ]),
      close: vi.fn(async () => {}),
    }
    const network = new IrohNetwork(async () => endpoint, '/test', vi.fn())
    await network.sync(service, true)
    await vi.waitFor(() =>
      expect(network.snapshot().relays).toEqual([
        { url: 'https://aps1-1.relay.n0.iroh.link./', connected: false },
      ]),
    )
    await network.sync(service, false)
    expect(network.snapshot().relays).toBeUndefined()
  })

  it('keeps accepting new connections after a transient accept error', async () => {
    const service = serviceStub()
    const conn = fakeConn('peer-2', () => [{ mode: 'relay' }])
    const endpoint: IrohEndpointHandle = {
      endpointId: 'desktop-id',
      ticket: 'ticket',
      bound: [],
      accept: vi.fn()
        .mockRejectedValueOnce(new Error('accept failed'))
        .mockResolvedValueOnce(conn)
        .mockImplementation(() => new Promise(() => {})),
      close: vi.fn(async () => {}),
    }
    const network = new IrohNetwork(async () => endpoint, '/test', vi.fn())
    await network.sync(service, true)
    await vi.waitFor(() => expect(network.snapshot().peers?.length).toBe(1), { timeout: 3000 })
    expect(network.snapshot().state).toBe('online')
    expect(network.snapshot().peers?.[0]?.id).toBe('peer-2')
  })
})
