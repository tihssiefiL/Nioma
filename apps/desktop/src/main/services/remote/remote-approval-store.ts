import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RemoteApprovalDecideResult, RemoteApprovalDecision } from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

export interface RemoteApprovalRecord {
  deviceId: string
  interactionId: string
  decision: RemoteApprovalDecision
  /** 桌面接受决议时返回的结果（重复同一决议时原样返回）。 */
  result: RemoteApprovalDecideResult
  at: number
}

interface RemoteApprovalFile {
  version: 1
  records: RemoteApprovalRecord[]
}

const RECORD_LIMIT = 500

/**
 * 远程审批决议幂等映射：`(deviceId, interactionId) → 原结果`。
 *
 * 与提交去重同构：同一设备对同一审批项重复提交同一决议，返回桌面当时接受的结果，
 * 不重复回写审批通道；不同决议不会覆盖已有记录，由调用方按「已失效」处理。
 */
export class RemoteApprovalStore {
  private records: RemoteApprovalRecord[] = []

  constructor(private readonly file: string = join(getConfigDir(), 'remote-approvals.json')) {
    this.load()
  }

  find(deviceId: string, interactionId: string): RemoteApprovalRecord | undefined {
    return this.records.find(
      (record) => record.deviceId === deviceId && record.interactionId === interactionId,
    )
  }

  record(entry: RemoteApprovalRecord): void {
    this.records = [
      entry,
      ...this.records.filter(
        (item) => !(item.deviceId === entry.deviceId && item.interactionId === entry.interactionId),
      ),
    ].slice(0, RECORD_LIMIT)
    this.save()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<RemoteApprovalFile>
      this.records = Array.isArray(parsed.records)
        ? parsed.records.filter(
            (item): item is RemoteApprovalRecord =>
              !!item &&
              typeof item.deviceId === 'string' &&
              typeof item.interactionId === 'string' &&
              (item.decision === 'approve' || item.decision === 'deny') &&
              typeof item.at === 'number' &&
              !!item.result &&
              typeof item.result === 'object' &&
              item.result.interactionId === item.interactionId &&
              item.result.decision === item.decision,
          )
        : []
    } catch {
      this.records = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: RemoteApprovalFile = { version: 1, records: this.records }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
