import { existsSync, readFileSync } from 'node:fs'
import {
  parseStoredMcpServer,
  sharesMcpToolNamespace,
  toStoredMcpServer,
  validateMcpServerConfig,
  type McpServerConfig,
} from '@nioma/protocol'
import { getMcpPath } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

interface StoreShape {
  version: 1
  mcpServers: Record<string, unknown>
}

/**
 * MCP servers Nioma owns, stored in `~/.nioma/mcp.json` in the portable
 * `mcpServers` shape (the same keys Claude Desktop and Pi use), so a definition
 * can be pasted in from either.
 *
 * Entries are kept exactly as written: a hand-edited or partially invalid entry
 * is reported through {@link errors} but never dropped by an unrelated save, and
 * a file that cannot be parsed blocks writes instead of being overwritten.
 */
export class McpStore {
  private raw: Record<string, unknown> = {}
  private loadError: string | undefined
  private entryErrors: string[] = []
  private readonly storePath: string

  constructor(storePath: string = getMcpPath()) {
    this.storePath = storePath
    this.load()
  }

  /** Readable servers, sorted by name. */
  list(): McpServerConfig[] {
    return this.readServers()
      .map((entry) => entry.config)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Enabled servers only, i.e. what a run may register. */
  enabled(): McpServerConfig[] {
    return this.list().filter((server) => server.enabled !== false)
  }

  get(name: string): McpServerConfig | undefined {
    return this.list().find((server) => server.name === name)
  }

  /**
   * Problems found while loading: the file itself (`loadError`) or single
   * entries. The settings panel shows them above the list.
   */
  errors(): string[] {
    return [...(this.loadError ? [this.loadError] : []), ...this.entryErrors]
  }

  /** Create or replace one server; returns the new list. */
  save(input: unknown): McpServerConfig[] {
    this.assertWritable()
    const config = validateMcpServerConfig(input)

    // `a-b` and `a_b` would share one tool namespace, and Pi refuses a second
    // server in that namespace at registration time — catch it while saving
    // instead of failing the whole run later.
    const clash = this.list().find(
      (server) => server.name !== config.name && sharesMcpToolNamespace(server.name, config.name),
    )
    if (clash) {
      throw new Error(`服务器名称与「${clash.name}」冲突：两者会共享同一套工具命名（- 和 _ 等价）`)
    }

    this.raw = { ...this.raw, [config.name]: toStoredMcpServer(config) }
    this.flush()
    return this.list()
  }

  /** Remove one server; returns the new list. */
  remove(name: string): McpServerConfig[] {
    this.assertWritable()
    if (!Object.prototype.hasOwnProperty.call(this.raw, name)) {
      throw new Error('MCP 服务器不存在，请刷新后重试')
    }
    const next = { ...this.raw }
    delete next[name]
    this.raw = next
    this.flush()
    return this.list()
  }

  private readServers(): Array<{ config: McpServerConfig }> {
    const servers: Array<{ config: McpServerConfig }> = []
    this.entryErrors = []

    for (const [name, value] of Object.entries(this.raw)) {
      const parsed = parseStoredMcpServer(name, value)
      if (typeof parsed === 'string') {
        this.entryErrors.push(`${name}：${parsed}`)
        continue
      }
      servers.push({ config: parsed })
    }

    return servers
  }

  private assertWritable(): void {
    if (!this.loadError) return
    throw new Error(
      `无法解析 ${this.storePath}，已停止写入以免覆盖你的配置。请修复或删除该文件后重试（${this.loadError}）`,
    )
  }

  private load(): void {
    if (!existsSync(this.storePath)) return

    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.storePath, 'utf8'))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.loadError = `${this.storePath}：${message}`
      return
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.loadError = `${this.storePath}：文件内容不是对象`
      return
    }

    const shape = parsed as Partial<StoreShape>
    const servers = shape.mcpServers
    if (servers !== undefined && (typeof servers !== 'object' || servers === null || Array.isArray(servers))) {
      this.loadError = `${this.storePath}：mcpServers 必须是对象`
      return
    }

    this.raw = (servers as Record<string, unknown> | undefined) ?? {}
  }

  private flush(): void {
    const data: StoreShape = { version: 1, mcpServers: this.raw }
    writeJsonFileAtomic(this.storePath, data)
    this.loadError = undefined
    this.readServers()
  }
}
