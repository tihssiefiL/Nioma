import { BrowserWindow, ipcMain } from 'electron'
import { WORKER_IPC, WORKER_PUSH, type WorkerClient, type WorkerConfigSnapshot, type WorkerTask } from '@nioma/protocol'
import type { WorkerService } from '../services/worker/worker-service'

function assertId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}无效`)
  return value.trim()
}

/** 配置、客户端或任务变化时通知所有窗口刷新。 */
export function broadcastWorkerChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(WORKER_PUSH.CHANGED)
  }
}

export function registerWorkerIpc(
  service: WorkerService,
  syncServer: () => Promise<void>,
  broadcast: () => void = broadcastWorkerChanged,
): void {
  ipcMain.handle(WORKER_IPC.STATUS, (): WorkerConfigSnapshot => service.snapshot())

  ipcMain.handle(WORKER_IPC.SAVE_CONFIG, async (_event, config: unknown): Promise<WorkerConfigSnapshot> => {
    service.saveConfig(config)
    // 开关或端口变化要立刻反映到 HTTP 服务上，失败原因写回快照的 error 字段。
    await syncServer()
    broadcast()
    return service.snapshot()
  })

  ipcMain.handle(
    WORKER_IPC.CREATE_CLIENT,
    (_event, kind: unknown, name: unknown): { client: WorkerClient; token: string } => {
      const created = service.createClient(kind, name)
      broadcast()
      return created
    },
  )

  ipcMain.handle(WORKER_IPC.REVOKE_CLIENT, (_event, clientId: unknown): boolean => {
    const revoked = service.revokeClient(assertId(clientId, '客户端 ID'))
    broadcast()
    return revoked
  })

  ipcMain.handle(
    WORKER_IPC.REGENERATE_TOKEN,
    (_event, clientId: unknown): { client: WorkerClient; token: string } | null => {
      const rotated = service.regenerateToken(assertId(clientId, '客户端 ID'))
      broadcast()
      return rotated ?? null
    },
  )

  ipcMain.handle(WORKER_IPC.LIST_TASKS, (): WorkerTask[] => service.listTasks({ limit: 100 }))

  ipcMain.handle(WORKER_IPC.GET_TASK, (_event, taskId: unknown): WorkerTask => {
    return service.getTask(assertId(taskId, '任务 ID'))
  })

  ipcMain.handle(WORKER_IPC.CANCEL_TASK, (_event, taskId: unknown): WorkerTask => {
    return service.cancelTask(assertId(taskId, '任务 ID'))
  })

  ipcMain.handle(WORKER_IPC.RETRY_TASK, (_event, taskId: unknown): WorkerTask => {
    return service.retryTask(assertId(taskId, '任务 ID'))
  })
}
