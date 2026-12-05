import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { AGENT_IPC } from '@nioma/protocol'
import type { AgentContext, AgentGrant, AttachmentInfo, RuntimeEvent } from '@nioma/protocol'
import type { AgentRuntimeClient } from '../runtime/agent-runtime-client'
import { projectGrants, deriveSessionTitle, ProjectSessionStore } from '../services/project-session-store'
import { loadContextFiles } from '../services/context-files'
import type { FileService } from '../services/file-service'
import type { ChannelService } from '../services/channel-service'
import type { SessionLog } from '../services/session-log'
import type { MemoryStore } from '../services/memory-store'
import { inferMemories } from '../services/memory-infer'
import type { SkillStore } from '../services/skill-store'
import type { InteractionBroker } from '../services/interaction-broker'
import type { AttachmentService } from '../services/attachment-service'

/** Read NIOMA.md from each project root and concatenate with a header. */
function readProjectInstructions(roots: string[]): string {
  const blocks: string[] = []
  for (const root of roots) {
    const path = join(root, 'NIOMA.md')
    if (!existsSync(path)) continue
    try {
      const text = readFileSync(path, 'utf8').trim()
      if (text) blocks.push(text)
    } catch {
      // Skip unreadable instruction files.
    }
  }
  return blocks.join('\n\n')
}

export function registerAgentIpc(
  service: ChannelService,
  store: ProjectSessionStore,
  runtime: AgentRuntimeClient,
  drainEvents: () => RuntimeEvent[],
  sessionLog: SessionLog,
  memoryStore: MemoryStore,
  skillStore: SkillStore,
  fileService: FileService,
  interactions: InteractionBroker,
  attachmentService: AttachmentService,
): void {
  ipcMain.handle(
    AGENT_IPC.SEND,
    async (_event, input: unknown, sessionId: unknown, referencedPaths: unknown, attachmentIds: unknown) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('消息不能为空')
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    const mentions =
      Array.isArray(referencedPaths) && referencedPaths.every((path) => typeof path === 'string')
        ? (referencedPaths as string[])
        : []
    const selectedAttachmentIds =
      Array.isArray(attachmentIds) && attachmentIds.every((id) => typeof id === 'string')
        ? (attachmentIds as string[])
        : []

    const session = store.getSession(sessionId)
    if (!session) throw new Error('会话不存在，请刷新会话列表')

    // Legacy sessions without a binding use the first configured channel;
    // once bound, a deleted channel must be reselected explicitly instead of
    // silently sending the conversation through an unrelated provider.
    const channelId = session.channelId || service.list()[0]?.id
    if (!channelId) throw new Error('请先在设置里添加模型渠道')

    const target = service.getTarget(channelId)
    if (!target) throw new Error('当前会话绑定的模型渠道已不存在，请在对话顶部重新选择')
    if (!target.apiKey) throw new Error('渠道尚未配置 API Key')

    // Agent runs are scoped to the session's bound project; chat runs get no
    // file grants and no project instructions/skills at all.
    const boundProject =
      session.mode === 'agent' ? store.getProject(session.projectId) : undefined
    if (session.mode === 'agent' && !boundProject) {
      throw new Error('会话绑定的项目已不存在，请重新导入项目或新建会话')
    }
    const scopeProjects = boundProject ? [boundProject] : []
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
    const grants: AgentGrant[] = scopeProjects
      .flatMap((project) => projectGrants(project))
      .map((grant) => ({ root: grant.root, mode: grant.mode, source: 'project' }))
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

    // Conservative auto-inference: explicit remember/preference statements
    // become low-confidence inferred entries before the run starts, so the
    // current turn already sees them in context.
    const existingMemory = memoryStore.list()
    for (const text of inferMemories(input, existingMemory.map((item) => item.text))) {
      memoryStore.add({ text, source: 'inferred' })
    }

    // Memory injection: global entries (no projectId) plus, in agent mode,
    // entries scoped to the bound project. Chat sessions keep globals only.
    const allMemory = memoryStore.list()
    const scopedMemory = allMemory.filter(
      (item) => !item.projectId || (session.mode === 'agent' && item.projectId === session.projectId),
    )

    // @-mentions only resolve in agent mode (no file grants in chat), and
    // only inside the bound project root; loadContextFiles enforces both
    // by construction (it only runs with a project, paths stay in-root).
    const sessionFiles =
      session.mode === 'agent' && boundProject && mentions.length > 0
        ? loadContextFiles(boundProject.root, mentions, fileService)
        : []
    const projectFiles =
      session.mode === 'agent' && boundProject && boundProject.contextFiles?.length
        ? loadContextFiles(boundProject.root, boundProject.contextFiles, fileService)
        : []

    const context: AgentContext = {
      projectInstructions: readProjectInstructions(scopeProjects.map((project) => project.root)),
      memory: scopedMemory,
      skills:
        session.mode === 'agent'
          ? skillStore.withProjects(scopeProjects.map((project) => project.root)).list()
          : [],
      ...(sessionFiles.length > 0 ? { sessionFiles } : {}),
      ...(projectFiles.length > 0 ? { projectFiles } : {}),
    }

    const result = await runtime.startRun({
      sessionId,
      input: input.trim(),
      channel: {
        provider: target.provider,
        baseUrl: target.baseUrl,
        modelId: target.modelId,
        apiKey: target.apiKey,
      },
      grants,
      attachments,
      context,
      mode: session.mode,
    })

    sessionLog.appendTurnStart(sessionId, result.runId, input.trim(), attachmentInfo)

    const title = deriveSessionTitle(session.title, input)
    // Every send refreshes the session: sidebar ordering, the relative
    // "X 天前" stamp and the 30-day archive split all read updatedAt.
    // The title patch is optional; the timestamp bump is the point.
    store.updateSession(sessionId, title ? { title } : {})

    return result
  })

  ipcMain.handle(AGENT_IPC.STOP, () => {
    // A pending approval/question belongs to the run being stopped: resolve it
    // instead of leaving the runtime blocked on a dialog the user dismissed.
    interactions.cancelAll()
    return runtime.cancelRun()
  })
  ipcMain.handle(AGENT_IPC.PENDING, () => interactions.listPending())
  ipcMain.handle(AGENT_IPC.RESPOND, (_event, interactionId: unknown, payload: unknown) => {
    if (typeof interactionId !== 'string' || !interactionId) {
      throw new Error('交互 ID 无效')
    }
    return interactions.respond(interactionId, payload)
  })
  ipcMain.handle(AGENT_IPC.POLL, () => drainEvents())
}