// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type {
  RemoteEndpoint,
  RemoteConfigSnapshot,
  RemoteNetworkPeer,
  RemotePairingQr,
} from '@nioma/protocol'
import { RemotePanel } from './RemotePanel'

function snapshot(
  pairing: RemotePairingQr | null,
  endpoints: RemoteEndpoint[] = [],
  peers: RemoteNetworkPeer[] = [],
): RemoteConfigSnapshot {
  return {
    config: { enabled: true },
    running: true,
    desktopName: 'studio-mac',
    tailscale: 'online',
    identity: { fingerprint: 'desktop-fp', publicKey: 'desktop-pub' },
    devices: [],
    pairing,
    pendingPairings: [],
    endpoints,
    peers,
    diagnostics: { recentRequests: [] },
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
    revokeDevice: vi.fn(async () => snap),
    renameDevice: vi.fn(async () => snap),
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
    expect(screen.getByText(/这个二维码没有可用的连接地址/)).toBeTruthy()
  })

  it('omits the missing-bridge warning when the pairing payload includes endpoints', async () => {
    const endpoint: RemoteEndpoint = {
      kind: 'tailscale',
      url: 'https://100.70.1.20:17892',
      certFingerprint: 'cert-fp',
    }
    installRemote(snapshot(pairing({ endpoints: [endpoint] }), [endpoint]))
    render(<RemotePanel />)

    await screen.findByLabelText('配对二维码')
    expect(screen.queryByText(/这个二维码没有可用的连接地址/)).toBeNull()
    expect(screen.queryByText(/请启用远程连接并等待电脑上线/)).toBeNull()
  })

  it('hints to start the bridge before generating a pairing code when no endpoints exist', async () => {
    installRemote(snapshot(null))
    render(<RemotePanel />)

    await screen.findByText(/请启用远程连接并等待电脑上线/)
    expect(screen.queryByLabelText('配对二维码')).toBeNull()
  })
})

it('shows Tailscale outside advanced settings and requires a device code check', async () => {
  const snap = snapshot(null)
  snap.pendingPairings = [{id: 'r', viaTailnet: true, sessionId: 'tn-test', name: '手机',
    fingerprint: 'abcdefgh1234', publicKey: 'test', requestedAt: Date.now(), expiresAt: Date.now()+60000}]
  installRemote(snap)
  render(<RemotePanel />)
  await screen.findByText('Tailscale')
  expect(screen.queryByText('生成 Bridge 凭据')).toBeNull()
  fireEvent.click(screen.getByText('确认配对'))
  await screen.findByText(/手机核对码.*abcdefgh/)
  const button = screen.getAllByText('确认配对').at(-1)?.closest('button')
  expect(button?.disabled).toBe(true)
  fireEvent.click(screen.getByText('我已确认手机上的核对码完全一致'))
  expect(button?.disabled).toBe(false)
})

it('confirms pairing with only the device identity and unbinds without project or permission pickers', async () => {
  const snap = snapshot(null)
  const device = {
    id: 'rd-1',
    name: '我的手机',
    publicKey: 'pk',
    fingerprint: 'fp-1234567890',
    createdAt: Date.now(),
  }
  snap.devices = [device]
  snap.pendingPairings = [{ id: 'r2', sessionId: 'rp-test', name: '新手机', fingerprint: 'fp2',
    publicKey: 'pk2', requestedAt: Date.now(), expiresAt: Date.now() + 60000 }]
  installRemote(snap)
  const confirmPairing = (window.nioma as unknown as { remote: { confirmPairing: ReturnType<typeof vi.fn> } }).remote.confirmPairing
  render(<RemotePanel />)

  await screen.findByText('我的手机')
  expect(screen.getByText('可访问电脑上的全部项目与对话')).toBeTruthy()
  expect(screen.queryByText('编辑授权')).toBeNull()
  expect(screen.getByText('解除绑定')).toBeTruthy()

  const buttons = screen.getAllByText('确认配对')
  fireEvent.click(buttons[0]!)
  await screen.findByText(/配对后权限/)
  expect(screen.queryByText('授权项目')).toBeNull()
  expect(screen.queryByText('设备权限')).toBeNull()
  const confirmButton = screen.getAllByText('确认配对').at(-1)?.closest('button')!
  fireEvent.click(confirmButton)
  await vi.waitFor(() => expect(confirmPairing).toHaveBeenCalledWith({ requestId: 'r2' }))
})

it('shows each online phone connection as direct or relayed', async () => {
  const snap = snapshot(null, [], [
    { name: 'nioma-phone', ip: '100.64.3.4', path: { mode: 'direct', addr: '192.168.1.8:41641' } },
    { name: 'nioma-phone-1', ip: '100.64.3.5', path: { mode: 'relay', relay: 'hkg' } },
    { name: 'nioma-phone-2', ip: '100.64.3.6', path: { mode: 'unknown' } },
  ])
  installRemote(snap)
  render(<RemotePanel />)
  await screen.findByText('手机线路')
  expect(screen.getByText(/nioma-phone（100\.64\.3\.4）直连 192\.168\.1\.8:41641/)).toBeTruthy()
  expect(screen.getByText(/中继（DERP hkg）/)).toBeTruthy()
  expect(screen.getByText(/尚未建立连接/)).toBeTruthy()
})

it('renames the computer through saveConfig', async () => {
  installRemote(snapshot(null))
  render(<RemotePanel />)
  await screen.findByText('studio-mac')
  fireEvent.click(screen.getByText('修改名称'))
  const input = await screen.findByPlaceholderText('最多 40 个字符')
  fireEvent.change(input, { target: { value: '  书房 MacBook  ' } })
  fireEvent.click(screen.getByText('保存'))
  const saveConfig = (window.nioma as unknown as { remote: { saveConfig: ReturnType<typeof vi.fn> } }).remote.saveConfig
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith({ enabled: true, desktopName: '书房 MacBook' }))
})

it('renames a paired phone from the device list', async () => {
  const snap = snapshot(null)
  snap.devices = [{ id: 'rd-1', name: '旧手机', publicKey: 'pk', fingerprint: 'fp-1234567890', createdAt: Date.now() }]
  installRemote(snap)
  render(<RemotePanel />)
  await screen.findByText('旧手机')
  fireEvent.click(screen.getAllByText('修改名称')[1]!)
  const input = await screen.findByPlaceholderText('最多 40 个字符')
  fireEvent.change(input, { target: { value: '杨杨的 Pixel 9' } })
  fireEvent.click(screen.getByText('保存'))
  const renameDevice = (window.nioma as unknown as { remote: { renameDevice: ReturnType<typeof vi.fn> } }).remote.renameDevice
  await vi.waitFor(() => expect(renameDevice).toHaveBeenCalledWith('rd-1', '杨杨的 Pixel 9'))
})
