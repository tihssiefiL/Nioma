import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RemoteInteractionRespondResult } from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

export interface RemoteInteractionRecord {
  deviceId: string
  interactionId: string
  /** 回应内容的稳定摘要：同一回应重复提交返回原结果，不同回应按已失效处理。 */
  responseHash: string
  result: RemoteInteractionRespondResult
  at: number
}

interface RemoteInteractionFile {
  version: 1
  records: RemoteInteractionRecord[]
}

const RECORD_LIMIT = 500

/**
 * 远程交互回应幂等映射：`(deviceId, interactionId) → 原结果`。
 *
 * 同一设备对同一待处理交互（审批 / 提问 / 方案）重复提交同一回应，
 * 返回桌面当时接受的结果，不重复回写交互通道；不同回应不会覆盖已有记录，
 * 由调用方按「已失效」处理。
 */
export class RemoteInteractionStore {
  private records: RemoteInteractionRecord[] = []

  constructor(
    private readonly file: string = join(getConfigDir(), 'remote-interactions.json'),
  ) {
    this.load()
  }

  find(deviceId: string, interactionId: string): RemoteInteractionRecord | undefined {
    return this.records.find(
      (record) => record.deviceId === deviceId && record.interactionId === interactionId,
    )
  }

  record(entry: RemoteInteractionRecord): void {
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
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<RemoteInteractionFile>
      this.records = Array.isArray(parsed.records)
        ? parsed.records.filter(
            (item): item is RemoteInteractionRecord =>
              !!item &&
              typeof item.deviceId === 'string' &&
              typeof item.interactionId === 'string' &&
              typeof item.responseHash === 'string' &&
              typeof item.at === 'number' &&
              !!item.result &&
              typeof item.result === 'object' &&
              item.result.interactionId === item.interactionId &&
              typeof item.result.accepted === 'boolean',
          )
        : []
    } catch {
      this.records = []
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: RemoteInteractionFile = { version: 1, records: this.records }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
