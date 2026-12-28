/**
 * 未解决工具失败追踪（第二十轮 P0）。
 *
 * 第十九轮按工具名追踪：同名工具后续成功即清除失败记录。当同一工具操作不同目标
 * 时（如 edit 文件 A 失败、随后 edit 文件 B 成功），旧的失败证据会被误清除，
 * 模型在压缩后可能误以为所有编辑都已恢复。
 *
 * 本模块按「工具名 + 调用目标（文件路径 / 命令 / 会话或任务 id 等）」键控：
 * - 失败：记录该键最近一次错误；
 * - 成功：只清除同一工具 + 同一目标的记录；无目标调用只清除无目标记录；
 * - 有界：最多保留 8 个不同目标，避免长任务无限累积。
 */

export interface TrackedToolFailure {
  toolName: string
  target?: string
  message: string
}

/** 从工具入参提取稳定、有界的目标描述。 */
export function toolFailureTarget(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const record = input as Record<string, unknown>
  for (const key of ['path', 'filePath', 'file_path', 'file', 'filename', 'url', 'sessionId', 'id']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return `${key}=${value.trim().replace(/\\/g, '/').slice(0, 120)}`
    }
  }
  for (const key of ['command', 'cmd', 'script', 'query']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return `${key}=${value.trim().replace(/\s+/g, ' ').slice(0, 120)}`
    }
  }
  return undefined
}

export function toolFailureKey(toolName: string, target: string | undefined): string {
  return `${toolName}\u0000${target ?? ''}`
}

export class ToolFailureTracker {
  private readonly failures = new Map<string, TrackedToolFailure>()

  constructor(private readonly maxEntries = 8) {}

  record(failure: TrackedToolFailure): void {
    const key = toolFailureKey(failure.toolName, failure.target)
    this.failures.delete(key)
    this.failures.set(key, failure)
    while (this.failures.size > Math.max(1, this.maxEntries)) {
      const oldest = this.failures.keys().next().value
      if (oldest === undefined) break
      this.failures.delete(oldest)
    }
  }

  /** 记录一次工具结果：错误写入失败证据，成功只清除同目标失败。 */
  apply(result: { toolName: string; input: unknown; isError: boolean; message: string }): void {
    const target = toolFailureTarget(result.input)
    if (result.isError) {
      this.record({
        toolName: result.toolName,
        ...(target ? { target } : {}),
        message: result.message || '工具返回错误',
      })
      return
    }
    this.failures.delete(toolFailureKey(result.toolName, target))
  }

  entries(): TrackedToolFailure[] {
    return [...this.failures.values()]
  }

  clear(): void {
    this.failures.clear()
  }

  get size(): number {
    return this.failures.size
  }
}
