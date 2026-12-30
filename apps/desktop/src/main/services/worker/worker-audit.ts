import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { redactSensitiveText, type WorkerAuditEntry } from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

/** 审计日志保留条数上限（内存与落盘一致）。 */
export const WORKER_AUDIT_LIMIT = 1000

interface AuditFile {
  version: 1
  nextId: number
  entries: WorkerAuditEntry[]
}

function sanitizeEntry(entry: WorkerAuditEntry): WorkerAuditEntry {
  const clean = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : redactSensitiveText(value).slice(0, 500)
  const detail = clean(entry.detail)
  const target = clean(entry.target)
  return {
    ...entry,
    ...(target ? { target } : {}),
    ...(detail ? { detail } : {}),
  }
}

/**
 * 外部接管审计日志：记录敏感操作（审批、文件/命令/Git 写操作、权限变更）。
 *
 * 只保存客户端 id、工具/动作、项目与结果；绝不保存原始 Token、API Key
 * 或请求头。落盘为单 JSON 文件并限制保留条数。
 */
export class WorkerAuditLog {
  private entries: WorkerAuditEntry[] = []
  private nextId = 1

  constructor(
    private readonly file: string | null = join(getConfigDir(), 'worker-audit.json'),
    private readonly now: () => number = Date.now,
  ) {
    if (file) this.load()
  }

  append(input: Omit<WorkerAuditEntry, 'id' | 'at'> & { at?: number }): WorkerAuditEntry {
    const entry = sanitizeEntry({ ...input, id: this.nextId++, at: input.at ?? this.now() })
    this.entries.push(entry)
    if (this.entries.length > WORKER_AUDIT_LIMIT) {
      this.entries = this.entries.slice(-WORKER_AUDIT_LIMIT)
    }
    this.save()
    return entry
  }

  /** 最新在前。 */
  list(filter: { clientId?: string; action?: string; result?: string; limit?: number } = {}): WorkerAuditEntry[] {
    const limit = Math.min(Math.max(Math.floor(filter.limit ?? 200), 1), WORKER_AUDIT_LIMIT)
    return [...this.entries]
      .reverse()
      .filter((entry) => {
        if (filter.clientId && entry.clientId !== filter.clientId) return false
        if (filter.action && entry.action !== filter.action) return false
        if (filter.result && entry.result !== filter.result) return false
        return true
      })
      .slice(0, limit)
      .map((entry) => ({ ...entry }))
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<AuditFile>
      const entries = Array.isArray(parsed.entries)
        ? parsed.entries.filter(
            (entry): entry is WorkerAuditEntry =>
              typeof entry?.id === 'number' && typeof entry.action === 'string',
          )
        : []
      this.entries = entries.slice(-WORKER_AUDIT_LIMIT)
      this.nextId =
        typeof parsed.nextId === 'number' ? parsed.nextId : (this.entries.at(-1)?.id ?? 0) + 1
    } catch {
      this.entries = []
      this.nextId = 1
    }
  }

  private save(): void {
    if (!this.file) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const payload: AuditFile = { version: 1, nextId: this.nextId, entries: this.entries }
      const temp = `${this.file}.tmp`
      writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8')
      renameSync(temp, this.file)
    } catch {
      // 审计落盘失败不应打断业务操作。
    }
  }
}
