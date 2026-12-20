import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_REMOTE_CONFIG,
  REMOTE_BRIDGE_ONLINE_WINDOW_MS,
  isRemotePermission,
  sanitizeRemoteConfig,
  validateRemoteConfig,
  type RemoteBridgeClient,
  type RemoteBridgeEndpoint,
  type RemoteConfig,
  type RemoteDevice,
  type RemotePermission,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

/** 使用痕迹的落盘节流（毫秒）：避免每个轮询请求都重写配置文件。 */
const TOUCH_PERSIST_INTERVAL_MS = 5_000

interface RemoteFile {
  version: 1
  config: RemoteConfig
  devices: RemoteDevice[]
  bridges: RemoteBridgeClient[]
}

function uniqueStrings(value: unknown, guard: (item: unknown) => item is string): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(guard))]
}

function sanitizePermissions(value: unknown): RemotePermission[] {
  return uniqueStrings(value, (item): item is string => typeof item === 'string').filter(isRemotePermission)
}

/**
 * 远程连接的非敏感配置：总开关、端口、已配对设备与 Bridge 凭据元数据。
 *
 * Token 明文不落这个文件（存 SecretStore）；设备私钥只在手机端，这里只保存公钥与指纹。
 * 与 worker-config 同构：单 JSON 文件、内存投影、原子写回，默认不启用。
 */
export class RemoteConfigStore {
  private config: RemoteConfig = { ...DEFAULT_REMOTE_CONFIG }
  private devices: RemoteDevice[] = []
  private bridges: RemoteBridgeClient[] = []
  /** Bridge 最近心跳上报的端点；只存内存，重启后等下一次心跳重新上报。 */
  private endpointsByBridge = new Map<string, RemoteBridgeEndpoint[]>()

  constructor(private readonly file: string = join(getConfigDir(), 'remote-config.json')) {
    this.load()
  }

  getConfig(): RemoteConfig {
    return { ...this.config }
  }

  saveConfig(input: unknown): RemoteConfig {
    const next = sanitizeRemoteConfig(input)
    const error = validateRemoteConfig(next)
    if (error) throw new Error(error)
    this.config = next
    this.save()
    return this.getConfig()
  }

  listDevices(): RemoteDevice[] {
    return this.devices.map((device) => ({
      ...device,
      projectIds: [...device.projectIds],
      permissions: [...device.permissions],
    }))
  }

  getDevice(id: string): RemoteDevice | undefined {
    const found = this.devices.find((device) => device.id === id)
    return found
      ? { ...found, projectIds: [...found.projectIds], permissions: [...found.permissions] }
      : undefined
  }

  addDevice(device: RemoteDevice): RemoteDevice {
    this.devices = [...this.devices, device]
    this.save()
    return device
  }

  writeDevice(id: string, patch: Partial<Pick<RemoteDevice, 'name' | 'projectIds' | 'permissions'>>): RemoteDevice | undefined {
    let updated: RemoteDevice | undefined
    this.devices = this.devices.map((device) => {
      if (device.id !== id) return device
      updated = {
        ...device,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.projectIds !== undefined ? { projectIds: patch.projectIds } : {}),
        ...(patch.permissions !== undefined ? { permissions: patch.permissions } : {}),
      }
      return updated
    })
    if (updated) this.save()
    return updated
  }

  revokeDevice(id: string): boolean {
    const existed = this.devices.some((device) => device.id === id)
    if (!existed) return false
    this.devices = this.devices.filter((device) => device.id !== id)
    this.save()
    return true
  }

  touchDevice(id: string, patch: { lastSeenAt?: number; lastAddress?: string }): void {
    const existing = this.devices.find((device) => device.id === id)
    if (!existing) return
    // 轮询请求很频繁：5 秒内不重复落盘，只在内存保留最新时间。
    const recent =
      typeof existing.lastSeenAt === 'number' &&
      typeof patch.lastSeenAt === 'number' &&
      patch.lastSeenAt - existing.lastSeenAt < TOUCH_PERSIST_INTERVAL_MS &&
      patch.lastAddress === existing.lastAddress
    this.devices = this.devices.map((device) => (device.id === id ? { ...device, ...patch } : device))
    if (!recent) this.save()
  }

  listBridges(): RemoteBridgeClient[] {
    return this.bridges.map((bridge) => ({ ...bridge }))
  }

  addBridge(name: string, now = Date.now()): RemoteBridgeClient {
    const id = `rb-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const bridge: RemoteBridgeClient = {
      id,
      name: (name.trim() || '桌面 Bridge').slice(0, 60),
      createdAt: now,
    }
    this.bridges = [...this.bridges, bridge]
    this.save()
    return { ...bridge }
  }

  revokeBridge(id: string): boolean {
    const existed = this.bridges.some((bridge) => bridge.id === id)
    if (!existed) return false
    this.bridges = this.bridges.filter((bridge) => bridge.id !== id)
    this.endpointsByBridge.delete(id)
    this.save()
    return true
  }

  /** 保存某 Bridge 最近心跳上报的端点（整体替换）。 */
  setBridgeEndpoints(bridgeId: string, endpoints: RemoteBridgeEndpoint[]): void {
    this.endpointsByBridge.set(
      bridgeId,
      endpoints.map((endpoint) => ({ ...endpoint })),
    )
  }

  /** 在线窗口内有心跳的 Bridge 上报的端点（用于配对二维码与设置页展示）。 */
  activeEndpoints(now = Date.now()): RemoteBridgeEndpoint[] {
    const seen = new Set<string>()
    const result: RemoteBridgeEndpoint[] = []
    for (const bridge of this.bridges) {
      if (!this.bridgeIsOnline(bridge.id, now)) continue
      for (const endpoint of this.endpointsByBridge.get(bridge.id) ?? []) {
        if (seen.has(endpoint.url)) continue
        seen.add(endpoint.url)
        result.push({ ...endpoint })
      }
    }
    return result
  }

  touchBridge(id: string, now = Date.now()): void {
    const existing = this.bridges.find((bridge) => bridge.id === id)
    if (!existing) return
    const recent =
      typeof existing.lastUsedAt === 'number' &&
      now - existing.lastUsedAt < TOUCH_PERSIST_INTERVAL_MS
    this.bridges = this.bridges.map((bridge) => (bridge.id === id ? { ...bridge, lastUsedAt: now } : bridge))
    if (!recent) this.save()
  }

  /** 在线判定：最近一次 Bridge 使用 / 心跳在窗口内。 */
  bridgeIsOnline(id: string, now = Date.now()): boolean {
    const found = this.bridges.find((bridge) => bridge.id === id)
    return !!found?.lastUsedAt && now - found.lastUsedAt <= REMOTE_BRIDGE_ONLINE_WINDOW_MS
  }

  anyBridgeOnline(now = Date.now()): boolean {
    return this.bridges.some(
      (bridge) => typeof bridge.lastUsedAt === 'number' && now - bridge.lastUsedAt <= REMOTE_BRIDGE_ONLINE_WINDOW_MS,
    )
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<RemoteFile>
      this.config = sanitizeRemoteConfig(parsed.config)
      const configError = validateRemoteConfig(this.config)
      if (configError) this.config = { ...DEFAULT_REMOTE_CONFIG }
      this.devices = Array.isArray(parsed.devices)
        ? parsed.devices
            .filter((device): device is RemoteDevice => !!device && typeof device.id === 'string')
            .map((device) => ({
              id: device.id,
              name: typeof device.name === 'string' ? device.name : '未命名设备',
              publicKey: typeof device.publicKey === 'string' ? device.publicKey : '',
              fingerprint: typeof device.fingerprint === 'string' ? device.fingerprint : '',
              projectIds: uniqueStrings(device.projectIds, (item): item is string => typeof item === 'string'),
              permissions: sanitizePermissions(device.permissions),
              createdAt: typeof device.createdAt === 'number' ? device.createdAt : Date.now(),
              ...(typeof device.lastSeenAt === 'number' ? { lastSeenAt: device.lastSeenAt } : {}),
              ...(typeof device.lastAddress === 'string' ? { lastAddress: device.lastAddress } : {}),
            }))
        : []
      this.bridges = Array.isArray(parsed.bridges)
        ? parsed.bridges
            .filter((bridge): bridge is RemoteBridgeClient => !!bridge && typeof bridge.id === 'string')
            .map((bridge) => ({
              id: bridge.id,
              name: typeof bridge.name === 'string' ? bridge.name : '桌面 Bridge',
              createdAt: typeof bridge.createdAt === 'number' ? bridge.createdAt : Date.now(),
              ...(typeof bridge.lastUsedAt === 'number' ? { lastUsedAt: bridge.lastUsedAt } : {}),
            }))
        : []
    } catch {
      this.config = { ...DEFAULT_REMOTE_CONFIG }
      this.devices = []
      this.bridges = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: RemoteFile = {
      version: 1,
      config: this.config,
      devices: this.devices,
      bridges: this.bridges,
    }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}

export { sanitizePermissions }
