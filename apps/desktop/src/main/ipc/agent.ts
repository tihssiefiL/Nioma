import {
  AGENT_IPC,
  inTaskCenterScope,
  describeError,
  normalizeMcpSessionChoice,
  pickChannelModel,
  sessionScopeOf,
  providerRequiresKey,
  sanitizeSelectionQuotes,
  selectionQuoteSourceLabel,
} from '@nioma/protocol'
import type {
  AgentChannel,
  AgentContext,
  AgentGrant,
  AttachmentInfo,
  McpRunPlan,
  SelectedElementRequest,
  RuntimeEvent,
  RuntimeEventPollResult,
} from '@nioma/protocol'
import type { CoreIpcHandler, CoreIpcRouter } from '../core/ipc-router'
import type { AgentRuntimeClient } from '../runtime/agent-runtime-client'
import { projectGrants, deriveSessionTitle, ProjectSessionStore } from '../services/project-session-store'
import {
  assertWorkspaceActive,
  effectiveLinkedRoots,
  isWorkspacePending,
  workspaceRootOf,
} from '../services/workspace-authorization'
import {
  childScopeToolPolicy,
  childSendBlockReason,
  restrictGrantsToRead,
} from '../services/child-session-policy'
import { loadMentionFiles } from '../services/context-files'
import type { FileService } from '../services/file-service'
import type { ChannelService } from '../services/channel-service'
import type { SessionLog } from '../services/session-log'
import type { MemoryStore } from '../services/memory-store'
import { recordInferredMemories } from '../services/memory-inference'
import { deriveTurnMemoryCeiling, type MemoryTurnScopes } from '../services/memory-turn-policy'
import { canInferMemory, viewerOfSession } from '../services/memory-scope'
import { contextMemories } from '../services/memory-retrieval'
import type { SkillStore } from '../services/skill-store'
import type { InteractionBroker } from '../services/interaction-broker'
import type { AttachmentService } from '../services/attachment-service'
import type { ReferenceService } from '../services/reference-service'
import type { ProjectTodoStore } from '../services/project-todo-store'
import type { SessionTaskStore } from '../services/session-task-store'
import type { McpStore } from '../services/mcp-store'
import { buildRunSnapshot, type RunSnapshotStore } from '../services/run-snapshot'
import type { SessionRecord } from '../services/project-session-store'
import { readProjectInstructions } from '../services/project-instructions'
import { ensureGeneralWorkspace } from '../services/general-workspace'
import type { SessionDirGrantService } from '../services/session-dir-grants'
import type { PluginManager } from '../services/plugins/plugin-manager'
import {
  buildPluginRunPlan,
  expandPluginInput,
  mergeMcpPlanWithPlugins,
  mergePluginSkills,
} from '../services/plugin-run'
import {
  buildRecoveryPrompt,
  recoveryAvailability,
  recoveryEligibility,
  recoveryVisibleInput,
} from '../services/turn-recovery'

/**
 * Channel + model + working directory for a session's model calls. Shared by
 * send, context reads and compaction so a rebind applies to all of them. The
 * session's own modelId wins, with the channel's first model as fallback when
 * that model was removed from the channel.
 */
function resolveSessionTarget(
  service: ChannelService,
  store: ProjectSessionStore,
  sessionId: unknown,
): { sessionId: string; channel: AgentChannel; projectRoot?: string } {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
  const session = store.getSession(sessionId)
  if (!session) throw new Error('会话不存在，请刷新会话列表')

  const channelId = session.channelId || service.list()[0]?.id
  if (!channelId) throw new Error('请先在设置里添加模型渠道')
  const target = service.getTarget(channelId)
  if (!target) throw new Error('当前会话绑定的模型渠道已不存在，请在对话顶部重新选择')
  // Local servers (Ollama, self-hosted gateways) legitimately need no key;
  // cloud vendors still refuse to run half-configured.
  if (!target.apiKey && providerRequiresKey(target.provider)) {
    throw new Error('渠道尚未配置 API Key')
  }

  const modelId = pickChannelModel(target.models, session.modelId)
  if (!modelId) throw new Error('该渠道还没有添加模型，请先在设置里补充')

  const project = session.mode === 'agent' ? store.getProject(session.projectId) : undefined
  // 待重新绑定的项目不把历史路径交给上下文/压缩链路作为 cwd（不读取原工作区）。
  const contextRoot = project && !isWorkspacePending(project) ? workspaceRootOf(project) : undefined

  return {
    sessionId,
    channel: {
      provider: target.provider,
      baseUrl: target.baseUrl,
      modelId,
      apiKey: target.apiKey ?? '',
    },
    ...(contextRoot ? { projectRoot: contextRoot } : {}),
  }
}

export function registerAgentIpc(
  service: ChannelService,
  store: ProjectSessionStore,
  runtime: AgentRuntimeClient,
  drainEvents: (ackBatchId?: number, clientId?: string) => RuntimeEvent[] | RuntimeEventPollResult | Promise<RuntimeEvent[] | RuntimeEventPollResult>,
  sessionLog: SessionLog,
  memoryStore: MemoryStore,
  skillStore: SkillStore,
  fileService: FileService,
  interactions: InteractionBroker,
  attachmentService: AttachmentService,
  referenceService: ReferenceService,
  router: CoreIpcRouter,
  isPackaged: boolean,
  todoStore?: ProjectTodoStore,
  mcpStore?: McpStore,
  taskStore?: SessionTaskStore,
  /** Called with each stopped run id so delegated children can be stopped too. */
  onRunStopped?: (runId: string) => Promise<void> | void,
  /** 进行中轮次的累计快照，服务于渲染层刷新后的恢复。 */
  runSnapshots?: RunSnapshotStore,
  /** 把恢复快照推进轮询队列，与增量事件保持同一条有序通道。 */
  queueEvent?: (event: RuntimeEvent) => void,
  /**
   * `#专家` 单轮引用：让专家以只读子会话给出一条建议。
   * 返回 null 表示这位专家已不存在或没给出结论，本轮按普通对话继续。
   *
   * 咨询是主 run 之前的一段真实等待（可能十几秒），所以带 `signal`：用户按停止时
   * 能立刻取消它，而不是让界面拿着一个停不下来的“执行中”。
   */
  consultExpert?: (input: {
    sessionId: string
    expertId: string
    question: string
    signal?: AbortSignal
  }) => Promise<{ expertName: string; advice: string } | null>,
  /** 插件系统：按会话解析生效插件的能力（技能 / 指令 / MCP）。 */
  pluginManager?: PluginManager,
  /** 会话级临时目录授权（P0-B1）：每轮发送时重新计算，撤销 / 过期的不再带上。 */
  sessionDirGrants?: SessionDirGrantService,
  /** 运行级记忆写入上限（第四轮 P0）：按 runId 绑定，本轮模型的记忆工具不能越过用户限定。 */
  memoryTurnScopes?: MemoryTurnScopes,
  /** 完全自动模式开关变化（桌面或手机任一端切换后通知其他入口）。 */
  onAutoModeChanged?: (sessionId: string) => void,
  /**
   * 第十八轮 P0：终态结算未完成（settling / pending-recovery）时阻止直接启动
   * 新任务，返回可读阻塞原因；队列追加（QUEUE_APPEND / Remote enqueue）不经过这里。
   */
  sessionSendBlockReason?: (sessionId: string) => string | undefined,
  /** 会话当前是否有运行中的轮次：继续任务期间禁止重复启动。 */
  sessionRunning?: (sessionId: string) => boolean,
) {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as CoreIpcHandler)
  }
  /**
   * Snapshot the session's MCP choice into the run plan. `off`, chat mode and a
   * catalog with no enabled server all collapse to「注册零个服务器」, so the
   * runtime never opens a connection the user did not ask for.
   */
  const resolveMcpPlan = (session: SessionRecord): McpRunPlan => {
    const servers = mcpStore?.list() ?? []
    const choice = normalizeMcpSessionChoice(
      session.mcp,
      servers.map((server) => server.name),
    )
    if (session.mode === 'chat' || choice.mode === 'off') return { mode: 'off', servers: [] }

    const enabled = servers.filter((server) => server.enabled !== false)
    if (choice.mode === 'auto') return { mode: 'auto', servers: enabled }

    return {
      mode: 'picked',
      servers: enabled.filter((server) => choice.servers.includes(server.name)),
    }
  }

  /**
   * 本轮正在等顾问建议的会话。
   *
   * 咨询阶段没有 run，`runtime.cancelSession` 找不到可停的东西；停止要落到这份
   * 登记上的 AbortController，否则用户在等待里按 Esc 什么也不会发生。
   */
  const consulting = new Map<string, AbortController>()

  /**
   * Todos are project-scoped, so every session of the project sees the same
   * list. Drain a legacy per-session list first so an upgrade never loses it.
   */
  const projectTodos = (projectId: string, sessionId: string): AgentContext['todos'] => {
    if (!todoStore) return []
    todoStore.migrateSession(sessionId, projectId)
    return todoStore.list(projectId)
  }
  handle(AGENT_IPC.JOBS, (_event, projectId: unknown) => {
    if (projectId !== null && (typeof projectId !== 'string' || !projectId || !store.getProject(projectId))) {
      throw new Error('项目不存在')
    }
    const sessions = projectId === null ? store.listAllSessions() : store.listSessions(projectId)
    return runtime.listJobs(sessions.filter(s => inTaskCenterScope(s, projectId)).map(s => s.id))
  })
  handle(AGENT_IPC.CANCEL_JOB, (_event, projectId: unknown, sessionId: unknown, id: unknown) => {
    const session = typeof sessionId === 'string' && sessionId && store.getSession(sessionId)
    if (!session || typeof id !== 'string' || !id ||
        (projectId !== null && (typeof projectId !== 'string' || !projectId || !store.getProject(projectId))) ||
        !inTaskCenterScope(session, projectId)) {
      throw new Error('后台作业与项目不匹配')
    }
    return runtime.cancelJob(session.id, id)
  })
  handle(AGENT_IPC.STEER, async (_event, id: unknown, run: unknown, text: unknown) => {
    const session = typeof id === 'string' && store.getSession(id)
    if (!session || childSendBlockReason(session) || typeof run !== 'string' ||
        typeof text !== 'string' || !text.trim() || text.length > 16000) {
      throw new Error('无法追加指令，请检查会话和消息长度')
    }
    await runtime.steerRun(session.id, run, text.trim())
    // 追加指令只能把本轮记忆写入上限收窄（例如中途补一句「仅本会话」），不能放宽。
    memoryTurnScopes?.narrowForSteer(
      session.id,
      run,
      deriveTurnMemoryCeiling(text, viewerOfSession(session)),
    )
  })
  const remoteSend = Symbol('remoteSend')
  const continueOrigin = Symbol('continueOrigin')
  /** 同一会话同时只允许一个继续任务在启动流程中（防双击/多入口并发）。 */
  const continuingSessions = new Set<string>()
  const send = async (
      origin: unknown,
      input: unknown,
      sessionId: unknown,
      referencedPaths: unknown,
      attachmentIds: unknown,
      selectedElement?: unknown,
      expertId?: unknown,
      selectedQuotes?: unknown,
      verification?: unknown,
      /** “继续任务”恢复上下文（内部参数：渲染层不会直接传）。 */
      recovery?: { prompt: string; fromTurnId: string; auto?: boolean },
    ) => {
    if (typeof input !== 'string') throw new Error('消息不能为空')
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    const mentions =
      Array.isArray(referencedPaths) && referencedPaths.every((path) => typeof path === 'string')
        ? (referencedPaths as string[])
        : []
    const selectedAttachmentIds =
      Array.isArray(attachmentIds) && attachmentIds.every((id) => typeof id === 'string')
        ? (attachmentIds as string[])
        : []
    // 渲染层传上来的点选元素（可多条）：只做形状校验，内容原样注入提示词。
    const selectedElements = Array.isArray(selectedElement)
      ? (selectedElement as unknown[]).filter(
          (entry): entry is SelectedElementRequest =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as { element?: { selector?: unknown } }).element?.selector === 'string',
        )
      : []
    // 渲染层传上来的划词引用：形状与长度都在协议层收紧，内容原样注入提示词。
    const selectionQuotes = sanitizeSelectionQuotes(selectedQuotes)
    // 空文字但带了点选元素或引用是合法的一轮：「就这些内容」本身就是诉求。
    if (!input.trim() && selectedElements.length === 0 && selectionQuotes.length === 0) {
      throw new Error('消息不能为空')
    }

    const session = store.getSession(sessionId)
    if (!session) throw new Error('会话不存在，请刷新会话列表')
    // P0：上一轮历史尚未完成结算（待补偿）时不启动新运行，明确告知原因。
    const sendBlocked = sessionSendBlockReason?.(sessionId)
    if (sendBlocked) throw new Error(sendBlocked)
    // 工作区待重新绑定/授权必须在其它运行条件（渠道/模型）之前拦截：历史会话与
    // 内部数据仍可查看，但不得启动项目 Agent 或读取原工作区。
    if (session.mode === 'agent' && sessionScopeOf(session) !== 'general') {
      const projectForGuard = store.getProject(session.projectId)
      if (!projectForGuard) {
        throw new Error('会话绑定的项目已不存在，请重新导入项目或新建会话')
      }
      assertWorkspaceActive(projectForGuard, '运行项目会话')
    }

    // 执行子会话不接受追加指令：那等于在已审阅的计划之外改代码。
    // 只读子会话（专家评估）可以追问，但授权仍按它的档位降级（见下）。
    const blocked = childSendBlockReason(session)
    if (blocked) throw new Error(blocked)
    if (verification !== undefined && (session.mode !== 'agent' || sessionScopeOf(session) === 'general' || session.childWriteScope ||
        !Array.isArray(verification) || verification.length > 10 ||
        !verification.every(c => typeof c === 'string' && c.trim() && c.length <= 1000 && !/[\r\n\0]/.test(c)))) {
      throw new Error('自动验收仅支持普通项目会话，最多 10 条单行命令，每条最多 1000 字')
    }
    if (
      recovery !== undefined &&
      (typeof recovery.prompt !== 'string' ||
        !recovery.prompt.trim() ||
        recovery.prompt.length > 8000 ||
        typeof recovery.fromTurnId !== 'string' ||
        !recovery.fromTurnId)
    ) {
      throw new Error('恢复上下文无效')
    }

    // Legacy sessions without a binding use the first configured channel;
    // once bound, a deleted channel must be reselected explicitly instead of
    // silently sending the conversation through an unrelated provider.
    const channelId = session.channelId || service.list()[0]?.id
    if (!channelId) throw new Error('请先在设置里添加模型渠道')

    const target = service.getTarget(channelId)
    if (!target) throw new Error('当前会话绑定的模型渠道已不存在，请在对话顶部重新选择')
    if (!target.apiKey && providerRequiresKey(target.provider)) {
      throw new Error('渠道尚未配置 API Key')
    }

    // 项目会话绑定项目；通用助手（general）不绑项目，用自己的会话工作目录。
    // 纯对话与通用助手都拿不到项目指令 / 项目技能 / 项目待办 / Git。
    const general = sessionScopeOf(session) === 'general'
    const boundProject =
      session.mode === 'agent' && !general ? store.getProject(session.projectId) : undefined
    if (session.mode === 'agent' && !general && !boundProject) {
      throw new Error('会话绑定的项目已不存在，请重新导入项目或新建会话')
    }
    if (boundProject) assertWorkspaceActive(boundProject, '运行项目会话')
    const scopeProjects = boundProject ? [boundProject] : []
    // 插件运行计划：按全局启停、项目覆盖与会话指定解析；Chat 恒为空计划。
    const pluginPlan = buildPluginRunPlan(pluginManager, {
      mode: session.mode,
      ...(boundProject ? { projectId: boundProject.id } : {}),
      sessionPlugins: session.plugins ?? [],
    })
    // 快捷指令：输入以 `/name 参数` 命中生效插件的指令时，用模板正文作为本轮提示词；
    // 会话记录里仍保留用户原样输入的文本。
    const expandedInput = expandPluginInput(pluginPlan, input)
    // “继续任务”时给模型的是有界恢复上下文，界面/日志显示的是简短继续指令。
    const runInput = recovery ? recovery.prompt : expandedInput.input.trim()
    const attachments = attachmentService.resolve(sessionId, selectedAttachmentIds)
    const attachmentInfo: AttachmentInfo[] = attachments.map((item) => ({
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      kind: item.kind,
      source: item.source,
      createdAt: item.createdAt,
    }))
    // 子会话的档位跟着会话走：只读子会话即使用户插话，项目授权也只能是读。
    const projectScopeGrants: AgentGrant[] = scopeProjects
      .flatMap((project) => projectGrants(project))
      .map((grant) => ({ root: grant.root, mode: grant.mode, source: 'project' }))
    if (!general && session.mode === 'agent' && projectScopeGrants.length === 0) {
      throw new Error('WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，拒绝启动项目会话')
    }
    const grants: AgentGrant[] = general
      ? []
      : session.childWriteScope === 'readonly'
        ? restrictGrantsToRead(projectScopeGrants)
        : projectScopeGrants
    if (general && session.mode === 'agent') {
      // 通用会话工作目录：按需创建，创建失败直接报错（绝不回退到进程 cwd 或主目录）。
      // 放在 grants[0]：运行时以它作为本轮 cwd 与相对路径基准。
      grants.push({
        root: ensureGeneralWorkspace(sessionId),
        mode: 'write',
        source: 'general-workspace',
      })
    }
    if (session.mode === 'agent') {
      grants.push(
        {
          root: attachmentService.uploadRoot(sessionId),
          mode: 'read',
          source: 'session-attachment',
        },
        {
          root: attachmentService.generatedRoot(sessionId),
          mode: 'write',
          source: 'session-attachment',
        },
      )
    }

    // 会话级外部路径引用只给只读授权：Agent 能读、能检索，不能写入、不能在
    // 这些目录里执行命令（bash 不拿引用 grant，见 runtime/agent.ts）。
    if (session.mode === 'agent') {
      for (const ref of referenceService.grantRoots(sessionId)) {
        grants.push({ root: ref.root, mode: 'read', source: 'session-reference' })
      }
    }

    // 会话级临时目录授权（P0-B1）：只来自主进程内存里的有效记录（用户确认过），
    // 每轮重新计算，所以撤销 / 过期 / 关闭工具后的授权不会复活。
    if (session.mode === 'agent' && sessionDirGrants) {
      grants.push(...sessionDirGrants.agentGrants(sessionId))
    }

    // 可信身份只从会话绑定推导：项目 Agent 会话带 projectId，普通 Chat 与通用助手
    // 只有 sessionId。自动推断、上下文注入与记忆工具都用这一份身份。
    const memoryViewer = viewerOfSession(session)

    // Conservative auto-inference: explicit remember/preference statements
    // become low-confidence inferred entries before the run starts, so the
    // current turn already sees them in context.
    // 作用域由 memory-inference 统一决定：项目绑定会话写当前项目，普通 Chat 写本会话，
    // 只有明确跨项目偏好才写全局；通用助手不做自动推断（临时检查结果与本机敏感信息
    // 不该被自动写进长期记忆）。
    if (!recovery && canInferMemory(session) && memoryStore.isEnabled()) {
      recordInferredMemories(memoryStore, input, memoryViewer)
    }

    // 注入范围与记忆工具一致：全局 + 当前绑定项目 + 本会话；待确认的历史无作用域、
    // 已失效/停用/冲突待确认条目不进入模型上下文；按本轮输入做有界相关性 Top-K。
    const scopedMemory = contextMemories(memoryStore, memoryViewer, input).items

    // @-mentions only resolve in agent mode (no file grants in chat). Bare
    // tokens address the bound project root, `gen:` tokens address this
    // session's generated directory — the two roots the composer can offer.
    const sessionFiles =
      session.mode === 'agent' && boundProject && mentions.length > 0
        ? loadMentionFiles(
            {
              projectRoot: workspaceRootOf(boundProject),
              generatedRoot: attachmentService.generatedRoot(sessionId),
            },
            mentions,
            fileService,
          )
        : []

    // 引用声明只给 agent 模式：chat 模式没有任何工具，声明「可读」只会诱导模型
    // 尝试调用不存在的 read。不可读的引用也不声明，避免模型反复重试必然失败的路径。
    const referencePaths = session.mode === 'agent' ? referenceService.readablePaths(sessionId) : []

    const boundRoot = boundProject ? workspaceRootOf(boundProject) : undefined
    const activeLinks = boundProject ? effectiveLinkedRoots(boundProject) : []
    const context: AgentContext = {
      projectInstructions: boundRoot
        ? readProjectInstructions([boundRoot])
        : '',
      memory: scopedMemory,
      todos: boundProject ? projectTodos(boundProject.id, sessionId) : [],
      // 会话步骤计划只对当前会话成立，不进项目桶，也不跨会话继承。
      tasks: !general && taskStore ? taskStore.list(sessionId) : [],
      skills:
        session.mode === 'agent' && (boundProject || general)
          ? mergePluginSkills(
              skillStore.catalogForSession({
                ...(boundProject && boundRoot
                  ? { projectRoot: boundRoot, skillRefs: boundProject.skillRefs }
                  : {}),
                skillPins: session.skillPins,
              }),
              pluginPlan,
            )
          : [],
      ...(pluginPlan.configs.length > 0 ? { pluginConfigs: pluginPlan.configs } : {}),
      ...(sessionFiles.length > 0 ? { sessionFiles } : {}),
      ...(referencePaths.length > 0 ? { referencePaths } : {}),
      ...(activeLinks.length ? { linkedRoots: activeLinks } : {}),
      // 点选的元素只对这一轮成立：它是「我说的就是这个」的强信号。
      ...(selectedElements.length > 0 ? { selectedElements } : {}),
      ...(selectionQuotes.length > 0 ? { selectedQuotes: selectionQuotes } : {}),
    }

    // `#专家` 单轮引用：先让专家以只读子会话给出建议，再把建议作为顾问意见注入本轮。
    // 实施仍由主 Agent 完成——写权限、方案审批都不经过专家。
    // 单轮 `#专家` 优先，其次用会话绑定的顾问。
    const sessionExpertId =
      typeof session.expertId === 'string' && session.expertId ? session.expertId : undefined
    const effectiveExpertId =
      typeof expertId === 'string' && expertId ? expertId : sessionExpertId
    let advisorAdvice: { expertName: string; advice: string } | null = null
    // 只有 Agent 会话能派子会话：Chat 模式没有任何工具，咨询必然失败，
    // 提前拦下也就不会推一条空的「咨询中」。
    if (!recovery && session.mode === 'agent' && effectiveExpertId && consultExpert) {
      const controller = new AbortController()
      consulting.set(sessionId, controller)
      try {
        const advice = await consultExpert({
          sessionId,
          expertId: effectiveExpertId,
          // 顾问只拿到一句原话时，只能围着那句话自说自话；给出项目与会话，
          // 它才知道自己是在什么上下文里提建议。
          question: [
            '【本次对话】',
            ...(boundProject ? [`- 项目：${boundProject.name}（${workspaceRootOf(boundProject)}）`] : []),
            `- 会话：${session.title}`,
            ...(selectionQuotes.length > 0
              ? [
                  '',
                  '【用户从对话中引用的原文】',
                  ...selectionQuotes.map(
                    (quote, index) =>
                      `- 引用 ${index + 1}（${selectionQuoteSourceLabel(quote)}）：\n${quote.text}`,
                  ),
                ]
              : []),
            '',
            '【用户这一轮的原话】',
            input.trim(),
          ].join('\n'),
          signal: controller.signal,
        })
        // 用户在等待里停了：这一轮不要起跑，把"停下"如实回给渲染层。
        if (controller.signal.aborted) return { cancelled: true }
        if (advice) {
          advisorAdvice = advice
          context.advisorAdvice = advice
        }
      } catch {
        // 咨询失败不阻断本轮：退化成普通对话，而不是让用户的消息发不出去。
        if (controller.signal.aborted) return { cancelled: true }
      } finally {
        consulting.delete(sessionId)
      }
    }

    const selectedModel = pickChannelModel(target.models, session.modelId)
    if (!selectedModel) throw new Error('该渠道还没有添加模型，请先在设置里补充')

    // 回退过的会话要从分支点继续：把当前分支末轮的 Pi leaf id 交给 runtime，
    // 由它在 append 之前把 leaf 移回去。旧记录没有 leaf id 时用「第 N 条用户
    // 消息之前」兜底（Pi 每轮一条）。没回退过的会话不干预，保持原行为。
    const branch = sessionLog.readSession(sessionId)
    const lastVisible = branch.turns[branch.turns.length - 1]
    const startPoint = !branch.branched
      ? {}
      : lastVisible?.piLeafId
        ? { piStartLeafId: lastVisible.piLeafId }
        : { piStartBeforeIndex: branch.turns.length }

    const result = await runtime.startRun({
      sessionId,
      input: runInput,
      channel: {
        provider: target.provider,
        baseUrl: target.baseUrl,
        modelId: selectedModel,
        apiKey: target.apiKey ?? '',
      },
      grants,
      attachments,
      context,
      mode: session.mode,
      ...(general
        ? { scope: 'general' as const, tools: session.mode === 'agent' ? session.tools ?? 'auto' : 'off' as const }
        : { scope: 'project' as const }),
      interactive: true,
      ...(Array.isArray(verification) ? { verification } : {}),
      mcp: mergeMcpPlanWithPlugins(resolveMcpPlan(session), pluginPlan.mcpServers) ?? {
        mode: 'off',
        servers: [],
      },
      // 方案审批：Agent 会话默认要求；用户在本会话里选过“不用再问”后放行。
      // 只影响写入工具门禁，不替代 WorkspaceGrant 与命令风险审批。
      // 只读子会话没有可拦的写入，再要求交方案只是多一轮无效弹层。
      planApproval:
        session.mode === 'agent' &&
        !general &&
        session.childWriteScope !== 'readonly' &&
        !interactions.isPlanBypassed(sessionId) &&
        !interactions.isAutoMode(sessionId),
      ...(childScopeToolPolicy(session.childWriteScope)
        ? { toolPolicy: childScopeToolPolicy(session.childWriteScope) }
        : {}),
      ...(recovery
        ? {
            recovery: {
              fromTurnId: recovery.fromTurnId,
              ...(recovery.auto ? { auto: true } : {}),
            },
            visibleInput: input.trim(),
          }
        : {}),
      ...startPoint,
    })

    // 本轮模型记忆工具写入上限：由主进程按用户原始输入（不是模型生成的参数）推导，
    // 绑定到这一轮的 runId；模型无法伪造或改写，run 结束 / 取消时清理。
    memoryTurnScopes?.register(
      sessionId,
      result.runId,
      deriveTurnMemoryCeiling(input, memoryViewer),
    )

    // 建议在发送后才产出：推一条事件给渲染层补到本轮消息上。
    if (advisorAdvice) {
      queueEvent?.({
        kind: 'event',
        type: 'expert.advice',
        runId: result.runId,
        sessionId,
        expertName: advisorAdvice.expertName,
        advice: advisorAdvice.advice,
      })
    }

    sessionLog.appendTurnStart(
      sessionId,
      result.runId,
      input.trim(),
      attachmentInfo,
      // 点选元素随轮次落盘：刷新后的历史要能回答「当时指的是哪个元素」。
      selectedElements.map((entry) => ({
        selector: entry.element.selector,
        label: entry.element.componentChain?.[0] ?? entry.element.tag,
        source: entry.element.source
          ? { path: entry.element.source.path, line: entry.element.source.line }
          : null,
        text: entry.element.text,
        note: entry.note.trim(),
      })),
      // 本轮实际使用的模型随 turn/start 落盘：会话中途换模型后，历史里每条回答
      // 仍能标出自己那次用的是哪个模型。
      {
        modelId: selectedModel,
        // 建议随轮次落盘：刷新后仍能看到这一轮参考了谁的意见。
        ...(advisorAdvice ? { advisor: advisorAdvice } : {}),
        // 引用随轮次落盘：刷新后仍能看出这一轮引用了哪段原文。
        ...(selectionQuotes.length > 0 ? { quotes: selectionQuotes } : {}),
        // 恢复轮次来源随轮次落盘：重启后仍能识别“继续任务”的恢复链。
        ...(recovery
          ? {
              recovery: {
                fromTurnId: recovery.fromTurnId,
                ...(recovery.auto ? { auto: true } : {}),
              },
            }
          : {}),
      },
    )

    // 电脑本地发送由输入框乐观回显，只有远程发送需要在此补齐用户气泡。
    if (origin === remoteSend) {
      queueEvent?.(buildRunSnapshot(sessionId, {
        id: result.runId,
        input: input.trim(),
        attachments: attachmentInfo,
        modelId: selectedModel,
      }, runSnapshots?.forSession(sessionId)))
    }

    const title = recovery ? '' : deriveSessionTitle(session.title, input)
    // Every send refreshes the session: sidebar ordering, the relative
    // "X 天前" stamp and the 30-day archive split all read updatedAt.
    // The title patch is optional; the timestamp bump is the point.
    store.updateSession(sessionId, title ? { title } : {})

    return result
  }
  handle(AGENT_IPC.SEND, send)

  handle(AGENT_IPC.STOP, async (_event, sessionId?: unknown) => {
    // A pending approval/question belongs to the run being stopped: resolve it
    // instead of leaving the runtime blocked on a dialog the user dismissed.
    const target = typeof sessionId === 'string' && sessionId ? sessionId : undefined

    if (!target) {
      // Esc with no session in hand: stop everything, children included.
      interactions.cancelAll()
      // 还在顾问咨询里的轮次没有 run，cancelAllRuns 摸不到它；它们靠 abort 停下。
      for (const controller of consulting.values()) controller.abort()
      const runIds = await runtime.cancelAllRuns()
      for (const runId of runIds) await onRunStopped?.(runId)
      return
    }

    const runId = await runtime.cancelSession(target)
    if (!runId) {
      // 这一轮可能还停在顾问咨询里（run 尚未起跑）：停它，让 send 以
      // `cancelled` 收尾，而不是留一个按了也没反应的“执行中”。
      consulting.get(target)?.abort()
      return
    }
    consulting.delete(target)
    // Only this run's dialogs, not a child's unrelated question.
    interactions.cancelRun(runId)
    await onRunStopped?.(runId)
  })
  handle(AGENT_IPC.PENDING, () => interactions.listPending())
  // 本会话授权列表：用户事后要能看见“还默认允许了什么”，并逐条撤回。
  handle(AGENT_IPC.GRANTS, (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    return interactions.listGrants(sessionId)
  })
  handle(
    AGENT_IPC.REVOKE_GRANT,
    (_event, sessionId: unknown, signature: unknown): boolean => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof signature !== 'string' || !signature) throw new Error('授权标识无效')
      return interactions.revokeGrant(sessionId, signature)
    },
  )
  // 完全自动模式：只影响“问不问”，不扩大 WorkspaceGrant。返回开关后的状态，
  // 渲染层据此直接更新输入框上的标记，不用再回来读一次授权清单。
  handle(
    AGENT_IPC.SET_AUTO_MODE,
    (_event, sessionId: unknown, enabled: unknown): boolean => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof enabled !== 'boolean') throw new Error('开关状态无效')
      const next = interactions.setAutoMode(sessionId, enabled)
      onAutoModeChanged?.(sessionId)
      return next
    },
  )
  handle(AGENT_IPC.RESPOND, (_event, interactionId: unknown, payload: unknown) => {
    if (typeof interactionId !== 'string' || !interactionId) {
      throw new Error('交互 ID 无效')
    }
    return interactions.respond(interactionId, payload)
  })
  // 声明当前展示的交互：主进程据此只对这一条计时，未展示的排队项不消耗时间。
  handle(AGENT_IPC.ACTIVATE, (_event, interactionId: unknown) => {
    if (typeof interactionId !== 'string' || !interactionId) {
      throw new Error('交互 ID 无效')
    }
    return interactions.activate(interactionId)
  })
  handle(
    AGENT_IPC.POLL,
    async (_event, ackBatchId: unknown, clientId: unknown): Promise<RuntimeEventPollResult> => {
      const ack = typeof ackBatchId === 'number' && Number.isSafeInteger(ackBatchId) && ackBatchId >= 0
        ? ackBatchId
        : undefined
      const client = typeof clientId === 'string' && clientId ? clientId : undefined
      const result = await drainEvents(ack, client)
      if (Array.isArray(result)) return { batchId: 0, events: result }
      return result
    },
  )

  // 渲染层刷新后的恢复：轮询队列是一次性消费的，刷新前已拖走的事件无法
  // 重放；而会话日志对进行中的轮次只有 turn/start。这里把累计快照作为
  // run.snapshot 事件推进同一条队列：快照之前的增量已被它覆盖，之后的增量
  // 照常追加，顺序由队列保证，不会重复或丢字。没有进行中的 run 则不发。
  const recover = (_event: unknown, sessionId: unknown): void => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    if (!runSnapshots || !queueEvent) return
    const live = runSnapshots.forSession(sessionId)
    if (!live) return
    // 输入与附件以日志的 turn/start 为准（定时任务、委派子会话同样适用）。
    // 读不到说明 turn/start 尚未落盘：那是刚发送的轮次，渲染层自己的
    // 乐观回显还在，不能用空输入覆盖它。
    const start = sessionLog.getTurn(sessionId, live.runId)
    if (!start) return
    queueEvent(buildRunSnapshot(sessionId, start, live))
  }
  handle(AGENT_IPC.RECOVER, recover)

  if (process.env.NIOMA_DEV === '1' && !isPackaged) {
    handle(AGENT_IPC.PROMPT_INSPECT, (event, sessionId: unknown, runId: unknown, index?: number) => {
      const ev = event as { senderFrame?: unknown; sender?: { mainFrame?: unknown } } | null
      if (!ev?.sender || ev.senderFrame !== ev.sender.mainFrame || typeof sessionId !== 'string' ||
          !store.getSession(sessionId) || typeof runId !== 'string' || !runId ||
          (index !== undefined && !Number.isSafeInteger(index))) return { requests: [] }
      return runtime.inspectPrompt({ sessionId, runId, index })
    })
  }

  // Context ring under the composer: read-only, no model call.
  handle(AGENT_IPC.CONTEXT, (_event, sessionId: unknown) => {
    const target = resolveSessionTarget(service, store, sessionId)
    // resolveSessionTarget 在待重新绑定项目上不返回 cwd；此处仍允许读取内部上下文占用。
    return runtime.getContext({
      sessionId: target.sessionId,
      channel: target.channel,
      ...(target.projectRoot ? { cwd: target.projectRoot } : {}),
    })
  })

  // Manual compaction: the runtime answers immediately and reports the
  // summary outcome through a context.compacted event.
  handle(AGENT_IPC.COMPACT, (_event, sessionId: unknown) => {
    const target = resolveSessionTarget(service, store, sessionId)
    const bound = store.getSession(target.sessionId)
    const project = bound?.mode === 'agent' ? store.getProject(bound.projectId) : undefined
    if (project) assertWorkspaceActive(project, '整理项目会话上下文')
    return runtime.compactContext({
      sessionId: target.sessionId,
      channel: target.channel,
      ...(target.projectRoot ? { cwd: target.projectRoot } : {}),
    })
  })
  /**
   * 当前分支的恢复资格快照（第二十一轮收尾）：Renderer 据此展示“继续任务”，
   * 与 continueTurn 共享同一份 recoveryAvailability / recoveryEligibility 判定。
   */
  const readRecoveryState = (sessionId: string) => {
    const session = store.getSession(sessionId)
    if (!session) throw new Error('会话不存在，请刷新会话列表')
    const turns = sessionLog.readTurns(sessionId)
    const availability = recoveryAvailability(turns)
    const running = sessionRunning?.(sessionId) === true
    const settlementBlocked = sessionSendBlockReason?.(sessionId)
    const blockedReason = running
      ? '当前会话正在运行，请等待完成或先停止后再继续任务'
      : settlementBlocked
    return {
      sessionId,
      lastTurnId: availability.lastTurnId,
      eligibleTurnId: availability.eligibleTurnId,
      unavailableReasons: availability.unavailableReasons,
      ...(blockedReason ? { blockedReason } : {}),
    }
  }
  handle(AGENT_IPC.RECOVERY_STATE, (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    return readRecoveryState(sessionId)
  })

  /**
   * 继续被 Provider 中断的轮次（第二十一轮）：构建有界恢复上下文并在同一会话
   * 开一个新 runId 的新轮次；原失败轮次保持不动，权限沿用会话当前授权，
   * 不扩权、不重发原始用户消息、不重放残缺工具参数。
   */
  const continueTurn = async (
    sessionId: string,
    turnId?: string,
    options: { auto?: boolean } = {},
  ): Promise<{ runId: string; fromTurnId: string }> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    const session = store.getSession(sessionId)
    if (!session) throw new Error('会话不存在，请刷新会话列表')
    if (continuingSessions.has(sessionId)) {
      throw new Error(describeError('RUN_RECOVERY_BLOCKED', '正在继续任务，请勿重复点击'))
    }
    if (sessionRunning?.(sessionId)) {
      throw new Error(describeError('RUN_RECOVERY_BLOCKED', '当前会话正在运行，请等待完成或先停止后再继续任务'))
    }
    const blocked = sessionSendBlockReason?.(sessionId)
    if (blocked) throw new Error(describeError('RUN_RECOVERY_BLOCKED', blocked))
    continuingSessions.add(sessionId)
    try {
      const turns = sessionLog.readTurns(sessionId)
      if (turns.length === 0) {
        throw new Error(describeError('RUN_RECOVERY_UNAVAILABLE', '这段对话还没有可继续的轮次'))
      }
      const target = turnId ? turns.find((turn) => turn.id === turnId) : turns[turns.length - 1]
      if (!target) {
        throw new Error(describeError('RUN_RECOVERY_UNAVAILABLE', '找不到要继续的轮次'))
      }
      const planSteps = taskStore?.list(sessionId) ?? []
      const source = { turn: target, turns, planSteps }
      const eligibility = recoveryEligibility(source)
      if (!eligibility.ok) {
        throw new Error(describeError('RUN_RECOVERY_UNAVAILABLE', eligibility.reason))
      }
      const prompt = buildRecoveryPrompt(source)
      const visibleInput = recoveryVisibleInput(source)
      const result = await send(
        continueOrigin,
        visibleInput,
        sessionId,
        [],
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        { prompt, fromTurnId: target.id, ...(options.auto ? { auto: true } : {}) },
      )
      if (!('runId' in result)) {
        throw new Error(describeError('RUN_RECOVERY_UNAVAILABLE', '会话已停在发送前'))
      }
      return { runId: result.runId, fromTurnId: target.id }
    } finally {
      continuingSessions.delete(sessionId)
    }
  }
  handle(AGENT_IPC.CONTINUE, (_event, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('继续任务参数无效')
    const record = input as { sessionId?: unknown; turnId?: unknown }
    if (typeof record.sessionId !== 'string' || !record.sessionId) throw new Error('会话 ID 无效')
    if (record.turnId !== undefined && typeof record.turnId !== 'string') {
      throw new Error('轮次 ID 无效')
    }
    return continueTurn(
      record.sessionId,
      typeof record.turnId === 'string' && record.turnId ? record.turnId : undefined,
    )
  })

  return {
    send: async (sessionId: string, content: string, attachmentIds: string[] = []) => {
      const result = await send(remoteSend, content, sessionId, [], attachmentIds)
      if (!('runId' in result)) throw new Error('发送已取消')
      return result.runId
    },
    continueTurn,
  }
}
