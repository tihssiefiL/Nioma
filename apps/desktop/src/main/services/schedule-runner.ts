import { pickChannelModel, type AgentContext, type AgentGrant, type Schedule } from '@nioma/protocol'
import type { RuntimePayloadMap } from '@nioma/protocol'
import type { ChannelService } from './channel-service'
import type { MemoryStore } from './memory-store'
import type { ProjectSessionStore } from './project-session-store'
import { projectGrants } from './project-session-store'
import type { ProjectTodoStore } from './project-todo-store'
import type { SessionLog } from './session-log'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'
import { readProjectInstructions } from './project-instructions'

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
}

/**
 * 定时任务触发的一轮对话。
 *
 * 刻意只支持 Agent 模式的一条纯文本请求：没有附件、没有 @ 引用、MCP 关闭。
 * 这三样都需要用户在场挑选，自动任务里替用户决定等于悄悄扩大授权面。文件授权
 * 仍然只来自绑定项目，和手动发消息完全一致。
 */
export async function startScheduledRun(
  deps: ScheduledRunDeps,
  schedule: Schedule,
): Promise<{ sessionId: string; runId: string }> {
  const project = deps.store.getProject(schedule.projectId)
  if (!project) throw new Error('绑定项目已不存在，请重新导入')

  const cached = schedule.sessionId ? deps.store.getSession(schedule.sessionId) : undefined
  // 防御：旧会话必须属于当前绑定项目，项目改过但残留旧会话时新建一段。
  const existing = cached && cached.projectId === project.id ? cached : undefined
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
      projectId: project.id,
      title: `⏱ ${schedule.title}`.slice(0, 80),
      channelId,
      modelId,
    })

  const grants: AgentGrant[] = projectGrants(project).map((grant) => ({
    root: grant.root,
    mode: grant.mode,
    source: 'project',
  }))

  const context: AgentContext = {
    projectInstructions: readProjectInstructions([project.root]),
    memory: deps.memoryStore
      .list()
      .filter((item) => !item.projectId || item.projectId === project.id),
    todos: deps.todoStore?.list(project.id) ?? [],
    tasks: deps.taskStore ? deps.taskStore.list(session.id) : [],
    skills: deps.skillStore.catalogForSession({
      projectRoot: project.root,
      skillRefs: project.skillRefs,
      skillPins: session.skillPins,
    }),
  }

  const { runId } = await deps.runtime.startRun({
    sessionId: session.id,
    input: schedule.prompt,
    channel: {
      provider: target.provider,
      baseUrl: target.baseUrl,
      modelId,
      apiKey: target.apiKey ?? '',
    },
    grants,
    context,
    mode: 'agent',
    // 自动任务不替用户跳过方案审批：用户没在场，就不能替他点头。
    planApproval: deps.isPlanBypassed?.(session.id) !== true,
  })

  deps.sessionLog.appendTurnStart(session.id, runId, schedule.prompt, [], [], { modelId, source: 'schedule' })
  deps.store.updateSession(session.id, { title: session.title })
  return { sessionId: session.id, runId }
}
