import { ipcMain } from 'electron'
import { AGENT_IPC } from '@nioma/protocol'
import type { RuntimeEvent } from '@nioma/protocol'
import type { AgentRuntimeClient } from '../runtime/agent-runtime-client'
import { projectGrants, ProjectSessionStore } from '../services/project-session-store'
import type { ChannelService } from '../services/channel-service'
import type { SessionLog } from '../services/session-log'

export function registerAgentIpc(
  service: ChannelService,
  store: ProjectSessionStore,
  runtime: AgentRuntimeClient,
  drainEvents: () => RuntimeEvent[],
  sessionLog: SessionLog,
): void {
  ipcMain.handle(AGENT_IPC.SEND, async (_event, input: unknown) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('消息不能为空')

    const first = service.list()[0]
    if (!first) throw new Error('请先在设置里添加模型渠道')

    const target = service.getTarget(first.id)
    if (!target?.apiKey) throw new Error('渠道尚未配置 API Key')

    const grants = store
      .listProjects()
      .flatMap((project) => projectGrants(project))
      .map((grant) => ({ root: grant.root, mode: grant.mode }))

    if (grants.length === 0) {
      throw new Error('请先在设置里导入一个项目目录，Agent 才能访问文件')
    }

    const result = await runtime.startRun({
      sessionId: 'default',
      input: input.trim(),
      channel: {
        provider: target.provider,
        baseUrl: target.baseUrl,
        modelId: target.modelId,
        apiKey: target.apiKey,
      },
      grants,
    })

    sessionLog.appendTurnStart('default', result.runId, input.trim())
    return result
  })

  ipcMain.handle(AGENT_IPC.STOP, () => runtime.cancelRun())
  ipcMain.handle(AGENT_IPC.POLL, () => drainEvents())
}
