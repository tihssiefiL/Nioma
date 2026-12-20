import { spawn, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { RemoteManagedBridgeStatus } from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'
import type { RemoteBridgeAuth } from './remote-auth'
import type { RemoteConfigStore } from './remote-config-store'

export interface RemoteBridgeProcessDeps {
  auth: RemoteBridgeAuth
  configStore: RemoteConfigStore
  /** Bridge 自己的配置/证书目录；默认 `getConfigDir()/bridge`。 */
  configDir?: string
  /** Nioma 本机远控地址（含 /remote）。 */
  niomaUrl: () => string
  /** 查找 desktop-bridge 可执行文件；返回 undefined 表示未找到。 */
  resolveBinary: () => string | undefined
  /** 状态变化时通知主进程广播给渲染层。 */
  onChanged?: () => void
  /** 停止时等待进程退出的上限（毫秒），超时后 SIGKILL。 */
  stopTimeoutMs?: number
}

const MISSING_BINARY_HINT =
  '未找到 desktop-bridge 可执行文件：可用环境变量 NIOMA_BRIDGE_BIN 指定路径，或在 Nioma-Remote/desktop-bridge 下构建 nioma-bridge'

/** Bridge 子进程日志尾部长度上限（用于退出时的错误提示）。 */
const LOG_TAIL_LIMIT = 4000

/**
 * 查找 desktop-bridge 可执行文件：
 * - 优先 `NIOMA_BRIDGE_BIN`；
 * - 在给定搜索根目录及其向上最多 5 层祖先里查找 `Nioma-Remote/desktop-bridge/nioma-bridge`；
 * - 同时检查搜索根目录本身（打包后放 Resources 的情况）。
 */
export function resolveBridgeBinary(
  searchRoots: readonly (string | undefined)[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const names = platform === 'win32' ? ['nioma-bridge.exe', 'nioma-bridge'] : ['nioma-bridge']
  const candidates: string[] = []
  const explicit = env.NIOMA_BRIDGE_BIN?.trim()
  if (explicit) candidates.push(explicit)
  for (const root of searchRoots) {
    if (!root) continue
    let dir = resolve(root)
    for (let depth = 0; depth < 6; depth += 1) {
      for (const name of names) {
        candidates.push(join(dir, 'Nioma-Remote', 'desktop-bridge', name))
        candidates.push(join(dir, name))
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  return undefined
}

interface ManagedCredential {
  id: string
  token: string
}

/**
 * desktop-bridge 子进程管理器：
 * - 启用远程连接且存在 Bridge 凭据时由 `sync()` 自动启动；
 * - 退出 Nioma / 关闭远程连接时停止；
 * - 用户可在设置页手动启动 / 停止（手动停止后本次运行不再自动重启）；
 * - Token 只通过环境变量传给子进程，不进命令行参数；配置/证书放在 Nioma 配置目录的 `bridge/` 下。
 */
export class RemoteBridgeProcess {
  private child: ChildProcess | undefined
  private currentBridgeId: string | undefined
  private currentToken: string | undefined
  private currentUrl: string | undefined
  private lastError: string | undefined
  private suspendedByUser = false
  private stopping = false
  private logTail = ''
  private readonly configDir: string
  private readonly stopTimeoutMs: number

  constructor(private readonly deps: RemoteBridgeProcessDeps) {
    this.configDir = deps.configDir ?? join(getConfigDir(), 'bridge')
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 2500
  }

  status(): RemoteManagedBridgeStatus {
    const binaryPath = this.deps.resolveBinary()
    const available = Boolean(binaryPath)
    const running = this.isRunning()
    const error = this.lastError ?? (available ? undefined : MISSING_BINARY_HINT)
    return {
      available,
      running,
      ...(binaryPath ? { binaryPath } : {}),
      ...(this.currentBridgeId ? { bridgeId: this.currentBridgeId } : {}),
      ...(this.child?.pid ? { pid: this.child.pid } : {}),
      ...(error ? { error } : {}),
    }
  }

  /** 按配置自动同步：启用则确保运行；关闭或用户手动停止则停止。 */
  async sync(): Promise<void> {
    const enabled = this.deps.configStore.getConfig().enabled
    if (!enabled) {
      this.suspendedByUser = false
      await this.stopInternal()
      return
    }
    if (this.suspendedByUser) return
    if (this.isRunning()) {
      const token = this.currentBridgeId ? this.deps.auth.getToken(this.currentBridgeId) : null
      const url = this.deps.niomaUrl()
      if (token && token === this.currentToken && url === this.currentUrl) return
      await this.stopInternal()
    }
    await this.startInternal(false)
  }

  /** 设置页「启动 Bridge」：清除手动停止标记并启动，失败时抛出可展示的错误。 */
  async start(): Promise<RemoteManagedBridgeStatus> {
    if (this.isRunning()) return this.status()
    this.suspendedByUser = false
    await this.startInternal(true)
    return this.status()
  }

  /** 设置页「停止 Bridge」：本次运行不再自动重启。 */
  async stop(): Promise<RemoteManagedBridgeStatus> {
    this.suspendedByUser = true
    await this.stopInternal()
    return this.status()
  }

  private emit(): void {
    this.deps.onChanged?.()
  }

  private isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed)
  }

  private appendLog(chunk: Buffer | string): void {
    this.logTail = (this.logTail + String(chunk)).slice(-LOG_TAIL_LIMIT)
  }

  private lastLogLine(): string {
    const lines = this.logTail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    return lines.at(-1)?.slice(0, 200) ?? ''
  }

  private pickCredential(): ManagedCredential | undefined {
    const bridges = [...this.deps.configStore.listBridges()].reverse()
    for (const bridge of bridges) {
      const token = this.deps.auth.getToken(bridge.id)
      if (token) return { id: bridge.id, token }
    }
    return undefined
  }

  private async startInternal(throwOnError: boolean): Promise<void> {
    if (this.isRunning()) return
    if (!this.deps.configStore.getConfig().enabled) {
      if (throwOnError) throw new Error('远程连接未启用')
      return
    }
    const credential = this.pickCredential()
    if (!credential) {
      this.lastError = undefined
      if (throwOnError) throw new Error('还没有 Bridge 凭据，请先生成 Bridge 凭据')
      return
    }
    const binaryPath = this.deps.resolveBinary()
    if (!binaryPath) {
      this.lastError = MISSING_BINARY_HINT
      this.emit()
      if (throwOnError) throw new Error(MISSING_BINARY_HINT)
      return
    }
    const url = this.deps.niomaUrl()
    const args = ['-config-dir', this.configDir, '-url', url]
    this.logTail = ''
    this.lastError = undefined
    this.stopping = false
    let child: ChildProcess
    try {
      child = spawn(binaryPath, args, {
        env: { ...process.env, NIOMA_BRIDGE_TOKEN: credential.token },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      this.lastError = `启动 Bridge 失败：${error instanceof Error ? error.message : String(error)}`
      this.emit()
      if (throwOnError) throw new Error(this.lastError)
      return
    }
    this.child = child
    this.currentBridgeId = credential.id
    this.currentToken = credential.token
    this.currentUrl = url
    child.stdout?.on('data', (chunk) => this.appendLog(chunk))
    child.stderr?.on('data', (chunk) => this.appendLog(chunk))
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      const wasStopping = this.stopping
      this.child = undefined
      this.currentBridgeId = undefined
      this.currentToken = undefined
      this.currentUrl = undefined
      if (!wasStopping) {
        if (code !== null && code !== 0) {
          const tail = this.lastLogLine()
          this.lastError = `Bridge 进程已退出（code ${code}）${tail ? `：${tail}` : ''}`
        } else if (signal) {
          this.lastError = `Bridge 进程已终止（${signal}）`
        }
      }
      this.emit()
    })
    const spawnError = await new Promise<Error | undefined>((resolveReady) => {
      let settled = false
      const settle = (error?: Error): void => {
        if (settled) return
        settled = true
        resolveReady(error)
      }
      child.once('spawn', () => settle())
      child.once('error', (error) => settle(error))
    })
    if (spawnError) {
      if (this.child === child) {
        this.child = undefined
        this.currentBridgeId = undefined
        this.currentToken = undefined
        this.currentUrl = undefined
      }
      this.lastError = `启动 Bridge 失败：${spawnError.message}`
      this.emit()
      if (throwOnError) throw new Error(this.lastError)
      return
    }
    this.emit()
  }

  private async stopInternal(): Promise<void> {
    const child = this.child
    if (!child) {
      if (this.currentBridgeId || this.currentToken || this.currentUrl) {
        this.currentBridgeId = undefined
        this.currentToken = undefined
        this.currentUrl = undefined
        this.emit()
      }
      return
    }
    this.stopping = true
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit()
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 进程可能已退出。
        }
      }, this.stopTimeoutMs)
      child.once('exit', () => {
        clearTimeout(timer)
        resolveExit()
      })
      try {
        child.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        resolveExit()
      }
    })
    if (this.child === child) {
      this.child = undefined
      this.currentBridgeId = undefined
      this.currentToken = undefined
      this.currentUrl = undefined
    }
    this.stopping = false
    this.lastError = undefined
    this.emit()
  }
}
