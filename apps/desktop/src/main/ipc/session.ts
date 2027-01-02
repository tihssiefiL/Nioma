import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  describeError,
  isSessionTaskStatus,
  normalizeMcpSessionChoice,
  pickChannelModel,
  SESSION_IPC,
  SESSION_PUSH,
  sessionScopeOf,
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
  SessionScope,
  SessionMode,
  SessionTaskItem,
  SessionTaskProgress,
  SessionTaskStatus,
  TodoItem,
} from '@nioma/protocol'
import type { CoreIpcHandler, CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs, PlatformOpener } from '../core/platform'
import type { SessionLog } from '../services/session-log'
import { exportSessionJson, exportSessionMarkdown, searchSessionsWithIndex } from '../services/session-search'
import type { SessionSearchIndex } from '../services/session-search'
import type { SessionSearchOptions } from '../services/session-search-core'
import type { ProjectTodoStore } from '../services/project-todo-store'
import type { SessionTaskStore } from '../services/session-task-store'
import { RevertService } from '../services/revert-service'
import { evaluateWriteProtection } from '../services/project-protection'
import { projectGrants, type ProjectSessionStore } from '../services/project-session-store'
import {
  assertWorkspaceActive,
  remapWorkspacePath,
  workspaceRootOf,
} from '../services/workspace-authorization'
import type { ChannelService } from '../services/channel-service'
import type { InteractionBroker } from '../services/interaction-broker'
import type { AttachmentService } from '../services/attachment-service'
import type { McpStore } from '../services/mcp-store'
import { forkSession, type ForkRuntime } from '../services/session-fork'
import { removeSessionWithChildren } from '../services/session-removal'
import { trackIpcResult } from '../services/ipc-metrics'
import { buildChangeHistory } from '../services/change-history'
import { getConfigDir } from '../config-paths'
import { resolveChangeBackupStore } from '../storage/change-backup'
import { setGeneralTools } from '../services/session-tools'
import { setSessionModel } from '../services/session-model'
import { ensureGeneralWorkspace, generalWorkspacePath } from '../services/general-workspace'
import { isInsideBase, toReal } from '../services/workspace'
import type { SessionDirGrantService } from '../services/session-dir-grants'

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
function pushTaskProgress(router: CoreIpcRouter, progress: SessionTaskProgress): void {
  router.broadcast(SESSION_PUSH.TASK_PROGRESS, progress)
}

/** 会话记录变化（改名 / 星标 / 归档）：桌面其它窗口与手机端操作都要让所有窗口立刻更新那一行。 */
function pushSessionUpdated(router: CoreIpcRouter, session: SessionInfo): void {
  router.broadcast(SESSION_PUSH.UPDATED, session)
}

/** 会话移除了（含级联子会话）：窗口据此抹掉行与缓存，不靠重新拉列表。 */
function pushSessionRemoved(router: CoreIpcRouter, removed: string[]): void {
  if (removed.length === 0) return
  router.broadcast(SESSION_PUSH.REMOVED, { removed })
}

export function registerSessionIpc(
  sessionLog: SessionLog,
  store: ProjectSessionStore,
  channelService: ChannelService,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  opener: Pick<PlatformOpener, 'openPath'>,
  documentsDir: string,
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
  /** 会话级临时目录授权（P0-B1）：关闭工具时撤销、删除会话时清理。 */
  sessionDirGrants?: SessionDirGrantService,
  memoryStore?: Pick<import('../services/memory-store').MemoryStore, 'clearSession'>,
  /** 通用会话工具开关变化后唤醒远控订阅（已配对手机无需再发消息即可刷新）。 */
  onSessionToolsChanged?: (sessionId: string) => void,
  /** 会话排队里是否还有未发出的消息（含暂停状态）：与运行中一样禁止切换工具。 */
  hasQueued?: (sessionId: string) => boolean,
  /** P1 搜索索引（可选）：命中走索引、失败回退扫描；分叉/删除同步失效。 */
  searchIndex?: SessionSearchIndex,
  /** 会话删除联动：同步删除执行记录。 */
  onSessionsRemoved?: (removedSessionIds: string[]) => void,
  /** 会话步骤计划变化后唤醒远控订阅（手机无需发消息即可刷新）。 */
  onTasksChanged?: (sessionId: string) => void,
  /** 会话级加密业务数据清理（引用等）。 */
  onSessionDataCleanup?: (sessionId: string) => void,
): void {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as CoreIpcHandler)
  }
  /** Server names a session choice may point at, for pruning removed servers. */
  const knownMcpServers = (): string[] => mcpStore?.list().map((server) => server.name) ?? []
  // B1.1 写入前复核：撤销 / 检查点恢复也是真实写入，按最新项目登记表再判一次。
  // 项目会话可以撤销自己项目的改动；通用（Chat）会话对已登记项目只能读。
  const backupStore = resolveChangeBackupStore({ env: process.env, configDir: getConfigDir() })
  const revertService = new RevertService(sessionLog, (sessionId, paths) => {
    const session = store.getSession(sessionId)
    const ownProjectId =
      session && session.mode === 'agent' && sessionScopeOf(session) === 'project'
        ? session.projectId
        : undefined
    const decision = evaluateWriteProtection({
      paths,
      operation: 'write',
      projects: store.listProjects(),
      ...(ownProjectId ? { ownProjectId } : {}),
    })
    if (!decision.allowed) {
      throw new Error(decision.message ?? '目标受已登记项目保护，拒绝写入')
    }
  }, {
    backupStore,
    resolveChangePath: (sessionId, change) => {
      const session = store.getSession(sessionId)
      const project = session?.mode === 'agent' ? store.getProject(session.projectId) : undefined
      if (!project) return change.path
      const original = project.workspaceBinding?.originalRoot
      const bound = workspaceRootOf(project)
      if (!original || original === bound) return change.path
      return remapWorkspacePath(change.path, original, bound) ?? change.path
    },
  })

  // Todos belong to the bound project, so the session only decides the bucket.
  const todoScope = (sessionId: string): string | undefined =>
    store.getSession(sessionId)?.projectId || undefined

  // Legacy single-session layout: materialize the 'default' session ONCE so
  // existing sessions/default/events.jsonl history stays reachable. The
  // persisted latch keeps it from resurrecting, which is what makes the
  // default conversation deletable like any other row.
  // 索引损坏时进入只读恢复流程：绝不能在空数据上补默认会话或落盘覆盖原件。
  if (!store.isReadOnly()) {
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

  handle(SESSION_IPC.LIST, (): SessionInfo[] => store.listAllSessions())

  handle(SESSION_IPC.CREATE, (_event, input?: SessionCreateInput): SessionInfo => {
    const mode: SessionMode = input?.mode === 'chat' ? 'chat' : 'agent'
    const requestedScope = input?.scope
    if (requestedScope !== undefined && requestedScope !== 'general' && requestedScope !== 'project') {
      throw new Error(describeError('SCOPE_INVALID', String(requestedScope)))
    }
    if (requestedScope === 'project' && mode !== 'agent') {
      throw new Error(describeError('SCOPE_INVALID', '纯对话会话不能绑定项目'))
    }
    // 省略 scope 的旧调用保留原行为：agent 绑定项目并回退到首个项目，chat 恒为通用。
    // 只有显式请求 general 才能创建不绑定项目的 Agent 会话。
    const scope: SessionScope = requestedScope ?? (mode === 'chat' ? 'general' : 'project')
    const explicitProjectId = typeof input?.projectId === 'string' ? input.projectId : ''
    let projectId = ''
    if (scope === 'project') {
      if (explicitProjectId) {
        projectId = explicitProjectId
      } else if (requestedScope === 'project') {
        throw new Error(describeError('SCOPE_INVALID', '项目会话必须指定项目'))
      } else {
        projectId = store.listProjects()[0]?.id ?? ''
      }
      if (!projectId) {
        throw new Error('Agent 会话必须绑定项目：先在左侧「项目」区点 + 导入目录')
      }
      if (!store.getProject(projectId)) throw new Error('项目不存在')
    }
    const channels = channelService.list()
    const requested = input?.channelId
      ? channels.find((item) => item.id === input.channelId)
      : undefined
    const channel = requested ?? channels[0]
    return store.createSession({
      projectId,
      mode,
      scope,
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

  // 打开通用会话的工作目录：路径由主进程按 sessionId 解析，渲染层不传路径。
  handle(SESSION_IPC.OPEN_WORKSPACE, async (_event, sessionId: unknown): Promise<boolean> => {
    const id = assertSessionId(sessionId)
    const session = store.getSession(id)
    if (!session) throw new Error('会话不存在，请刷新会话列表')
    if (session.mode !== 'agent' || sessionScopeOf(session) !== 'general') {
      throw new Error(describeError('CAPABILITY_UNAVAILABLE', '只有通用助手会话有独立工作目录'))
    }
    const dir = ensureGeneralWorkspace(id)
    const error = await opener.openPath(dir)
    if (error) throw new Error(describeError('REVEAL_FAILED', error))
    return true
  })

  // 读取通用会话工作目录内的文本文件（报告预览）：只读、限大小、必须仍在工作目录内。
  handle(
    SESSION_IPC.READ_WORKSPACE_FILE,
    (_event, sessionId: unknown, relativePath: unknown): { path: string; text: string } | null => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      if (session.mode !== 'agent' || sessionScopeOf(session) !== 'general') {
        throw new Error(describeError('CAPABILITY_UNAVAILABLE', '只有通用助手会话有独立工作目录'))
      }
      if (typeof relativePath !== 'string' || !relativePath) throw new Error('文件路径无效')
      const root = generalWorkspacePath(id)
      const target = toReal(join(root, relativePath))
      if (!isInsideBase(target, root)) throw new Error(describeError('PATH_OUTSIDE_GRANT', relativePath))
      try {
        const stat = statSync(target)
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null
        return { path: target, text: readFileSync(target, 'utf8') }
      } catch {
        return null
      }
    },
  )

  // 列出通用会话工作目录内的文件（报告等产物）：只列文件，限深度与数量。
  handle(
    SESSION_IPC.LIST_WORKSPACE_FILES,
    (_event, sessionId: unknown): Array<{ path: string; size: number; modifiedAt: number }> => {
      const id = assertSessionId(sessionId)
      const session = store.getSession(id)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      if (session.mode !== 'agent' || sessionScopeOf(session) !== 'general') return []
      const root = generalWorkspacePath(id)
      if (!existsSync(root)) return []
      const files: Array<{ path: string; size: number; modifiedAt: number }> = []
      const walk = (dir: string, prefix: string, depth: number): void => {
        if (depth > 3 || files.length >= 200) return
        let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (files.length >= 200) return
          if (entry.name.startsWith('.')) continue
          const absolute = join(dir, entry.name)
          const relative = prefix ? `${prefix}/${entry.name}` : entry.name
          if (entry.isDirectory()) {
            walk(absolute, relative, depth + 1)
            continue
          }
          if (!entry.isFile()) continue
          try {
            const stat = statSync(absolute)
            files.push({ path: relative, size: stat.size, modifiedAt: stat.mtimeMs })
          } catch {
            // 忽略不可读条目
          }
        }
      }
      walk(root, '', 0)
      return files.sort((a, b) => b.modifiedAt - a.modifiedAt)
    },
  )

  // 通用会话的工具开关：空闲时切换，持久化后下一轮生效，保留消息与会话 ID。
  // 与远控（sessions/setTools）共用同一套服务：同一份校验与撤销副作用。
  handle(
    SESSION_IPC.SET_TOOLS,
    (_event, sessionId: unknown, value: unknown): SessionInfo =>
      setGeneralTools(
        {
          store,
          ...(interactions ? { interactions } : {}),
          ...(sessionDirGrants ? { sessionDirGrants } : {}),
          ...(isRunning ? { isRunning } : {}),
          ...(hasQueued ? { hasQueued } : {}),
          onUpdated: (updated) => {
            pushSessionUpdated(router, updated)
            onSessionToolsChanged?.(updated.id)
          },
        },
        sessionId,
        value,
      ),
  )

  // 切换会话模型：与远控 `sessions/setModel` 共用同一个共享服务（运行中 / 待审批 /
  // 排队中一律拒绝），两端口径一致。
  handle(
    SESSION_IPC.SET_CHANNEL,
    (_event, sessionId: unknown, channelId: unknown, modelId?: unknown): SessionInfo =>
      setSessionModel(
        {
          store,
          channelService,
          ...(interactions ? { interactions } : {}),
          ...(isRunning ? { isRunning } : {}),
          ...(hasQueued ? { hasQueued } : {}),
        },
        sessionId,
        { channelId, ...(modelId !== undefined ? { modelId } : {}) },
      ),
  )

  handle(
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

  handle(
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

  handle(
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

  handle(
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

  handle(
    SESSION_IPC.SET_ARCHIVED,
    (_event, sessionId: unknown, archived: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof archived !== 'boolean') throw new Error('归档状态无效')
      // Reversible and cheap: no confirmation, and the row only moves between
      // the recent list and the archive group. 星标是纯标记，归档不动它。
      const updated = store.setSessionArchived(id, archived)
      pushSessionUpdated(router, updated)
      return updated
    },
  )

  handle(
    SESSION_IPC.SET_STARRED,
    (_event, sessionId: unknown, starred: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof starred !== 'boolean') throw new Error('星标状态无效')
      // 纯标记：不影响顺序，也不影响归档。
      const updated = store.setSessionStarred(id, starred)
      pushSessionUpdated(router, updated)
      return updated
    },
  )

  handle(
    SESSION_IPC.RENAME,
    (_event, sessionId: unknown, title: unknown): SessionInfo => {
      const id = assertSessionId(sessionId)
      if (typeof title !== 'string') throw new Error('会话名称无效')
      // 只改显示名：不碰 updatedAt，侧栏顺序与相对时间保持原样。
      const updated = store.renameSession(id, title)
      pushSessionUpdated(router, updated)
      return updated
    },
  )

  // 检索：只搜当前分支，命中带上轮次与片段，界面负责跳转与高亮。
  // 索引可用时优先走索引；未启用/短查询/失败/返回 null 时回退到直接扫描。
  handle(SESSION_IPC.SEARCH, async (_event, input: unknown): Promise<SessionSearchResult> => {
    const record = (input ?? {}) as Partial<SessionSearchQuery>
    const query = typeof record.query === 'string' ? record.query.slice(0, 200) : ''
    const options: SessionSearchOptions = {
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
    }
    const result = await searchSessionsWithIndex(
      {
        store,
        log: sessionLog,
        ...(searchIndex ? { index: searchIndex } : {}),
      },
      query,
      options,
    )
    return trackIpcResult(SESSION_IPC.SEARCH, result)
  })

  // 导出：内容在本地生成，落盘走系统保存对话框；取消不算错误。
  handle(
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
      const { canceled, filePath } = await dialogs.showSaveDialog({
        title: '导出对话',
        defaultPath: join(documentsDir, `${name}.${kind === 'json' ? 'json' : 'md'}`),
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

  handle(SESSION_IPC.REMOVE, (_event, id: unknown): SessionRemoveResult => {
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
          try {
            memoryStore?.clearSession(removedId)
          } catch {
            /* 记忆存储处于只读异常态时不影响会话删除 */
          }
          interactions?.clearSession(removedId)
          sessionDirGrants?.clearSession(removedId)
          // 会话名下的隐藏页面同样随之销毁，不能留到空闲回收才发现主语已删。
          void pages?.close(removedId).catch(() => undefined)
          // 加密附件/引用等会话级索引与正文随会话移除清理（明文模式为 no-op）。
          try {
            attachments?.removeSessionAttachments(removedId)
            onSessionDataCleanup?.(removedId)
          } catch {
            /* 会话删除不因附加清理失败而回滚 */
          }
          // 释放该会话在加密存储中的写句柄/锁（文件本身保留）。
          try {
            const released = sessionLog.releaseSession(removedId)
            if (released.error) console.warn(`[storage] ${released.error}`)
          } catch {
            /* 释放失败不阻断会话索引删除 */
          }
          // 通用会话自己的产物目录只属于它：永久删除时一并清理
          // (workspaces/general/<sessionId>)。绝不动用户授权过的目录。
          try {
            const dir = generalWorkspacePath(removedId)
            if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
          } catch {
            // 非法 id / 路径校验失败：跳过清理，不影响会话本身的删除。
          }
        },
      },
      id,
    )
    pushSessionRemoved(router, result.removed)
    try {
      onSessionsRemoved?.(result.removed)
    } catch {
      // 执行记录清理失败不影响会话删除本身。
    }
    // 已删会话的索引行立即清掉；查询期也按当前成员过滤一次。
    searchIndex?.remove?.(result.removed)
    return result
  })

  handle(SESSION_IPC.HISTORY_PAGE, async (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('分页参数无效')
    const record = input as { sessionId?: unknown; limit?: unknown; beforeTurnId?: unknown }
    if (typeof record.sessionId !== 'string' || !record.sessionId) throw new Error('会话 ID 无效')
    const sessionId = record.sessionId
    const limit =
      typeof record.limit === 'number' && Number.isFinite(record.limit)
        ? Math.max(1, Math.min(200, Math.trunc(record.limit)))
        : 80
    const options = { activeSession: isRunning?.(sessionId) === true }
    const page =
      typeof record.beforeTurnId === 'string' && record.beforeTurnId
        ? await sessionLog.readTurnsBeforeAsync(sessionId, record.beforeTurnId, limit, options)
        : await sessionLog.readRecentTurnsAsync(sessionId, limit, options)
    return trackIpcResult(SESSION_IPC.HISTORY_PAGE, page)
  })

  handle(SESSION_IPC.HISTORY, async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    // A dangling `turn/start` means either "still running" or "died mid-turn";
    // only this layer knows which, so the log cannot decide on its own.
    const turns = await sessionLog.readTurnsAsync(sessionId, {
      activeSession: isRunning?.(sessionId) === true,
    })
    return trackIpcResult(SESSION_IPC.HISTORY, turns)
  })

  // Copy a conversation up to a turn into a new session. The source is left
  // untouched; every step lives in the fork service so a failure can undo the
  // half-written directory before the record ever appears in the list.
  handle(
    SESSION_IPC.FORK,
    async (_event, input: unknown): Promise<SessionInfo> => {
      const request = assertForkInput(input)
      if (!runtime) throw new Error('会话分叉未启用')
      const forked = await forkSession(
        {
          store,
          sessionLog,
          runtime,
          ...(attachments?.isEncryptedPersistence()
            ? {
                copyAttachments: (sourceSessionId: string, targetSessionId: string, usedIds: Set<string>) =>
                  attachments.copySessionAttachments(sourceSessionId, targetSessionId, usedIds),
              }
            : {}),
        },
        request,
      )
      // 分叉目录由复制直接写盘、不走 SessionLog.append：单独通知索引重建。
      searchIndex?.touch?.(forked.id)
      return forked
    },
  )

  // 会话内回退：把当前分支的端点移回某一轮之前。只追加一条分支记录，Pi 侧的
  // 定位留到下一次发送（runtime 在 append 之前把 leaf 移过去），所以这里不需要
  // 改动 transcript 文件。
  handle(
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
      return trackIpcResult(SESSION_IPC.REWIND, {
        turns: next.turns,
        dropped: view.turns.length - next.turns.length,
      })
    },
  )

  handle(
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

  handle(SESSION_IPC.CHANGE_HISTORY, (_event, sessionId: unknown): ChangeHistoryEntry[] => {
    const id = assertSessionId(sessionId)
    const visible = new Set(sessionLog.readTurns(id).map((turn) => turn.id))
    const history = buildChangeHistory(sessionLog.readAllTurns(id), visible)
    return trackIpcResult(SESSION_IPC.CHANGE_HISTORY, history)
  })

  // Reasoning bodies are bulky: fetched per turn, only when a block is opened.
  handle(SESSION_IPC.THINKING, (_event, sessionId: unknown, turnId: unknown) => {
    if (typeof turnId !== 'string' || !turnId) throw new Error('轮次 ID 无效')
    return sessionLog.readThinking(assertSessionId(sessionId), turnId)
  })

  // 撤销可触及绑定项目或本会话生成目录，不能上传目录或任意源文件路径。
  const revertGrants = (sessionId: string): ReturnType<typeof projectGrants> => {
    const session = store.getSession(sessionId)
    const project = session?.mode === 'agent' ? store.getProject(session.projectId) : undefined
    if (project) assertWorkspaceActive(project, '撤销或恢复项目文件')
    const grants = project ? projectGrants(project) : []
    // 通用会话的改动落在它自己的工作目录里：撤销 / 检查点恢复需要这份授权。
    if (session && session.mode === 'agent' && sessionScopeOf(session) === 'general') {
      try {
        const root = generalWorkspacePath(sessionId)
        if (existsSync(root)) {
          grants.push({ root, mode: 'write', source: 'general-workspace', grantedAt: Date.now() })
        }
      } catch {
        // 目录不可用：不追加授权，撤销会如实报告越界而不是扩大边界。
      }
    }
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
      pushTaskProgress(router, tasks.progress(sessionId))
      onTasksChanged?.(sessionId)
    }
  }

  handle(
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

  handle(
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

  handle(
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
    handle(SESSION_IPC.TODO_LIST, (_event, sessionId: unknown): TodoItem[] => {
      const id = assertSessionId(sessionId)
      const scope = todoScope(id)
      // Sessions from before the project-scoped store still have their list
      // in sessions/<id>/todo.json; drain it on first read.
      todos.migrateSession(id, scope)
      return todos.list(scope)
    })

    handle(SESSION_IPC.TODO_ADD, (_event, sessionId: unknown, text: unknown): TodoItem => {
      if (typeof text !== 'string' || !text.trim()) throw new Error('待办内容不能为空')
      const id = assertSessionId(sessionId)
      return todos.add(todoScope(id), text)
    })

    handle(SESSION_IPC.TODO_TOGGLE, (_event, sessionId: unknown, id: unknown): TodoItem => {
      if (typeof id !== 'string' || !id) throw new Error('待办 ID 无效')
      return todos.toggle(todoScope(assertSessionId(sessionId)), id)
    })

    handle(SESSION_IPC.TODO_REMOVE, (_event, sessionId: unknown, id: unknown): void => {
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

    handle(SESSION_IPC.TASK_LIST, (_event, sessionId: unknown): SessionTaskItem[] =>
      tasks.list(assertSessionId(sessionId)),
    )

    handle(
      SESSION_IPC.TASK_PLAN,
      (_event, sessionId: unknown, steps: unknown): SessionTaskItem[] => {
        const id = assertSessionId(sessionId)
        assertIdle(id)
        if (!Array.isArray(steps) || !steps.every((step) => typeof step === 'string')) {
          throw new Error('步骤列表无效')
        }
        const items = tasks.plan(id, steps as string[])
        pushTaskProgress(router, tasks.progress(id))
        onTasksChanged?.(id)
        return items
      },
    )

    handle(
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
        pushTaskProgress(router, tasks.progress(id))
        onTasksChanged?.(id)
        return item
      },
    )

    handle(SESSION_IPC.TASK_CLEAR, (_event, sessionId: unknown): number => {
      const id = assertSessionId(sessionId)
      assertIdle(id)
      const removed = tasks.clear(id)
      pushTaskProgress(router, tasks.progress(id))
      onTasksChanged?.(id)
      return removed
    })
  }
}
function parseRevertStrategy(value: unknown): RevertOptions['strategy'] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = (value as { strategy?: unknown }).strategy
  return raw === 'abort' || raw === 'overwrite' || raw === 'merge' ? raw : undefined
}
