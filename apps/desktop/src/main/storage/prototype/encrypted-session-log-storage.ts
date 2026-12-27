import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION } from '@nioma/protocol'
import type { SessionLogStorage } from '../../services/session-log'
import type { SourceStat, SessionSourceReader } from '../../services/search-index/engine'
import { EncryptedAppendLog, AppendLogError } from './encrypted-append-store'
import { EncryptedStore } from './encrypted-store'
import type { FileKeyProvider } from './key-provider'

/**
 * 会话日志的加密存储适配原型（隔离验证，不接入正式默认路径）。
 *
 * - 事件日志使用追加式加密记录（EncryptedAppendLog）：每会话一个
 *   `events.append.enc`，真实 SessionLog 通过 SessionLogStorage 接口复用同一套
 *   事件构造、解析、折叠、回退与历史读取逻辑。
 * - 推理旁路（thinking）与附件等旁路文件用 EncryptedStore 保护，不以明文落盘。
 * - 索引引擎通过 SessionSourceReader 从加密事件日志按需解密重建索引。
 * - 分叉/压缩/附件复制等仍沿用产品现有边界；未接入项在兼容性报告中明确列出。
 */

export interface EncryptedSessionLogStorageOptions {
  /** 加密会话根目录（每个会话一个子目录）。 */
  rootDir: string
  provider: FileKeyProvider
  purpose?: string
  syncMode?: 'each' | 'close'
  now?: () => number
}

export class EncryptedSessionLogStorage implements SessionLogStorage {
  private readonly rootDir: string
  private readonly provider: FileKeyProvider
  private readonly purpose: string
  private readonly syncMode: 'each' | 'close'
  private readonly now: () => number
  private readonly logs = new Map<string, EncryptedAppendLog>()

  constructor(options: EncryptedSessionLogStorageOptions) {
    this.rootDir = options.rootDir
    this.provider = options.provider
    this.purpose = options.purpose ?? 'session-events'
    this.syncMode = options.syncMode ?? 'each'
    this.now = options.now ?? Date.now
  }

  private eventsPath(sessionId: string): string {
    return join(this.rootDir, sessionId, 'events.append.enc')
  }

  private openLog(sessionId: string, create: boolean): EncryptedAppendLog {
    const cached = this.logs.get(sessionId)
    if (cached) return cached
    const log = EncryptedAppendLog.open({
      filePath: this.eventsPath(sessionId),
      sessionId,
      provider: this.provider,
      purpose: this.purpose,
      syncMode: this.syncMode,
      create,
      ...(this.now ? { now: this.now } : {}),
    })
    this.logs.set(sessionId, log)
    return log
  }

  readText(sessionId: string): string | null {
    if (!existsSync(this.eventsPath(sessionId))) return null
    const log = this.openLog(sessionId, false)
    if (log.info.incompleteTail) {
      throw new AppendLogError(
        'INCOMPLETE_TAIL',
        `会话加密日志尾部不完整（偏移 ${log.info.incompleteTail.offset}），需显式修复后再读取`,
      )
    }
    const lines: string[] = []
    for (const item of log.iterateAll()) {
      lines.push(JSON.stringify(item.record))
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : ''
  }

  appendEvent(sessionId: string, event: unknown): void {
    const log = this.openLog(sessionId, true)
    if (log.info.recordCount === 0) {
      log.append({
        type: 'session/header',
        formatVersion: SESSION_FORMAT_VERSION,
        createdAt: this.now(),
      })
    }
    log.append(event as Record<string, unknown>)
  }

  private thinkingStore(sessionId: string): EncryptedStore {
    return new EncryptedStore({
      dir: join(this.rootDir, sessionId, 'thinking-enc'),
      provider: this.provider,
      purpose: this.purpose,
    })
  }

  readThinking(sessionId: string, turnId: string): string | null {
    const store = this.thinkingStore(sessionId)
    const data = store.readFileOrNull(`${turnId}.md.enc`)
    return data ? data.toString('utf8') : null
  }

  writeThinking(sessionId: string, turnId: string, text: string): void {
    this.thinkingStore(sessionId).writeFile(`${turnId}.md.enc`, Buffer.from(text, 'utf8'))
  }

  dirFor(sessionId: string): string {
    return join(this.rootDir, sessionId)
  }

  /** 兼容真实索引引擎的来源读取器：按需解密事件为 JSONL 字节，不落明文。 */
  createSearchSessionSource(): SessionSourceReader {
    return {
      stat: (sessionId: string): SourceStat | null => {
        const path = this.eventsPath(sessionId)
        if (!existsSync(path)) return null
        try {
          const { statSync } = require('node:fs') as typeof import('node:fs')
          const st = statSync(path)
          return {
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            ino: String(st.ino),
            dev: String(st.dev),
          }
        } catch {
          return null
        }
      },
      read: (sessionId: string): Buffer | null => {
        const text = this.readText(sessionId)
        return text === null ? null : Buffer.from(text, 'utf8')
      },
    }
  }

  /** 纯逻辑分叉：把源会话截至指定事件序号（含）的记录以新会话 ID 重新加密写入。 */
  forkPrefix(sourceSessionId: string, targetSessionId: string, upToEventIndex: number): number {
    const source = this.openLog(sourceSessionId, false)
    if (source.info.incompleteTail) {
      throw new AppendLogError('INCOMPLETE_TAIL', '源会话尾部不完整，拒绝分叉')
    }
    const target = this.openLog(targetSessionId, true)
    if (target.info.recordCount > 0) {
      throw new AppendLogError('RESTORE_CONFLICT', '分叉目标会话已存在记录，拒绝覆盖')
    }
    let copied = 0
    const limit = Math.min(source.info.recordCount, Math.max(0, upToEventIndex + 1))
    for (let i = 0; i < limit; i += 1) {
      const record = source.readRecord(i) as Record<string, unknown>
      target.append(record)
      copied += 1
    }
    return copied
  }

  flush(): void {
    for (const log of this.logs.values()) {
      try {
        log.flush()
      } catch {
        /* ignore */
      }
    }
  }

  close(): void {
    for (const log of this.logs.values()) {
      try {
        log.close()
      } catch {
        /* ignore */
      }
    }
    this.logs.clear()
  }
}
