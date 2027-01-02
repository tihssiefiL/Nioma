import { fork } from 'node:child_process'
import type {
  RuntimePort,
  RuntimeProcessHandle,
  RuntimeTransport,
  RuntimeTransportSpawnOptions,
} from '../../runtime/transport'

/** H2：独立 Node 子进程传输适配（child_process.fork + 标准 IPC 通道）。 */
export function createNodeAgentTransport(
  env: NodeJS.ProcessEnv = process.env,
  factoryOptions: { execPath?: string } = {},
): RuntimeTransport {
  return {
    spawn(options: RuntimeTransportSpawnOptions): RuntimeProcessHandle {
      const child = fork(options.entry, options.args, {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        // 允许从 Electron 主进程以 ELECTRON_RUN_AS_NODE 方式复用自身二进制启动 Node 运行时。
        env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
        ...(factoryOptions.execPath || process.env.NIOMA_AGENT_NODE_BINARY
          ? { execPath: factoryOptions.execPath ?? process.env.NIOMA_AGENT_NODE_BINARY }
          : {}),
      })
      const listeners: Array<(message: unknown) => void> = []
      const exitListeners: Array<(code: number | null) => void> = []
      let exited = false
      let exitCode: number | null | undefined

      child.on('message', (message) => {
        for (const listener of listeners) listener(message)
      })
      child.once('exit', (code) => {
        exited = true
        exitCode = code
        for (const listener of exitListeners) listener(code)
      })

      const port: RuntimePort = {
        postMessage(message) {
          if (exited || !child.connected) return
          child.send(message as never)
        },
        onMessage(listener) {
          listeners.push(listener)
        },
        close() {
          if (child.connected) child.disconnect()
        },
      }

      child.send({ type: 'bootstrap', bootId: options.bootId })

      return {
        get pid() {
          return child.pid
        },
        port,
        kill() {
          if (exited) return
          child.kill('SIGTERM')
        },
        onExit(listener) {
          if (exitCode !== undefined) {
            listener(exitCode)
            return
          }
          exitListeners.push(listener)
        },
      }
    },
  }
}
