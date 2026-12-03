import { ipcMain } from 'electron'
import { AGENT_IPC } from '@nioma/protocol'
import type { RuntimeEvent } from '@nioma/protocol'
import type { AgentRuntimeClient } from '../runtime/agent-runtime-client'
import type { ChannelService } from '../services/channel-service'

export function registerAgentIpc(
  service: ChannelService,
  runtime: AgentRuntimeClient,
  drainEvents: () => RuntimeEvent[],
): void {
  ipcMain.handle(AGENT_IPC.SEND, async (_event, input: unknown) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('消息不能为空')

    const first = service.list()[0]
    if (!first) throw new Error('请先在设置里添加模型渠道')

    const target = service.getTarget(first.id)
    if (!target?.apiKey) throw new Error('渠道尚未配置 API Key')

    return runtime.startRun({
      sessionId: 'default',
      input: input.trim(),
      channel: {
        provider: target.provider,
        baseUrl: target.baseUrl,
        modelId: target.modelId,
        apiKey: target.apiKey,
      },
    })
  })

  ipcMain.handle(AGENT_IPC.STOP, () => runtime.cancelRun())
  ipcMain.handle(AGENT_IPC.POLL, () => drainEvents())
}
