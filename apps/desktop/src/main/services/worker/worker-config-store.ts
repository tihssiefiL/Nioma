import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_WORKER_CONFIG,
  WORKER_CLIENT_KIND_LABELS,
  isWorkerClientKind,
  sanitizeWorkerCapabilities,
  sanitizeWorkerConfig,
  validateWorkerConfig,
  type WorkerCapability,
  type WorkerClient,
  type WorkerClientKind,
  type WorkerConfig,
  type WorkerProjectRequest,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

interface WorkerFile {
  version: 1
  config: WorkerConfig
  clients: WorkerClient[]
  projectRequests?: WorkerProjectRequest[]
}

/**
 * 外部接管的非敏感配置：开关、端口、默认模型、审批策略、项目授权与客户端元数据。
 *
 * Token 明文不落这个文件（存 SecretStore），这里只留客户端身份与最近使用时间。
 * 与 schedules / channel 配置同构：单 JSON 文件、内存投影、原子写回。
 */
/** 客户端自报名字落盘前的收窄：去控制字符、折叠空白、限长。 */
function sanitizeReportedName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned ? cleaned.slice(0, 60) : undefined
}

export class WorkerConfigStore {
  private config: WorkerConfig = { ...DEFAULT_WORKER_CONFIG, allowedProjectIds: [] }
  private clients: WorkerClient[] = []
  private requests: WorkerProjectRequest[] = []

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

  /** 更新客户端的能力与作用域（由本地用户在设置页配置）。 */
  updateClientPermissions(
    clientId: string,
    input: {
      permissions?: unknown
      projectIds?: unknown
      allowOrdinarySessions?: unknown
    },
  ): WorkerClient | undefined {
    let updated: WorkerClient | undefined
    this.clients = this.clients.map((client) => {
      if (client.id !== clientId) return client
      updated = {
        ...client,
        ...(input.permissions !== undefined
        ? { permissions: sanitizeWorkerCapabilities(input.permissions) }
        : {}),
        ...(Array.isArray(input.projectIds)
          ? {
              projectIds: [
                ...new Set(
                  input.projectIds.filter(
                    (id): id is string => typeof id === 'string' && id.trim() !== '',
                  ),
                ),
              ],
            }
          : {}),
        ...(input.allowOrdinarySessions !== undefined
          ? { allowOrdinarySessions: input.allowOrdinarySessions === true }
          : {}),
      }
      return updated
    })
    if (updated) this.save()
    return updated ? { ...updated } : undefined
  }

  listProjectRequests(): WorkerProjectRequest[] {
    return this.requests.map((request) => ({ ...request }))
  }

  addProjectRequest(input: {
    clientId: string
    projectId: string
    action: 'grant' | 'revoke'
    reason?: string
    now?: number
  }): WorkerProjectRequest {
    const existing = this.requests.find(
      (request) =>
        request.status === 'pending' &&
        request.clientId === input.clientId &&
        request.projectId === input.projectId &&
        request.action === input.action,
    )
    if (existing) return { ...existing }
    const now = input.now ?? Date.now()
    const request: WorkerProjectRequest = {
      id: `wpr-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      clientId: input.clientId,
      projectId: input.projectId,
      action: input.action,
      ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
      status: 'pending',
      createdAt: now,
    }
    this.requests = [...this.requests.slice(-99), request]
    this.save()
    return { ...request }
  }

  decideProjectRequest(
    requestId: string,
    approve: boolean,
    now = Date.now(),
  ): WorkerProjectRequest | undefined {
    let decided: WorkerProjectRequest | undefined
    this.requests = this.requests.map((request) => {
      if (request.id !== requestId || request.status !== 'pending') return request
      decided = { ...request, status: approve ? 'approved' : 'rejected', decidedAt: now }
      return decided
    })
    if (!decided) return undefined
    if (approve) {
      const target = decided
      if (target.action === 'grant') {
        const config = this.getConfig()
        if (!config.allowedProjectIds.includes(target.projectId)) {
          this.config = {
            ...config,
            allowedProjectIds: [...config.allowedProjectIds, target.projectId],
          }
        }
      } else {
        const config = this.getConfig()
        this.config = {
          ...config,
          allowedProjectIds: config.allowedProjectIds.filter((id) => id !== target.projectId),
        }
      }
    }
    this.save()
    return { ...decided }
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

  /** 记录客户端在 MCP initialize 里自报的名字（仅作来源标注）；没变化不落盘。 */
  noteClientReportedName(id: string, name: unknown): WorkerClient | undefined {
    const cleaned = sanitizeReportedName(name)
    const existing = this.clients.find((client) => client.id === id)
    if (!existing) return undefined
    if (!cleaned || existing.reportedName === cleaned) return { ...existing }
    let updated: WorkerClient | undefined
    this.clients = this.clients.map((client) => {
      if (client.id !== id) return client
      updated = { ...client, reportedName: cleaned }
      return updated
    })
    if (updated) this.save()
    return updated ? { ...updated } : undefined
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
              ...(Array.isArray(client.permissions)
                ? { permissions: sanitizeWorkerCapabilities(client.permissions) }
                : {}),
              ...(Array.isArray(client.projectIds)
                ? {
                    projectIds: client.projectIds.filter(
                      (id): id is string => typeof id === 'string' && id.trim() !== '',
                    ),
                  }
                : {}),
              ...(client.allowOrdinarySessions === true ? { allowOrdinarySessions: true } : {}),
              ...(typeof client.reportedName === 'string' && client.reportedName.trim()
                ? { reportedName: sanitizeReportedName(client.reportedName) }
                : {}),
            }))
        : []
      this.requests = Array.isArray(parsed.projectRequests)
        ? parsed.projectRequests.filter(
            (request): request is WorkerProjectRequest =>
              typeof request?.id === 'string' &&
              typeof request.projectId === 'string' &&
              (request.action === 'grant' || request.action === 'revoke'),
          )
        : []
    } catch {
      // 损坏文件按空配置处理，不覆盖原文件。
      this.config = { ...DEFAULT_WORKER_CONFIG, allowedProjectIds: [] }
      this.clients = []
      this.requests = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: WorkerFile = {
      version: 1,
      config: this.config,
      clients: this.clients,
      projectRequests: this.requests,
    }
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(temp, this.file)
  }
}
