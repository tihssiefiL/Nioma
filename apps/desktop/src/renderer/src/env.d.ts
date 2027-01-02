/// <reference types="vite/client" />

import type {
  AgentSendResult,
  DirectoryGrantAnswer,
  DirectoryGrantInfo,
  DirectoryGrantPickResult,
  DirectoryGrantPreviewItem,
  ProjectHandoff,
  DirectoryGrantRequestView,
  DirectoryGrantSettled,
  AnalysisAskInput,
  AnalysisBudget,
  AnalysisChangedPush,
  AnalysisCreateInput,
  AnalysisCreateResult,
  AnalysisState,
  AnalysisTaskBatchEditInput,
  AnalysisTaskEditInput,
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
  ServicesSnapshot,
  ServiceStopInput,
  ServiceStopResult,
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
  McpServersSnapshot,
  McpSessionChoice,
  MemoryInput,
  MemoryItem,
  PickedElement,
  SelectedElementRequest,
  SelectionQuote,
  PageViewLayout,
  PageViewState,
  DiagnosticsReport,
  EnvironmentReport,
  TerminalLogSnapshot,
  UsageQuery,
  UsageSummary,
  UpdateCheckResult,
  UpdateDownloadPush,
  LinkedRootCandidate,
  LinkedRootMode,
  ProjectCreateInput,
  ProjectInfo,
  StoreRebuildCandidate,
  StoreRecoveryStatus,
  StoreHealth,
  ProjectParentPick,
  Schedule,
  ScheduleInput,
  ReferenceTreeEntry,
  RevertOptions,
  RevertPreview,
  RevertResult,
  RevertTurnResult,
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
  SessionTaskItem,
  SessionTaskProgress,
  SessionTaskStatus,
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
  ShortcutId,
  ShortcutState,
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
  UiPrefsPatch,
  RemoteConfigSnapshot,
  RemotePairingConfirmInput,
  WorkerAccessSnapshot,
  WorkerClient,
  WorkerConfigSnapshot,
  WorkerAuditEntry,
  WorkerPendingInteraction,
  WorkerProjectRequest,
  WorkerTaskEvent,
  WorkerTask,
} from '@nioma/protocol'

export {}

declare global {
  interface Window {
    nioma: {
      ping(): Promise<string>
      /** 运行平台（`process.platform`），渲染层据此选择文件管理器文案。 */
      platform: string
      runtimeState(): Promise<{ status: string; pid: number }>
      shortcutState(): Promise<ShortcutState>
      /** 项目转交的结构化记录（ProjectHandoff）：只读列出，写入只走宿主工具。 */
      handoffs: {
        list(sessionId: string): Promise<ProjectHandoff[]>
      }
      /** 会话级临时目录授权（P0-B1）。 */
      grants: {
        list(sessionId: string): Promise<DirectoryGrantInfo[]>
        pending(sessionId: string): Promise<DirectoryGrantRequestView[]>
        revoke(sessionId: string, id: string): Promise<boolean>
        pick(): Promise<DirectoryGrantPickResult>
        preview(
          roots: string[],
          mode: 'read' | 'write',
          confirmUnregisteredGit?: boolean,
        ): Promise<DirectoryGrantPreviewItem[]>
        respond(id: string, answer: DirectoryGrantAnswer): Promise<boolean>
        onRequested(listener: (request: DirectoryGrantRequestView) => void): () => void
        onSettled(listener: (notice: DirectoryGrantSettled) => void): () => void
        onChanged(listener: (notice: { sessionId: string }) => void): () => void
      }
      agent: {
        inspectPrompt?(sessionId: string, runId: string, index?: number): Promise<import('@nioma/protocol').PromptInspection>
        getExecutionTimeline?(
          sessionId: string,
          runId?: string,
          page?: { eventOffset?: number; eventLimit?: number },
        ): Promise<import('@nioma/protocol').ExecutionTimeline | null>
        getExecutionRecordStatus?(
          sessionId: string,
          runId: string,
        ): Promise<import('@nioma/protocol').ExecutionRecordStatus>
        listExecutionRecords?(
          query?: import('@nioma/protocol').ExecutionRecordQuery,
        ): Promise<import('@nioma/protocol').ExecutionRecordListResult>
        getExecutionRecordSettings?(): Promise<import('@nioma/protocol').ExecutionRecordSettings>
        setExecutionRecordSettings?(
          input: import('@nioma/protocol').ExecutionRecordSettingsPatch,
        ): Promise<import('@nioma/protocol').ExecutionRecordSettings>
        getExecutionRecordStats?(): Promise<import('@nioma/protocol').ExecutionRecordStats>
        cleanupExecutionRecords?(): Promise<{ expired: number; evicted: number; freedBytes: number; lastCleanupAt: number }>
        clearExecutionRecordBodies?(): Promise<{ cleared: number; freedBytes: number }>
        clearAllExecutionRecords?(): Promise<{ removed: number }>
        deleteExecutionRecord?(sessionId: string, runId: string): Promise<boolean>
        exportExecutionRecord?(
          sessionId: string,
          runId: string,
          options: import('@nioma/protocol').ExecutionRecordExportOptions,
        ): Promise<import('@nioma/protocol').ExecutionRecordExportResult>
        saveExecutionRecordExport?(
          sessionId: string,
          runId: string,
          options: import('@nioma/protocol').ExecutionRecordExportOptions,
        ): Promise<{ saved: boolean; path?: string }>
        getTimelineEvent?(
          sessionId: string,
          runId: string,
          eventId: string,
        ): Promise<import('@nioma/protocol').TimelineEventDetail | null>
        getTimelineRequest?(
          sessionId: string,
          runId: string,
          requestId: number,
          view?: import('@nioma/protocol').TimelineRequestView,
        ): Promise<import('@nioma/protocol').TimelineRequestDetail | null>
        getTimelineDiff?(
          sessionId: string,
          runId: string,
          fromRequestId: number,
          toRequestId: number,
        ): Promise<import('@nioma/protocol').TimelineRequestDiff>
        send(
          input: string,
          sessionId: string,
          referencedPaths?: string[],
          attachmentIds?: string[],
          selectedElements?: SelectedElementRequest[] | null,
          /** `#专家` 单轮引用：先咨询这位专家，再由主 Agent 实施。 */
          expertId?: string,
          /** 用户从对话中划词引用的原文（可多段），随本轮提示词注入。 */
          selectedQuotes?: SelectionQuote[],
          verification?: string[],
        ): Promise<AgentSendResult>
        /** 继续被 Provider 中断的轮次：同一会话新 runId，原失败轮次保留。 */
        continueTurn?(
          input: import('@nioma/protocol').AgentContinueInput,
        ): Promise<{ runId: string; fromTurnId: string }>
        /** 当前分支各中断轮次的恢复资格（主进程权威）。 */
        recoveryState?(
          sessionId: string,
        ): Promise<import('@nioma/protocol').TurnRecoveryState>
        /** 停止一个会话的运行（连带它的子会话）；不传则停全部。 */
        jobs(projectId: import('@nioma/protocol').TaskCenterScope): Promise<import('@nioma/protocol').ProjectJob[]>
        cancelJob(projectId: import('@nioma/protocol').TaskCenterScope, sessionId: string, id: string): Promise<void>
        steer(sessionId: string, runId: string, text: string): Promise<void>
        stop(sessionId?: string): Promise<void>
        /** Current context tokens/window for one session; no model call. */
        context(sessionId: string): Promise<{ context?: ContextUsage }>
        /** Ask the runtime to compact this session's history now. */
        compact(sessionId: string): Promise<{ accepted: boolean }>
        poll(
          ackBatchId?: number,
          clientId?: string,
        ): Promise<import('@nioma/protocol').RuntimeEventPollResult>
        /** 运行时事件队列统计（诊断/基准）：只读，不消费事件。 */
        queueStats(): Promise<import('@nioma/protocol').RuntimeEventQueueStats>
        /** Agent utilityProcess 资源与堆内存（诊断/基准）。 */
        resources(): Promise<import('@nioma/protocol').RuntimeResourceSnapshot>
        /** 刷新后恢复进行中轮次：快照经轮询队列以 run.snapshot 事件到达。 */
        recover(sessionId: string): Promise<void>
        pending(): Promise<InteractionRequest[]>
        /** 声明当前展示的交互：主进程只对该条计时，并回传全部待处理项的权威计时。 */
        activate?(
          interactionId: string,
        ): Promise<import('@nioma/protocol').InteractionActivationResult>
        /** 本会话仍然有效的“本会话”授权，供撤回列表读取。 */
        grants(sessionId: string): Promise<SessionGrant[]>
        /** 撤回一条授权；只影响后续询问，不回滚已执行的操作。 */
        revokeGrant(sessionId: string, signature: string): Promise<boolean>
        /** main → renderer：会话授权清单变化（手机或桌面切换全自动模式后）。 */
        onGrantsChanged(listener: (notice: { sessionId: string }) => void): () => void
        /** 开关完全自动模式；返回开关后的状态。 */
        setAutoMode(sessionId: string, enabled: boolean): Promise<boolean>
        /** 所有会话的排队快照（与手机追加共用同一队列，主进程唯一调度）。 */
        queues(): Promise<import('@nioma/protocol').TurnQueueSnapshot[]>
        /** 追加一条排队消息（增量操作，不与手机追加互相覆盖）。 */
        queueAppend(
          input: import('@nioma/protocol').TurnQueueAppendInput,
        ): Promise<import('@nioma/protocol').TurnQueueSnapshot>
        /** 暂停 / 继续某会话的排队（继续时带 resume）。 */
        queueSetPaused(
          input: import('@nioma/protocol').TurnQueueSetPausedInput,
        ): Promise<import('@nioma/protocol').TurnQueueSnapshot>
        /** 编辑某一条排队消息（按队列项 id）。 */
        queueEdit(
          input: import('@nioma/protocol').TurnQueueEditInput,
        ): Promise<import('@nioma/protocol').TurnQueueSnapshot>
        /** 上移某一条排队消息（按队列项 id 与目标位置）。 */
        queueMove(
          input: import('@nioma/protocol').TurnQueueMoveInput,
        ): Promise<import('@nioma/protocol').TurnQueueSnapshot>
        /** 移除某一条排队消息（按队列项 id）。 */
        queueRemove(
          input: import('@nioma/protocol').TurnQueueRemoveInput,
        ): Promise<import('@nioma/protocol').TurnQueueSnapshot>
        /** 清空某会话的排队（与停止当前轮次是两个动作）。 */
        queueClear(
          input: import('@nioma/protocol').TurnQueueClearInput,
        ): Promise<import('@nioma/protocol').TurnQueueSnapshot>
        /** 会话被删除 / 队列清空。 */
        queueDrop(sessionId: string): Promise<void>
        /** main → renderer：排队快照变化。 */
        onQueue(
          listener: (snapshot: import('@nioma/protocol').TurnQueueSnapshot) => void,
        ): () => void
        respond(
          interactionId: string,
          payload: {
            decision?: 'once' | 'session' | 'deny' | 'approve' | 'reject' | 'skip-session'
            feedback?: string
            answers?: string[][]
          },
        ): Promise<boolean>
      }
      files: {
        tree(projectId: string): Promise<FileNode[]>
        read(projectId: string, path: string): Promise<FilePreview>
        create(projectId: string, path: string): Promise<FilePreview>
        delete(projectId: string, path: string): Promise<boolean>
        import(projectId: string): Promise<string[]>
        importDir(projectId: string): Promise<string[]>
        importPaths(projectId: string, paths: string[]): Promise<string[]>
        /** 改相对路径：末段变即重命名，目录变即移动。 */
        move(projectId: string, from: string, to: string): Promise<string>
        /** 用系统默认程序打开项目内的文件。 */
        open(projectId: string, path: string): Promise<{ ok: boolean; message: string }>
        /** 在系统文件管理器中定位文件；目录直接打开。 */
        openInFileManager(projectId: string, path: string): Promise<void>
        /** HTML 文件的页面预览地址（`nioma-page://`，一次性 token）。 */
        pageUrl(projectId: string, path: string): Promise<string>
        getPathForFile(file: File): string
        /** 订阅项目目录的磁盘变更（返回取消订阅函数）。 */
        onChanged(listener: (notice: FileChangeNotice) => void): () => void
      }
      git: {
        overview(id: string): Promise<GitOverview>
        action(id: string, input: GitAction, expectedHead: string, branch: string): Promise<GitCommandResult>
        inspect(id: string, input: GitInspection): Promise<string>
        conflict(id: string, path: string): Promise<GitConflict>
        suggestMerge(id: string, path: string, revision: string): Promise<GitReviewResult>
        repositories(projectId: string): Promise<string[]>
        status(projectId: string): Promise<GitStatus>
        /** staged=true 看暂存区，否则看工作区。 */
        diff(projectId: string, path: string, staged: boolean): Promise<GitFileDiff>
        applyHunk(projectId: string, input: GitHunkInput): Promise<GitCommandResult>
        reviewStaged(projectId: string): Promise<GitReviewResult>
        stage(projectId: string, paths: string[]): Promise<GitCommandResult>
        unstage(projectId: string, paths: string[]): Promise<GitCommandResult>
        stageAll(projectId: string): Promise<GitCommandResult>
        unstageAll(projectId: string): Promise<GitCommandResult>
        /** 丢弃工作区改动；未跟踪文件会被删除。 */
        discard(projectId: string, path: string): Promise<GitCommandResult>
        commit(projectId: string, input: GitCommitInput): Promise<GitCommandResult>
        log(projectId: string, limit?: number, allBranches?: boolean): Promise<GitLogEntry[]>
        planSplit(projectId: string, useModel: boolean): Promise<GitSplitPlan>
        commitSplit(projectId: string, plan: GitSplitPlan): Promise<GitCommandResult>
        worktree(projectId: string, branch: string): Promise<ProjectInfo | null>
        commitDetail(projectId: string, hash: string): Promise<GitCommitDetail>
        branches(projectId: string): Promise<GitBranches>
        checkout(projectId: string, input: GitCheckoutInput): Promise<GitCommandResult>
        remotes(projectId: string): Promise<GitRemote[]>
        fetch(projectId: string): Promise<GitCommandResult>
        pull(projectId: string, input?: GitPullInput): Promise<GitCommandResult>
        push(projectId: string, input?: GitPushInput): Promise<GitCommandResult>
        init(projectId: string): Promise<GitStatus>
        /** 模型生成提交信息；不可用时回落本地模板并带 note。 */
        generateMessage(
          projectId: string,
          input?: GitGenerateMessageInput,
        ): Promise<GitMessageSuggestion>
        prefs(): Promise<GitPreferences>
        setPrefs(patch: Partial<GitPreferences>): Promise<GitPreferences>
      }
      gitDrafts: {
        /** 同步读取主进程保存的提交信息草稿（首帧恢复）。 */
        getAll(): Record<string, unknown>
        /** 写入/删除一个项目的草稿；null 表示删除。 */
        set(projectId: string, draft: unknown): void
      }
      attachments: {
        pick(sessionId: string): Promise<AttachmentInfo[]>
        createText(sessionId: string, text: string): Promise<AttachmentInfo>
        createImage(
          sessionId: string,
          data: string,
          name?: string,
          mimeType?: string,
        ): Promise<AttachmentInfo>
        /** 从系统剪贴板读图并归一化为 PNG；剪贴板不是图片时返回 null。 */
        createClipboardImage(sessionId: string, name?: string): Promise<AttachmentInfo | null>
        /** 导入系统剪贴板里复制的本地文件。 */
        createClipboardFiles(sessionId: string): Promise<AttachmentInfo[]>
        createFile(
          sessionId: string,
          data: string,
          name?: string,
          mimeType?: string,
        ): Promise<AttachmentInfo>
        list(sessionId: string): Promise<AttachmentInfo[]>
        preview(sessionId: string, attachmentId: string): Promise<AttachmentPreview>
        remove(sessionId: string, attachmentId: string): Promise<void>
        generatedTree(sessionId: string): Promise<FileNode[]>
        /** 会话生成目录的绝对根路径；用于把改动绝对路径归类成生成文件预览。 */
        generatedRoot(sessionId: string): Promise<string>
        readGenerated(sessionId: string, path: string): Promise<FilePreview>
        removeGenerated(sessionId: string, path: string): Promise<void>
        /** 把项目文件拷进会话附件（「添加到对话」）。 */
        importProjectFile(
          sessionId: string,
          projectId: string,
          path: string,
        ): Promise<AttachmentInfo[]>
        /** 用系统默认程序打开附件 / Agent 生成的临时文件。 */
        open(sessionId: string, attachmentId: string): Promise<void>
        openGenerated(sessionId: string, path: string): Promise<void>
        /** 在系统文件管理器中定位附件 / 生成文件；目录直接打开。 */
        openInFileManager(sessionId: string, attachmentId: string): Promise<void>
        openGeneratedInFileManager(sessionId: string, path: string): Promise<void>
        /** 生成文件里的 HTML：页面预览地址（`nioma-page://`，一次性 token）。 */
        pageUrl(sessionId: string, path: string): Promise<string>
      }
      references: {
        list(sessionId: string): Promise<SessionReference[]>
        pick(sessionId: string): Promise<SessionReference[]>
        addPaths(sessionId: string, paths: string[]): Promise<SessionReference[]>
        remove(sessionId: string, referenceId: string): Promise<SessionReference[]>
        tree(sessionId: string, referenceId: string, subPath?: string): Promise<ReferenceTreeEntry[]>
        preview(sessionId: string, referenceId: string, subPath?: string): Promise<FilePreview>
        /** 在系统文件管理器中定位引用路径；目录直接打开。 */
        openInFileManager(
          sessionId: string,
          referenceId: string,
          subPath?: string,
        ): Promise<void>
      }
      disk: {
        scan(): Promise<import("@nioma/protocol").DiskReport>
        open(id: string): Promise<boolean>
        reveal(id: string): Promise<boolean>
        trash(ids: string[]): Promise<import('@nioma/protocol').DiskTrashResult>
        undo(id: string): Promise<number>
        openTrash(): Promise<void>
      }
      usage: {
        /** 读取用量统计快照（只读聚合，主进程计算）。 */
        summary(query: UsageQuery): Promise<UsageSummary>
      }
      diagnostics: {
        resources(since: number): Promise<import('@nioma/protocol').ResourceHistory>
        exportResources(): Promise<boolean>
        logs(): Promise<TerminalLogSnapshot>
        openLogs(): Promise<void>
        exportLogs(code: string): Promise<boolean>
        environment(): Promise<EnvironmentReport>
        rendererCpu(): Promise<number | null>
        reportRendererStats(stats: Omit<import('@nioma/protocol').DiagnosticsRendererStats, 'updatedAt'>): Promise<boolean>
        get(): Promise<DiagnosticsReport>
        copy(): Promise<boolean>
        export(): Promise<{ saved: boolean; path?: string }>
        exportSnapshot(): Promise<{ saved: boolean; path?: string }>
      }
      services: {
        /** 当前启动的服务与监听端口（Agent 会话、内置终端与外部程序，外部不可停止）。 */
        list(): Promise<ServicesSnapshot>
        /** 停止一个服务：主进程重新校验归属后结束对应进程（组）。 */
        stop(input: ServiceStopInput): Promise<ServiceStopResult>
      }
      piSdk(request: import('@nioma/protocol').PiRequest): Promise<import('@nioma/protocol').PiStatus>
      update: {
        check(): Promise<UpdateCheckResult>
        open(url: string): Promise<boolean>
        download(url: string, assetName: string): Promise<string | null>
        reveal(path: string): Promise<boolean>
        openDownloads(): Promise<boolean>
        onPush(listener: (push: UpdateDownloadPush) => void): () => void
      }
      schedule: {
        pickDirectory(): Promise<string | null>
        list(): Promise<Schedule[]>
        create(input: ScheduleInput): Promise<Schedule>
        update(id: string, patch: Partial<ScheduleInput> & { enabled?: boolean }): Promise<Schedule>
        remove(id: string): Promise<void>
        runNow(id: string): Promise<ScheduleRunNowResult>
        /** 定时触发不经过渲染层，列表靠这条推送刷新。 */
        onChanged(listener: () => void): () => void
      }
      worker: {
        status(): Promise<WorkerConfigSnapshot>
        saveConfig(config: unknown): Promise<WorkerConfigSnapshot>
        createClient(kind: string, name?: string): Promise<{ client: WorkerClient; token: string }>
        revokeClient(clientId: string): Promise<boolean>
        regenerateToken(clientId: string): Promise<{ client: WorkerClient; token: string } | null>
        listTasks(): Promise<WorkerTask[]>
        getTask(taskId: string): Promise<WorkerTask>
        cancelTask(taskId: string): Promise<WorkerTask>
        retryTask(taskId: string): Promise<WorkerTask>
        pauseTask(taskId: string): Promise<WorkerTask>
        resumeTask(taskId: string): Promise<WorkerTask>
        setClientPermissions(
          clientId: string,
          patch: { permissions?: string[]; projectIds?: string[]; allowOrdinarySessions?: boolean },
        ): Promise<WorkerClient>
        listAudit(filter?: { clientId?: string; action?: string; result?: string; limit?: number }): Promise<WorkerAuditEntry[]>
        listEvents(filter?: { taskId?: string; limit?: number }): Promise<WorkerTaskEvent[]>
        listInteractions(): Promise<WorkerPendingInteraction[]>
        listProjectRequests(): Promise<WorkerProjectRequest[]>
        decideProjectRequest(requestId: string, approve: boolean): Promise<WorkerProjectRequest>
        onAccess(listener: (snapshot: WorkerAccessSnapshot) => void): () => void
        onChanged(listener: () => void): () => void
      }
      remote: {
        status(): Promise<RemoteConfigSnapshot>
        saveConfig(config: unknown): Promise<RemoteConfigSnapshot>
        startPairing(): Promise<RemoteConfigSnapshot>
        cancelPairing(): Promise<RemoteConfigSnapshot>
        confirmPairing(input: RemotePairingConfirmInput): Promise<RemoteConfigSnapshot>
        revokeDevice(deviceId: string): Promise<RemoteConfigSnapshot>
        renameDevice(deviceId: string, name: string): Promise<RemoteConfigSnapshot>
        onChanged(listener: () => void): () => void
      }
      session: {
        list(): Promise<SessionInfo[]>
        create(input?: SessionCreateInput): Promise<SessionInfo>
        /** 在当前分支里检索：不搜思维链、diff 全文与附件内容。 */
        search(input: {
          query: string
          projectId?: string
          mode?: 'agent' | 'chat'
          limit?: number
          perSessionLimit?: number
        }): Promise<SessionSearchResult>
        /** 导出为 Markdown / JSON，走系统保存对话框；取消时 saved=false。 */
        export(sessionId: string, format: 'markdown' | 'json'): Promise<SessionExportResult>
        /** 移除会话；需求分析的主会话会连同名下子会话一起移除。 */
        remove(id: string): Promise<SessionRemoveResult>
        history(sessionId: string): Promise<TurnRecord[]>
        historyPage(input: import('@nioma/protocol').SessionHistoryPageQuery): Promise<import('@nioma/protocol').SessionHistoryPage | null>
        changeHistory(sessionId: string): Promise<ChangeHistoryEntry[]>
        restoreCheckpoint(
          sessionId: string,
          turnId: string,
          options?: RevertOptions,
        ): Promise<CheckpointRestoreResult>
        /** 从某一轮把对话复制成新会话；源会话保持不变。 */
        fork(input: SessionForkInput): Promise<SessionInfo>
        /** 回退到某一轮之前：后续轮次进隐藏分支，下一轮输入从此处开新分支。 */
        rewind(input: SessionRewindInput): Promise<SessionRewindResult>
        thinking(sessionId: string, turnId: string): Promise<TurnThinking | null>
        setChannel(sessionId: string, channelId: string, modelId?: string): Promise<SessionInfo>
        /** 会话的 MCP 用法（关闭 / 自动 / 指定服务器）；下一轮生效。 */
        setMcp(sessionId: string, choice: McpSessionChoice): Promise<SessionInfo>
        /** 对话显式指定的技能（强信号，非白名单）；仅 Agent 会话，下一轮生效。 */
        setSkillPins(sessionId: string, names: string[]): Promise<SessionInfo>
        /** 对话显式指定的插件 id（本会话生效）；仅 Agent 会话，下一轮生效。 */
        setPlugins(sessionId: string, ids: string[]): Promise<SessionInfo>
        /** 通用会话的工具开关（auto / off）：仅 general + agent 会话，空闲时切换，下一轮生效。 */
        setTools(sessionId: string, tools: 'auto' | 'off'): Promise<SessionInfo>
        openWorkspace(sessionId: string): Promise<boolean>
        readWorkspaceFile(sessionId: string, relativePath: string): Promise<{ path: string; text: string } | null>
        listWorkspaceFiles(sessionId: string): Promise<Array<{ path: string; size: number; modifiedAt: number }>>
        /** 会话级顾问：null 清除。 */
        setExpert(sessionId: string, expertId: string | null): Promise<SessionInfo>
        /** 手动归档 / 取消归档会话；不改变最后一次活动时间。 */
        setArchived(sessionId: string, archived: boolean): Promise<SessionInfo>
        /** 星标 / 取消星标；纯标记，不影响顺序与归档。 */
        setStarred(sessionId: string, starred: boolean): Promise<SessionInfo>
        /** 改会话显示名；只改标签，不影响顺序与归档。 */
        rename(sessionId: string, title: string): Promise<SessionInfo>
        /** 会话记录变了（改名 / 星标 / 归档，本窗口、另一窗口或已配对手机）。 */
        onUpdated(listener: (session: SessionInfo) => void): () => void
        /** 会话被移除（含级联子会话），带被移除的 id。 */
        onRemoved(listener: (notice: { removed: string[] }) => void): () => void
        revert(
          sessionId: string,
          turnId: string,
          path: string,
          options?: RevertOptions,
        ): Promise<RevertResult>
        revertPreview(sessionId: string, turnId: string, path: string): Promise<RevertPreview>
        revertTurn(
          sessionId: string,
          turnId: string,
          options?: RevertOptions,
        ): Promise<RevertTurnResult>
        todos: {
          list(sessionId: string): Promise<TodoItem[]>
          add(sessionId: string, text: string): Promise<TodoItem>
          toggle(sessionId: string, id: string): Promise<TodoItem>
          remove(sessionId: string, id: string): Promise<void>
          onChanged(listener: (notice: { sessionId: string }) => void): () => void
        }
        tasks: {
          list(sessionId: string): Promise<SessionTaskItem[]>
          plan(sessionId: string, steps: string[]): Promise<SessionTaskItem[]>
          setStatus(
            sessionId: string,
            id: string,
            status: SessionTaskStatus,
            blockReason?: string,
          ): Promise<SessionTaskItem>
          clear(sessionId: string): Promise<number>
          onProgress(listener: (progress: SessionTaskProgress) => void): () => void
        }
      }
          library: {
            list(input: import('@nioma/protocol').LibraryListInput): Promise<import('@nioma/protocol').LibraryEntrySummary[]>
            get(input: {
              kind: import('@nioma/protocol').LibraryEntryKind
              scope: import('@nioma/protocol').LibraryScopeKind
              projectId?: string
              id: string
            }): Promise<import('@nioma/protocol').LibraryEntry>
            save(input: import('@nioma/protocol').LibrarySaveInput): Promise<import('@nioma/protocol').LibraryEntry>
            remove(input: {
              kind: import('@nioma/protocol').LibraryEntryKind
              scope: import('@nioma/protocol').LibraryScopeKind
              projectId?: string
              id: string
            }): Promise<void>
            restore(input: { projectId: string; id: string }): Promise<import('@nioma/protocol').LibraryEntry>
            setPinned(input: {
              kind: import('@nioma/protocol').LibraryEntryKind
              scope: import('@nioma/protocol').LibraryScopeKind
              projectId?: string
              id: string
              pinned: boolean
            }): Promise<void>
            setDone(input: { projectId: string; id: string; done: boolean }): Promise<import('@nioma/protocol').LibraryEntry>
            reorder(input: { projectId: string; ids: string[] }): Promise<void>
            previewAsset(input: import('@nioma/protocol').LibraryPreviewInput): Promise<import('@nioma/protocol').LibraryPreviewResult>
            materialize(input: import('@nioma/protocol').LibraryMaterializeInput): Promise<import('@nioma/protocol').LibraryMaterializeResult>
            startRun(input: { projectId: string; taskId: string; requestId: string }): Promise<import('@nioma/protocol').TaskRun>
            finishRun(input: {
              projectId: string
              taskId: string
              runId: string
              status: import('@nioma/protocol').TaskRunStatus
              sessionId?: string
              turnId?: string
              error?: string
            }): Promise<import('@nioma/protocol').TaskRun>
            onChanged(listener: (payload: { projectId?: string }) => void): () => void
          }
      projects: {
        list(): Promise<ProjectInfo[]>
        /** 从已有文件夹创建：原生目录选择框，取消返回 null。 */
        add(): Promise<ProjectInfo | null>
        /** 「创建空白项目」第一步：选项目文件夹，只回传展示路径与一次性 token。 */
        pickParent(): Promise<ProjectParentPick | null>
        /** 不选位置时的默认父目录（只读展示）。 */
        defaultParent(): Promise<string>
        /** 「创建空白项目」第二步：登记项目；带 token 时直接用所选文件夹，不带则用默认位置新建同名文件夹。 */
        create(input: ProjectCreateInput): Promise<ProjectInfo>
        remove(id: string): Promise<TerminalRemoveProjectResult>
        /** 在系统文件管理器里打开项目根目录。 */
        openInFileManager(id: string): Promise<boolean>
        /** 替换项目的库技能引用列表（按名引用，不复制实体）。 */
        setSkillRefs(id: string, names: string[]): Promise<ProjectInfo>
        setArchived(id: string, archived: boolean): Promise<ProjectInfo>
        /** 改项目显示名；只改名字，目录、授权与会话不变。 */
        rename(id: string, name: string): Promise<ProjectInfo>
        /** 项目被改名（本窗口或已配对手机）：更新后的项目记录。 */
        onRenamed(listener: (project: ProjectInfo) => void): () => void
        /** 校验待引用的外部路径，返回候选清单（不落盘）。 */
        inspectLinks(id: string, paths: string[]): Promise<LinkedRootCandidate[]>
        /** 原生选择器选文件或文件夹作为引用候选；取消返回空数组。 */
        pickLinks(id: string, kind: 'file' | 'dir'): Promise<LinkedRootCandidate[]>
        /** 用户确认后加入项目引用；mode=write 即人工授权读写。 */
        addLinks(id: string, paths: string[], mode: LinkedRootMode): Promise<ProjectInfo>
        /** 切换引用权限：只读 / 授权读写。 */
        setLinkMode(id: string, linkId: string, mode: LinkedRootMode): Promise<ProjectInfo>
        /** 移除引用（不删除磁盘文件）。 */
        removeLink(id: string, linkId: string): Promise<ProjectInfo>
        /** 重新绑定第一步：选项目目录（原生选择框），取消返回 null。 */
        pickWorkspace(): Promise<ProjectParentPick | null>
        /** 在当前安装重新绑定项目根并授予只读/读写权限。 */
        rebindWorkspace(
          id: string,
          input: { token?: string; useOriginal?: boolean; mode: LinkedRootMode },
        ): Promise<ProjectInfo>
        /** 恢复后的外部引用逐项重新授权。 */
        authorizeLink(id: string, linkId: string, mode: LinkedRootMode): Promise<ProjectInfo>
        /** 拒绝恢复后的外部引用（保留记录但不授予访问）。 */
        denyLink(id: string, linkId: string): Promise<ProjectInfo>
      }
      backupTask: {
        list(): Promise<import('@nioma/protocol').BackupTaskSnapshot[]>
        status(taskId: string): Promise<import('@nioma/protocol').BackupTaskSnapshot | null>
        cancel(taskId: string): Promise<import('@nioma/protocol').BackupTaskCancelOutcome>
        start(input: import('@nioma/protocol').BackupTaskStartInput): Promise<import('@nioma/protocol').BackupTaskSnapshot>
        testKill(taskId: string): Promise<boolean>
        testInfo(taskId: string): Promise<import('@nioma/protocol').BackupTaskTestInfo | null>
        onEvent(listener: (snapshot: import('@nioma/protocol').BackupTaskSnapshot) => void): () => void
      }
      dataSecurity: {
      status(): Promise<import('@nioma/protocol').DataSecurityStatus>
      diagnostics(): Promise<import('@nioma/protocol').DataSecurityDiagnostics>
      pickBackupSave(): Promise<string | null>
      pickBackupOpen(): Promise<string | null>
      pickMigrationBackupSave(): Promise<string | null>
      backupStart(
        input: import('@nioma/protocol').DataSecurityBackupStartInput,
      ): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot>
      backupCancel(
        taskId: string,
      ): Promise<import('@nioma/protocol').BackupTaskCancelOutcome>
      backupList(): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot[]>
      inspectRestore(
        input: import('@nioma/protocol').DataSecurityRestoreInspectInput,
      ): Promise<import('@nioma/protocol').DataSecurityInspection>
      restoreStart(
        input: import('@nioma/protocol').DataSecurityRestoreStartInput,
      ): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot>
      restoreCancel(
        taskId: string,
      ): Promise<import('@nioma/protocol').BackupTaskCancelOutcome>
      migrationPreflight(): Promise<import('@nioma/protocol').DataSecurityMigrationPreflight>
      migrationStart(
        input: import('@nioma/protocol').DataSecurityMigrationStartInput,
      ): Promise<import('@nioma/protocol').DataSecurityMigrationSummary | null>
      migrationResume(
        input: import('@nioma/protocol').DataSecurityMigrationStartInput,
      ): Promise<import('@nioma/protocol').DataSecurityMigrationSummary | null>
      migrationCancel(): Promise<boolean>
      migrationRollback(): Promise<import('@nioma/protocol').DataSecurityMigrationSummary>
      migrationRollbackPreview(): Promise<import('@nioma/protocol').DataSecurityRollbackPreview>
      migrationStatus(): Promise<import('@nioma/protocol').DataSecurityMigrationSummary | null>
      cleanupLegacyPreflight(): Promise<import('@nioma/protocol').DataSecurityCleanupPreflight>
      cleanupLegacy(
        confirm: boolean,
      ): Promise<import('@nioma/protocol').DataSecurityCleanupResult>
      onEvent(
        listener: (event: import('@nioma/protocol').DataSecurityMigrationProgressEvent) => void,
      ): () => void
    }
    storeRecovery: {
        status(): Promise<StoreRecoveryStatus>
        restoreBackup(): Promise<StoreRecoveryStatus>
        previewRebuild(): Promise<StoreRebuildCandidate>
        applyRebuild(): Promise<StoreRecoveryStatus>
        onChanged(listener: () => void): () => void
      }
      channels: {
        list(): Promise<ChannelPublic[]>
        save(input: ChannelInput): Promise<ChannelPublic>
        remove(id: string): Promise<void>
        test(id: string): Promise<ChannelTestResult>
        /** Ask the endpoint for its model list (falls back to presets). */
        models(input: ChannelModelsRequest): Promise<ChannelModelsResult>
      }
      credentials: {
        status(): Promise<CredentialProtectionStatus>
        /** 重新探测系统保护、解锁密钥并继续未完成的迁移 / 清理。 */
        retry(): Promise<CredentialProtectionStatus>
        onChanged(listener: (status: CredentialProtectionStatus) => void): () => void
      }
      memory: {
        list(sessionId?: string): Promise<MemoryItem[]>
        add(input: MemoryInput): Promise<MemoryItem>
        update(
          id: string,
          patch: Partial<
            Pick<
              MemoryItem,
              'text' | 'source' | 'confidence' | 'projectId' | 'legacyInferred' | 'disabled' | 'needsConfirmation'
            >
          > & { confirmed?: boolean },
          sessionId?: string,
        ): Promise<MemoryItem>
        remove(id: string, sessionId?: string): Promise<void>
        status(): Promise<{ enabled: boolean }>
        setEnabled(enabled: boolean): Promise<{ enabled: boolean }>
        onChanged(listener: () => void): () => void
      }
      analysis: {
        experts: {
          list(): Promise<ExpertProfile[]>
          save(input: ExpertInput): Promise<ExpertProfile>
          remove(id: string): Promise<void>
          /** 项目技术栈画像：推荐阵容时兼顾「项目实际用什么」。 */
          projectStack(projectId: string): Promise<ProjectStack>
        }
        /** 创建一次分析：立即返回初始状态，专家评估在后台跑。 */
        create(input: AnalysisCreateInput): Promise<AnalysisCreateResult>
        state(sessionId: string): Promise<AnalysisState>
        ask(input: AnalysisAskInput): Promise<AnalysisState>
        draftPlan(sessionId: string): Promise<AnalysisState>
        /** 让协调者列出待确认问题；只产问题、不生成计划。 */
        questions(sessionId: string): Promise<AnalysisState>
        /** 续期：一期完成后追加下一期任务，生成新版本计划待确认。 */
        continuePlan(sessionId: string, note: string): Promise<AnalysisState>
        /** 调整参与阵容（不触发新一轮评估）。 */
        setExperts(sessionId: string, expertIds: string[]): Promise<AnalysisState>
        /** 手动编辑一个计划任务：生成新版本，原审批失效。 */
        editTask(input: AnalysisTaskEditInput): Promise<AnalysisState>
        /** 批量编辑：整组修改合成一个新版本，审批只失效一次。 */
        editTasks(input: AnalysisTaskBatchEditInput): Promise<AnalysisState>
        /** 读取宿主强制的执行预算。 */
        budget(): Promise<AnalysisBudget>
        /** 调整执行预算：越界值由主进程收进合法区间。 */
        setBudget(patch: Partial<AnalysisBudget>): Promise<AnalysisBudget>
        /** 确认计划：必须与当前版本号一致，模型调不到这个入口。 */
        approve(
          sessionId: string,
          version: number,
          skippedTaskIds?: string[],
        ): Promise<AnalysisState>
        /** 撤销确认：回到待审批，计划与任务不变。 */
        revokeApproval(sessionId: string): Promise<AnalysisState>
        requestChanges(sessionId: string, note: string): Promise<AnalysisState>
        cancel(sessionId: string): Promise<AnalysisState>
        /** 暂停：当前波次跑完后停下。 */
        pause(sessionId: string): Promise<AnalysisState>
        /** 继续：从暂停处接着派发剩余任务。 */
        resume(sessionId: string): Promise<AnalysisState>
        /** 确认验收：verifying → completed。 */
        acceptVerification(sessionId: string): Promise<AnalysisState>
        /** 开始实施：仅已确认的计划可用。 */
        startExecution(sessionId: string): Promise<AnalysisState>
        /** 重试失败/阻塞任务；不传表示全部可重试项。 */
        retryTasks(sessionId: string, taskIds?: string[]): Promise<AnalysisState>
        /** 重派一位失败/超时的专家，不消耗讨论轮次。 */
        retryProposal(sessionId: string, expertId: string): Promise<AnalysisState>
        exportMarkdown(sessionId: string): Promise<SessionExportResult>
        /** 阶段变化（含后台评估完成）；只推信号，界面重拉 state。 */
        onChanged(listener: (push: AnalysisChangedPush) => void): () => void
      }
      skills: {
        list(): Promise<SkillInfo[]>
        /** 读文件 + 校验 + 冲突检查，返回预览；不落盘。 */
        importParse(path: string): Promise<SkillImportPreview>
        /** 确认后安装：宿主重新读取校验 → 落盘建索引 → 可选全局启用与项目引用。 */
        importInstall(input: SkillImportInstallInput): Promise<SkillInfo>
        /** 只读详情：全文原文（含 frontmatter）+ 渲染正文 + 元信息 + 资源清单。 */
        detail(name: string): Promise<SkillDetail>
        /** 只读资源内容：宿主在技能目录内读取（containment + 仅文本 + 限大小）。 */
        readResource(name: string, resource: string): Promise<string>
        /** 用系统默认程序打开资源；路径由宿主解析，失败返回原因而不抛错。 */
        openResource(name: string, resource: string): Promise<SkillOpenResourceResult>
        /** 全局启用开关（用户与内置技能均可开关；内置默认不启用）。 */
        setGlobal(name: string, global: boolean): Promise<void>
        /** 删除用户技能；清理索引与项目/会话引用。二次确认在渲染层。 */
        remove(name: string): Promise<void>
        /** 编辑用户技能的分类/标签（只改库索引，不改 SKILL.md 本体）。 */
        setMeta(name: string, meta: SkillMetaInput): Promise<SkillInfo>
      }
      plugins: {
        list(): Promise<PluginSnapshot>
        get(id: string): Promise<PluginDetail>
        /** 解析源文件/目录并校验；不落盘。 */
        previewImport(path: string): Promise<PluginImportPreview>
        /** 确认安装：宿主重新读取校验 → 落盘。 */
        install(input: PluginInstallInput): Promise<PluginSnapshot>
        /** 导出为 .nioma-plugin（系统保存对话框；不含配置值与凭据）。 */
        exportPlugin(id: string): Promise<PluginExportResult>
        uninstall(id: string): Promise<PluginSnapshot>
        enable(id: string): Promise<PluginSnapshot>
        disable(id: string): Promise<PluginSnapshot>
        /** 项目级覆盖：enabled 为 null 表示清除覆盖、跟随全局。 */
        setProjectEnabled(
          projectId: string,
          pluginId: string,
          enabled: boolean | null,
        ): Promise<PluginSnapshot>
        getConfig(id: string): Promise<PluginConfigState>
        updateConfig(id: string, input: PluginConfigInput): Promise<PluginConfigState>
        /** 选择本地插件开发目录；取消返回 null。 */
        pickDirectory(): Promise<string | null>
        /** 项目里发现的插件目录（plugins/<slug>/）；只读发现，导入仍走 previewImport。 */
        discover(): Promise<PluginDiscoveredSource[]>
        /** 复制为自定义插件：白名单内容写到项目 plugins/<dir>/ 作为本地副本。 */
        cloneToProject(input: PluginCloneInput): Promise<PluginCloneResult>
      }
      mcp: {
        list(): Promise<McpServersSnapshot>
        save(config: McpServerConfig): Promise<McpServersSnapshot>
        remove(name: string): Promise<McpServersSnapshot>
        /** 从粘贴的 JSON 批量添加/覆盖服务器；格式与 mcp.json 的 mcpServers 相同。 */
        importJson(text: string): Promise<McpServersSnapshot>
        /** 真实连接一次并列出工具；表单未保存也能测。 */
        test(config: McpServerConfig): Promise<McpProbeResult>
      }
      ui: {
        /** 首帧之前解析好的偏好（主题 + 缩放 + 列宽 + 输入框草稿），只读。 */
        bootstrap(): UiBootstrap | undefined
        get(): Promise<UiPrefs>
        set(patch: UiPrefsPatch): Promise<UiPrefs>
        /** 单个输入框草稿落盘；空文本删除这个桶。 */
        setDraft(draftKey: string, text: string, files?: DraftFileRef[]): Promise<void>
        /** 某个会话的阅读位置落盘；`null` 删除这条记录。 */
        setScroll(sessionId: string, top: number | null): Promise<void>
        /** 阅读锚点（消息 id + 视口偏移）落盘；null 删除该会话记录。 */
        setScrollAnchor(
          sessionId: string,
          anchor: import('@nioma/protocol').ScrollAnchorRecord | null,
        ): Promise<void>
        /** 主进程改了偏好（菜单栏 ⌘+ / ⌘-）后推送；返回取消订阅。 */
        onChanged(listener: (prefs: UiPrefs) => void): () => void
        /** 菜单栏/快捷键触发的命令；返回取消订阅。 */
        onCommand(listener: (id: ShortcutId) => void): () => void
        /** 关掉自己的窗口：⇧⌘W 等显式关闭动作。 */
        closeWindow(): Promise<void>
        /** ⌘Q 二次确认通过后退出应用。 */
        quit(): Promise<void>
        /** 录制快捷键期间临时摘掉菜单加速键。 */
        setRecording(active: boolean): Promise<void>
      }
      notifications: {
        taskFinished(status: 'done' | 'waiting' | 'failed' | 'stopped'): Promise<{ ok: boolean }>
        test(): Promise<{ ok: boolean; message: string }>
      }
      page: {
        /** 上报页面视图布局：原生视图贴到这个矩形上（或隐藏）。 */
        setLayout(layout: PageViewLayout): Promise<void>
        /** 地址栏导航：URL 校验与 page_open 一致。 */
        navigate(sessionId: string, url: string): Promise<PageViewState | null>
        /** 刷新当前页面。 */
        reload(sessionId: string): Promise<PageViewState | null>
        /** 后退 / 前进 / 新建标签。 */
        back(sessionId: string): Promise<PageViewState | null>
        forward(sessionId: string): Promise<PageViewState | null>
        newTab(sessionId: string): Promise<PageViewState>
        /** 拉取某会话的当前页面状态（切会话时用）。 */
        state(sessionId: string): Promise<PageViewState | null>
        /** 切换到某个标签。 */
        selectTab(sessionId: string, pageId: string): Promise<PageViewState | null>
        /** 关闭某个标签。 */
        closeTab(sessionId: string, pageId: string): Promise<PageViewState | null>
        /** 进入拾取模式：等用户点选一个元素；取消或超时返回 null。 */
        pick(sessionId: string): Promise<PickedElement | null>
        /** 按草稿列表重绘页面标注（空数组即清除）。 */
        setAnnotations(
          sessionId: string,
          items: Array<{ selector: string; label: string; note?: string }>,
        ): Promise<number>
        /** 退出拾取模式。 */
        cancelPick(sessionId: string): Promise<boolean>
        /** main → renderer：页面地址/标题/加载状态变化；返回取消订阅。 */
        onState(listener: (state: PageViewState) => void): () => void
      }
      terminal: {
        profiles(): Promise<TerminalProfilesResult>
        list(projectId: string): Promise<TerminalInfo[]>
        create(input: TerminalCreate): Promise<TerminalInfo>
        start(input: TerminalStartInput): Promise<TerminalStartResult>
        write(id: string, data: string): Promise<TerminalWriteResult>
        resize(input: TerminalResizeInput): void
        ack(input: TerminalAckInput): void
        close(id: string): Promise<TerminalCloseResult>
        onEvent(listener: (event: TerminalEvent) => void): () => void
        replyConfirm(reply: TerminalConfirmReply): Promise<void>
        onConfirmRequest(listener: (request: TerminalConfirmRequest) => void): () => void
        onCoordinatorResult(listener: (result: TerminalCoordinatorResult) => void): () => void
        setFocused(focused: boolean): void
      }
      clipboard: {
        write(text: string): Promise<void>
        read(): Promise<string>
      }
      shell: {
        /** 某会话的执行记录（打开面板时补历史）。 */
        history(sessionId: string): Promise<ShellHistory>
        /** main → renderer：某条记录开始 / 追加输出 / 结束；返回取消订阅。 */
        onCommand(listener: (push: ShellCommandPush) => void): () => void
      }
    }
  }
}
