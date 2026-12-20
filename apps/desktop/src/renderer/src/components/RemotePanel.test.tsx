// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { RemoteBridgeEndpoint, RemoteConfigSnapshot, RemotePairingQr } from '@nioma/protocol'
import { RemotePanel } from './RemotePanel'

function snapshot(
  pairing: RemotePairingQr | null,
  endpoints: RemoteBridgeEndpoint[] = [],
): RemoteConfigSnapshot {
  return {
    config: { enabled: true, port: 17891 },
    running: true,
    address: 'http://127.0.0.1:17891/remote',
    identity: { fingerprint: 'desktop-fp', publicKey: 'desktop-pub' },
    devices: [],
    bridges: [],
    managedBridge: { available: true, running: false },
    pairing,
    pendingPairings: [],
    bridgeOnline: endpoints.length > 0,
    endpoints,
    diagnostics: { recentRequests: [] },
    availableProjects: [],
  }
}

function pairing(overrides: Partial<RemotePairingQr> = {}): RemotePairingQr {
  return {
    v: 1,
    sessionId: 'rp-test',
    code: 'code-test',
    desktopFingerprint: 'desktop-fp',
    nonce: 'nonce-test',
    expiresAt: Date.now() + 5 * 60 * 1000,
    endpoints: [],
    ...overrides,
  }
}

function installRemote(snap: RemoteConfigSnapshot): void {
  const remote = {
    status: vi.fn(async () => snap),
    saveConfig: vi.fn(async () => snap),
    startPairing: vi.fn(async () => snap),
    cancelPairing: vi.fn(async () => snap),
    confirmPairing: vi.fn(async () => snap),
    updateDevice: vi.fn(async () => snap),
    revokeDevice: vi.fn(async () => snap),
    createBridge: vi.fn(async () => ({
      client: { id: 'b', name: 'Bridge', createdAt: 1 },
      token: 't',
    })),
    revokeBridge: vi.fn(async () => snap),
    startBridge: vi.fn(async () => snap),
    stopBridge: vi.fn(async () => snap),
    onChanged: vi.fn(() => () => {}),
  }
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { remote },
  })
}

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('RemotePanel pairing QR', () => {
  it('renders a scannable QR code for the pairing payload and warns when endpoints are empty', async () => {
    installRemote(snapshot(pairing()))
    render(<RemotePanel />)

    const qr = await screen.findByLabelText('配对二维码')
    expect(qr.querySelector('svg')).toBeTruthy()
    expect(screen.getByText('code-test')).toBeTruthy()
    expect(screen.getByText(/这个配对码里还没有 Bridge 直连地址/)).toBeTruthy()
  })

  it('omits the missing-bridge warning when the pairing payload includes endpoints', async () => {
    const endpoint: RemoteBridgeEndpoint = {
      kind: 'lan',
      url: 'https://192.168.1.20:17892',
      certFingerprint: 'cert-fp',
    }
    installRemote(snapshot(pairing({ endpoints: [endpoint] }), [endpoint]))
    render(<RemotePanel />)

    await screen.findByLabelText('配对二维码')
    expect(screen.queryByText(/这个配对码里还没有 Bridge 直连地址/)).toBeNull()
    expect(screen.queryByText(/当前还没有 Bridge 上报的直连地址/)).toBeNull()
  })

  it('hints to start the bridge before generating a pairing code when no endpoints exist', async () => {
    installRemote(snapshot(null))
    render(<RemotePanel />)

    await screen.findByText(/当前还没有 Bridge 上报的直连地址/)
    expect(screen.queryByLabelText('配对二维码')).toBeNull()
  })
})
