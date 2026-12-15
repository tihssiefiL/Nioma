import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_WORKER_CONFIG,
  WORKER_CLIENT_KIND_LABELS,
  isWorkerClientKind,
  sanitizeWorkerConfig,
  validateWorkerConfig,
  type WorkerClient,
  type WorkerClientKind,
  type WorkerConfig,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

interface WorkerFile {
  version: 1
  config: WorkerConfig
  clients: WorkerClient[]
}

/**
 * 外部接管的非敏感配置：开关、端口、默认模型、审批策略、项目授权与客户端元数据。
 *
 * Token 明文不落这个文件（存 SecretStore），这里只留客户端身份与最近使用时间。
 * 与 schedules / channel 配置同构：单 JSON 文件、内存投影、原子写回。
 */
export class WorkerConfigStore {
  private config: WorkerConfig = { ...DEFAULT_WORKER_CONFIG, allowedProjectIds: [] }
  private clients: WorkerClient[] = []

  constructor(private readonly file: string = join(getConfigDir(), 'worker-config.json')) {
    this.load()
  }

  getConfig(): WorkerConfig {
    return { ...this.config, allowedProjectIds: [...this.config.allowedProjectIds] }
  }

  saveConfig(input: unknown): WorkerConfig {
    const next = sanitizeWorkerConfig(input)
    const error = validateWorkerConfig(next)
    if (error) throw new Error(error)
    this.config = next
    this.save()
    return this.getConfig()
  }

  listClients(): WorkerClient[] {
    return this.clients.map((client) => ({ ...client }))
  }

  getClient(id: string): WorkerClient | undefined {
    const found = this.clients.find((client) => client.id === id)
    return found ? { ...found } : undefined
  }

  addClient(kind: WorkerClientKind, name: string | undefined, now = Date.now()): WorkerClient {
    const id = `wc-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const label = name?.trim() || WORKER_CLIENT_KIND_LABELS[kind]
    const client: WorkerClient = { id, kind, name: label.slice(0, 60), createdAt: now }
    this.clients = [...this.clients, client]
    this.save()
    return { ...client }
  }

  /** 撤销授权：元数据一并移除，对应 token 由调用方从密文库删除。 */
  revokeClient(id: string): boolean {
    const existed = this.clients.some((client) => client.id === id)
    if (!existed) return false
    this.clients = this.clients.filter((client) => client.id !== id)
    this.save()
    return true
  }

  touchClient(id: string, now = Date.now()): void {
    let touched = false
    this.clients = this.clients.map((client) => {
      if (client.id !== id) return client
      touched = true
      return { ...client, lastUsedAt: now }
    })
    if (touched) this.save()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<WorkerFile>
      if (parsed.config) {
        const config = sanitizeWorkerConfig(parsed.config)
        // 存储里坏掉的配置不顶掉默认值：保留能读的部分，校验失败时回到默认。
        this.config = validateWorkerConfig(config) === null ? config : { ...DEFAULT_WORKER_CONFIG, allowedProjectIds: [] }
      }
      this.clients = Array.isArray(parsed.clients)
        ? parsed.clients
            .filter(
              (client): client is WorkerClient =>
                typeof client?.id === 'string' && isWorkerClientKind(client.kind),
            )
            .map((client) => ({
              id: client.id,
              kind: client.kind,
              name: typeof client.name === 'string' ? client.name : WORKER_CLIENT_KIND_LABELS[client.kind],
              createdAt: typeof client.createdAt === 'number' ? client.createdAt : Date.now(),
              ...(typeof client.lastUsedAt === 'number' ? { lastUsedAt: client.lastUsedAt } : {}),
            }))
        : []
    } catch {
      // 损坏文件按空配置处理，不覆盖原文件。
      this.config = { ...DEFAULT_WORKER_CONFIG, allowedProjectIds: [] }
      this.clients = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: WorkerFile = { version: 1, config: this.config, clients: this.clients }
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(temp, this.file)
  }
}
