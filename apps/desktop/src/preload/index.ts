import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { applyBootTheme } from './boot-theme'
import {
  AGENT_IPC,
  AGENT_PUSH,
  ANALYSIS_IPC,
  ANALYSIS_PUSH,
  ATTACHMENT_IPC,
  CHANNEL_IPC,
  CREDENTIALS_IPC,
  FILE_IPC,
  FILE_PUSH,
  GIT_IPC,
  GRANT_IPC,
  HANDOFF_IPC,
  GRANT_PUSH,
  CLIPBOARD_IPC,
  IPC,
  LIBRARY_IPC,
  LIBRARY_PUSH,
  MCP_IPC,
  MEMORY_IPC,
  MEMORY_PUSH,
  PROJECT_IPC,
  PROJECT_PUSH,
  REFERENCE_IPC,
  DIAGNOSTICS_IPC,
  USAGE_IPC,
  SEARCH_INDEX_IPC,
  DISK_IPC,
  UPDATE_IPC,
  PI_SDK_IPC,
  SCHEDULE_IPC,
  SCHEDULE_PUSH,
  WORKER_IPC,
  WORKER_PUSH,
  REMOTE_IPC,
  REMOTE_PUSH,
  STORE_RECOVERY_IPC,
  SESSION_IPC,
  type SessionHistoryPage,
  type SessionHistoryPageQuery,
  SESSION_PUSH,
  PAGE_IPC,
  PAGE_NAV_IPC,
  PAGE_PICK_IPC,
  SHELL_IPC,
  SHELL_PUSH,
  SERVICES_IPC,
  TERMINAL_IPC,
  EXPERT_IPC,
  SKILL_IPC,
  PLUGIN_IPC,
  UI_IPC,
  BACKUP_TASK_IPC,
  DATA_SECURITY_IPC,
} from '@nioma/protocol'
import type {
  AnalysisAskInput,
  DirectoryGrantAnswer,
  DirectoryGrantInfo,
  DirectoryGrantPickResult,
  DirectoryGrantPreviewItem,
  ProjectHandoff,
  DirectoryGrantRequestView,
  DirectoryGrantSettled,
  AnalysisBudget,
  AnalysisChangedPush,
  AnalysisCreateInput,
  AnalysisCreateResult,
  AnalysisTaskBatchEditInput,
  AnalysisTaskEditInput,
  AnalysisState,
  ChannelInput,
  ChannelModelsRequest,
  ChannelModelsResult,
  ChannelPublic,
  ChannelTestResult,
  ChangeHistoryEntry,
  CheckpointRestoreResult,
  ContextUsage,
  CredentialProtectionStatus,
  ExpertInput,
  ExpertProfile,
  ProjectStack,
  AttachmentInfo,
  AttachmentPreview,
  FileChangeNotice,
  FileNode,
  FilePreview,
  GitBranches,
  GitCheckoutInput,
  GitCommandResult,
  GitCommitDetail,
  GitCommitInput,
  GitFileDiff,
  GitHunkInput,
  GitReviewResult,
  GitGenerateMessageInput,
  GitLogEntry,
  GitSplitPlan,
  GitAction,
  GitOverview,
  GitConflict,
  GitInspection,
  GitMessageSuggestion,
  GitPreferences,
  GitPullInput,
  GitPushInput,
  GitRemote,
  GitStatus,
  InteractionRequest,
  McpProbeResult,
  McpServerConfig,
  McpServersSnapshot,
  McpSessionChoice,
  MemoryInput,
  MemoryItem,
  EnvironmentReport,
  TerminalLogSnapshot,
  DiagnosticsReport,
  UsageQuery,
  UsageSummary,
  UpdateCheckResult,
  UpdateDownloadPush,
  LinkedRootCandidate,
  LinkedRootMode,
  ProjectCreateInput,
  ProjectInfo,
  ProjectParentPick,
  StoreRebuildCandidate,
  StoreRecoveryStatus,
  Schedule,
  ScheduleInput,
  ScheduleRunNowResult,
  WorkerAccessSnapshot,
  WorkerClient,
  WorkerConfigSnapshot,
  WorkerAuditEntry,
  WorkerClient as WorkerClientRecord,
  WorkerPendingInteraction,
  WorkerProjectRequest,
  WorkerTask,
  WorkerTaskEvent,
  RemoteConfigSnapshot,
  RemotePairingConfirmInput,
  ReferenceTreeEntry,
  RevertOptions,
  RevertPreview,
  RevertResult,
  RevertTurnResult,
  SessionTaskItem,
  SessionTaskProgress,
  SessionTaskStatus,
  PickedElement,
  SelectedElementRequest,
  SelectionQuote,
  AgentSendResult,
  PageViewLayout,
  PageViewState,
  ShellCommandPush,
  ShellHistory,
  TerminalAckInput,
  TerminalCloseResult,
  TerminalConfirmReply,
  TerminalConfirmRequest,
  TerminalCoordinatorResult,
  TerminalCreate,
  TerminalEvent,
  TerminalInfo,
  TerminalProfilesResult,
  TerminalRemoveProjectResult,
  TerminalResizeInput,
  TerminalStartInput,
  TerminalStartResult,
  TerminalWriteResult,
  RuntimeEvent,
  SessionCreateInput,
  SessionExportResult,
  SessionForkInput,
  SessionSearchResult,
  SessionInfo,
  SessionRemoveResult,
  SessionRewindInput,
  SessionRewindResult,
  SessionReference,
  SessionGrant,
  ShortcutId,
  ShortcutState,
  PluginCloneInput,
  PluginCloneResult,
  PluginConfigInput,
  PluginConfigState,
  PluginDetail,
  PluginDiscoveredSource,
  PluginExportResult,
  PluginImportPreview,
  PluginInstallInput,
  PluginSnapshot,
  SkillDetail,
  SkillImportInstallInput,
  SkillImportPreview,
  SkillInfo,
  SkillMetaInput,
  SkillOpenResourceResult,
  TodoItem,
  TurnRecord,
  TurnThinking,
  DraftFileRef,
  UiBootstrap,
  UiPrefs,
} from '@nioma/protocol'

// Apply the persisted theme before first paint to avoid a dark/light flash.
// Runs in the isolated world but shares the DOM; main resolves 'system'.
// The same payload carries the persisted column widths so the renderer does
// not paint its default layout for one frame after a restart.
let bootstrap: UiBootstrap | undefined
try {
  bootstrap = ipcRenderer.sendSync(UI_IPC.GET_SYNC) as UiBootstrap | undefined
} catch {
  // 取不到偏好就按 CSS 默认（深色）画；渲染层挂载后还会异步读一次。
}
// 新文档的 <html> 可能还没生成，applyBootTheme 会等它出现再写，避免首帧闪黑。
applyBootTheme(
  {
    documentElement: () => document.documentElement,
    whenDocumentElementReady: (callback) => {
      const observer = new MutationObserver(() => {
        if (!document.documentElement) return
        observer.disconnect()
        callback()
      })
      // document 本身已经存在，观察它的子节点就能在 <html> 插入的同一轮微任务里拿到回调。
      observer.observe(document, { childList: true })
    },
  },
  bootstrap?.resolved,
)

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
  /** 渲染层按平台决定文案（各平台叫法不同），不自行判断系统。 */
  platform: process.platform,
  runtimeState: (): Promise<{ status: string; pid: number }> => ipcRenderer.invoke(IPC.RUNTIME_STATE),
  shortcutState: (): Promise<ShortcutState> => ipcRenderer.invoke(IPC.SHORTCUT_STATE),
  /** 会话级临时目录授权（P0-B1）：查看 / 撤销 / 原生选择器 / 答复请求。 */
  grants: {
    list: (sessionId: string): Promise<DirectoryGrantInfo[]> =>
      ipcRenderer.invoke(GRANT_IPC.LIST, sessionId),
    pending: (sessionId: string): Promise<DirectoryGrantRequestView[]> =>
      ipcRenderer.invoke(GRANT_IPC.PENDING, sessionId),
    revoke: (sessionId: string, id: string): Promise<boolean> =>
      ipcRenderer.invoke(GRANT_IPC.REVOKE, sessionId, id),
    pick: (): Promise<DirectoryGrantPickResult> => ipcRenderer.invoke(GRANT_IPC.PICK),
    preview: (
      roots: string[],
      mode: 'read' | 'write',
      confirmUnregisteredGit = false,
    ): Promise<DirectoryGrantPreviewItem[]> =>
      ipcRenderer.invoke(GRANT_IPC.PREVIEW, roots, mode, confirmUnregisteredGit),
    respond: (id: string, answer: DirectoryGrantAnswer): Promise<boolean> =>
      ipcRenderer.invoke(GRANT_IPC.RESPOND, id, answer),
    onRequested: (listener: (request: DirectoryGrantRequestView) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, request: DirectoryGrantRequestView): void =>
        listener(request)
      ipcRenderer.on(GRANT_PUSH.REQUESTED, handler)
      return () => {
        ipcRenderer.off(GRANT_PUSH.REQUESTED, handler)
      }
    },
    onSettled: (listener: (notice: DirectoryGrantSettled) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, notice: DirectoryGrantSettled): void =>
        listener(notice)
      ipcRenderer.on(GRANT_PUSH.SETTLED, handler)
      return () => {
        ipcRenderer.off(GRANT_PUSH.SETTLED, handler)
      }
    },
    onChanged: (listener: (notice: { sessionId: string }) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, notice: { sessionId: string }): void =>
        listener(notice)
      ipcRenderer.on(GRANT_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(GRANT_PUSH.CHANGED, handler)
      }
    },
  },

  /** 项目转交的结构化记录（ProjectHandoff）：只读列出，写入只走宿主工具。 */
  handoffs: {
    list: (sessionId: string): Promise<ProjectHandoff[]> =>
      ipcRenderer.invoke(HANDOFF_IPC.LIST, sessionId),
  },
  agent: {
    ...(process.argv.includes('--nioma-inspect-prompts') ? {
      inspectPrompt: (sessionId: string, runId: string, index?: number): Promise<import('@nioma/protocol').PromptInspection> =>
        ipcRenderer.invoke(AGENT_IPC.PROMPT_INSPECT, sessionId, runId, index),
    } : {}),
    getExecutionTimeline: (
      sessionId: string,
      runId?: string,
      page?: { eventOffset?: number; eventLimit?: number },
    ): Promise<import('@nioma/protocol').ExecutionTimeline | null> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, {
        action: 'snapshot',
        sessionId,
        ...(runId ? { runId } : {}),
        ...(page?.eventOffset !== undefined ? { eventOffset: page.eventOffset } : {}),
        ...(page?.eventLimit !== undefined ? { eventLimit: page.eventLimit } : {}),
      }),
    getExecutionRecordStatus: (
      sessionId: string,
      runId: string,
    ): Promise<import('@nioma/protocol').ExecutionRecordStatus> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'status', sessionId, runId }),
    getTimelineEvent: (
      sessionId: string,
      runId: string,
      eventId: string,
    ): Promise<import('@nioma/protocol').TimelineEventDetail | null> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'event', sessionId, runId, eventId }),
    getTimelineRequest: (
      sessionId: string,
      runId: string,
      requestId: number,
      view?: import('@nioma/protocol').TimelineRequestView,
    ): Promise<import('@nioma/protocol').TimelineRequestDetail | null> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, {
        action: 'request',
        sessionId,
        runId,
        requestId,
        ...(view ? { view } : {}),
      }),
    getTimelineDiff: (
      sessionId: string,
      runId: string,
      fromRequestId: number,
      toRequestId: number,
    ): Promise<import('@nioma/protocol').TimelineRequestDiff> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, {
        action: 'diff',
        sessionId,
        runId,
        fromRequestId,
        toRequestId,
      }),
    listExecutionRecords: (
      query?: import('@nioma/protocol').ExecutionRecordQuery,
    ): Promise<import('@nioma/protocol').ExecutionRecordListResult> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'list', ...(query ? { query } : {}) }),
    getExecutionRecordSettings: (): Promise<import('@nioma/protocol').ExecutionRecordSettings> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'settings' }),
    setExecutionRecordSettings: (
      input: import('@nioma/protocol').ExecutionRecordSettingsPatch,
    ): Promise<import('@nioma/protocol').ExecutionRecordSettings> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'set-settings', input }),
    getExecutionRecordStats: (): Promise<import('@nioma/protocol').ExecutionRecordStats> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'stats' }),
    cleanupExecutionRecords: (): Promise<{ expired: number; evicted: number; freedBytes: number; lastCleanupAt: number }> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'cleanup' }),
    clearExecutionRecordBodies: (): Promise<{ cleared: number; freedBytes: number }> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'clear-bodies' }),
    clearAllExecutionRecords: (): Promise<{ removed: number }> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'clear-all' }),
    deleteExecutionRecord: (sessionId: string, runId: string): Promise<boolean> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, { action: 'delete-run', sessionId, runId }),
    exportExecutionRecord: (
      sessionId: string,
      runId: string,
      options: import('@nioma/protocol').ExecutionRecordExportOptions,
    ): Promise<import('@nioma/protocol').ExecutionRecordExportResult> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, {
        action: 'export',
        sessionId,
        runId,
        options,
      }),
    saveExecutionRecordExport: (
      sessionId: string,
      runId: string,
      options: import('@nioma/protocol').ExecutionRecordExportOptions,
    ): Promise<{ saved: boolean; path?: string }> =>
      ipcRenderer.invoke(AGENT_IPC.EXECUTION_TIMELINE, {
        action: 'save-export',
        sessionId,
        runId,
        options,
      }),
    send: (
      input: string,
      sessionId: string,
      referencedPaths?: string[],
      attachmentIds?: string[],
      selectedElements?: SelectedElementRequest[],
      expertId?: string,
      selectedQuotes?: SelectionQuote[],
      verification?: string[],
    ): Promise<AgentSendResult> => {
      // 尾部参数按需追加：老调用方仍然只传 4 个，形状不变。
      const elements =
        selectedElements && selectedElements.length > 0 ? selectedElements : undefined
      const quotes =
        selectedQuotes && selectedQuotes.length > 0 ? selectedQuotes : undefined
      const args: unknown[] = [
        AGENT_IPC.SEND,
        input,
        sessionId,
        referencedPaths ?? [],
        attachmentIds ?? [],
      ]
      if (elements || expertId || quotes || verification) args.push(elements ?? [])
      if (expertId || quotes || verification) args.push(expertId ?? '')
      if (quotes || verification) args.push(quotes ?? [])
      if (verification) args.push(verification)
      return ipcRenderer.invoke(...(args as [string, ...unknown[]]))
    },
    /** 继续被 Provider 中断的轮次（第二十一轮）：同一会话新 runId，原失败轮次保留。 */
    continueTurn: (
      input: import('@nioma/protocol').AgentContinueInput,
    ): Promise<{ runId: string; fromTurnId: string }> =>
      ipcRenderer.invoke(AGENT_IPC.CONTINUE, input),
    /** 当前分支各中断轮次的恢复资格（主进程权威，历史分页/分支切换后刷新）。 */
    recoveryState: (sessionId: string): Promise<import('@nioma/protocol').TurnRecoveryState> =>
      ipcRenderer.invoke(AGENT_IPC.RECOVERY_STATE, sessionId),
    jobs: (projectId: import('@nioma/protocol').TaskCenterScope): Promise<import('@nioma/protocol').ProjectJob[]> =>
      ipcRenderer.invoke(AGENT_IPC.JOBS, projectId),
    cancelJob: (projectId: import('@nioma/protocol').TaskCenterScope, sessionId: string, id: string): Promise<void> =>
      ipcRenderer.invoke(AGENT_IPC.CANCEL_JOB, projectId, sessionId, id),
    steer: (sessionId: string, runId: string, text: string): Promise<void> =>
      ipcRenderer.invoke(AGENT_IPC.STEER, sessionId, runId, text),
    stop: (sessionId?: string): Promise<void> => ipcRenderer.invoke(AGENT_IPC.STOP, sessionId),
    context: (sessionId: string): Promise<{ context?: ContextUsage }> =>
      ipcRenderer.invoke(AGENT_IPC.CONTEXT, sessionId),
    compact: (sessionId: string): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke(AGENT_IPC.COMPACT, sessionId),
    poll: (
      ackBatchId?: number,
      clientId?: string,
    ): Promise<import('@nioma/protocol').RuntimeEventPollResult> =>
      ipcRenderer.invoke(AGENT_IPC.POLL, ackBatchId, clientId),
    /** 运行时事件队列统计（不消费事件，只读诊断/基准）。 */
    queueStats: (): Promise<import('@nioma/protocol').RuntimeEventQueueStats> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_STATS),
    /** Agent utilityProcess 资源与堆内存（诊断/基准）。 */
    resources: (): Promise<import('@nioma/protocol').RuntimeResourceSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.RESOURCES),
    /** 刷新后恢复进行中轮次：快照经轮询队列以 run.snapshot 事件到达。 */
    recover: (sessionId: string): Promise<void> => ipcRenderer.invoke(AGENT_IPC.RECOVER, sessionId),
    pending: (): Promise<InteractionRequest[]> => ipcRenderer.invoke(AGENT_IPC.PENDING),
    /** 本会话仍然有效的“本会话”授权，供撤回列表读取。 */
    grants: (sessionId: string): Promise<SessionGrant[]> =>
      ipcRenderer.invoke(AGENT_IPC.GRANTS, sessionId),
    /** 撤回一条授权；只影响后续询问，不回滚已执行的操作。 */
    revokeGrant: (sessionId: string, signature: string): Promise<boolean> =>
      ipcRenderer.invoke(AGENT_IPC.REVOKE_GRANT, sessionId, signature),
    /** 所有会话的排队快照（与手机会话追加共用同一队列）。 */
    queues: (): Promise<import('@nioma/protocol').TurnQueueSnapshot[]> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_LIST),
    /** 追加一条排队消息（增量操作，不与手机追加互相覆盖）。 */
    queueAppend: (
      input: import('@nioma/protocol').TurnQueueAppendInput,
    ): Promise<import('@nioma/protocol').TurnQueueSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_APPEND, input),
    /** 暂停 / 继续某会话的排队（继续时带 resume）。 */
    queueSetPaused: (
      input: import('@nioma/protocol').TurnQueueSetPausedInput,
    ): Promise<import('@nioma/protocol').TurnQueueSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_PAUSED, input),
    /** 编辑某一条排队消息（按队列项 id）。 */
    queueEdit: (
      input: import('@nioma/protocol').TurnQueueEditInput,
    ): Promise<import('@nioma/protocol').TurnQueueSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_EDIT, input),
    /** 上移某一条排队消息（按队列项 id 与目标位置）。 */
    queueMove: (
      input: import('@nioma/protocol').TurnQueueMoveInput,
    ): Promise<import('@nioma/protocol').TurnQueueSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_MOVE, input),
    /** 移除某一条排队消息（按队列项 id）。 */
    queueRemove: (
      input: import('@nioma/protocol').TurnQueueRemoveInput,
    ): Promise<import('@nioma/protocol').TurnQueueSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_REMOVE, input),
    /** 清空某会话的排队（与停止当前轮次是两个动作）。 */
    queueClear: (
      input: import('@nioma/protocol').TurnQueueClearInput,
    ): Promise<import('@nioma/protocol').TurnQueueSnapshot> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_CLEAR, input),
    /** 会话被删除：去掉该会话的排队。 */
    queueDrop: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(AGENT_IPC.QUEUE_DROP, sessionId),
    /** main → renderer：排队快照变化（任一入口改动后广播）。 */
    onQueue: (
      listener: (snapshot: import('@nioma/protocol').TurnQueueSnapshot) => void,
    ): (() => void) => {
      const handler = (
        _event: IpcRendererEvent,
        snapshot: import('@nioma/protocol').TurnQueueSnapshot,
      ): void => listener(snapshot)
      ipcRenderer.on(AGENT_PUSH.QUEUE, handler)
      return () => {
        ipcRenderer.off(AGENT_PUSH.QUEUE, handler)
      }
    },
    /** main → renderer：会话授权清单变化（手机或桌面切换完全自动模式后广播）。 */
    onGrantsChanged: (listener: (notice: { sessionId: string }) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, notice: { sessionId: string }): void =>
        listener(notice ?? { sessionId: '' })
      ipcRenderer.on(AGENT_PUSH.GRANTS, handler)
      return () => {
        ipcRenderer.off(AGENT_PUSH.GRANTS, handler)
      }
    },
    /** 开关完全自动模式；返回开关后的状态。 */
    setAutoMode: (sessionId: string, enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(AGENT_IPC.SET_AUTO_MODE, sessionId, enabled),
    respond: (
      interactionId: string,
      payload: {
        decision?: 'once' | 'session' | 'deny' | 'approve' | 'reject' | 'skip-session'
        feedback?: string
        answers?: string[][]
      },
    ): Promise<boolean> => ipcRenderer.invoke(AGENT_IPC.RESPOND, interactionId, payload),
    /** 声明当前展示的交互：主进程只对该条计时并返回权威的剩余时间快照。 */
    activate: (interactionId: string): Promise<import('@nioma/protocol').InteractionActivationResult> =>
      ipcRenderer.invoke(AGENT_IPC.ACTIVATE, interactionId),
  },
  schedule: {
    pickDirectory: (): Promise<string | null> => ipcRenderer.invoke(SCHEDULE_IPC.PICK_DIRECTORY),
    list: (): Promise<Schedule[]> => ipcRenderer.invoke(SCHEDULE_IPC.LIST),
    create: (input: ScheduleInput): Promise<Schedule> =>
      ipcRenderer.invoke(SCHEDULE_IPC.CREATE, input),
    update: (id: string, patch: Partial<ScheduleInput> & { enabled?: boolean }): Promise<Schedule> =>
      ipcRenderer.invoke(SCHEDULE_IPC.UPDATE, id, patch),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(SCHEDULE_IPC.REMOVE, id),
    runNow: (id: string): Promise<ScheduleRunNowResult> =>
      ipcRenderer.invoke(SCHEDULE_IPC.RUN_NOW, id),
    /** 定时触发不经过渲染层，列表靠这条推送刷新。 */
    onChanged: (listener: () => void): (() => void) => {
      const handler = (): void => listener()
      ipcRenderer.on(SCHEDULE_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(SCHEDULE_PUSH.CHANGED, handler)
      }
    },
  },
  worker: {
    status: (): Promise<WorkerConfigSnapshot> => ipcRenderer.invoke(WORKER_IPC.STATUS),
    saveConfig: (config: unknown): Promise<WorkerConfigSnapshot> =>
      ipcRenderer.invoke(WORKER_IPC.SAVE_CONFIG, config),
    createClient: (kind: string, name?: string): Promise<{ client: WorkerClient; token: string }> =>
      ipcRenderer.invoke(WORKER_IPC.CREATE_CLIENT, kind, name),
    revokeClient: (clientId: string): Promise<boolean> =>
      ipcRenderer.invoke(WORKER_IPC.REVOKE_CLIENT, clientId),
    regenerateToken: (
      clientId: string,
    ): Promise<{ client: WorkerClient; token: string } | null> =>
      ipcRenderer.invoke(WORKER_IPC.REGENERATE_TOKEN, clientId),
    listTasks: (): Promise<WorkerTask[]> => ipcRenderer.invoke(WORKER_IPC.LIST_TASKS),
    getTask: (taskId: string): Promise<WorkerTask> =>
      ipcRenderer.invoke(WORKER_IPC.GET_TASK, taskId),
    cancelTask: (taskId: string): Promise<WorkerTask> =>
      ipcRenderer.invoke(WORKER_IPC.CANCEL_TASK, taskId),
    retryTask: (taskId: string): Promise<WorkerTask> =>
      ipcRenderer.invoke(WORKER_IPC.RETRY_TASK, taskId),
    pauseTask: (taskId: string): Promise<WorkerTask> =>
      ipcRenderer.invoke(WORKER_IPC.PAUSE_TASK, taskId),
    resumeTask: (taskId: string): Promise<WorkerTask> =>
      ipcRenderer.invoke(WORKER_IPC.RESUME_TASK, taskId),
    setClientPermissions: (
      clientId: string,
      patch: { permissions?: string[]; projectIds?: string[]; allowOrdinarySessions?: boolean },
    ): Promise<WorkerClientRecord> =>
      ipcRenderer.invoke(WORKER_IPC.SET_CLIENT_PERMISSIONS, clientId, patch),
    listAudit: (filter?: { clientId?: string; action?: string; result?: string; limit?: number }): Promise<WorkerAuditEntry[]> =>
      ipcRenderer.invoke(WORKER_IPC.LIST_AUDIT, filter),
    listEvents: (filter?: { taskId?: string; limit?: number }): Promise<WorkerTaskEvent[]> =>
      ipcRenderer.invoke(WORKER_IPC.LIST_EVENTS, filter),
    listInteractions: (): Promise<WorkerPendingInteraction[]> =>
      ipcRenderer.invoke(WORKER_IPC.LIST_INTERACTIONS),
    listProjectRequests: (): Promise<WorkerProjectRequest[]> =>
      ipcRenderer.invoke(WORKER_IPC.LIST_PROJECT_REQUESTS),
    decideProjectRequest: (requestId: string, approve: boolean): Promise<WorkerProjectRequest> =>
      ipcRenderer.invoke(WORKER_IPC.DECIDE_PROJECT_REQUEST, requestId, approve),
    onAccess: (listener: (snapshot: WorkerAccessSnapshot) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, snapshot: WorkerAccessSnapshot): void => listener(snapshot)
      ipcRenderer.on(WORKER_PUSH.ACCESS, handler)
      return () => {
        ipcRenderer.off(WORKER_PUSH.ACCESS, handler)
      }
    },
    onChanged: (listener: () => void): (() => void) => {
      const handler = (): void => listener()
      ipcRenderer.on(WORKER_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(WORKER_PUSH.CHANGED, handler)
      }
    },
  },
  remote: {
    status: (): Promise<RemoteConfigSnapshot> => ipcRenderer.invoke(REMOTE_IPC.STATUS),
    saveConfig: (config: unknown): Promise<RemoteConfigSnapshot> =>
      ipcRenderer.invoke(REMOTE_IPC.SAVE_CONFIG, config),
    startPairing: (): Promise<RemoteConfigSnapshot> => ipcRenderer.invoke(REMOTE_IPC.START_PAIRING),
    cancelPairing: (): Promise<RemoteConfigSnapshot> => ipcRenderer.invoke(REMOTE_IPC.CANCEL_PAIRING),
    confirmPairing: (input: RemotePairingConfirmInput): Promise<RemoteConfigSnapshot> =>
      ipcRenderer.invoke(REMOTE_IPC.CONFIRM_PAIRING, input),
    revokeDevice: (deviceId: string): Promise<RemoteConfigSnapshot> =>
      ipcRenderer.invoke(REMOTE_IPC.REVOKE_DEVICE, deviceId),
    renameDevice: (deviceId: string, name: string): Promise<RemoteConfigSnapshot> =>
      ipcRenderer.invoke(REMOTE_IPC.RENAME_DEVICE, deviceId, name),
    onChanged: (listener: () => void): (() => void) => {
      const handler = (): void => listener()
      ipcRenderer.on(REMOTE_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(REMOTE_PUSH.CHANGED, handler)
      }
    },
  },
  disk: {
    scan: () => ipcRenderer.invoke(DISK_IPC.scan),
    open: (id: string) => ipcRenderer.invoke(DISK_IPC.open, id),
    reveal: (id: string) => ipcRenderer.invoke(DISK_IPC.reveal, id),
    undo: (id: string) => ipcRenderer.invoke(DISK_IPC.undo, id),
    openTrash: () => ipcRenderer.invoke(DISK_IPC.openTrash),
    trash: (ids: string[]) => ipcRenderer.invoke(DISK_IPC.trash, ids),
  },
  usage: {
    summary: (query: UsageQuery): Promise<UsageSummary> =>
      ipcRenderer.invoke(USAGE_IPC.SUMMARY, query),
  },
  /** 搜索索引状态（只读诊断；不包含用户内容）。 */
  searchIndex: {
    status: (): Promise<import('@nioma/protocol').SearchIndexStatus> =>
      ipcRenderer.invoke(SEARCH_INDEX_IPC.STATUS),
  },
  diagnostics: {
    resources: (since: number): Promise<import('@nioma/protocol').ResourceHistory> =>
      ipcRenderer.invoke(DIAGNOSTICS_IPC.RESOURCES, since),
    exportResources: (): Promise<boolean> => ipcRenderer.invoke(DIAGNOSTICS_IPC.EXPORT_RESOURCES),
    logs: (): Promise<TerminalLogSnapshot> => ipcRenderer.invoke(DIAGNOSTICS_IPC.LOGS),
    openLogs: (): Promise<void> => ipcRenderer.invoke(DIAGNOSTICS_IPC.OPEN_LOGS),
    exportLogs: (code: string): Promise<boolean> => ipcRenderer.invoke(DIAGNOSTICS_IPC.EXPORT_LOGS, code),
    environment: (): Promise<EnvironmentReport> => ipcRenderer.invoke(DIAGNOSTICS_IPC.ENVIRONMENT),
    rendererCpu: (): Promise<number | null> => ipcRenderer.invoke(DIAGNOSTICS_IPC.RENDERER_CPU),
    reportRendererStats: (stats: Omit<import('@nioma/protocol').DiagnosticsRendererStats, 'updatedAt'>): Promise<boolean> =>
      ipcRenderer.invoke(DIAGNOSTICS_IPC.RENDERER_STATS, stats),
    get: (): Promise<DiagnosticsReport> => ipcRenderer.invoke(DIAGNOSTICS_IPC.GET),
    copy: (): Promise<boolean> => ipcRenderer.invoke(DIAGNOSTICS_IPC.COPY),
    export: (): Promise<{ saved: boolean; path?: string }> =>
      ipcRenderer.invoke(DIAGNOSTICS_IPC.EXPORT),
    exportSnapshot: (): Promise<{ saved: boolean; path?: string }> =>
      ipcRenderer.invoke(DIAGNOSTICS_IPC.EXPORT_SNAPSHOT),
  },
  services: {
    /** 当前启动的服务与监听端口（Agent 会话、内置终端与外部程序，外部不可停止）。 */
    list: (): Promise<import('@nioma/protocol').ServicesSnapshot> =>
      ipcRenderer.invoke(SERVICES_IPC.LIST),
    /** 停止一个服务：主进程重新校验归属后结束对应进程（组）。 */
    stop: (
      input: import('@nioma/protocol').ServiceStopInput,
    ): Promise<import('@nioma/protocol').ServiceStopResult> =>
      ipcRenderer.invoke(SERVICES_IPC.STOP, input),
  },
  piSdk: (request: import('@nioma/protocol').PiRequest): Promise<import('@nioma/protocol').PiStatus> => ipcRenderer.invoke(PI_SDK_IPC, request),
  update: {
    check: (): Promise<UpdateCheckResult> => ipcRenderer.invoke(UPDATE_IPC.CHECK),
    open: (url: string): Promise<boolean> => ipcRenderer.invoke(UPDATE_IPC.OPEN, url),
    download: (url: string, assetName: string): Promise<string | null> =>
      ipcRenderer.invoke(UPDATE_IPC.DOWNLOAD, { url, assetName }),
    reveal: (path: string): Promise<boolean> => ipcRenderer.invoke(UPDATE_IPC.REVEAL, path),
    openDownloads: (): Promise<boolean> => ipcRenderer.invoke(UPDATE_IPC.OPEN_DOWNLOADS),
    onPush: (listener: (push: UpdateDownloadPush) => void): (() => void) => {
      const handler = (_event: unknown, push: UpdateDownloadPush): void => listener(push)
      ipcRenderer.on(UPDATE_IPC.PUSH, handler)
      return () => {
        ipcRenderer.off(UPDATE_IPC.PUSH, handler)
      }
    },
  },
  files: {
    tree: (projectId: string): Promise<FileNode[]> => ipcRenderer.invoke(FILE_IPC.TREE, projectId),
    read: (projectId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(FILE_IPC.READ, projectId, path),
    create: (projectId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(FILE_IPC.CREATE, projectId, path),
    delete: (projectId: string, path: string): Promise<boolean> =>
      ipcRenderer.invoke(FILE_IPC.DELETE, projectId, path),
    import: (projectId: string): Promise<string[]> => ipcRenderer.invoke(FILE_IPC.IMPORT, projectId),
    importDir: (projectId: string): Promise<string[]> =>
      ipcRenderer.invoke(FILE_IPC.IMPORT_DIR, projectId),
    importPaths: (projectId: string, paths: string[]): Promise<string[]> =>
      ipcRenderer.invoke(FILE_IPC.IMPORT_PATHS, projectId, paths),
    /** 改相对路径：末段变即重命名，目录变即移动。返回新的相对路径。 */
    move: (projectId: string, from: string, to: string): Promise<string> =>
      ipcRenderer.invoke(FILE_IPC.MOVE, projectId, from, to),
    /** 用系统默认程序打开项目内的文件。 */
    open: (projectId: string, path: string): Promise<{ ok: boolean; message: string }> =>
      ipcRenderer.invoke(FILE_IPC.OPEN, projectId, path),
    /** 在系统文件管理器中定位文件；目录直接打开。 */
    openInFileManager: (projectId: string, path: string): Promise<void> =>
      ipcRenderer.invoke(FILE_IPC.OPEN_IN_FILE_MANAGER, projectId, path),
    /** HTML 文件的页面预览地址（`nioma-page://`，一次性 token）。 */
    pageUrl: (projectId: string, path: string): Promise<string> =>
      ipcRenderer.invoke(FILE_IPC.PAGE_URL, projectId, path),
    /** main → renderer：项目目录在磁盘上变了（含文件管理器里的外部增删）。 */
    onChanged: (listener: (notice: FileChangeNotice) => void): (() => void) => {
      const handler = (_event: unknown, notice: FileChangeNotice): void => listener(notice)
      ipcRenderer.on(FILE_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(FILE_PUSH.CHANGED, handler)
      }
    },
    // Electron 32+ removed File.path; webUtils is the supported way to
    // resolve a dropped/picked File to its on-disk path.
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  },
  git: {
    repositories: (id: string): Promise<string[]> => ipcRenderer.invoke(GIT_IPC.REPOSITORIES, id),
    overview: (id: string): Promise<GitOverview> => ipcRenderer.invoke(GIT_IPC.OVERVIEW, id),
    action: (id: string, input: GitAction, expectedHead: string, branch: string): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.ACTION, id, input, expectedHead, branch),
    inspect: (id: string, input: GitInspection): Promise<string> => ipcRenderer.invoke(GIT_IPC.INSPECT, id, input),
    conflict: (id: string, path: string): Promise<GitConflict> => ipcRenderer.invoke(GIT_IPC.CONFLICT, id, path),
    suggestMerge: (id: string, path: string, revision: string): Promise<GitReviewResult> =>
      ipcRenderer.invoke(GIT_IPC.SUGGEST_MERGE, id, path, revision),
    /** 仓库状态 + 改动列表。 */
    status: (projectId: string): Promise<GitStatus> => ipcRenderer.invoke(GIT_IPC.STATUS, projectId),
    /** 单个文件的 diff：staged=true 看暂存区，否则看工作区。 */
    diff: (projectId: string, path: string, staged: boolean): Promise<GitFileDiff> =>
      ipcRenderer.invoke(GIT_IPC.DIFF, projectId, path, staged),
    applyHunk: (projectId: string, input: GitHunkInput): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.APPLY_HUNK, projectId, input),
    reviewStaged: (projectId: string): Promise<GitReviewResult> =>
      ipcRenderer.invoke(GIT_IPC.REVIEW_STAGED, projectId),
    stage: (projectId: string, paths: string[]): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.STAGE, projectId, paths),
    unstage: (projectId: string, paths: string[]): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.UNSTAGE, projectId, paths),
    stageAll: (projectId: string): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.STAGE_ALL, projectId),
    unstageAll: (projectId: string): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.UNSTAGE_ALL, projectId),
    /** 丢弃工作区改动；未跟踪文件会被删除，渲染层先二次确认。 */
    discard: (projectId: string, path: string): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.DISCARD, projectId, path),
    commit: (projectId: string, input: GitCommitInput): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.COMMIT, projectId, input),
    log: (projectId: string, limit?: number, allBranches?: boolean): Promise<GitLogEntry[]> =>
      ipcRenderer.invoke(GIT_IPC.LOG, projectId, limit, allBranches),
    planSplit: (projectId: string, useModel: boolean): Promise<GitSplitPlan> =>
      ipcRenderer.invoke(GIT_IPC.PLAN_SPLIT, projectId, useModel),
    commitSplit: (projectId: string, plan: GitSplitPlan): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.COMMIT_SPLIT, projectId, plan),
    worktree: (projectId: string, branch: string): Promise<ProjectInfo | null> =>
      ipcRenderer.invoke(GIT_IPC.WORKTREE, projectId, branch),
    commitDetail: (projectId: string, hash: string): Promise<GitCommitDetail> =>
      ipcRenderer.invoke(GIT_IPC.COMMIT_DETAIL, projectId, hash),
    branches: (projectId: string): Promise<GitBranches> =>
      ipcRenderer.invoke(GIT_IPC.BRANCHES, projectId),
    /** 切分支，或 `{ create, from? }` 新建分支。 */
    checkout: (projectId: string, input: GitCheckoutInput): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.CHECKOUT, projectId, input),
    remotes: (projectId: string): Promise<GitRemote[]> =>
      ipcRenderer.invoke(GIT_IPC.REMOTES, projectId),
    fetch: (projectId: string): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.FETCH, projectId),
    pull: (projectId: string, input?: GitPullInput): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.PULL, projectId, input ?? {}),
    push: (projectId: string, input?: GitPushInput): Promise<GitCommandResult> =>
      ipcRenderer.invoke(GIT_IPC.PUSH, projectId, input ?? {}),
    /** 在项目根 `git init`，返回初始化后的状态。 */
    init: (projectId: string): Promise<GitStatus> => ipcRenderer.invoke(GIT_IPC.INIT, projectId),
    /** 生成提交信息；模型不可用时返回本地模板，并带 note 说明原因。 */
    generateMessage: (
      projectId: string,
      input?: GitGenerateMessageInput,
    ): Promise<GitMessageSuggestion> =>
      ipcRenderer.invoke(GIT_IPC.GENERATE_MESSAGE, projectId, input ?? {}),
    prefs: (): Promise<GitPreferences> => ipcRenderer.invoke(GIT_IPC.PREFS_GET),
    setPrefs: (patch: Partial<GitPreferences>): Promise<GitPreferences> =>
      ipcRenderer.invoke(GIT_IPC.PREFS_SET, patch),
  },
  gitDrafts: {
    getAll: (): Record<string, unknown> => ipcRenderer.sendSync(GIT_IPC.DRAFTS_GET_SYNC) as Record<string, unknown>,
    set: (projectId: string, draft: unknown): void => {
      ipcRenderer.sendSync(GIT_IPC.DRAFT_SET_SYNC, projectId, draft)
    },
  },
  attachments: {
    pick: (sessionId: string): Promise<AttachmentInfo[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.PICK, sessionId),
    createText: (sessionId: string, text: string): Promise<AttachmentInfo> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_TEXT, sessionId, text),
    createImage: (
      sessionId: string,
      data: string,
      name?: string,
      mimeType?: string,
    ): Promise<AttachmentInfo> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_IMAGE, sessionId, data, name, mimeType),
    /** 从系统剪贴板读图并归一化为 PNG；剪贴板不是图片时返回 null。 */
    createClipboardImage: (sessionId: string, name?: string): Promise<AttachmentInfo | null> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_CLIPBOARD_IMAGE, sessionId, name),
    /** 导入系统剪贴板里复制的本地文件。 */
    createClipboardFiles: (sessionId: string): Promise<AttachmentInfo[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_CLIPBOARD_FILES, sessionId),
    createFile: (
      sessionId: string,
      data: string,
      name?: string,
      mimeType?: string,
    ): Promise<AttachmentInfo> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_FILE, sessionId, data, name, mimeType),
    list: (sessionId: string): Promise<AttachmentInfo[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.LIST, sessionId),
    preview: (sessionId: string, attachmentId: string): Promise<AttachmentPreview> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.PREVIEW, sessionId, attachmentId),
    remove: (sessionId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.REMOVE, sessionId, attachmentId),
    generatedTree: (sessionId: string): Promise<FileNode[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.GENERATED_TREE, sessionId),
    generatedRoot: (sessionId: string): Promise<string> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.GENERATED_ROOT, sessionId),
    readGenerated: (sessionId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.GENERATED_READ, sessionId, path),
    removeGenerated: (sessionId: string, path: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.REMOVE_GENERATED, sessionId, path),
    /** 把项目里的一个文件拷进会话附件（「添加到对话」）。 */
    importProjectFile: (
      sessionId: string,
      projectId: string,
      path: string,
    ): Promise<AttachmentInfo[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.IMPORT_PROJECT_FILE, sessionId, projectId, path),
    /** 用系统默认程序打开附件 / 生成文件。 */
    open: (sessionId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.OPEN, sessionId, attachmentId),
    openGenerated: (sessionId: string, path: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.OPEN_GENERATED, sessionId, path),
    /** 在系统文件管理器中定位附件 / 生成文件；目录直接打开。 */
    openInFileManager: (sessionId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.OPEN_IN_FILE_MANAGER, sessionId, attachmentId),
    openGeneratedInFileManager: (sessionId: string, path: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.OPEN_GENERATED_IN_FILE_MANAGER, sessionId, path),
    /** 生成文件里的 HTML：页面预览地址（`nioma-page://`，一次性 token）。 */
    pageUrl: (sessionId: string, path: string): Promise<string> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.PAGE_URL, sessionId, path),
  },
  references: {
    list: (sessionId: string): Promise<SessionReference[]> =>
      ipcRenderer.invoke(REFERENCE_IPC.LIST, sessionId),
    pick: (sessionId: string): Promise<SessionReference[]> =>
      ipcRenderer.invoke(REFERENCE_IPC.PICK, sessionId),
    addPaths: (sessionId: string, paths: string[]): Promise<SessionReference[]> =>
      ipcRenderer.invoke(REFERENCE_IPC.ADD_PATHS, sessionId, paths),
    remove: (sessionId: string, referenceId: string): Promise<SessionReference[]> =>
      ipcRenderer.invoke(REFERENCE_IPC.REMOVE, sessionId, referenceId),
    tree: (sessionId: string, referenceId: string, subPath?: string): Promise<ReferenceTreeEntry[]> =>
      ipcRenderer.invoke(REFERENCE_IPC.TREE, sessionId, referenceId, subPath ?? ''),
    preview: (sessionId: string, referenceId: string, subPath?: string): Promise<FilePreview> =>
      ipcRenderer.invoke(REFERENCE_IPC.PREVIEW, sessionId, referenceId, subPath ?? ''),
    /** 在系统文件管理器中定位引用路径；目录直接打开。 */
    openInFileManager: (
      sessionId: string,
      referenceId: string,
      subPath?: string,
    ): Promise<void> =>
      ipcRenderer.invoke(REFERENCE_IPC.OPEN_IN_FILE_MANAGER, sessionId, referenceId, subPath ?? ''),
  },
  library: {
    list: (
      input: import('@nioma/protocol').LibraryListInput,
    ): Promise<import('@nioma/protocol').LibraryEntrySummary[]> =>
      ipcRenderer.invoke(LIBRARY_IPC.LIST, input),
    get: (input: {
      kind: import('@nioma/protocol').LibraryEntryKind
      scope: import('@nioma/protocol').LibraryScopeKind
      projectId?: string
      id: string
    }): Promise<import('@nioma/protocol').LibraryEntry> =>
      ipcRenderer.invoke(LIBRARY_IPC.GET, input),
    save: (
      input: import('@nioma/protocol').LibrarySaveInput,
    ): Promise<import('@nioma/protocol').LibraryEntry> =>
      ipcRenderer.invoke(LIBRARY_IPC.SAVE, input),
    remove: (input: {
      kind: import('@nioma/protocol').LibraryEntryKind
      scope: import('@nioma/protocol').LibraryScopeKind
      projectId?: string
      id: string
    }): Promise<void> => ipcRenderer.invoke(LIBRARY_IPC.REMOVE, input),
    restore: (input: { projectId: string; id: string }): Promise<import('@nioma/protocol').LibraryEntry> =>
      ipcRenderer.invoke(LIBRARY_IPC.RESTORE, input),
    setPinned: (input: {
      kind: import('@nioma/protocol').LibraryEntryKind
      scope: import('@nioma/protocol').LibraryScopeKind
      projectId?: string
      id: string
      pinned: boolean
    }): Promise<void> => ipcRenderer.invoke(LIBRARY_IPC.SET_PINNED, input),
    setDone: (input: { projectId: string; id: string; done: boolean }): Promise<import('@nioma/protocol').LibraryEntry> =>
      ipcRenderer.invoke(LIBRARY_IPC.SET_DONE, input),
    reorder: (input: { projectId: string; ids: string[] }): Promise<void> =>
      ipcRenderer.invoke(LIBRARY_IPC.REORDER, input),
    previewAsset: (
      input: import('@nioma/protocol').LibraryPreviewInput,
    ): Promise<import('@nioma/protocol').LibraryPreviewResult> =>
      ipcRenderer.invoke(LIBRARY_IPC.PREVIEW_ASSET, input),
    materialize: (
      input: import('@nioma/protocol').LibraryMaterializeInput,
    ): Promise<import('@nioma/protocol').LibraryMaterializeResult> =>
      ipcRenderer.invoke(LIBRARY_IPC.MATERIALIZE, input),
    startRun: (input: {
      projectId: string
      taskId: string
      requestId: string
    }): Promise<import('@nioma/protocol').TaskRun> =>
      ipcRenderer.invoke(LIBRARY_IPC.START_RUN, input),
    finishRun: (input: {
      projectId: string
      taskId: string
      runId: string
      status: import('@nioma/protocol').TaskRunStatus
      sessionId?: string
      turnId?: string
      error?: string
    }): Promise<import('@nioma/protocol').TaskRun> =>
      ipcRenderer.invoke(LIBRARY_IPC.FINISH_RUN, input),
    /** main → renderer：任务库或模板发生变化（任一窗口改动或 Agent 工具）。 */
    onChanged: (listener: (payload: { projectId?: string }) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, payload: { projectId?: string }): void =>
        listener(payload ?? {})
      ipcRenderer.on(LIBRARY_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(LIBRARY_PUSH.CHANGED, handler)
      }
    },
  },
  session: {
    list: (): Promise<SessionInfo[]> => ipcRenderer.invoke(SESSION_IPC.LIST),
    create: (input?: SessionCreateInput): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.CREATE, input),
    /** 在当前分支里检索会话（不搜思维链与 diff 正文）。 */
    search: (input: {
      query: string
      projectId?: string
      mode?: 'agent' | 'chat'
      limit?: number
      perSessionLimit?: number
    }): Promise<SessionSearchResult> => ipcRenderer.invoke(SESSION_IPC.SEARCH, input),
    /** 导出为 Markdown / JSON，走系统保存对话框。 */
    export: (sessionId: string, format: 'markdown' | 'json'): Promise<SessionExportResult> =>
      ipcRenderer.invoke(SESSION_IPC.EXPORT, sessionId, format),
    /** 移除会话；需求分析的主会话连同名下子会话一并移除，返回真实移除的 id。 */
    remove: (id: string): Promise<SessionRemoveResult> =>
      ipcRenderer.invoke(SESSION_IPC.REMOVE, id),
    history: (sessionId: string): Promise<TurnRecord[]> =>
      ipcRenderer.invoke(SESSION_IPC.HISTORY, sessionId),
    historyPage: (input: SessionHistoryPageQuery): Promise<SessionHistoryPage | null> =>
      ipcRenderer.invoke(SESSION_IPC.HISTORY_PAGE, input),
    changeHistory: (sessionId: string): Promise<ChangeHistoryEntry[]> =>
      ipcRenderer.invoke(SESSION_IPC.CHANGE_HISTORY, sessionId),
    restoreCheckpoint: (
      sessionId: string,
      turnId: string,
      options?: RevertOptions,
    ): Promise<CheckpointRestoreResult> =>
      ipcRenderer.invoke(SESSION_IPC.RESTORE_CHECKPOINT, sessionId, turnId, options),
    /** 从某一轮把对话复制成新会话；源会话保持不变。 */
    fork: (input: SessionForkInput): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.FORK, input),
    /** 回退到某一轮之前：后续轮次进隐藏分支，下一轮输入从此处开新分支。 */
    rewind: (input: SessionRewindInput): Promise<SessionRewindResult> =>
      ipcRenderer.invoke(SESSION_IPC.REWIND, input),
    thinking: (sessionId: string, turnId: string): Promise<TurnThinking | null> =>
      ipcRenderer.invoke(SESSION_IPC.THINKING, sessionId, turnId),
    setChannel: (sessionId: string, channelId: string, modelId?: string): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_CHANNEL, sessionId, channelId, modelId),
    /** 绑定会话的 MCP 用法（关闭 / 自动 / 指定服务器），下一轮生效。 */
    setMcp: (sessionId: string, choice: McpSessionChoice): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_MCP, sessionId, choice),
    /** 对话显式指定的技能（强信号，非白名单）；仅 Agent 会话，下一轮生效。 */
    setSkillPins: (sessionId: string, names: string[]): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_SKILL_PINS, sessionId, names),
    /** 对话显式指定的插件 id（本会话生效）；仅 Agent 会话，下一轮生效。 */
    setPlugins: (sessionId: string, ids: string[]): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_PLUGINS, sessionId, ids),
    /** 读取通用会话工作目录内的文本文件（报告预览）。 */
    readWorkspaceFile: (sessionId: string, relativePath: string): Promise<{ path: string; text: string } | null> =>
      ipcRenderer.invoke(SESSION_IPC.READ_WORKSPACE_FILE, sessionId, relativePath),
    /** 列出通用会话工作目录内的文件（报告等产物入口）。 */
    listWorkspaceFiles: (sessionId: string): Promise<Array<{ path: string; size: number; modifiedAt: number }>> =>
      ipcRenderer.invoke(SESSION_IPC.LIST_WORKSPACE_FILES, sessionId),
    /** 打开通用会话的工作目录（主进程解析路径）。 */
    openWorkspace: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(SESSION_IPC.OPEN_WORKSPACE, sessionId),
    /** 通用会话的工具开关（auto / off）：仅 general + agent 会话，空闲时切换，下一轮生效。 */
    setTools: (sessionId: string, tools: 'auto' | 'off'): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_TOOLS, sessionId, tools),
    /** 会话级顾问：null 清除。 */
    setExpert: (sessionId: string, expertId: string | null): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_EXPERT, sessionId, expertId),
    /** 手动归档 / 取消归档会话；不改变最后一次活动时间。 */
    setArchived: (sessionId: string, archived: boolean): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_ARCHIVED, sessionId, archived),
    /** 星标 / 取消星标；纯标记，不影响顺序与归档。 */
    setStarred: (sessionId: string, starred: boolean): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_STARRED, sessionId, starred),
    /** 改会话显示名；只改标签，顺序与相对时间保持原样。 */
    rename: (sessionId: string, title: string): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.RENAME, sessionId, title),
    /** main → renderer：会话记录变了（本窗口、另一窗口或已配对手机）：改名 / 星标 / 归档。 */
    onUpdated: (listener: (session: SessionInfo) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, session: SessionInfo): void => listener(session)
      ipcRenderer.on(SESSION_PUSH.UPDATED, handler)
      return () => {
        ipcRenderer.off(SESSION_PUSH.UPDATED, handler)
      }
    },
    /** main → renderer：会话被移除（含级联子会话），带被移除的 id。 */
    onRemoved: (listener: (notice: { removed: string[] }) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, notice: { removed: string[] }): void =>
        listener(notice)
      ipcRenderer.on(SESSION_PUSH.REMOVED, handler)
      return () => {
        ipcRenderer.off(SESSION_PUSH.REMOVED, handler)
      }
    },
    revert: (
      sessionId: string,
      turnId: string,
      path: string,
      options?: RevertOptions,
    ): Promise<RevertResult> =>
      ipcRenderer.invoke(SESSION_IPC.REVERT, sessionId, turnId, path, options),
    revertPreview: (sessionId: string, turnId: string, path: string): Promise<RevertPreview> =>
      ipcRenderer.invoke(SESSION_IPC.REVERT_PREVIEW, sessionId, turnId, path),
    revertTurn: (
      sessionId: string,
      turnId: string,
      options?: RevertOptions,
    ): Promise<RevertTurnResult> =>
      ipcRenderer.invoke(SESSION_IPC.REVERT_TURN, sessionId, turnId, options),
    todos: {
      list: (sessionId: string): Promise<TodoItem[]> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_LIST, sessionId),
      add: (sessionId: string, text: string): Promise<TodoItem> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_ADD, sessionId, text),
      toggle: (sessionId: string, id: string): Promise<TodoItem> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_TOGGLE, sessionId, id),
      remove: (sessionId: string, id: string): Promise<void> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_REMOVE, sessionId, id),
      /** main → renderer：Agent 工具改动了待办（面板需要重新拉取）。 */
      onChanged: (listener: (notice: { sessionId: string }) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, notice: { sessionId: string }): void =>
          listener(notice)
        ipcRenderer.on(SESSION_PUSH.TODOS_CHANGED, handler)
        return () => {
          ipcRenderer.off(SESSION_PUSH.TODOS_CHANGED, handler)
        }
      },
    },
    tasks: {
      list: (sessionId: string): Promise<SessionTaskItem[]> =>
        ipcRenderer.invoke(SESSION_IPC.TASK_LIST, sessionId),
      plan: (sessionId: string, steps: string[]): Promise<SessionTaskItem[]> =>
        ipcRenderer.invoke(SESSION_IPC.TASK_PLAN, sessionId, steps),
      setStatus: (
        sessionId: string,
        id: string,
        status: SessionTaskStatus,
        blockReason?: string,
      ): Promise<SessionTaskItem> =>
        ipcRenderer.invoke(SESSION_IPC.TASK_SET_STATUS, sessionId, id, status, blockReason),
      clear: (sessionId: string): Promise<number> =>
        ipcRenderer.invoke(SESSION_IPC.TASK_CLEAR, sessionId),
      /** main → renderer：本会话步骤进度变了（Agent 工具或另一个窗口）。 */
      onProgress: (listener: (progress: SessionTaskProgress) => void): (() => void) => {
        const handler = (_event: IpcRendererEvent, progress: SessionTaskProgress): void =>
          listener(progress)
        ipcRenderer.on(SESSION_PUSH.TASK_PROGRESS, handler)
        return () => {
          ipcRenderer.off(SESSION_PUSH.TASK_PROGRESS, handler)
        }
      },
    },
  },
  projects: {
    list: (): Promise<ProjectInfo[]> => ipcRenderer.invoke(PROJECT_IPC.LIST),
    add: (): Promise<ProjectInfo | null> => ipcRenderer.invoke(PROJECT_IPC.ADD),
    /** 不选位置时的默认父目录（只读展示）。 */
    defaultParent: (): Promise<string> =>
      ipcRenderer.invoke(PROJECT_IPC.DEFAULT_PARENT),
    /** 「创建空白项目」第一步：选项目文件夹（原生目录选择框），取消返回 null。 */
    pickParent: (): Promise<ProjectParentPick | null> =>
      ipcRenderer.invoke(PROJECT_IPC.PICK_PARENT),
    /** 「创建空白项目」第二步：登记项目（带 token 直接用所选文件夹，不带则默认位置新建同名文件夹）。 */
    create: (input: ProjectCreateInput): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.CREATE, input),
    remove: (id: string): Promise<TerminalRemoveProjectResult> =>
      ipcRenderer.invoke(PROJECT_IPC.REMOVE, id),
    /** 在系统文件管理器里打开项目根目录。 */
    openInFileManager: (id: string): Promise<boolean> =>
      ipcRenderer.invoke(PROJECT_IPC.OPEN_IN_FILE_MANAGER, id),
    /** 替换项目的库技能引用列表（按名引用，不复制实体）。 */
    setSkillRefs: (id: string, names: string[]): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.SET_SKILL_REFS, id, names),
    setArchived: (id: string, archived: boolean): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.SET_ARCHIVED, id, archived),
    /** 改项目显示名；目录、授权与会话都不变，手机端下次同步后也看到新名称。 */
    rename: (id: string, name: string): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.RENAME, id, name),
    /** main → renderer：项目被改名（本窗口或已配对手机）。 */
    onRenamed: (listener: (project: ProjectInfo) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, project: ProjectInfo): void => listener(project)
      ipcRenderer.on(PROJECT_PUSH.RENAMED, handler)
      return () => {
        ipcRenderer.off(PROJECT_PUSH.RENAMED, handler)
      }
    },
    /** 校验待引用的外部路径，返回候选清单（不落盘）。 */
    inspectLinks: (id: string, paths: string[]): Promise<LinkedRootCandidate[]> =>
      ipcRenderer.invoke(PROJECT_IPC.INSPECT_LINKS, id, paths),
    /** 原生选择器选文件或文件夹作为引用候选；取消返回空数组。 */
    pickLinks: (id: string, kind: 'file' | 'dir'): Promise<LinkedRootCandidate[]> =>
      ipcRenderer.invoke(PROJECT_IPC.PICK_LINKS, id, kind),
    /** 用户确认后加入项目引用；mode=write 即人工授权读写。 */
    addLinks: (id: string, paths: string[], mode: LinkedRootMode): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.ADD_LINKS, id, paths, mode),
    /** 切换引用权限：只读 / 授权读写。 */
    setLinkMode: (id: string, linkId: string, mode: LinkedRootMode): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.SET_LINK_MODE, id, linkId, mode),
    /** 移除引用（不删除磁盘文件）。 */
    removeLink: (id: string, linkId: string): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.REMOVE_LINK, id, linkId),
    /** 重新绑定第一步：选项目目录（原生选择框），取消返回 null。 */
    pickWorkspace: (): Promise<ProjectParentPick | null> =>
      ipcRenderer.invoke(PROJECT_IPC.PICK_WORKSPACE),
    /** 在当前安装重新绑定项目根并授予只读/读写权限。 */
    rebindWorkspace: (
      id: string,
      input: { token?: string; useOriginal?: boolean; mode: LinkedRootMode },
    ): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.REBIND_WORKSPACE, id, input),
    /** 恢复后的外部引用逐项重新授权。 */
    authorizeLink: (id: string, linkId: string, mode: LinkedRootMode): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.AUTHORIZE_LINK, id, linkId, mode),
    /** 拒绝恢复后的外部引用（保留记录但不授予访问）。 */
    denyLink: (id: string, linkId: string): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.DENY_LINK, id, linkId),
  },
  /**
   * 后台备份/恢复任务（第二十五轮）。仅隔离实验测试入口在未打包 + isolated-test
   * 模式注册 handler；正式安装调用会被拒绝，不构成正式用户任务入口。
   */
  backupTask: {
    list: (): Promise<import('@nioma/protocol').BackupTaskSnapshot[]> =>
      ipcRenderer.invoke(BACKUP_TASK_IPC.LIST),
    status: (taskId: string): Promise<import('@nioma/protocol').BackupTaskSnapshot | null> =>
      ipcRenderer.invoke(BACKUP_TASK_IPC.STATUS, taskId),
    cancel: (taskId: string): Promise<import('@nioma/protocol').BackupTaskCancelOutcome> =>
      ipcRenderer.invoke(BACKUP_TASK_IPC.CANCEL, taskId),
    start: (
      input: import('@nioma/protocol').BackupTaskStartInput,
    ): Promise<import('@nioma/protocol').BackupTaskSnapshot> =>
      ipcRenderer.invoke(BACKUP_TASK_IPC.START, input),
    testKill: (taskId: string): Promise<boolean> =>
      ipcRenderer.invoke(BACKUP_TASK_IPC.TEST_KILL, taskId),
    testInfo: (taskId: string): Promise<import('@nioma/protocol').BackupTaskTestInfo | null> =>
      ipcRenderer.invoke(BACKUP_TASK_IPC.TEST_INFO, taskId),
    onEvent: (listener: (snapshot: import('@nioma/protocol').BackupTaskSnapshot) => void): (() => void) => {
      const handler = (
        _event: IpcRendererEvent,
        snapshot: import('@nioma/protocol').BackupTaskSnapshot,
      ): void => listener(snapshot)
      ipcRenderer.on(BACKUP_TASK_IPC.EVENT, handler)
      return () => {
        ipcRenderer.off(BACKUP_TASK_IPC.EVENT, handler)
      }
    },
  },
  /**
   * 数据与安全（第二十六轮）：状态/诊断/真实后台备份恢复/历史迁移。
   * 口令只经 IPC 传给主进程/后台 worker，不落盘、不写日志、不回传。
   */
  dataSecurity: {
    status: (): Promise<import('@nioma/protocol').DataSecurityStatus> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.STATUS),
    diagnostics: (): Promise<import('@nioma/protocol').DataSecurityDiagnostics> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.DIAGNOSTICS),
    pickBackupSave: (): Promise<string | null> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.PICK_BACKUP_SAVE),
    pickBackupOpen: (): Promise<string | null> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.PICK_BACKUP_OPEN),
    pickMigrationBackupSave: (): Promise<string | null> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_PICK_BACKUP_SAVE),
    backupStart: (
      input: import('@nioma/protocol').DataSecurityBackupStartInput,
    ): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.BACKUP_START, input),
    backupCancel: (taskId: string): Promise<import('@nioma/protocol').BackupTaskCancelOutcome> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.BACKUP_CANCEL, taskId),
    backupList: (): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot[]> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.BACKUP_LIST),
    inspectRestore: (
      input: import('@nioma/protocol').DataSecurityRestoreInspectInput,
    ): Promise<import('@nioma/protocol').DataSecurityInspection> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.RESTORE_INSPECT, input),
    restoreStart: (
      input: import('@nioma/protocol').DataSecurityRestoreStartInput,
    ): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.RESTORE_START, input),
    restoreCancel: (taskId: string): Promise<import('@nioma/protocol').BackupTaskCancelOutcome> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.RESTORE_CANCEL, taskId),
    migrationPreflight: (): Promise<import('@nioma/protocol').DataSecurityMigrationPreflight> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_PREFLIGHT),
    migrationStart: (
      input: import('@nioma/protocol').DataSecurityMigrationStartInput,
    ): Promise<import('@nioma/protocol').DataSecurityMigrationSummary | null> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_START, input),
    migrationResume: (
      input: import('@nioma/protocol').DataSecurityMigrationStartInput,
    ): Promise<import('@nioma/protocol').DataSecurityMigrationSummary | null> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_RESUME, input),
    migrationCancel: (): Promise<boolean> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_CANCEL),
    migrationRollback: (): Promise<import('@nioma/protocol').DataSecurityMigrationSummary> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_ROLLBACK),
    migrationRollbackPreview: (): Promise<import('@nioma/protocol').DataSecurityRollbackPreview> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_ROLLBACK_PREVIEW),
    migrationStatus: (): Promise<import('@nioma/protocol').DataSecurityMigrationSummary | null> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.MIGRATION_STATUS),
    cleanupLegacyPreflight: (): Promise<import('@nioma/protocol').DataSecurityCleanupPreflight> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.CLEANUP_PREFLIGHT),
    cleanupLegacy: (
      confirm: boolean,
    ): Promise<import('@nioma/protocol').DataSecurityCleanupResult> =>
      ipcRenderer.invoke(DATA_SECURITY_IPC.CLEANUP_LEGACY, confirm),
    onEvent: (
      listener: (event: import('@nioma/protocol').DataSecurityMigrationProgressEvent) => void,
    ): (() => void) => {
      const handler = (
        _event: IpcRendererEvent,
        payload: import('@nioma/protocol').DataSecurityMigrationProgressEvent,
      ): void => listener(payload)
      ipcRenderer.on(DATA_SECURITY_IPC.EVENT, handler)
      return () => {
        ipcRenderer.off(DATA_SECURITY_IPC.EVENT, handler)
      }
    },
  },
  storeRecovery: {
    status: (): Promise<StoreRecoveryStatus> => ipcRenderer.invoke(STORE_RECOVERY_IPC.STATUS),
    restoreBackup: (): Promise<StoreRecoveryStatus> =>
      ipcRenderer.invoke(STORE_RECOVERY_IPC.RESTORE_BACKUP),
    previewRebuild: (): Promise<StoreRebuildCandidate> =>
      ipcRenderer.invoke(STORE_RECOVERY_IPC.PREVIEW_REBUILD),
    applyRebuild: (): Promise<StoreRecoveryStatus> =>
      ipcRenderer.invoke(STORE_RECOVERY_IPC.APPLY_REBUILD),
    onChanged: (listener: () => void): (() => void) => {
      const handler = (): void => listener()
      ipcRenderer.on(STORE_RECOVERY_IPC.CHANGED, handler)
      return () => {
        ipcRenderer.off(STORE_RECOVERY_IPC.CHANGED, handler)
      }
    },
  },
  channels: {
    list: (): Promise<ChannelPublic[]> => ipcRenderer.invoke(CHANNEL_IPC.LIST),
    save: (input: ChannelInput): Promise<ChannelPublic> =>
      ipcRenderer.invoke(CHANNEL_IPC.SAVE, input),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(CHANNEL_IPC.DELETE, id),
    test: (id: string): Promise<ChannelTestResult> => ipcRenderer.invoke(CHANNEL_IPC.TEST, id),
    models: (input: ChannelModelsRequest): Promise<ChannelModelsResult> =>
      ipcRenderer.invoke(CHANNEL_IPC.MODELS, input),
  },
  credentials: {
    status: (): Promise<CredentialProtectionStatus> =>
      ipcRenderer.invoke(CREDENTIALS_IPC.STATUS),
    retry: (): Promise<CredentialProtectionStatus> => ipcRenderer.invoke(CREDENTIALS_IPC.RETRY),
    onChanged: (listener: (status: CredentialProtectionStatus) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, status: CredentialProtectionStatus): void =>
        listener(status)
      ipcRenderer.on(CREDENTIALS_IPC.CHANGED, handler)
      return () => {
        ipcRenderer.off(CREDENTIALS_IPC.CHANGED, handler)
      }
    },
  },
  memory: {
    /** 带 sessionId 时只返回该会话可见范围（全局 + 绑定项目 + 本会话）；省略为设置页的全量管理视图。 */
    list: (sessionId?: string): Promise<MemoryItem[]> => ipcRenderer.invoke(MEMORY_IPC.LIST, sessionId),
    add: (input: MemoryInput): Promise<MemoryItem> => ipcRenderer.invoke(MEMORY_IPC.ADD, input),
    update: (
      id: string,
      patch: Partial<
        Pick<
          MemoryItem,
          'text' | 'source' | 'confidence' | 'projectId' | 'legacyInferred' | 'disabled' | 'needsConfirmation'
        >
      > & { confirmed?: boolean },
      sessionId?: string,
    ): Promise<MemoryItem> => ipcRenderer.invoke(MEMORY_IPC.UPDATE, id, patch, sessionId),
    remove: (id: string, sessionId?: string): Promise<void> =>
      ipcRenderer.invoke(MEMORY_IPC.REMOVE, id, sessionId),
    /** 记忆功能总开关（禁用后停止注入与后台写入）。 */
    status: (): Promise<{ enabled: boolean }> => ipcRenderer.invoke(MEMORY_IPC.STATUS),
    setEnabled: (enabled: boolean): Promise<{ enabled: boolean }> =>
      ipcRenderer.invoke(MEMORY_IPC.SET_ENABLED, enabled),
    /** main → renderer：记忆发生变更（面板需要重新拉取）。 */
    onChanged: (listener: () => void): (() => void) => {
      const handler = (): void => listener()
      ipcRenderer.on(MEMORY_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(MEMORY_PUSH.CHANGED, handler)
      }
    },
  },
  analysis: {
    experts: {
      list: (): Promise<ExpertProfile[]> => ipcRenderer.invoke(EXPERT_IPC.LIST),
      save: (input: ExpertInput): Promise<ExpertProfile> =>
        ipcRenderer.invoke(EXPERT_IPC.SAVE, input),
      remove: (id: string): Promise<void> => ipcRenderer.invoke(EXPERT_IPC.REMOVE, id),
      /** 项目技术栈画像：推荐阵容时兼顾「项目实际用什么」。 */
      projectStack: (projectId: string): Promise<ProjectStack> =>
        ipcRenderer.invoke(EXPERT_IPC.PROJECT_STACK, projectId),
    },
    /** 创建一次分析：立即返回初始状态，专家评估在后台跑。 */
    create: (input: AnalysisCreateInput): Promise<AnalysisCreateResult> =>
      ipcRenderer.invoke(ANALYSIS_IPC.CREATE, input),
    state: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.STATE, sessionId),
    ask: (input: AnalysisAskInput): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.ASK, input),
    draftPlan: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.DRAFT_PLAN, sessionId),
    /** 让协调者列出待确认问题；只产问题、不生成计划。 */
    questions: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.QUESTIONS, sessionId),
    /** 续期：一期完成后追加下一期任务，生成新版本计划待确认。 */
    continuePlan: (sessionId: string, note: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.CONTINUE_PLAN, sessionId, note),
    /** 调整参与阵容（不触发新一轮评估）。 */
    setExperts: (sessionId: string, expertIds: string[]): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.SET_EXPERTS, sessionId, expertIds),
    /** 手动编辑一个计划任务：生成新版本，原审批失效。 */
    editTask: (input: AnalysisTaskEditInput): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.EDIT_TASK, input),
    /** 批量编辑：整组修改合成一个新版本，审批只失效一次。 */
    editTasks: (input: AnalysisTaskBatchEditInput): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.EDIT_TASKS, input),
    /** 读取宿主强制的执行预算（专家数、轮次、并发、超时、是否独立验收）。 */
    budget: (): Promise<AnalysisBudget> => ipcRenderer.invoke(ANALYSIS_IPC.BUDGET),
    /** 调整执行预算：越界值由主进程收进合法区间。 */
    setBudget: (patch: Partial<AnalysisBudget>): Promise<AnalysisBudget> =>
      ipcRenderer.invoke(ANALYSIS_IPC.SET_BUDGET, patch),
    approve: (sessionId: string, version: number, skippedTaskIds?: string[]): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.APPROVE, sessionId, version, skippedTaskIds ?? []),
    /** 撤销确认：回到待审批，计划与任务不变。 */
    revokeApproval: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.REVOKE_APPROVAL, sessionId),
    requestChanges: (sessionId: string, note: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.REQUEST_CHANGES, sessionId, note),
    cancel: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.CANCEL, sessionId),
    /** 暂停：当前波次跑完后停下。 */
    pause: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.PAUSE, sessionId),
    /** 继续：从暂停处接着派发剩余任务。 */
    resume: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.RESUME, sessionId),
    /** 确认验收：verifying → completed。 */
    acceptVerification: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.ACCEPT_VERIFICATION, sessionId),
    /** 开始实施：仅已确认的计划可用，派发执行子会话。 */
    startExecution: (sessionId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.START_EXECUTION, sessionId),
    /** 重试失败/阻塞任务；不传表示全部可重试项。 */
    retryTasks: (sessionId: string, taskIds?: string[]): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.RETRY_TASKS, sessionId, taskIds),
    /** 重派一位失败/超时的专家，不消耗讨论轮次。 */
    retryProposal: (sessionId: string, expertId: string): Promise<AnalysisState> =>
      ipcRenderer.invoke(ANALYSIS_IPC.RETRY_PROPOSAL, sessionId, expertId),
    /** 导出实施计划：走系统保存对话框，本地生成。 */
    exportMarkdown: (sessionId: string): Promise<SessionExportResult> =>
      ipcRenderer.invoke(ANALYSIS_IPC.EXPORT, sessionId),
    onChanged: (listener: (push: AnalysisChangedPush) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, push: AnalysisChangedPush): void => listener(push)
      ipcRenderer.on(ANALYSIS_PUSH.CHANGED, handler)
      return () => {
        ipcRenderer.off(ANALYSIS_PUSH.CHANGED, handler)
      }
    },
  },
  skills: {
    list: (): Promise<SkillInfo[]> => ipcRenderer.invoke(SKILL_IPC.LIST),
    /** 读文件 + 校验 + 冲突检查，返回预览；不落盘。 */
    importParse: (path: string): Promise<SkillImportPreview> =>
      ipcRenderer.invoke(SKILL_IPC.IMPORT_PARSE, path),
    /** 确认后安装：宿主重新读取校验 → 落盘建索引 → 可选全局启用与项目引用。 */
    importInstall: (input: SkillImportInstallInput): Promise<SkillInfo> =>
      ipcRenderer.invoke(SKILL_IPC.IMPORT_INSTALL, input),
    /** 只读详情：全文原文 + 元信息 + 资源清单（安装后审计）。 */
    detail: (name: string): Promise<SkillDetail> => ipcRenderer.invoke(SKILL_IPC.DETAIL, name),
    /** 只读资源内容：宿主在技能目录内读取（containment + 仅文本 + 限大小）。 */
    readResource: (name: string, resource: string): Promise<string> =>
      ipcRenderer.invoke(SKILL_IPC.READ_RESOURCE, name, resource),
    /** 用系统默认程序打开资源；路径由宿主解析，返回失败原因而非抛错。 */
    openResource: (name: string, resource: string): Promise<SkillOpenResourceResult> =>
      ipcRenderer.invoke(SKILL_IPC.OPEN_RESOURCE, name, resource),
    /** 全局启用开关（用户与内置技能均可开关；内置默认不启用）。 */
    setGlobal: (name: string, global: boolean): Promise<void> =>
      ipcRenderer.invoke(SKILL_IPC.SET_GLOBAL, name, global),
    /** 删除用户技能；清理索引与项目/会话引用。二次确认在渲染层。 */
    remove: (name: string): Promise<void> => ipcRenderer.invoke(SKILL_IPC.REMOVE, name),
    /** 编辑用户技能的分类/标签（只改库索引）。 */
    setMeta: (name: string, meta: SkillMetaInput): Promise<SkillInfo> =>
      ipcRenderer.invoke(SKILL_IPC.SET_META, name, meta),
  },
  plugins: {
    list: (): Promise<PluginSnapshot> => ipcRenderer.invoke(PLUGIN_IPC.LIST),
    get: (id: string): Promise<PluginDetail> => ipcRenderer.invoke(PLUGIN_IPC.GET, id),
    /** 解析源文件/目录并校验；不落盘。 */
    previewImport: (path: string): Promise<PluginImportPreview> =>
      ipcRenderer.invoke(PLUGIN_IPC.PREVIEW_IMPORT, path),
    /** 确认安装：宿主重新读取校验 → 落盘。 */
    install: (input: PluginInstallInput): Promise<PluginSnapshot> =>
      ipcRenderer.invoke(PLUGIN_IPC.INSTALL, input),
    /** 导出为 .nioma-plugin（走系统保存对话框，不含配置值与凭据）。 */
    exportPlugin: (id: string): Promise<PluginExportResult> =>
      ipcRenderer.invoke(PLUGIN_IPC.EXPORT, id),
    uninstall: (id: string): Promise<PluginSnapshot> =>
      ipcRenderer.invoke(PLUGIN_IPC.UNINSTALL, id),
    enable: (id: string): Promise<PluginSnapshot> => ipcRenderer.invoke(PLUGIN_IPC.ENABLE, id),
    disable: (id: string): Promise<PluginSnapshot> => ipcRenderer.invoke(PLUGIN_IPC.DISABLE, id),
    /** 项目级覆盖：enabled 为 null 表示清除覆盖、跟随全局。 */
    setProjectEnabled: (
      projectId: string,
      pluginId: string,
      enabled: boolean | null,
    ): Promise<PluginSnapshot> =>
      ipcRenderer.invoke(PLUGIN_IPC.SET_PROJECT_ENABLED, projectId, pluginId, enabled),
    getConfig: (id: string): Promise<PluginConfigState> =>
      ipcRenderer.invoke(PLUGIN_IPC.GET_CONFIG, id),
    updateConfig: (id: string, input: PluginConfigInput): Promise<PluginConfigState> =>
      ipcRenderer.invoke(PLUGIN_IPC.UPDATE_CONFIG, id, input),
    /** 选择本地插件开发目录；取消返回 null。 */
    pickDirectory: (): Promise<string | null> => ipcRenderer.invoke(PLUGIN_IPC.PICK_DIRECTORY),
    /** 项目里发现的插件目录（plugins/<slug>/）；只读发现，导入仍走 previewImport。 */
    discover: (): Promise<PluginDiscoveredSource[]> => ipcRenderer.invoke(PLUGIN_IPC.DISCOVER),
    /** 复制为自定义插件：白名单内容写到项目 plugins/<dir>/ 作为本地副本。 */
    cloneToProject: (input: PluginCloneInput): Promise<PluginCloneResult> =>
      ipcRenderer.invoke(PLUGIN_IPC.CLONE, input),
  },
  mcp: {
    list: (): Promise<McpServersSnapshot> => ipcRenderer.invoke(MCP_IPC.LIST),
    save: (config: McpServerConfig): Promise<McpServersSnapshot> =>
      ipcRenderer.invoke(MCP_IPC.SAVE, config),
    remove: (name: string): Promise<McpServersSnapshot> =>
      ipcRenderer.invoke(MCP_IPC.REMOVE, name),
    /** 从粘贴的 JSON 批量添加/覆盖服务器；格式与 mcp.json 的 mcpServers 相同。 */
    importJson: (text: string): Promise<McpServersSnapshot> =>
      ipcRenderer.invoke(MCP_IPC.IMPORT, text),
    /** 真实连接一次并列出工具；表单未保存也能测。 */
    test: (config: McpServerConfig): Promise<McpProbeResult> =>
      ipcRenderer.invoke(MCP_IPC.TEST, config),
  },
  ui: {
    /** 首帧之前解析好的偏好（主题 + 缩放 + 列宽 + 草稿 + 视图记忆），只读。 */
    bootstrap: (): UiBootstrap | undefined => bootstrap,
    get: (): Promise<UiPrefs> => ipcRenderer.invoke(UI_IPC.GET),
    set: (prefs: UiPrefs): Promise<UiPrefs> => ipcRenderer.invoke(UI_IPC.SET, prefs),
    /** 单个输入框草稿落盘；空文本删除这个桶。 */
    setDraft: (draftKey: string, text: string, files?: DraftFileRef[]): Promise<void> =>
      ipcRenderer.invoke(UI_IPC.SET_DRAFT, draftKey, text, files),
    /** 某个会话的阅读位置落盘；`null` 删除这条记录。 */
    setScroll: (sessionId: string, top: number | null): Promise<void> =>
      ipcRenderer.invoke(UI_IPC.SET_SCROLL, sessionId, top),
    /** 某个会话的阅读锚点（消息 id + 视口偏移）落盘；`null` 删除。 */
    setScrollAnchor: (
      sessionId: string,
      anchor: import('@nioma/protocol').ScrollAnchorRecord | null,
    ): Promise<void> => ipcRenderer.invoke(UI_IPC.SET_SCROLL_ANCHOR, sessionId, anchor),
    /** 主进程改了偏好（菜单栏 ⌘+ / ⌘-）后推送；返回取消订阅。 */
    onChanged: (listener: (prefs: UiPrefs) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, prefs: UiPrefs): void => listener(prefs)
      ipcRenderer.on(UI_IPC.CHANGED, handler)
      return () => {
        ipcRenderer.off(UI_IPC.CHANGED, handler)
      }
    },
    /** 菜单栏/快捷键触发的命令；返回取消订阅。 */
    onCommand: (listener: (id: ShortcutId) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, id: ShortcutId): void => listener(id)
      ipcRenderer.on(UI_IPC.COMMAND, handler)
      return () => {
        ipcRenderer.off(UI_IPC.COMMAND, handler)
      }
    },
    /** 关闭窗口：⇧⌘W 等显式关闭动作。 */
    closeWindow: (): Promise<void> => ipcRenderer.invoke(UI_IPC.CLOSE_WINDOW),
    /** ⌘Q 二次确认通过后请求退出应用。 */
    quit: (): Promise<void> => ipcRenderer.invoke(UI_IPC.QUIT),
    /** 录制快捷键期间临时摘掉菜单加速键，避免按键被别的命令抢走。 */
    setRecording: (active: boolean): Promise<void> =>
      ipcRenderer.invoke(UI_IPC.RECORDING, active),
  },
  notifications: {
    taskFinished: (status: 'done' | 'waiting' | 'failed' | 'stopped'): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.TASK_NOTIFICATION, status),
    test: (): Promise<{ ok: boolean; message: string }> =>
      ipcRenderer.invoke(IPC.TASK_NOTIFICATION, 'done', true),
  },
  shell: {
    /** 某会话的执行记录（打开面板时补历史）。 */
    history: (sessionId: string): Promise<ShellHistory> =>
      ipcRenderer.invoke(SHELL_IPC.HISTORY, sessionId),
    /** main → renderer：某条记录开始 / 追加输出 / 结束；返回取消订阅。 */
    onCommand: (listener: (push: ShellCommandPush) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, push: ShellCommandPush): void => listener(push)
      ipcRenderer.on(SHELL_PUSH.COMMAND, handler)
      return () => {
        ipcRenderer.off(SHELL_PUSH.COMMAND, handler)
      }
    },
  },
  page: {
    /** 上报页面视图布局：原生视图贴到这个矩形上（或隐藏）。 */
    setLayout: (layout: PageViewLayout): Promise<void> => ipcRenderer.invoke(PAGE_IPC.SET_LAYOUT, layout),
    /** 地址栏导航：URL 校验与 page_open 一致。 */
    navigate: (sessionId: string, url: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.NAVIGATE, sessionId, url),
    /** 刷新当前页面。 */
    reload: (sessionId: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.RELOAD, sessionId),
    /** 后退 / 前进 / 新建标签。 */
    back: (sessionId: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.BACK, sessionId),
    forward: (sessionId: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.FORWARD, sessionId),
    newTab: (sessionId: string): Promise<PageViewState> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.NEW_TAB, sessionId),
    /** 拉取某会话的当前页面状态（切会话时用）。 */
    state: (sessionId: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.STATE, sessionId),
    /** 切换到某个标签。 */
    selectTab: (sessionId: string, pageId: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.SELECT_TAB, sessionId, pageId),
    /** 关闭某个标签；返回该会话的新状态（全关则 null）。 */
    closeTab: (sessionId: string, pageId: string): Promise<PageViewState | null> =>
      ipcRenderer.invoke(PAGE_NAV_IPC.CLOSE_TAB, sessionId, pageId),
    /** 进入拾取模式：等用户点选一个元素；取消或超时返回 null。 */
    pick: (sessionId: string): Promise<PickedElement | null> => ipcRenderer.invoke(PAGE_PICK_IPC.PICK, sessionId),
    /** 按草稿列表重绘页面标注（空数组即清除）。 */
    setAnnotations: (
      sessionId: string,
      items: Array<{ selector: string; label: string; note?: string }>,
    ): Promise<number> => ipcRenderer.invoke(PAGE_PICK_IPC.SET_ANNOTATIONS, sessionId, items),
    /** 退出拾取模式。 */
    cancelPick: (sessionId: string): Promise<boolean> => ipcRenderer.invoke(PAGE_PICK_IPC.CANCEL, sessionId),
    /** main → renderer：页面地址/标题/加载状态变化；返回取消订阅。 */
    onState: (listener: (state: PageViewState) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, state: PageViewState): void => listener(state)
      ipcRenderer.on(PAGE_IPC.STATE, handler)
      return () => {
        ipcRenderer.off(PAGE_IPC.STATE, handler)
      }
    },
  },
  terminal: {
    profiles: (): Promise<TerminalProfilesResult> => ipcRenderer.invoke(TERMINAL_IPC.PROFILES),
    list: (projectId: string): Promise<TerminalInfo[]> =>
      ipcRenderer.invoke(TERMINAL_IPC.LIST, projectId),
    create: (input: TerminalCreate): Promise<TerminalInfo> =>
      ipcRenderer.invoke(TERMINAL_IPC.CREATE, input),
    start: (input: TerminalStartInput): Promise<TerminalStartResult> =>
      ipcRenderer.invoke(TERMINAL_IPC.START, input),
    write: (id: string, data: string): Promise<TerminalWriteResult> =>
      ipcRenderer.invoke(TERMINAL_IPC.WRITE, id, data),
    /** 单向、合并：主进程忽略隐藏导致的零尺寸与非法值。 */
    resize: (input: TerminalResizeInput): void => {
      ipcRenderer.send(TERMINAL_IPC.RESIZE, input.id, input.cols, input.rows)
    },
    /** 单向、累计确认：只确认已经收到的序号。 */
    ack: (input: TerminalAckInput): void => {
      ipcRenderer.send(TERMINAL_IPC.ACK, input.id, input.seq)
    },
    close: (id: string): Promise<TerminalCloseResult> =>
      ipcRenderer.invoke(TERMINAL_IPC.CLOSE, id),
    /** main → renderer：终端事件（已按标签保序投递）；返回取消订阅。 */
    onEvent: (listener: (event: TerminalEvent) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, event: TerminalEvent): void => listener(event)
      ipcRenderer.on(TERMINAL_IPC.EVENT, handler)
      return () => {
        ipcRenderer.off(TERMINAL_IPC.EVENT, handler)
      }
    },
    /** 回复主进程的定向确认请求（只返回决定；目标集合由主进程持有）。 */
    replyConfirm: (reply: TerminalConfirmReply): Promise<void> =>
      ipcRenderer.invoke(TERMINAL_IPC.CONFIRM_REPLY, reply),
    /** main → renderer：定向确认请求（关窗、退出、重载、移除项目）。 */
    onConfirmRequest: (listener: (request: TerminalConfirmRequest) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, request: TerminalConfirmRequest): void =>
        listener(request)
      ipcRenderer.on(TERMINAL_IPC.CONFIRM_REQUEST, handler)
      return () => {
        ipcRenderer.off(TERMINAL_IPC.CONFIRM_REQUEST, handler)
      }
    },
    /** main → renderer：协调流程结果（部分失败时提示重试入口）。 */
    /** 终端输入区获得/失去焦点：主进程据此让菜单加速键让位给终端。 */
    setFocused: (focused: boolean): void => {
      ipcRenderer.send(TERMINAL_IPC.FOCUS, focused)
    },
    onCoordinatorResult: (listener: (result: TerminalCoordinatorResult) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, result: TerminalCoordinatorResult): void =>
        listener(result)
      ipcRenderer.on(TERMINAL_IPC.COORDINATOR_RESULT, handler)
      return () => {
        ipcRenderer.off(TERMINAL_IPC.COORDINATOR_RESULT, handler)
      }
    },
  },
  clipboard: {
    write: (text: string): Promise<void> => ipcRenderer.invoke(CLIPBOARD_IPC.WRITE, text),
    read: (): Promise<string> => ipcRenderer.invoke(CLIPBOARD_IPC.READ),
  },
}

contextBridge.exposeInMainWorld('nioma', api)
