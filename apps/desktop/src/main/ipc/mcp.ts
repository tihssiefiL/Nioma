import { ipcMain } from 'electron'
import { MCP_IPC, validateMcpServerConfig } from '@nioma/protocol'
import type { McpProbeResult, McpServersSnapshot } from '@nioma/protocol'
import type { McpStore } from '../services/mcp-store'
import { probeMcpServer } from '../services/mcp-probe'

/** Snapshot shape every mutation returns, so the panel never re-reads twice. */
function snapshot(store: McpStore): McpServersSnapshot {
  return { servers: store.list(), errors: store.errors() }
}

export function registerMcpIpc(store: McpStore): void {
  ipcMain.handle(MCP_IPC.LIST, (): McpServersSnapshot => snapshot(store))

  ipcMain.handle(MCP_IPC.SAVE, (_event, input: unknown): McpServersSnapshot => {
    store.save(input)
    return snapshot(store)
  })

  ipcMain.handle(MCP_IPC.REMOVE, (_event, name: unknown): McpServersSnapshot => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('服务器名称无效')
    store.remove(name.trim())
    return snapshot(store)
  })

  // Probing starts a real process (stdio) or opens a real connection (HTTP), so
  // it runs on the saved definition the form is showing, before the user saves.
  ipcMain.handle(MCP_IPC.TEST, (_event, input: unknown): Promise<McpProbeResult> => {
    const config = validateMcpServerConfig(input)
    return probeMcpServer(config)
  })
}
