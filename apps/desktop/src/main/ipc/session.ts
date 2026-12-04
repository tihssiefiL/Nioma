import { ipcMain } from 'electron'
import { SESSION_IPC } from '@nioma/protocol'
import type { RevertResult } from '@nioma/protocol'
import type { SessionLog } from '../services/session-log'
import { RevertService } from '../services/revert-service'
import { projectGrants, type ProjectSessionStore } from '../services/project-session-store'

export function registerSessionIpc(
  sessionLog: SessionLog,
  store: ProjectSessionStore,
): void {
  const revertService = new RevertService(sessionLog)

  ipcMain.handle(SESSION_IPC.HISTORY, () => sessionLog.readTurns('default'))

  ipcMain.handle(
    SESSION_IPC.REVERT,
    (_event, turnId: unknown, path: unknown): RevertResult => {
      if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
      if (typeof path !== 'string' || !path) throw new Error('文件路径无效')

      const grants = store
        .listProjects()
        .flatMap((project) => projectGrants(project))

      return revertService.revert('default', turnId, path, grants)
    },
  )
}