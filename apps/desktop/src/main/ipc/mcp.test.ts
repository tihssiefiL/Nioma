import { expect, it, vi } from 'vitest'
import { MCP_IPC } from '@nioma/protocol'
import type { McpStore } from '../services/mcp-store'
import { registerMcpIpc } from './mcp'

const { handle, probe } = vi.hoisted(() => ({ handle: vi.fn(), probe: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle } }))
vi.mock('../services/mcp-probe', () => ({ probeMcpServer: probe }))

it('拒绝停用配置和未保存的重新启用，允许测试新服务器', async () => {
  const server = { name: 'local', transport: 'stdio', command: 'node', enabled: false }
  registerMcpIpc({ list: () => [server] } as unknown as McpStore)
  const test = handle.mock.calls.find(([channel]) => channel === MCP_IPC.TEST)![1]
  await expect(test(null, { ...server, name: 'draft' })).resolves.toMatchObject({ ok: false })
  await expect(test(null, { ...server, enabled: true })).resolves.toMatchObject({ ok: false })
  expect(probe).not.toHaveBeenCalled()
  await test(null, { ...server, name: 'new', enabled: true })
  expect(probe).toHaveBeenCalledOnce()
})
