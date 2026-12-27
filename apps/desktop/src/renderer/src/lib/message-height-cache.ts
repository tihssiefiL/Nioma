/**
 * 历史消息高度缓存（第十四轮）。
 *
 * - 按 sessionId + layoutVersion 隔离：不同会话、不同窗口宽度/缩放不会复用错误高度；
 * - 有界：最多保留 maxSessions 个会话、每会话最多 maxPerSession 条，LRU 淘汰；
 * - 布局版本变化时整会话高度失效，重新测量；
 * - 淘汰会话缓存时同步清理，避免内存滞留。
 */
export class MessageHeightCache {
  private sessions = new Map<string, { version: string; heights: Map<string, number> }>()

  constructor(
    private readonly maxSessions: number = 16,
    private readonly maxPerSession: number = 4000,
  ) {}

  private entry(sessionId: string, version: string, create: boolean): { version: string; heights: Map<string, number> } | null {
    let entry = this.sessions.get(sessionId)
    if (entry && entry.version !== version) {
      // 布局改变（窗口宽度/字体缩放）：旧高度全部不可信。
      this.sessions.delete(sessionId)
      entry = undefined
    }
    if (!entry) {
      if (!create) return null
      entry = { version, heights: new Map() }
      this.sessions.set(sessionId, entry)
      this.trimSessions(sessionId)
    } else {
      // 访问即刷新 LRU 位置。
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, entry)
    }
    return entry
  }

  private trimSessions(activeSessionId: string): void {
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value as string | undefined
      if (oldest === undefined) break
      if (oldest === activeSessionId) {
        // 当前会话永不优先淘汰：先移到末尾再取下一条最旧。
        const entry = this.sessions.get(oldest)
        if (!entry) break
        this.sessions.delete(oldest)
        this.sessions.set(oldest, entry)
        const nextOldest = this.sessions.keys().next().value as string | undefined
        if (nextOldest === undefined || nextOldest === activeSessionId) break
        this.sessions.delete(nextOldest)
        continue
      }
      this.sessions.delete(oldest)
    }
  }

  get(sessionId: string, version: string, messageId: string): number | undefined {
    const entry = this.entry(sessionId, version, false)
    if (!entry) return undefined
    const height = entry.heights.get(messageId)
    if (height !== undefined) {
      // 访问刷新 LRU。
      entry.heights.delete(messageId)
      entry.heights.set(messageId, height)
    }
    return height
  }

  set(sessionId: string, version: string, messageId: string, height: number): void {
    if (!Number.isFinite(height) || height <= 0) return
    const entry = this.entry(sessionId, version, true)
    if (!entry) return
    entry.heights.delete(messageId)
    entry.heights.set(messageId, Math.round(height))
    while (entry.heights.size > this.maxPerSession) {
      const oldest = entry.heights.keys().next().value as string | undefined
      if (oldest === undefined) break
      entry.heights.delete(oldest)
    }
  }

  /** 该会话已测量高度的平均值（用于占位估值）；没有数据返回 null。 */
  average(sessionId: string, version: string): number | null {
    const entry = this.entry(sessionId, version, false)
    if (!entry || entry.heights.size === 0) return null
    let sum = 0
    for (const height of entry.heights.values()) sum += height
    return sum / entry.heights.size
  }

  /** 清空某会话高度（布局变化或淘汰会话时）。 */
  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** 仅测试/诊断：当前缓存会话数与总高度条目数。 */
  size(): { sessions: number; heights: number } {
    let heights = 0
    for (const entry of this.sessions.values()) heights += entry.heights.size
    return { sessions: this.sessions.size, heights }
  }
}

/** 渲染层共享的单例（有界；随会话淘汰清理）。 */
export const messageHeightCache = new MessageHeightCache()
