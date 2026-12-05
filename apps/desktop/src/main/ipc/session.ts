import { ipcMain } from 'electron'
import { SESSION_IPC } from '@nioma/protocol'
import type { RevertResult, SessionCreateInput, SessionInfo, TodoItem } from '@nioma/protocol'
import type { SessionLog } from '../services/session-log'
import type { SessionTodoStore } from '../services/session-todo-store'
import { RevertService } from '../services/revert-service'
import { projectGrants, type ProjectSessionStore } from '../services/project-session-store'
import type { ChannelService } from '../services/channel-service'
import type { InteractionBroker } from '../services/interaction-broker'
import type { AttachmentService } from '../services/attachment-service'

function assertSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
  return sessionId
}

export function registerSessionIpc(
  sessionLog: SessionLog,
  store: ProjectSessionStore,
  channelService: ChannelService,
  todos?: SessionTodoStore,
  interactions?: InteractionBroker,
  attachments?: AttachmentService,
): void {
  const revertService = new RevertService(sessionLog)

  // Legacy single-session layout: materialize the 'default' session ONCE so
  // existing sessions/default/events.jsonl history stays reachable. The
  // persisted latch keeps it from resurrecting, which is what makes the
  // default conversation deletable like any other row.
  if (store.listAllSessions().length === 0 && !store.isLegacyMigrated()) {
    const firstChannel = channelService.list()[0]
    store.createSession({
      id: 'default',
      projectId: store.listProjects()[0]?.id ?? '',
      title: '默认会话',
      channelId: firstChannel?.id ?? '',
      modelId: firstChannel?.modelId ?? '',
    })
  }
  // Stores upgraded from before the latch existed (sessions already present)
  // latch here on their first boot, so a later all-empty store never
  // resurrects a 'default' the user deliberately deleted.
  store.markLegacyMigrated()

  ipcMain.handle(SESSION_IPC.LIST, (): SessionInfo[] => store.listAllSessions())

  ipcMain.handle(SESSION_IPC.CREATE, (_event, input?: SessionCreateInput): SessionInfo => {
    const mode = input?.mode === 'chat' ? 'chat' : 'agent'
    const projectId =
      mode === 'agent' ? (input?.projectId ?? store.listProjects()[0]?.id ?? '') : ''
    if (mode === 'agent' && !projectId) {
      throw new Error('Agent 会话必须绑定项目：先在左侧「项目」区点 + 导入目录')
    }
    const firstChannel = channelService.list()[0]
    return store.createSession({
      projectId,
      mode,
      title: '新会话',
      channelId: firstChannel?.id ?? '',
      modelId: firstChannel?.modelId ?? '',
    })
  })

  ipcMain.handle(
    SESSION_IPC.SET_CHANNEL,
    (_event, sessionId: unknown, channelId: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof channelId !== 'string' || !channelId) throw new Error('模型渠道 ID 无效')
      const channel = channelService.list().find((item) => item.id === channelId)
      if (!channel) throw new Error('模型渠道不存在，请刷新后重试')
      // The runtime snapshots its channel when a run starts. Persisting the
      // selection here therefore changes the next run, never the active one.
      return store.updateSession(id, { channelId: channel.id, modelId: channel.modelId })
    },
  )

  ipcMain.handle(SESSION_IPC.REMOVE, (_event, id: unknown): void => {
    if (typeof id !== 'string' || !id) throw new Error('会话 ID 无效')
    // Index only; the event log on disk is preserved. The legacy migration
    // is latched, so deleting 'default' is final — it never resurrects.
    store.removeSession(id)
    todos?.removeSession(id)
    // Session-scoped "allow this command" grants die with the session.
    interactions?.clearSession(id)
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

      // Revert may touch the bound project or this agent session's generated
      // directory, never uploads or arbitrary source paths.
      const session = store.getSession(sessionId)
      const project = session?.mode === 'agent' ? store.getProject(session.projectId) : undefined
      const grants = project ? projectGrants(project) : []
      if (session?.mode === 'agent' && attachments) {
        grants.push({
          root: attachments.generatedRoot(sessionId),
          mode: 'write',
          source: 'session-attachment',
          grantedAt: Date.now(),
        })
      }

      return revertService.revert(sessionId, turnId, path, grants)
    },
  )

  if (todos) {
    ipcMain.handle(SESSION_IPC.TODO_LIST, (_event, sessionId: unknown): TodoItem[] => {
      return todos.list(assertSessionId(sessionId))
    })

    ipcMain.handle(SESSION_IPC.TODO_ADD, (_event, sessionId: unknown, text: unknown): TodoItem => {
      if (typeof text !== 'string' || !text.trim()) throw new Error('待办内容不能为空')
      return todos.add(assertSessionId(sessionId), text)
    })

    ipcMain.handle(SESSION_IPC.TODO_TOGGLE, (_event, sessionId: unknown, id: unknown): TodoItem => {
      if (typeof id !== 'string' || !id) throw new Error('待办 ID 无效')
      return todos.toggle(assertSessionId(sessionId), id)
    })

    ipcMain.handle(SESSION_IPC.TODO_REMOVE, (_event, sessionId: unknown, id: unknown): void => {
      if (typeof id !== 'string' || !id) throw new Error('待办 ID 无效')
      todos.remove(assertSessionId(sessionId), id)
    })
  }
}