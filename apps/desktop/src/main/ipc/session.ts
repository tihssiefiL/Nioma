import { ipcMain } from 'electron'
import { SESSION_IPC } from '@nioma/protocol'
import type { RevertResult, SessionInfo } from '@nioma/protocol'
import type { SessionLog } from '../services/session-log'
import { RevertService } from '../services/revert-service'
import { projectGrants, type ProjectSessionStore } from '../services/project-session-store'
import type { ChannelService } from '../services/channel-service'

export function registerSessionIpc(
  sessionLog: SessionLog,
  store: ProjectSessionStore,
  channelService: ChannelService,
): void {
  const revertService = new RevertService(sessionLog)

  // Migrate the legacy single-session layout: keep id 'default' so existing
  // sessions/default/events.jsonl history stays reachable.
  if (store.listAllSessions().length === 0) {
    const firstChannel = channelService.list()[0]
    store.createSession({
      id: 'default',
      projectId: store.listProjects()[0]?.id ?? '',
      title: '默认会话',
      channelId: firstChannel?.id ?? '',
      modelId: firstChannel?.modelId ?? '',
    })
  }

  ipcMain.handle(SESSION_IPC.LIST, (): SessionInfo[] => store.listAllSessions())

  ipcMain.handle(SESSION_IPC.CREATE, (): SessionInfo => {
    const firstChannel = channelService.list()[0]
    return store.createSession({
      projectId: store.listProjects()[0]?.id ?? '',
      title: '新会话',
      channelId: firstChannel?.id ?? '',
      modelId: firstChannel?.modelId ?? '',
    })
  })

  ipcMain.handle(SESSION_IPC.REMOVE, (_event, id: unknown): void => {
    if (typeof id !== 'string' || !id) throw new Error('会话 ID 无效')
    if (id === 'default') throw new Error('默认会话不能删除')
    // Index only; the event log on disk is preserved.
    store.removeSession(id)
  })

  ipcMain.handle(SESSION_IPC.HISTORY, (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    return sessionLog.readTurns(sessionId)
  })

  ipcMain.handle(
    SESSION_IPC.REVERT,
    (_event, sessionId: unknown, turnId: unknown, path: unknown): RevertResult => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
      if (typeof path !== 'string' || !path) throw new Error('文件路径无效')

      const grants = store
        .listProjects()
        .flatMap((project) => projectGrants(project))

      return revertService.revert(sessionId, turnId, path, grants)
    },
  )
}