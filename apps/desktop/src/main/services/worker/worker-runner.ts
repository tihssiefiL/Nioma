import {
  composeWorkerPrompt,
  pickChannelModel,
  providerRequiresKey,
  type AgentContext,
  type AgentGrant,
  type AgentToolPolicy,
  type McpRunPlan,
  type RuntimePayloadMap,
  type WorkerConfig,
  type WorkerTask,
} from '@nioma/protocol'
import type { ChannelService } from '../channel-service'
import type { McpStore } from '../mcp-store'
import type { MemoryStore } from '../memory-store'
import { contextMemories } from '../memory-retrieval'
import type { ProjectSessionStore } from '../project-session-store'
import { projectGrants } from '../project-session-store'
import {
  assertWorkspaceActive,
  workspaceRootOf,
} from '../workspace-authorization'
import { readProjectInstructions } from '../project-instructions'
import type { SessionLog } from '../session-log'
import type { SessionTaskStore } from '../session-task-store'
import type { SkillStore } from '../skill-store'
import type { ProjectTodoStore } from '../project-todo-store'
import { READONLY_CHILD_TOOL_DENY, restrictGrantsToRead } from '../child-session-policy'
import type { PluginManager } from '../plugins/plugin-manager'
import {
  buildPluginRunPlan,
  mergeMcpPlanWithPlugins,
  mergePluginSkills,
} from '../plugin-run'
import { workerToolDenyList } from './worker-policy'

export interface WorkerRunnerDeps {
  store: ProjectSessionStore
  channelService: ChannelService
  sessionLog: SessionLog
  memoryStore: MemoryStore
  skillStore: SkillStore
  /** 插件系统：外部任务会话同样按项目生效插件加载能力。 */
  plugins?: PluginManager
  mcpStore?: McpStore
  todoStore?: ProjectTodoStore
  taskStore?: SessionTaskStore
  runtime: { startRun(input: RuntimePayloadMap['startRun']): Promise<{ runId: string }> }
  config: () => WorkerConfig
}

/** 外部任务会话里的系统角色提示：强调交付形态与「不向用户提问」。 */
export const WORKER_ROLE_PROMPT = [
  '你正在执行一个由外部调度器（如 Codex）下发的 Worker 任务，对话由外部控制端自动发起。',
  '直接推进任务，不要停下来等待用户确认；遇到无法继续的阻塞时，如实说明阻塞原因并结束本轮。',
  '完成后在回答末尾给出简洁的交付摘要，包含：完成内容、改动的文件、执行过的验证命令及结果、遗留问题。',
].join('\n')

export interface StartWorkerRunOptions {
  /** full_auto：不要求方案门禁（由 WorkerService 另行开启会话级完全自动）。 */
  autoApprove?: boolean
  /** 会话已创建、run 尚未起跑时回调（用于给任务会话开启完全自动模式）。 */
  beforeStart?: (sessionId: string) => void
}

export interface StartedWorkerRun {
  sessionId: string
  runId: string
  modelId: string
}

/**
 * 为外部任务起一轮 Agent 运行。
 *
 * 与 `startScheduledRun` 同样只靠项目授权与渠道模型，不替外部控制端挑选附件/引用；
 * 区别是会话固定绑定到任务（workerTaskId），返工在同一段对话里继续，并且按权限配置
 * 收窄工具集合与 MCP。
 */
export async function startWorkerTaskRun(
  deps: WorkerRunnerDeps,
  task: WorkerTask,
  options: StartWorkerRunOptions = {},
): Promise<StartedWorkerRun> {
  const config = deps.config()
  const project = deps.store.getProject(task.projectId)
  if (!project) throw new Error('绑定的项目已不存在，请重新导入')
  // 跨安装恢复后未重新授权的工作区不得被后台任务间接使用。
  assertWorkspaceActive(project, '执行后台任务')
  const projectRoot = workspaceRootOf(project)

  const cached = task.sessionId ? deps.store.getSession(task.sessionId) : undefined
  const existing = cached && cached.projectId === project.id ? cached : undefined

  const channelId =
    task.input.channelId ?? config.channelId ?? existing?.channelId ?? deps.channelService.list()[0]?.id
  if (!channelId) throw new Error('还没有配置模型渠道')
  const target = deps.channelService.getTarget(channelId)
  if (!target) throw new Error('绑定的模型渠道已不存在')
  if (!target.apiKey && providerRequiresKey(target.provider)) {
    throw new Error('渠道尚未配置 API Key')
  }
  const modelId = pickChannelModel(
    target.models,
    task.input.modelId ?? config.modelId ?? existing?.modelId,
  )
  if (!modelId) throw new Error('该渠道还没有可用的模型')

  const session =
    existing ??
    deps.store.createSession({
      projectId: project.id,
      title: `🤖 ${task.input.title}`.slice(0, 80),
      channelId,
      modelId,
      mode: 'agent',
      workerTaskId: task.id,
      ...(task.sourceLabel ? { workerLabel: task.sourceLabel } : {}),
    })
  // 旧会话（任务创建时还没有来源标注）在后续返工时补上标签；已存在的不覆盖。
  if (task.sourceLabel && session.workerLabel !== task.sourceLabel) {
    deps.store.updateSession(session.id, { workerLabel: task.sourceLabel })
    session.workerLabel = task.sourceLabel
  }

  const mode = task.input.mode ?? 'write'
  const readonly = mode === 'readonly' || !config.allowFileWrite
  const baseGrants: AgentGrant[] = projectGrants(project).map((grant) => ({
    root: grant.root,
    mode: grant.mode,
    source: 'project',
  }))
  if (baseGrants.length === 0) {
    throw new Error('WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，拒绝执行后台任务')
  }
  const grants = readonly ? restrictGrantsToRead(baseGrants) : baseGrants

  const deny = workerToolDenyList(config, mode)
  // 只读与禁写共用只读档位的默认禁列表（其中已含全部写类与命令类工具）。
  const toolPolicy: AgentToolPolicy | undefined =
    deny.length > 0
      ? readonly
        ? { deny: [...new Set([...READONLY_CHILD_TOOL_DENY, ...deny])] }
        : { deny }
      : undefined

  const baseMcp: McpRunPlan = config.allowExternalMcp
    ? {
        mode: 'auto',
        servers: (deps.mcpStore?.list() ?? []).filter((server) => server.enabled !== false),
      }
    : { mode: 'off', servers: [] }

  const pluginPlan = buildPluginRunPlan(deps.plugins, {
    mode: 'agent',
    projectId: project.id,
    sessionPlugins: session.plugins ?? [],
  })
  // 插件 MCP 与外部接管开关一致：不允许外部 MCP 时不加载插件声明的服务器。
  const mcp: McpRunPlan =
    mergeMcpPlanWithPlugins(baseMcp, pluginPlan.mcpServers) ?? { mode: 'off', servers: [] }

  const context: AgentContext = {
    projectInstructions: readProjectInstructions([projectRoot]),
    // 后台任务只拿到所属项目允许的记忆（全局 + 本项目 + 本次运行会话）。
    memory: contextMemories(
      deps.memoryStore,
      { sessionId: session.id, projectId: project.id },
      `${task.input.title}\n${task.input.description ?? ''}`,
    ).items,
    todos: deps.todoStore?.list(project.id) ?? [],
    tasks: deps.taskStore ? deps.taskStore.list(session.id) : [],
    skills: mergePluginSkills(
      deps.skillStore.catalogForSession({
        projectRoot,
        skillRefs: project.skillRefs,
        skillPins: session.skillPins,
      }),
      pluginPlan,
    ),
    ...(pluginPlan.configs.length > 0 ? { pluginConfigs: pluginPlan.configs } : {}),
  }

  let prompt = composeWorkerPrompt(task.input, task.messages, task.attempt)
  if (task.resumeRequestedAt && task.checkpoint) {
    prompt = `${prompt}\n\n${task.checkpoint.resumePrompt || '本任务从暂停检查点恢复，请勿重复已完成的副作用。'}`
  }
  options.beforeStart?.(session.id)

  const visibleInput = task.messages
    .filter((message) => message.attempt === task.attempt)
    .map((message) => message.content.trim())
    .join('\n\n') || prompt
  // 侧栏收到 run.started 就会刷新，复用会话时先同步最近活动时间。
  if (existing) deps.store.updateSession(session.id, {})
  const { runId } = await deps.runtime.startRun({
    sessionId: session.id,
    input: prompt,
    visibleInput,
    source: 'worker',
    ...(task.sourceLabel ? { sourceLabel: task.sourceLabel } : {}),
    channel: {
      provider: target.provider,
      baseUrl: target.baseUrl,
      modelId,
      apiKey: target.apiKey ?? '',
    },
    grants,
    context,
    mode: 'agent',
    mcp,
    rolePrompt: WORKER_ROLE_PROMPT,
    ...(toolPolicy ? { toolPolicy } : {}),
    // 只读任务没有可拦的写入，不再要求交方案；full_auto 由会话级自动模式接管。
    planApproval: !readonly && options.autoApprove !== true,
  })

  deps.sessionLog.appendTurnStart(session.id, runId, visibleInput, [], [], {
    modelId,
    source: 'worker',
    ...(task.sourceLabel ? { sourceLabel: task.sourceLabel } : {}),
  })
  return { sessionId: session.id, runId, modelId }
}
