import { BrowserWindow, ipcMain } from 'electron'
import {
  WORKER_IPC,
  WORKER_PUSH,
  type WorkerAuditEntry,
  type WorkerClient,
  type WorkerConfigSnapshot,
  type WorkerPendingInteraction,
  type WorkerProjectRequest,
  type WorkerTask,
  type WorkerTaskEvent,
} from '@nioma/protocol'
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

  ipcMain.handle(WORKER_IPC.PAUSE_TASK, (_event, taskId: unknown): WorkerTask => {
    return service.pauseTask(assertId(taskId, '任务 ID'))
  })

  ipcMain.handle(WORKER_IPC.RESUME_TASK, (_event, taskId: unknown): WorkerTask => {
    return service.resumeTask(assertId(taskId, '任务 ID'))
  })

  ipcMain.handle(
    WORKER_IPC.SET_CLIENT_PERMISSIONS,
    (_event, clientId: unknown, patch: unknown): WorkerClient => {
      const updated = service.updateClientPermissions(assertId(clientId, '客户端 ID'), (patch ?? {}) as Record<string, unknown>)
      if (!updated) throw new Error('客户端不存在')
      broadcast()
      return updated
    },
  )

  ipcMain.handle(WORKER_IPC.LIST_AUDIT, (_event, filter: unknown): WorkerAuditEntry[] => {
    return service.listAudit((filter ?? {}) as { clientId?: string; action?: string; result?: string; limit?: number })
  })

  ipcMain.handle(WORKER_IPC.LIST_EVENTS, (_event, filter: unknown): WorkerTaskEvent[] => {
    return service.recentEvents((filter ?? {}) as { taskId?: string; limit?: number })
  })

  ipcMain.handle(WORKER_IPC.LIST_INTERACTIONS, (): WorkerPendingInteraction[] => {
    return service.listAllPendingInteractions()
  })

  ipcMain.handle(WORKER_IPC.LIST_PROJECT_REQUESTS, (): WorkerProjectRequest[] => {
    return service.listProjectRequests()
  })

  ipcMain.handle(
    WORKER_IPC.DECIDE_PROJECT_REQUEST,
    (_event, requestId: unknown, approve: unknown): WorkerProjectRequest => {
      const decided = service.decideProjectRequest(assertId(requestId, '申请 ID'), approve === true)
      broadcast()
      return decided
    },
  )
}
