import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpStore } from './mcp-store'

let tempDir: string | null = null

function makeStore(): { store: McpStore; path: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-mcp-'))
  const path = join(tempDir, 'mcp.json')
  return { store: new McpStore(path), path }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('McpStore', () => {
  it('starts empty when the file does not exist and writes the portable shape', () => {
    const { store, path } = makeStore()
    expect(store.list()).toEqual([])

    store.save({
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-memory'],
      description: '记忆服务器',
      enabled: true,
      timeout: 30,
    })

    const file = JSON.parse(readFileSync(path, 'utf8')) as {
      version: number
      mcpServers: Record<string, unknown>
    }
    expect(file.version).toBe(1)
    expect(file.mcpServers).toEqual({
      memory: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'server-memory'],
        description: '记忆服务器',
        timeout: 30,
      },
    })
  })

  it('reloads what it saved, sorted by name', () => {
    const { store, path } = makeStore()
    store.save({ name: 'zeta', transport: 'http', url: 'https://z.example/mcp' })
    store.save({ name: 'alpha', transport: 'stdio', command: 'node' })

    const reopened = new McpStore(path)
    expect(reopened.list().map((server) => server.name)).toEqual(['alpha', 'zeta'])
    expect(reopened.get('zeta')?.url).toBe('https://z.example/mcp')
  })

  it('replaces an existing entry on save and reports enabled servers only', () => {
    const { store } = makeStore()
    store.save({ name: 'docs', transport: 'http', url: 'https://a.example/mcp', enabled: false })
    store.save({ name: 'docs', transport: 'http', url: 'https://b.example/mcp' })

    expect(store.list()).toHaveLength(1)
    expect(store.get('docs')?.url).toBe('https://b.example/mcp')
    expect(store.enabled().map((server) => server.name)).toEqual(['docs'])
  })

  it('refuses names that share a tool namespace', () => {
    const { store } = makeStore()
    store.save({ name: 'my-docs', transport: 'http', url: 'https://a.example/mcp' })

    expect(() =>
      store.save({ name: 'my_docs', transport: 'http', url: 'https://b.example/mcp' }),
    ).toThrow('冲突')
    expect(store.list().map((server) => server.name)).toEqual(['my-docs'])
  })

  it('removes an entry and rejects unknown names', () => {
    const { store } = makeStore()
    store.save({ name: 'docs', transport: 'http', url: 'https://a.example/mcp' })

    expect(store.remove('docs')).toEqual([])
    expect(() => store.remove('docs')).toThrow('不存在')
  })

  it('keeps hand-edited entries and reports the broken ones instead of dropping them', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mcp-'))
    const path = join(tempDir, 'mcp.json')
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        mcpServers: {
          good: { type: 'stdio', command: 'node' },
          broken: { type: 'stdio' },
          weird: { transport: 'carrier-pigeon' },
        },
      }),
    )

    const store = new McpStore(path)
    expect(store.list().map((server) => server.name)).toEqual(['good'])
    expect(store.errors()).toHaveLength(2)

    store.save({ name: 'newer', transport: 'stdio', command: 'npx' })
    const file = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(Object.keys(file.mcpServers).sort()).toEqual(['broken', 'good', 'newer', 'weird'])
  })

  it('blocks writes when the file cannot be parsed, so it is never overwritten', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mcp-'))
    const path = join(tempDir, 'mcp.json')
    writeFileSync(path, '{ not json')

    const store = new McpStore(path)
    expect(store.list()).toEqual([])
    expect(store.errors()[0]).toContain('mcp.json')
    expect(() => store.save({ name: 'docs', transport: 'stdio', command: 'node' })).toThrow(
      '停止写入',
    )
    expect(readFileSync(path, 'utf8')).toBe('{ not json')
  })

  it('rejects an mcpServers field that is not an object', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mcp-'))
    const path = join(tempDir, 'mcp.json')
    writeFileSync(path, JSON.stringify({ mcpServers: [] }))

    const store = new McpStore(path)
    expect(store.errors()[0]).toContain('mcpServers')
    expect(() => store.save({ name: 'docs', transport: 'stdio', command: 'node' })).toThrow()
  })
})
