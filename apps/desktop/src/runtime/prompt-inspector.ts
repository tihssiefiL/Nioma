import type { PromptInspection, RuntimePayloadMap } from '@nioma/protocol'

interface Entry {
  sessionId: string
  runId: string
  index: number
  at: number
  bytes: number
  json?: string
}

function serialize(payload: unknown, key: string): string {
  return JSON.stringify(payload, (name, value: unknown) => {
    if (typeof value !== 'string') return value
    if (/^(authorization|x-api-key|api[_-]?key|access_token|refresh_token|cookie)$/i.test(name)) return '[已隐藏凭据]'
    if (/^data:[^,]*;base64,/i.test(value) ||
        (['data', 'image', 'audio', 'file_data'].includes(name) && value.length > 1024 && /^[a-z0-9+/=]+$/i.test(value))) {
      return '[已省略二进制内容]'
    }
    return key.length >= 8 && value.includes(key) ? value.replaceAll(key, '[已隐藏渠道密钥]') : value
  })
}

/** 每次请求只在 SDK 发送前序列化一次。切换请求时只走 IPC 传选中的一份。 */
export class PromptInspector {
  private entries: Entry[] = []
  private bytes = 0

  constructor(private readonly limit = 16 * 1024 * 1024, private readonly count = 100) {}

  capture(sessionId: string, runId: string, index: number, payload: unknown, key: string) {
    try {
      const json = serialize(payload, key.trim())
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
