import { MessageChannelMain, utilityProcess } from 'electron'
import type {
  RuntimePort,
  RuntimeProcessHandle,
  RuntimeTransport,
  RuntimeTransportSpawnOptions,
} from '../../runtime/transport'

/** H0/H2：Electron utilityProcess + MessageChannelMain 的 Agent Runtime 传输适配。 */
export function createElectronAgentTransport(): RuntimeTransport {
  return {
    spawn(options: RuntimeTransportSpawnOptions): RuntimeProcessHandle {
      const child = utilityProcess.fork(options.entry, options.args, { serviceName: options.serviceName })
      const { port1, port2 } = new MessageChannelMain()
      const listeners: Array<(message: unknown) => void> = []
      const exitListeners: Array<(code: number | null) => void> = []
      let exited = false
      let exitCode: number | null | undefined

      child.on('exit', (code) => {
        exited = true
        exitCode = code
        for (const listener of exitListeners) listener(code)
      })
      port1.on('message', (event) => {
        for (const listener of listeners) listener(event.data)
      })
      port1.start()

      const port: RuntimePort = {
        postMessage(message) {
          if (exited) return
          port1.postMessage(message)
        },
        onMessage(listener) {
          listeners.push(listener)
        },
        start() {
          port1.start()
        },
        close() {
          try { port1.close() } catch { /* ignore */ }
        },
      }

      child.postMessage({ type: 'bootstrap', bootId: options.bootId }, [port2])

      return {
        get pid() {
          return child.pid
        },
        port,
        kill() {
          if (exited) return
          child.kill()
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
