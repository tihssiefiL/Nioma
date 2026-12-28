import { prepareScheduleOutput } from './schedule-output'
import { ensureGeneralWorkspace } from './general-workspace'
import { pickChannelModel, sessionScopeOf, type AgentContext, type AgentGrant, type Schedule } from '@nioma/protocol'
import type { RuntimePayloadMap } from '@nioma/protocol'
import type { ChannelService } from './channel-service'
import type { MemoryStore } from './memory-store'
import { contextMemories } from './memory-retrieval'
import type { ProjectSessionStore } from './project-session-store'
import { projectGrants } from './project-session-store'
import {
  assertWorkspaceActive,
  workspaceRootOf,
} from './workspace-authorization'
import type { ProjectTodoStore } from './project-todo-store'
import type { SessionLog } from './session-log'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'
import { readProjectInstructions } from './project-instructions'
import type { PluginManager } from './plugins/plugin-manager'
import {
  buildPluginRunPlan,
  expandPluginInput,
  mergePluginSkills,
  pluginOnlyMcpPlan,
} from './plugin-run'

export interface ScheduledRunDeps {
  store: ProjectSessionStore
  channelService: ChannelService
  sessionLog: SessionLog
  memoryStore: MemoryStore
  skillStore: SkillStore
  runtime: { startRun(input: RuntimePayloadMap['startRun']): Promise<{ runId: string }> }
  todoStore?: ProjectTodoStore
  taskStore?: SessionTaskStore
  isPlanBypassed?: (sessionId: string) => boolean
  /** 插件系统：解析该会话生效的插件技能与指令。 */
  plugins?: PluginManager
}

export async function startScheduledRun(deps: ScheduledRunDeps, schedule: Schedule) {
  const general = schedule.mode === 'chat'
  const project = general ? undefined : deps.store.getProject(schedule.projectId)
  if (!general && !project) throw new Error('绑定项目已不存在，请重新导入')
  if (project) assertWorkspaceActive(project, '执行定时任务')
  const existing = schedule.sessionId ? deps.store.getSession(schedule.sessionId) : undefined
  if (schedule.sessionId && !existing) throw new Error('目标会话已删除，请重新选择会话')
  if (existing && (existing.mode !== 'agent' || existing.origin === 'child' || existing.childWriteScope ||
      existing.flow || existing.workerTaskId || existing.projectId !== (project?.id ?? '') ||
      sessionScopeOf(existing) !== (general ? 'general' : 'project'))) {
    throw new Error('会话与定时任务不匹配，请重新选择')
  }
  const channelId = schedule.channelId ?? existing?.channelId ?? deps.channelService.list()[0]?.id
  if (!channelId) throw new Error('还没有配置模型渠道')

  const target = deps.channelService.getTarget(channelId)
  if (!target) throw new Error('绑定的模型渠道已不存在')
  const modelId = pickChannelModel(target.models, schedule.modelId ?? existing?.modelId)
  if (!modelId) throw new Error('该渠道还没有可用的模型')

  // 同一任务复用同一段对话：跑完的结论留在会话里，用户随时能翻。
  const session =
    existing ??
    deps.store.createSession({
      projectId: project?.id ?? '',
      scope: general ? 'general' : 'project',
      title: `⏱ ${schedule.title}`.slice(0, 80),
      channelId,
      modelId,
    })

  const workspace = project ? projectGrants(project) : [{
    root: ensureGeneralWorkspace(session.id), mode: 'write' as const,
    source: 'general-workspace' as const, grantedAt: Date.now(),
  }]
  if (workspace.length === 0) {
    throw new Error('WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，拒绝执行定时任务')
  }
  const saveReply = prepareScheduleOutput(schedule, workspace[0]!)
  const grants: AgentGrant[] = workspace.map(({ root, mode }) => ({
    root, mode, source: general ? 'general-workspace' : 'project',
  }))

  // 插件运行计划：与手动发送同一套三级生效规则；定时任务没有会话级指定之外的
  // 交互，所以只带项目覆盖与会话记录里已存的指定。
  const pluginPlan = buildPluginRunPlan(deps.plugins, {
    mode: 'agent',
    projectId: project?.id,
    sessionPlugins: session.plugins ?? [],
  })
  // 快捷指令：定时任务的提示词也可以写成 `/weekly …`，命中即展开为模板正文。
  const expanded = expandPluginInput(pluginPlan, schedule.prompt)
  const pluginMcp = pluginOnlyMcpPlan(pluginPlan)

  const context: AgentContext = {
    projectInstructions: project ? readProjectInstructions([workspaceRootOf(project)]) : undefined,
    // 定时任务与会话一样的可见范围：全局 + 绑定项目 + 本次运行的会话；
    // 未绑定项目的通用定时任务只有全局记忆。
    memory: contextMemories(
      deps.memoryStore,
      {
        sessionId: session.id,
        ...(project ? { projectId: project.id } : {}),
      },
      schedule.prompt,
    ).items,
    todos: project ? deps.todoStore?.list(project.id) ?? [] : [],
    tasks: project && deps.taskStore ? deps.taskStore.list(session.id) : [],
    skills: mergePluginSkills(
      deps.skillStore.catalogForSession({
        ...(project ? { projectRoot: workspaceRootOf(project), skillRefs: project.skillRefs } : {}),
        skillPins: session.skillPins,
      }),
      pluginPlan,
    ),
    ...(pluginPlan.configs.length > 0 ? { pluginConfigs: pluginPlan.configs } : {}),
  }

  const branch = deps.sessionLog.readSession(session.id)
  const leaf = branch.turns.at(-1)?.piLeafId
  const { runId } = await deps.runtime.startRun({
    sessionId: session.id,
    ...(general ? { scope: 'general' as const, tools: session.tools ?? 'auto' } : {}),
    ...(branch.branched ? (leaf ? { piStartLeafId: leaf } : { piStartBeforeIndex: branch.turns.length }) : {}),
    input: expanded.input.trim() || schedule.prompt,
    scheduledInput: schedule.prompt,
    channel: {
      provider: target.provider,
      baseUrl: target.baseUrl,
      modelId,
      apiKey: target.apiKey ?? '',
    },
    grants,
    context,
    mode: 'agent',
    // 插件声明的 MCP 服务器随计划加载；用户 MCP 在定时任务里仍然关闭。
    ...(pluginMcp ? { mcp: pluginMcp } : {}),
    // 与手动 Chat 一致：通用助手不注册 propose_plan，只有项目会话使用方案审批。
    planApproval: !general && deps.isPlanBypassed?.(session.id) !== true,
  })

  deps.sessionLog.appendTurnStart(session.id, runId, schedule.prompt, [], [], { modelId, source: 'schedule' })
  deps.store.updateSession(session.id, { title: session.title })
  return { sessionId: session.id, runId, saveReply }
}
