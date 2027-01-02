/**
 * R1：桌面端 Rust Core 实验开关（显式启用，默认关闭）。
 *
 * - 只有显式设置 `NIOMA_RUST_CORE=1` 才会启动 nioma-core 子进程并完成协议握手；
 * - 默认桌面运行方式完全不变（不启动 Core、不改任何 IPC 路由）；
 * - 启动失败仅记录日志，不阻断桌面启动，也不改变功能降级路径（当前阶段仅做生命周期接入与诊断）。
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import { RustCoreClient, type RustCoreClientOptions } from './client'

export interface RustCoreExperimentState {
  enabled: boolean
  running: boolean
  pid?: number
  coreVersion?: string
  protocolVersion?: string
  error?: string
}

let activeClient: RustCoreClient | null = null
let lastState: RustCoreExperimentState = { enabled: false, running: false }

export function rustCoreExperimentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NIOMA_RUST_CORE === '1'
}

/** 解析 nioma-core 可执行文件路径：显式环境变量 → 打包资源 → 开发态 cargo 构建产物。 */
export function resolveRustCoreBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.NIOMA_CORE_BIN
  if (explicit && explicit.trim()) return explicit
  const exe = platform === 'win32' ? 'nioma-core.exe' : 'nioma-core'
  if (app?.isPackaged) {
    return join(process.resourcesPath, 'core', `${platform}-${process.arch}`, exe)
  }
  const appPath = app?.getAppPath?.()
  const base = appPath ? join(appPath, '..', 'nioma-core') : join(process.cwd(), 'apps', 'nioma-core')
  return join(base, 'target', 'debug', exe)
}

export function rustCoreExperimentState(): RustCoreExperimentState {
  return { ...lastState }
}

export function activeRustCoreClient(): RustCoreClient | null {
  return activeClient
}

export interface StartRustCoreExperimentOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  configDir?: string
  log?: (message: string) => void
}

/**
 * 按显式开关启动 Core；不抛出异常（失败仅返回 null 并记录 lastState.error）。
 */
export async function startExperimentalRustCore(
  options: StartRustCoreExperimentOptions = {},
): Promise<RustCoreClient | null> {
  const env = options.env ?? process.env
  const enabled = rustCoreExperimentEnabled(env)
  const log = options.log ?? ((message: string) => console.info(message))
  if (!enabled) {
    lastState = { enabled: false, running: false }
    return null
  }
  if (activeClient?.isRunning) return activeClient
  const binary = options.binary ?? resolveRustCoreBinary(env)
  if (!existsSync(binary)) {
    lastState = { enabled: true, running: false, error: `nioma-core 不存在：${binary}` }
    console.warn(`[rust-core] 实验开关已启用但未找到核心可执行文件：${binary}`)
    return null
  }
  const clientOptions: RustCoreClientOptions = {
    transport: 'stdio',
    binary,
    configDir: options.configDir ?? getConfigDir(),
    logLevel: env.NIOMA_CORE_LOG_LEVEL === 'debug' ? 'debug' : 'info',
    ...(env.NIOMA_CORE_TOKEN ? { token: env.NIOMA_CORE_TOKEN } : {}),
    ...(env.NIOMA_CORE_NODE_ENTRY ? { nodeEntry: env.NIOMA_CORE_NODE_ENTRY } : {}),
    ...(env.NIOMA_CORE_NODE_BINARY ? { nodeBinary: env.NIOMA_CORE_NODE_BINARY } : {}),
  }
  const client = new RustCoreClient(clientOptions)
  try {
    const handshake = await client.start()
    activeClient = client
    lastState = {
      enabled: true,
      running: true,
      pid: handshake.pid,
      coreVersion: handshake.coreVersion,
      protocolVersion: handshake.protocolVersion,
    }
    log(
      `[rust-core] 实验模式已连接 nioma-core pid=${handshake.pid} version=${handshake.coreVersion} protocol=${handshake.protocolVersion}`,
    )
    client.onExit((info) => {
      lastState = {
        enabled: true,
        running: false,
        ...(lastState.pid !== undefined ? { pid: lastState.pid } : {}),
        error: `核心退出 code=${info.code ?? 'null'} signal=${info.signal ?? 'null'}`,
      }
      console.warn(`[rust-core] nioma-core 已退出（unexpected=${info.unexpected}）`)
    })
    app?.on?.('will-quit', () => {
      void client.stop({ gracefulMs: 1500 }).catch(() => undefined)
    })
    return client
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lastState = { enabled: true, running: false, error: message }
    console.warn(`[rust-core] 启动失败，继续使用默认 TS 路径：${message}`)
    await client.stop({ force: true }).catch(() => undefined)
    return null
  }
}

/** 测试与退出清理：停止当前实验 Core。 */
export async function stopExperimentalRustCore(): Promise<void> {
  const client = activeClient
  activeClient = null
  if (!client) return
  await client.stop({ gracefulMs: 1500 }).catch(() => undefined)
  lastState = { ...lastState, running: false }
}
