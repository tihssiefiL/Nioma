import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { AGENT_IPC } from '@nioma/protocol'
import type { AgentContext, RuntimeEvent } from '@nioma/protocol'
import type { AgentRuntimeClient } from '../runtime/agent-runtime-client'
import { projectGrants, deriveSessionTitle, ProjectSessionStore } from '../services/project-session-store'
import type { ChannelService } from '../services/channel-service'
import type { SessionLog } from '../services/session-log'
import type { MemoryStore } from '../services/memory-store'
import { inferMemories } from '../services/memory-infer'
import type { SkillStore } from '../services/skill-store'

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
): void {
  ipcMain.handle(AGENT_IPC.SEND, async (_event, input: unknown, sessionId: unknown) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('消息不能为空')
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')

    const session = store.getSession(sessionId)
    if (!session) throw new Error('会话不存在，请刷新会话列表')

    const first = service.list()[0]
    if (!first) throw new Error('请先在设置里添加模型渠道')

    const target = service.getTarget(first.id)
    if (!target?.apiKey) throw new Error('渠道尚未配置 API Key')

    // Agent runs are scoped to the session's bound project; chat runs get no
    // file grants and no project instructions/skills at all.
    const boundProject =
      session.mode === 'agent' ? store.getProject(session.projectId) : undefined
    if (session.mode === 'agent' && !boundProject) {
      throw new Error('会话绑定的项目已不存在，请重新导入项目或新建会话')
    }
    const scopeProjects = boundProject ? [boundProject] : []
    const grants = scopeProjects
      .flatMap((project) => projectGrants(project))
      .map((grant) => ({ root: grant.root, mode: grant.mode }))

    // Conservative auto-inference: explicit remember/preference statements
    // become low-confidence inferred entries before the run starts, so the
    // current turn already sees them in context.
    const existingMemory = memoryStore.list()
    for (const text of inferMemories(input, existingMemory.map((item) => item.text))) {
      memoryStore.add({ text, source: 'inferred' })
    }

    const context: AgentContext = {
      projectInstructions: readProjectInstructions(scopeProjects.map((project) => project.root)),
      memory: memoryStore.list(),
      skills:
        session.mode === 'agent'
          ? skillStore.withProjects(scopeProjects.map((project) => project.root)).list()
          : [],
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
      context,
      mode: session.mode,
    })

    sessionLog.appendTurnStart(sessionId, result.runId, input.trim())

    const title = deriveSessionTitle(session.title, input)
    if (title) store.updateSession(sessionId, { title })

    return result
  })

  ipcMain.handle(AGENT_IPC.STOP, () => runtime.cancelRun())
  ipcMain.handle(AGENT_IPC.POLL, () => drainEvents())
}