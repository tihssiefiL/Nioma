import { expect, it, vi } from 'vitest'
import { MCP_IPC } from '@nioma/protocol'
import type { McpStore } from '../services/mcp-store'
import { createMemoryIpcRouter } from '../core/ipc-router'
import { registerMcpIpc } from './mcp'

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }))
vi.mock('../services/mcp-probe', () => ({ probeMcpServer: probe }))

it('拒绝停用配置和未保存的重新启用，允许测试新服务器', async () => {
  const server = { name: 'local', transport: 'stdio', command: 'node', enabled: false }
  const router = createMemoryIpcRouter()
  registerMcpIpc({ list: () => [server] } as unknown as McpStore, router)
  const test = (input: unknown): Promise<unknown> => router.invoke(MCP_IPC.TEST, input) as Promise<unknown>
  await expect(test({ ...server, name: 'draft' })).resolves.toMatchObject({ ok: false })
  await expect(test({ ...server, enabled: true })).resolves.toMatchObject({ ok: false })
  expect(probe).not.toHaveBeenCalled()
  await test({ ...server, name: 'new', enabled: true })
  expect(probe).toHaveBeenCalledOnce()
})

it('从 JSON 批量导入服务器，无效内容不写入', () => {
  const saveMany = vi.fn()
  const servers = [{ name: 'memory', transport: 'stdio', command: 'npx', enabled: true, timeout: 60 }]
  const router = createMemoryIpcRouter()
  registerMcpIpc({ list: () => servers, errors: () => [], saveMany } as unknown as McpStore, router)
  const importHandler = (input: unknown): unknown => router.invoke(MCP_IPC.IMPORT, input)

  expect(() => importHandler(42)).toThrow('请粘贴')
  expect(() => importHandler('{ bad')).toThrow('JSON 解析失败')
  expect(saveMany).not.toHaveBeenCalled()

  const result = importHandler('{"mcpServers":{"memory":{"command":"npx"}}}')
  expect(saveMany).toHaveBeenCalledWith([
    expect.objectContaining({ name: 'memory', transport: 'stdio', command: 'npx' }),
  ])
  expect(result).toEqual({ servers, errors: [] })
})
