import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getConfigDir } from '../../config-paths'

export interface RemoteRequestRecord {
  requestId: string
  deviceId: string
  taskId: string
  projectId: string
  /** 规范化后的提交内容 hash：同 requestId 不同内容必须拒绝。 */
  contentHash: string
  /** 会话发送的幂等结果：重试时原样返回，不重复建会话或触发模型。 */
  sessionId?: string
  createdAt: number
  expiresAt: number
}

interface RemoteRequestFile {
  version: 1
  records: RemoteRequestRecord[]
}

const RECORD_LIMIT = 500

/**
 * 提交幂等映射：`requestId → taskId` 持久化。
 *
 * 桌面重启后同一请求重试仍返回原 taskId；同 requestId 不同内容由调用方比对 contentHash 拒绝。
 * 记录同时标记任务由哪台设备提交，用于「取消自己提交的任务」判定。
 */
export class RemoteRequestStore {
  private records: RemoteRequestRecord[] = []

  constructor(private readonly file: string = join(getConfigDir(), 'remote-requests.json')) {
    this.load()
  }

  find(deviceId: string, requestId: string): RemoteRequestRecord | undefined {
    return this.records.find((record) => record.deviceId === deviceId && record.requestId === requestId)
  }

  findByTask(taskId: string): RemoteRequestRecord | undefined {
    return this.records.find((record) => record.taskId === taskId)
  }

  record(entry: RemoteRequestRecord): void {
    this.records = [entry, ...this.records.filter(
      (item) => !(item.deviceId === entry.deviceId && item.requestId === entry.requestId),
    )].slice(0, RECORD_LIMIT)
    this.save()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<RemoteRequestFile>
      this.records = Array.isArray(parsed.records)
        ? parsed.records.filter(
            (item): item is RemoteRequestRecord =>
              !!item &&
              typeof item.requestId === 'string' &&
              typeof item.deviceId === 'string' &&
              typeof item.taskId === 'string' &&
              typeof item.projectId === 'string' &&
              typeof item.contentHash === 'string' &&
              (item.sessionId === undefined || typeof item.sessionId === 'string') &&
              typeof item.createdAt === 'number' &&
              typeof item.expiresAt === 'number',
          )
        : []
    } catch {
      this.records = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: RemoteRequestFile = { version: 1, records: this.records }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
