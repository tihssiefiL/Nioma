import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_REMOTE_CONFIG,
  sanitizeRemoteConfig,
  type RemoteConfig,
  type RemoteDevice,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

/** 使用痕迹的落盘节流（毫秒）：避免每个轮询请求都重写配置文件。 */
const TOUCH_PERSIST_INTERVAL_MS = 5_000

interface RemoteFile {
  version: 1
  config: RemoteConfig
  devices: RemoteDevice[]
}

/**
 * 远程连接的非敏感配置：总开关与已配对设备。
 *
 * 设备私钥只在手机端，这里只保存公钥与指纹。配对即代表设备可访问全部项目与对话，
 * 不再保存按项目的授权或权限位；桌面只保留解除绑定（删除设备）。
 * 与 worker-config 同构：单 JSON 文件、内存投影、原子写回，默认不启用。
 */
export class RemoteConfigStore {
  private config: RemoteConfig = { ...DEFAULT_REMOTE_CONFIG }
  private devices: RemoteDevice[] = []
  constructor(private readonly file: string = join(getConfigDir(), 'remote-config.json')) {
    this.load()
  }

  getConfig(): RemoteConfig {
    return { ...this.config }
  }

  saveConfig(input: unknown): RemoteConfig {
    const next = sanitizeRemoteConfig(input)
    this.config = next
    this.save()
    return this.getConfig()
  }

  listDevices(): RemoteDevice[] {
    return this.devices.map((device) => ({ ...device }))
  }

  getDevice(id: string): RemoteDevice | undefined {
    const found = this.devices.find((device) => device.id === id)
    return found ? { ...found } : undefined
  }

  addDevice(device: RemoteDevice): RemoteDevice {
    this.devices = [...this.devices, device]
    this.save()
    return device
  }

  revokeDevice(id: string): boolean {
    const existed = this.devices.some((device) => device.id === id)
    if (!existed) return false
    this.devices = this.devices.filter((device) => device.id !== id)
    this.save()
    return true
  }

  renameDevice(id: string, name: string): RemoteDevice | undefined {
    const existing = this.devices.find((device) => device.id === id)
    if (!existing) return undefined
    const updated: RemoteDevice = { ...existing, name }
    this.devices = this.devices.map((device) => (device.id === id ? updated : device))
    this.save()
    return { ...updated }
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

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<RemoteFile>
      this.config = sanitizeRemoteConfig(parsed.config)
      this.devices = Array.isArray(parsed.devices)
        ? parsed.devices
            .filter((device): device is RemoteDevice => !!device && typeof device.id === 'string')
            .map((device) => ({
              id: device.id,
              name: typeof device.name === 'string' ? device.name : '未命名设备',
              publicKey: typeof device.publicKey === 'string' ? device.publicKey : '',
              fingerprint: typeof device.fingerprint === 'string' ? device.fingerprint : '',
              createdAt: typeof device.createdAt === 'number' ? device.createdAt : Date.now(),
              ...(typeof device.lastSeenAt === 'number' ? { lastSeenAt: device.lastSeenAt } : {}),
              ...(typeof device.lastAddress === 'string' ? { lastAddress: device.lastAddress } : {}),
            }))
        : []
    } catch {
      this.config = { ...DEFAULT_REMOTE_CONFIG }
      this.devices = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: RemoteFile = {
      version: 1,
      config: this.config,
      devices: this.devices,
    }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
