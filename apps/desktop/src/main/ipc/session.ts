import { ipcMain } from 'electron'
import { SESSION_IPC } from '@nioma/protocol'
import type { SessionLog } from '../services/session-log'

export function registerSessionIpc(sessionLog: SessionLog): void {
  ipcMain.handle(SESSION_IPC.HISTORY, () => sessionLog.readTurns('default'))
}
