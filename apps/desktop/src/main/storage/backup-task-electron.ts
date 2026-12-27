import { join } from 'node:path'
import { MessageChannelMain, utilityProcess } from 'electron'
import type {
  BackupTaskWorkerInbound,
  BackupTaskWorkerOutbound,
} from './backup-task-worker.ts'
import type { BackupTaskSpawner, BackupTaskWorkerHandle } from './backup-task-manager.ts'

/**
 * Electron 主进程适配器：为每个后台备份/恢复任务启动独立 utilityProcess，
 * 通过 MessageChannelMain 通信（大归档数据不经过进程间消息传递）。
 */
export function createElectronBackupTaskSpawner(workerEntry?: string): BackupTaskSpawner {
  return ({ taskId, spec, cancelFile }): BackupTaskWorkerHandle => {
    const entry = workerEntry ?? join(__dirname, 'backup-task.js')
    const child = utilityProcess.fork(entry, [], { serviceName: 'Nioma Backup Task' })
    let cachedPid: number | undefined =
      typeof child.pid === 'number' ? child.pid : undefined
    child.once('spawn', () => {
      if (typeof child.pid === 'number') cachedPid = child.pid
    })
    const { port1, port2 } = new MessageChannelMain()
    const messageHandlers: Array<(message: BackupTaskWorkerOutbound) => void> = []
    const exitHandlers: Array<(code: number | null) => void> = []
    let exited = false

    port1.on('message', (event) => {
      const value = event.data as BackupTaskWorkerOutbound | undefined
      if (!value || typeof value !== 'object') return
      for (const handler of messageHandlers) handler(value)
    })
    port1.start()
    child.once('exit', (code) => {
      exited = true
      for (const handler of exitHandlers) handler(code)
      try {
        port1.close()
      } catch {
        /* ignore */
      }
    })
    child.postMessage({ type: 'bootstrap', taskId }, [port2])

    return {
      get pid(): number | undefined {
        return typeof child.pid === 'number' ? child.pid : cachedPid
      },
      send(message: BackupTaskWorkerInbound) {
        if (exited) return
        port1.postMessage(message)
      },
      onMessage(handler) {
        messageHandlers.push(handler)
      },
      onExit(handler) {
        exitHandlers.push(handler)
      },
      kill() {
        if (exited) return
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      },
    }
  }
}
