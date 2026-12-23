import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  describeError,
  isSessionTaskStatus,
  normalizeMcpSessionChoice,
  pickChannelModel,
  SESSION_IPC,
  SESSION_PUSH,
} from '@nioma/protocol'
import type {
  ChangeHistoryEntry,
  CheckpointRestoreResult,
  RevertOptions,
  RevertPreview,
  RevertResult,
  RevertTurnResult,
  SessionExportFormat,
  SessionExportResult,
  SessionRemoveResult,
  SessionSearchQuery,
  SessionSearchResult,
  SessionCreateInput,
  SessionForkInput,
  SessionInfo,
  SessionRewindInput,
  SessionRewindResult,
  SessionTaskItem,
  SessionTaskProgress,
  SessionTaskStatus,
  TodoItem,
} from '@nioma/protocol'
import type { SessionLog } from '../services/session-log'
import { exportSessionJson, exportSessionMarkdown, searchSessions } from '../services/session-search'
import type { ProjectTodoStore } from '../services/project-todo-store'
import type { SessionTaskStore } from '../services/session-task-store'
import { RevertService } from '../services/revert-service'
import { projectGrants, type ProjectSessionStore } from '../services/project-session-store'
import type { ChannelService } from '../services/channel-service'
import type { InteractionBroker } from '../services/interaction-broker'
import type { AttachmentService } from '../services/attachment-service'
import type { McpStore } from '../services/mcp-store'
import { forkSession, type ForkRuntime } from '../services/session-fork'
import { removeSessionWithChildren } from '../services/session-removal'

function assertSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
  return sessionId
}

/** Fork requests arrive from the renderer, so every field is re-checked here. */
function assertForkInput(input: unknown): SessionForkInput {
  if (typeof input !== 'object' || input === null) throw new Error('分叉参数无效')
  const raw = input as Partial<SessionForkInput>
  const sessionId = assertSessionId(raw.sessionId)
  if (raw.fromTurnId !== undefined && typeof raw.fromTurnId !== 'string') {
    throw new Error('轮次 ID 无效')
  }
  return {
    sessionId,
    ...(typeof raw.fromTurnId === 'string' && raw.fromTurnId ? { fromTurnId: raw.fromTurnId } : {}),
  }
}

/** 回退参数：会话 id + 要退回的轮次 id。 */
function assertRewindInput(input: unknown): SessionRewindInput {
  if (typeof input !== 'object' || input === null) throw new Error('回退参数无效')
  const raw = input as { sessionId?: unknown; turnId?: unknown }
  const sessionId = assertSessionId(raw.sessionId)
  if (typeof raw.turnId !== 'string' || !raw.turnId) throw new Error('轮次 ID 无效')
  return { sessionId, turnId: raw.turnId }
}

/** 进度是会话自己的状态，任何窗口都在看同一份，所以直接广播聚合值。 */
function pushTaskProgress(progress: SessionTaskProgress): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(SESSION_PUSH.TASK_PROGRESS, progress)
  }
}

/** 会话记录变化（改名 / 星标 / 归档）：桌面其它窗口与手机端操作都要让所有窗口立刻更新那一行。 */
function pushSessionUpdated(session: SessionInfo): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(SESSION_PUSH.UPDATED, session)
  }
}

/** 会话移除了（含级联子会话）：窗口据此抹掉行与缓存，不靠重新拉列表。 */
function pushSessionRemoved(removed: string[]): void {
  if (removed.length === 0) return
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(SESSION_PUSH.REMOVED, { removed })
  }
}

export function registerSessionIpc(
  sessionLog: SessionLog,
  store: ProjectSessionStore,
  channelService: ChannelService,
  todos?: ProjectTodoStore,
  interactions?: InteractionBroker,
  attachments?: AttachmentService,
  mcpStore?: McpStore,
  tasks?: SessionTaskStore,
  runtime?: ForkRuntime,
  /** 会话是否有 run 在跑；有则拒绝绕过界面改步骤，不只靠前端禁用。 */
  isRunning?: (sessionId: string) => boolean,
  /** 页面能力：会话删除时关闭它名下的隐藏窗口。 */
  pages?: { close(sessionId: string): Promise<{ closed: boolean }> },
  /** 这次需求分析是否还在生成/派发；在跑时拒绝级联删除。 */
  analysisBusy?: (sessionId: string) => boolean,
): void {
  /** Server names a session choice may point at, for pruning removed servers. */
  const knownMcpServers = (): string[] => mcpStore?.list().map((server) => server.name) ?? []
  const revertService = new RevertService(sessionLog)

  // Todos belong to the bound project, so the session only decides the bucket.
  const todoScope = (sessionId: string): string | undefined =>
    store.getSession(sessionId)?.projectId || undefined

  // Legacy single-session layout: materialize the 'default' session ONCE so
  // existing sessions/default/events.jsonl history stays reachable. The
  // persisted latch keeps it from resurrecting, which is what makes the
  // default conversation deletable like any other row.
  // 索引损坏时进入只读恢复流程：绝不能在空数据上补默认会话或落盘覆盖原件。
  if (!store.isCorrupt()) {
    if (store.listAllSessions().length === 0 && !store.isLegacyMigrated()) {
      const firstChannel = channelService.list()[0]
      store.createSession({
        id: 'default',
        projectId: store.listProjects()[0]?.id ?? '',
        title: '默认会话',
        channelId: firstChannel?.id ?? '',
        modelId: pickChannelModel(firstChannel?.models ?? []),
      })
    }
    // Stores upgraded from before the latch existed (sessions already present)
    // latch here on their first boot, so a later all-empty store never
    // resurrects a 'default' the user deliberately deleted.
    store.markLegacyMigrated()
  }

  ipcMain.handle(SESSION_IPC.LIST, (): SessionInfo[] => store.listAllSessions())

  ipcMain.handle(SESSION_IPC.CREATE, (_event, input?: SessionCreateInput): SessionInfo => {
    const mode = input?.mode === 'chat' ? 'chat' : 'agent'
    const projectId =
      mode === 'agent' ? (input?.projectId ?? store.listProjects()[0]?.id ?? '') : ''
    if (mode === 'agent' && !projectId) {
      throw new Error('Agent 会话必须绑定项目：先在左侧「项目」区点 + 导入目录')
    }
    const channels = channelService.list()
    const requested = input?.channelId
      ? channels.find((item) => item.id === input.channelId)
      : undefined
    const channel = requested ?? channels[0]
    return store.createSession({
      projectId,
      mode,
      title: '新会话',
      channelId: channel?.id ?? '',
      modelId: pickChannelModel(channel?.models ?? [], input?.modelId),
      // Chat sessions never register tools, so a chat record always starts off.
      ...(mode === 'chat'
        ? { mcp: { mode: 'off' as const } }
        : { mcp: normalizeMcpSessionChoice(input?.mcp, knownMcpServers()) }),
      ...(mode === 'agent' && Array.isArray(input?.skillPins)
        ? { skillPins: input.skillPins.filter((n): n is string => typeof n === 'string') }
        : {}),
      ...(mode === 'agent' && Array.isArray(input?.plugins)
        ? { plugins: input.plugins.filter((n): n is string => typeof n === 'string') }
        : {}),
      // 首轮前就选了顾问：随会话一并落盘，第一轮就能按它咨询。
      ...(mode === 'agent' && typeof input?.expertId === 'string' && input.expertId
        ? { expertId: input.expertId }
        : {}),
    })
  })

  ipcMain.handle(
    SESSION_IPC.SET_CHANNEL,
    (_event, sessionId: unknown, channelId: unknown, modelId?: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof channelId !== 'string' || !channelId) throw new Error('模型渠道 ID 无效')
      const channel = channelService.list().find((item) => item.id === channelId)
      if (!channel) throw new Error('模型渠道不存在，请刷新后重试')
      if (channel.models.length === 0) throw new Error('该渠道还没有添加模型，请先在设置里补充')
      // A model that is no longer part of the channel falls back to its first
      // one instead of leaving the session pointing at something unrunnable.
      const nextModel = pickChannelModel(channel.models, typeof modelId === 'string' ? modelId : undefined)
      // The runtime snapshots its channel when a run starts. Persisting the
      // selection here therefore changes the next run, never the active one.
      return store.updateSession(id, { channelId: channel.id, modelId: nextModel })
    },
  )

  ipcMain.handle(
    SESSION_IPC.SET_MCP,
    (_event, sessionId: unknown, choice: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      if (session.mode === 'chat') throw new Error('纯对话模式不使用 MCP 工具')
      // The runtime snapshots this when a run starts, so the change applies to
      // the next turn, exactly like switching the model.
      return store.updateSession(id, {
        mcp: normalizeMcpSessionChoice(choice, knownMcpServers()),
      })
    },
  )

  ipcMain.handle(
    SESSION_IPC.SET_SKILL_PINS,
    (_event, sessionId: unknown, names: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      if (session.mode === 'chat') throw new Error('纯对话模式不使用技能')
      if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
        throw new Error('技能列表参数错误')
      }
      // 与 MCP 一样：运行时快照目录，改动下一轮生效。悬空名不拒绝（UI 标缺失），
      // 解析时跳过。
      return store.updateSession(id, { skillPins: names as string[] })
    },
  )

  ipcMain.handle(
    SESSION_IPC.SET_PLUGINS,
    (_event, sessionId: unknown, ids: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      if (session.mode === 'chat') throw new Error('纯对话模式不使用插件')
      if (!Array.isArray(ids) || ids.some((item) => typeof item !== 'string')) {
        throw new Error('插件列表参数错误')
      }
      // 与 MCP、技能一致：运行时快照计划，改动下一轮生效；悬空 id 解析时跳过。
      return store.updateSession(id, { plugins: ids as string[] })
    },
  )

  ipcMain.handle(
    SESSION_IPC.SET_EXPERT,
    (_event, sessionId: unknown, expertId: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      if (session.mode === 'chat') throw new Error('纯对话模式不使用专家')
      if (expertId !== null && typeof expertId !== 'string') throw new Error('专家参数错误')
      const next = typeof expertId === 'string' && expertId ? expertId : undefined
      return store.updateSession(id, { expertId: next })
    },
  )

  ipcMain.handle(
    SESSION_IPC.SET_ARCHIVED,
    (_event, sessionId: unknown, archived: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof archived !== 'boolean') throw new Error('归档状态无效')
      // Reversible and cheap: no confirmation, and the row only moves between
      // the recent list and the archive group. 星标是纯标记，归档不动它。
      const updated = store.setSessionArchived(id, archived)
      pushSessionUpdated(updated)
      return updated
    },
  )

  ipcMain.handle(
    SESSION_IPC.SET_STARRED,
    (_event, sessionId: unknown, starred: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof starred !== 'boolean') throw new Error('星标状态无效')
      // 纯标记：不影响顺序，也不影响归档。
      const updated = store.setSessionStarred(id, starred)
      pushSessionUpdated(updated)
      return updated
    },
  )

  ipcMain.handle(
    SESSION_IPC.RENAME,
    (_event, sessionId: unknown, title: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof title !== 'string') throw new Error('会话名称无效')
      // 只改显示名：不碰 updatedAt，侧栏顺序与相对时间保持原样。
      const updated = store.renameSession(id, title)
      pushSessionUpdated(updated)
      return updated
    },
  )

  // 检索：只搜当前分支，命中带上轮次与片段，界面负责跳转与高亮。
  ipcMain.handle(SESSION_IPC.SEARCH, (_event, input: unknown): SessionSearchResult => {
    const record = (input ?? {}) as Partial<SessionSearchQuery>
    const query = typeof record.query === 'string' ? record.query.slice(0, 200) : ''
    return searchSessions({ store, log: sessionLog }, query, {
      ...(typeof record.projectId === 'string' && record.projectId
        ? { projectId: record.projectId }
        : {}),
      ...(record.mode === 'agent' || record.mode === 'chat' ? { mode: record.mode } : {}),
      ...(typeof record.limit === 'number'
        ? { limit: Math.max(1, Math.min(500, Math.trunc(record.limit))) }
        : {}),
      ...(typeof record.perSessionLimit === 'number'
        ? { perSessionLimit: Math.max(1, Math.min(100, Math.trunc(record.perSessionLimit))) }
        : {}),
    })
  })

  // 导出：内容在本地生成，落盘走系统保存对话框；取消不算错误。
  ipcMain.handle(
    SESSION_IPC.EXPORT,
    async (
      _event,
      sessionId: unknown,
      format: unknown,
    ): Promise<SessionExportResult> => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      const kind: SessionExportFormat = format === 'json' ? 'json' : 'markdown'
      const content =
        kind === 'json'
          ? exportSessionJson({ store, log: sessionLog }, id)
          : exportSessionMarkdown({ store, log: sessionLog }, id)

      const name = (session.title || '会话').replace(/[\\/:*?"<>|]/g, '-').slice(0, 60)
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: '导出对话',
        defaultPath: join(app.getPath('documents'), `${name}.${kind === 'json' ? 'json' : 'md'}`),
        filters:
          kind === 'json'
            ? [{ name: 'JSON', extensions: ['json'] }]
            : [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (canceled || !filePath) return { saved: false }
      writeFileSync(filePath, content, 'utf8')
      return { saved: true, path: filePath }
    },
  )

  ipcMain.handle(SESSION_IPC.REMOVE, (_event, id: unknown): SessionRemoveResult => {
    if (typeof id !== 'string' || !id) throw new Error('会话 ID 无效')
    // 只删索引，磁盘上的事件日志保留；需求分析的主会话会把名下子会话一起移除，
    // 否则只剩一批看不出归属的孤儿行。附件与项目改动不在这里处理——删对话
    // 记录不能假装撤销已经发生的写入。
    const result = removeSessionWithChildren(
      {
        store,
        ...(isRunning ? { isRunning } : {}),
        ...(analysisBusy ? { analysisBusy } : {}),
        cleanup: (removedId) => {
          // Session-scoped "allow this command" grants die with the session.
          interactions?.clearSession(removedId)
          // 会话名下的隐藏页面同样随之销毁，不能留到空闲回收才发现主语已删。
          void pages?.close(removedId).catch(() => undefined)
        },
      },
      id,
    )
    pushSessionRemoved(result.removed)
    return result
  })

  ipcMain.handle(SESSION_IPC.HISTORY, (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    // A dangling `turn/start` means either "still running" or "died mid-turn";
    // only this layer knows which, so the log cannot decide on its own.
    return sessionLog.readTurns(sessionId, { activeSession: isRunning?.(sessionId) === true })
  })

  // Copy a conversation up to a turn into a new session. The source is left
  // untouched; every step lives in the fork service so a failure can undo the
  // half-written directory before the record ever appears in the list.
  ipcMain.handle(
    SESSION_IPC.FORK,
    async (_event, input: unknown): Promise<SessionInfo> => {
      const request = assertForkInput(input)
      if (!runtime) throw new Error('会话分叉未启用')
      return forkSession({ store, sessionLog, runtime }, request)
    },
  )

  // 会话内回退：把当前分支的端点移回某一轮之前。只追加一条分支记录，Pi 侧的
  // 定位留到下一次发送（runtime 在 append 之前把 leaf 移过去），所以这里不需要
  // 改动 transcript 文件。
  ipcMain.handle(
    SESSION_IPC.REWIND,
    (_event, input: unknown): SessionRewindResult => {
      const request = assertRewindInput(input)
      if (!runtime) throw new Error('会话回退未启用')
      if (!store.getSession(request.sessionId)) throw new Error('会话不存在，请刷新会话列表')
      if (isRunning?.(request.sessionId)) {
        throw new Error(describeError('REWIND_SESSION_RUNNING'))
      }

      const view = sessionLog.readSession(request.sessionId)
      const index = view.turns.findIndex((turn) => turn.id === request.turnId)
      if (index < 0) throw new Error(describeError('REWIND_TARGET_MISSING'))

      const droppedFromTurnId = view.turns[view.turns.length - 1]?.id ?? null
      const fromTurnId = index > 0 ? (view.turns[index - 1]?.id ?? null) : null
      sessionLog.appendBranch(request.sessionId, fromTurnId, droppedFromTurnId)

      const next = sessionLog.readSession(request.sessionId)
      return { turns: next.turns, dropped: view.turns.length - next.turns.length }
    },
  )

  ipcMain.handle(
    SESSION_IPC.RESTORE_CHECKPOINT,
    (
      _event,
      sessionId: unknown,
      turnId: unknown,
      options: unknown,
    ): CheckpointRestoreResult => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
      const strategy = parseRevertStrategy(options)
      const result = revertService.restoreCheckpoint(
        sessionId,
        turnId,
        revertGrants(sessionId),
        strategy ? { strategy } : {},
      )
      if (result.status === 'restored') {
        for (const restoredTurnId of result.restoredTurnIds) rollbackSteps(sessionId, restoredTurnId)
      }
      return result
    },
  )

  ipcMain.handle(SESSION_IPC.CHANGE_HISTORY, (_event, sessionId: unknown): ChangeHistoryEntry[] => {
    const id = assertSessionId(sessionId)
    const visible = new Set(sessionLog.readTurns(id).map((turn) => turn.id))
    return sessionLog
      .readAllTurns(id)
      .filter((turn) => turn.changes.length > 0)
      .map((turn) => ({ turn, hidden: !visible.has(turn.id) }))
  })

  // Reasoning bodies are bulky: fetched per turn, only when a block is opened.
  ipcMain.handle(SESSION_IPC.THINKING, (_event, sessionId: unknown, turnId: unknown) => {
    if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
    return sessionLog.readThinking(assertSessionId(sessionId), turnId)
  })

  // 撤销可触及绑定项目或本会话生成目录，不能上传目录或任意源文件路径。
  const revertGrants = (sessionId: string): ReturnType<typeof projectGrants> => {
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
    return grants
  }

  const rollbackSteps = (sessionId: string, turnId: string): void => {
    // 撤销该轮时，它标记完成的步骤要退回未开始；否则进度会永久偏大，
    // 而用户看到的文件已经回到改之前。
    if (tasks && tasks.rollbackTurn(sessionId, turnId) > 0) {
      pushTaskProgress(tasks.progress(sessionId))
    }
  }

  ipcMain.handle(
    SESSION_IPC.REVERT,
    (
      _event,
      sessionId: unknown,
      turnId: unknown,
      path: unknown,
      options: unknown,
    ): RevertResult => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
      if (typeof path !== 'string' || !path) throw new Error('文件路径无效')
      const strategy = parseRevertStrategy(options)

      const reverted = revertService.revert(
        sessionId,
        turnId,
        path,
        revertGrants(sessionId),
        strategy ? { strategy } : {},
      )
      if (reverted.status === 'reverted') rollbackSteps(sessionId, turnId)
      return reverted
    },
  )

  ipcMain.handle(
    SESSION_IPC.REVERT_PREVIEW,
    (
      _event,
      sessionId: unknown,
      turnId: unknown,
      path: unknown,
    ): RevertPreview => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
      if (typeof path !== 'string' || !path) throw new Error('文件路径无效')
      return revertService.preview(sessionId, turnId, path, revertGrants(sessionId))
    },
  )

  ipcMain.handle(
    SESSION_IPC.REVERT_TURN,
    (
      _event,
      sessionId: unknown,
      turnId: unknown,
      options: unknown,
    ): RevertTurnResult => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
      const strategy = parseRevertStrategy(options)
      const result = revertService.revertTurn(
        sessionId,
        turnId,
        revertGrants(sessionId),
        strategy ? { strategy } : {},
      )
      if (result.status === 'reverted') rollbackSteps(sessionId, turnId)
      return result
    },
  )

  if (todos) {
    ipcMain.handle(SESSION_IPC.TODO_LIST, (_event, sessionId: unknown): TodoItem[] => {
      const id = assertSessionId(sessionId)
      const scope = todoScope(id)
      // Sessions from before the project-scoped store still have their list
      // in sessions/<id>/todo.json; drain it on first read.
      todos.migrateSession(id, scope)
      return todos.list(scope)
    })

    ipcMain.handle(SESSION_IPC.TODO_ADD, (_event, sessionId: unknown, text: unknown): TodoItem => {
      if (typeof text !== 'string' || !text.trim()) throw new Error('待办内容不能为空')
      const id = assertSessionId(sessionId)
      return todos.add(todoScope(id), text)
    })

    ipcMain.handle(SESSION_IPC.TODO_TOGGLE, (_event, sessionId: unknown, id: unknown): TodoItem => {
      if (typeof id !== 'string' || !id) throw new Error('待办 ID 无效')
      return todos.toggle(todoScope(assertSessionId(sessionId)), id)
    })

    ipcMain.handle(SESSION_IPC.TODO_REMOVE, (_event, sessionId: unknown, id: unknown): void => {
      if (typeof id !== 'string' || !id) throw new Error('待办 ID 无效')
      todos.remove(todoScope(assertSessionId(sessionId)), id)
    })
  }

  if (tasks) {
    // 用户改步骤只在空闲时成立：正在跑的 turn 已经按旧计划在动作，这时改结构
    // 会直接和它抢状态（模型手里的步骤 id 会失效）。Agent 自己的工具路径不走这里。
    const assertIdle = (sessionId: string): void => {
      if (isRunning?.(sessionId)) throw new Error('这一轮还在运行，等它结束再改步骤')
    }

    ipcMain.handle(SESSION_IPC.TASK_LIST, (_event, sessionId: unknown): SessionTaskItem[] =>
      tasks.list(assertSessionId(sessionId)),
    )

    ipcMain.handle(
      SESSION_IPC.TASK_PLAN,
      (_event, sessionId: unknown, steps: unknown): SessionTaskItem[] => {
        const id = assertSessionId(sessionId)
        assertIdle(id)
        if (!Array.isArray(steps) || !steps.every((step) => typeof step === 'string')) {
          throw new Error('步骤列表无效')
        }
        const items = tasks.plan(id, steps as string[])
        pushTaskProgress(tasks.progress(id))
        return items
      },
    )

    ipcMain.handle(
      SESSION_IPC.TASK_SET_STATUS,
      (
        _event,
        sessionId: unknown,
        taskId: unknown,
        status: unknown,
        blockReason?: unknown,
      ): SessionTaskItem => {
        const id = assertSessionId(sessionId)
        assertIdle(id)
        if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
        if (!isSessionTaskStatus(status)) throw new Error('任务状态无效')
        const item = tasks.setStatus(id, taskId, status, {
          ...(typeof blockReason === 'string' && blockReason.trim()
            ? { blockReason: blockReason.trim() }
            : {}),
          // 这条通道是用户在 chip 上手改的，必须留痕：下一轮注入要告诉模型
          // 「这是用户定的」，否则它会默默改回去。
          editedBy: 'user',
        })
        pushTaskProgress(tasks.progress(id))
        return item
      },
    )

    ipcMain.handle(SESSION_IPC.TASK_CLEAR, (_event, sessionId: unknown): number => {
      const id = assertSessionId(sessionId)
      assertIdle(id)
      const removed = tasks.clear(id)
      pushTaskProgress(tasks.progress(id))
      return removed
    })
  }
}
function parseRevertStrategy(value: unknown): RevertOptions['strategy'] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = (value as { strategy?: unknown }).strategy
  return raw === 'abort' || raw === 'overwrite' || raw === 'merge' ? raw : undefined
}
