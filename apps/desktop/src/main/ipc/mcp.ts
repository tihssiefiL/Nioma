import { MCP_IPC, parseMcpServersJson, validateMcpServerConfig } from '@nioma/protocol'
import type { McpProbeResult, McpServersSnapshot } from '@nioma/protocol'
import type { McpStore } from '../services/mcp-store'
import type { CoreIpcRouter } from '../core/ipc-router'
import { probeMcpServer } from '../services/mcp-probe'

/** Snapshot shape every mutation returns, so the panel never re-reads twice. */
function snapshot(store: McpStore): McpServersSnapshot {
  return { servers: store.list(), errors: store.errors() }
}

export function registerMcpIpc(store: McpStore, router: CoreIpcRouter): void {
  router.handle(MCP_IPC.LIST, (): McpServersSnapshot => snapshot(store))

  router.handle(MCP_IPC.SAVE, (_event, input: unknown): McpServersSnapshot => {
    store.save(input)
    return snapshot(store)
  })

  router.handle(MCP_IPC.REMOVE, (_event, name: unknown): McpServersSnapshot => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('服务器名称无效')
    store.remove(name.trim())
    return snapshot(store)
  })

  // 主进程重新解析粘贴文本，不信任渲染层传回的配置对象。
  router.handle(MCP_IPC.IMPORT, (_event, text: unknown): McpServersSnapshot => {
    if (typeof text !== 'string') throw new Error('请粘贴 MCP 服务器 JSON')
    store.saveMany(parseMcpServersJson(text))
    return snapshot(store)
  })

  // 草稿可预先测试，但不能通过修改草稿绕过已保存的停用状态。
  router.handle(MCP_IPC.TEST, async (_event, input: unknown): Promise<McpProbeResult> => {
    const config = validateMcpServerConfig(input)
    const saved = store.list().find((server) => server.name === config.name)
    if (config.enabled === false || saved?.enabled === false) {
      return { ok: false, message: '服务器已停用，请先启用并保存后再测试', tools: [] }
    }
    return probeMcpServer(config)
  })
}
