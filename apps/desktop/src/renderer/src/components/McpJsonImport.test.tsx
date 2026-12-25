// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { McpServersSnapshot } from '@nioma/protocol'
import { McpJsonImport } from './McpJsonImport'

const JSON_TEXT = `{
  "mcpServers": {
    "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] }
  }
}`

function installBridge(importJson: (text: string) => Promise<McpServersSnapshot>): void {
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { mcp: { importJson } },
  })
}

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('McpJsonImport', () => {
  it('parses pasted JSON live and submits the raw text to the bridge', async () => {
    const snapshot: McpServersSnapshot = {
      servers: [
        {
          name: 'memory',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-memory'],
          enabled: true,
          timeout: 60,
        },
      ],
      errors: [],
    }
    const importJson = vi.fn(async () => snapshot)
    installBridge(importJson)
    const onImported = vi.fn()
    const onDirtyChange = vi.fn()

    render(
      <McpJsonImport
        existing={[]}
        onImported={onImported}
        onCancel={() => {}}
        onDirtyChange={onDirtyChange}
      />,
    )

    const submit = screen.getByRole('button', { name: '添加' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('MCP 服务器 JSON'), { target: { value: JSON_TEXT } })
    expect(await screen.findByText('将添加 1 个服务器：')).toBeTruthy()
    expect(onDirtyChange).toHaveBeenCalledWith(true)

    fireEvent.click(screen.getByRole('button', { name: '添加 1 个服务器' }))
    await waitFor(() => expect(onImported).toHaveBeenCalledWith(snapshot))
    expect(importJson).toHaveBeenCalledWith(JSON_TEXT)
  })

  it('shows the parse error and keeps submit disabled', async () => {
    installBridge(vi.fn(async () => ({ servers: [], errors: [] })))
    render(<McpJsonImport existing={[]} onImported={() => {}} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('MCP 服务器 JSON'), { target: { value: '{ bad' } })

    expect(await screen.findByText(/JSON 解析失败/)).toBeTruthy()
    expect((screen.getByRole('button', { name: '添加' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('marks a server that would overwrite an existing name', async () => {
    installBridge(vi.fn(async () => ({ servers: [], errors: [] })))
    render(<McpJsonImport existing={['memory']} onImported={() => {}} onCancel={() => {}} />)

    fireEvent.change(screen.getByLabelText('MCP 服务器 JSON'), { target: { value: JSON_TEXT } })

    expect(await screen.findByText('同名服务器已存在，将覆盖')).toBeTruthy()
  })
})
