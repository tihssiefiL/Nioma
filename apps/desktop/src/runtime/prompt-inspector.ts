import type { PromptInspection, RuntimePayloadMap } from '@nioma/protocol'
import { serializeRedacted } from './redact'

interface Entry {
  sessionId: string
  runId: string
  index: number
  at: number
  bytes: number
  json?: string
}

/**
 * 每次请求只在 SDK 发送前序列化一次。切换请求时只走 IPC 传选中的一份。
 * 同时也是执行时间线的请求体存储：请求正文只保存在这里，其他事件只存索引。
 */
export class PromptInspector {
  private entries: Entry[] = []
  private bytes = 0

  constructor(private readonly limit = 16 * 1024 * 1024, private readonly count = 100) {}

  capture(
    sessionId: string,
    runId: string,
    index: number,
    payload: unknown,
    key: string,
    redactSensitive = true,
  ) {
    try {
      const json = serializeRedacted(payload, key, redactSensitive)
      const bytes = Buffer.byteLength(json)
      const entry: Entry = { sessionId, runId, index, at: Date.now(), bytes }
      if (bytes <= this.limit) {
        entry.json = json
        this.bytes += bytes
      }
      this.entries.push(entry)
      while (this.bytes > this.limit || this.entries.length > this.count) {
        const removed = this.entries.shift()!
        if (removed.json) this.bytes -= removed.bytes
      }
    } catch {
      // 调试记录失败不能打断请求，也不把含项目内容的异常写到控制台。
    }
  }

  /** 读取某一条请求的正文（可能因超限未保存）。 */
  entry(sessionId: string, runId: string, index: number): { at: number; bytes: number; json?: string } | undefined {
    const found = this.entries.find(e => e.sessionId === sessionId && e.runId === runId && e.index === index)
    return found ? { at: found.at, bytes: found.bytes, ...(found.json !== undefined ? { json: found.json } : {}) } : undefined
  }

  /** 释放一轮运行的全部请求体（时间线淘汰旧 run 时调用）。 */
  removeRun(sessionId: string, runId: string): void {
    const kept: Entry[] = []
    for (const entry of this.entries) {
      if (entry.sessionId === sessionId && entry.runId === runId) {
        if (entry.json) this.bytes -= entry.bytes
      } else {
        kept.push(entry)
      }
    }
    this.entries = kept
  }

  read({ sessionId, runId, index }: RuntimePayloadMap['inspectPrompt']): PromptInspection {
    const entries = this.entries.filter(e => e.sessionId === sessionId && e.runId === runId)
    const selected = entries.find(e => e.index === index) ?? entries[0]
    return {
      requests: entries.map(({ index, at, bytes }) => ({ index, at, bytes })),
      selected: selected?.index,
      json: selected?.json,
    }
  }
}
