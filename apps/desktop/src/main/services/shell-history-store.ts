import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  appendShellOutput,
  beginShellCommand,
  emptyShellHistory,
  endShellCommand,
  SHELL_COMMAND_LIMIT,
  SHELL_COMMAND_OUTPUT_LIMIT,
  SHELL_HISTORY_CHAR_LIMIT,
  type ShellCommandEndInput,
  type ShellCommandEntry,
  type ShellCommandStartInput,
  type ShellHistory,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

/** 输出流式追加时的落盘间隔：连续行不会每来一行就写一次盘。 */
const FLUSH_DELAY_MS = 300

export type ShellHistoryReadResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'missing' }
  | { kind: 'error'; code: string; message: string; retryable: boolean; recoveryRequired: boolean }

export interface ShellHistoryPersistence {
  read(sessionId: string): ShellHistoryReadResult
  write(sessionId: string, history: ShellHistory): void
}

export class ShellHistoryStoreError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(code: string, message: string, options: { retryable?: boolean; recoveryRequired?: boolean } = {}) {
    super(message)
    this.name = 'ShellHistoryStoreError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

function assertSessionId(sessionId: string): string {
  const trimmed = sessionId.trim()
  // The id becomes a directory name: refuse anything that could escape it.
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error('会话 ID 无效')
  }
  return trimmed
}

/**
 * 会话执行记录的持久化。
 *
 * 存在会话自己的目录里（`sessions/<id>/shell.json`），与 `tasks.json`、
 * `analysis.json` 同级：删会话只是移除索引、目录本来就保留，记录也跟着留在原处。
 *
 * 写盘策略按语义分档：命令开始与结束立即写（序号与退出码必须挺过重启），
 * 流式输出则防抖合并（否则每来一行就整份重写一次）。
 */
export class ShellHistoryStore {
  private readonly sessionsDir: string
  private readonly persistence: ShellHistoryPersistence | null
  private readonly cache = new Map<string, ShellHistory>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly lastWriteErrors = new Map<string, Error>()

  constructor(
    sessionsDir: string = join(getConfigDir(), 'sessions'),
    options: { persistence?: ShellHistoryPersistence } = {},
  ) {
    this.sessionsDir = sessionsDir
    this.persistence = options.persistence ?? null
  }

  /** 加密模式下最近一次防抖落盘失败（显式可查询，不静默吞掉）。 */
  lastWriteError(sessionId: string): Error | undefined {
    return this.lastWriteErrors.get(sessionId)
  }

  private pathFor(sessionId: string): string {
    return join(this.sessionsDir, assertSessionId(sessionId), 'shell.json')
  }

  /** 某会话的记录快照；读不到或损坏时给一份空记录，界面显示「还没有执行过」。 */
  get(sessionId: string): ShellHistory {
    const cached = this.cache.get(sessionId)
    if (cached) return clone(cached)

    const loaded = this.load(sessionId)
    this.cache.set(sessionId, loaded)
    return clone(loaded)
  }

  begin(sessionId: string, input: ShellCommandStartInput): { entry: ShellCommandEntry; dropped: number } {
    const history = this.cache.get(sessionId) ?? this.load(sessionId)
    const next = beginShellCommand(history, input, {
      commands: SHELL_COMMAND_LIMIT,
      chars: SHELL_HISTORY_CHAR_LIMIT,
    })
    this.cache.set(sessionId, next.history)
    this.write(sessionId)
    return { entry: next.entry, dropped: next.dropped }
  }

  /**
   * 把一段输出归到某条记录上。
   *
   * 找不到 id 时退到「当前还在跑的那条」：迟到的片段总比丢掉强，但不会凭空
   * 新建一条空命令记录。整条历史都为空时才补一条说明性的占位记录。
   */
  append(sessionId: string, id: string | undefined, chunk: string): { entry: ShellCommandEntry } | null {
    if (!chunk) return null
    const history = this.cache.get(sessionId) ?? this.load(sessionId)
    const entries = history.entries
    const target =
      (id ? entries.find((entry) => entry.id === id) : undefined) ??
      [...entries].reverse().find((entry) => entry.status === 'running') ??
      entries[entries.length - 1]
    if (!target) {
      const loose = this.begin(sessionId, {
        id: `loose-${Date.now().toString(36)}`,
        command: '（没有命令上下文）',
        source: 'bash',
        startedAt: Date.now(),
      })
      return this.append(sessionId, loose.entry.id, chunk)
    }

    const updated = appendShellOutput(target, chunk, SHELL_COMMAND_OUTPUT_LIMIT)
    const next: ShellHistory = {
      ...history,
      entries: entries.map((entry) => (entry.id === target.id ? updated : entry)),
    }
    this.cache.set(sessionId, next)
    this.scheduleWrite(sessionId)
    return { entry: updated }
  }

  /** 结算一条记录；已经因上限丢掉时返回 null，调用方忽略。 */
  end(sessionId: string, id: string, input: ShellCommandEndInput): ShellCommandEntry | null {
    const history = this.cache.get(sessionId) ?? this.load(sessionId)
    const settled = endShellCommand(history, id, input)
    if (!settled) return null
    this.cache.set(sessionId, settled.history)
    this.write(sessionId)
    return settled.entry
  }

  /** 立刻把待写内容落盘（退出前、或测试断言前）。 */
  flush(sessionId?: string): void {
    if (sessionId) {
      this.write(sessionId)
      return
    }
    for (const id of this.cache.keys()) this.write(id)
  }

  /** 停止所有防抖计时器；退出或测试清理时调用。 */
  dispose(): void {
    this.flush()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private scheduleWrite(sessionId: string): void {
    const existing = this.timers.get(sessionId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      try {
        this.write(sessionId)
      } catch {
        // 错误已记录在 lastWriteErrors；下一次显式操作/flush 会再次显式抛错。
      }
    }, FLUSH_DELAY_MS)
    // 主进程不需要这个计时器顶住事件循环。
    timer.unref?.()
    this.timers.set(sessionId, timer)
  }

  private write(sessionId: string): void {
    const pending = this.timers.get(sessionId)
    if (pending) {
      clearTimeout(pending)
      this.timers.delete(sessionId)
    }
    const history = this.cache.get(sessionId)
    if (!history) return
    if (this.persistence) {
      try {
        this.persistence.write(sessionId, history)
        this.lastWriteErrors.delete(sessionId)
      } catch (error) {
        const code =
          typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code
            : 'SHELL_HISTORY_WRITE_FAILED'
        const wrapped = new ShellHistoryStoreError(
          code,
          `执行记录写入失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: true },
        )
        this.lastWriteErrors.set(sessionId, wrapped)
        throw wrapped
      }
      return
    }
    try {
      writeJsonFileAtomic(this.pathFor(sessionId), history)
    } catch {
      // 明文模式保持旧行为：落盘失败只影响重启后能否看到历史，不打断命令。
    }
  }

  private load(sessionId: string): ShellHistory {
    if (this.persistence) {
      const result = this.persistence.read(sessionId)
      if (result.kind === 'missing') return emptyShellHistory(sessionId)
      if (result.kind === 'error') {
        throw new ShellHistoryStoreError(result.code, result.message, {
          retryable: result.retryable,
          recoveryRequired: result.recoveryRequired,
        })
      }
      if (typeof result.value !== 'object' || result.value === null || !Array.isArray((result.value as { entries?: unknown }).entries)) {
        throw new ShellHistoryStoreError('SHELL_HISTORY_CORRUPT', '加密执行记录结构无效，拒绝按空记录覆盖', {
          recoveryRequired: true,
        })
      }
      return normalize(sessionId, result.value)
    }
    const file = this.pathFor(sessionId)
    if (!existsSync(file)) return emptyShellHistory(sessionId)
    try {
      return normalize(sessionId, JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      // 明文模式兼容旧行为：损坏时当作没有记录。
      return emptyShellHistory(sessionId)
    }
  }
}

function clone(history: ShellHistory): ShellHistory {
  return { ...history, entries: history.entries.map((entry) => ({ ...entry })) }
}

/**
 * 读取时补齐形状并重新夹到上限。
 *
 * 磁盘上的数据可能来自旧版本、被手工改过，或在别处被写过；渲染层直接按
 * entries 渲染，不做归一化就会在 `seq` 缺失时画出空序号。这里宁可多一道
 * 过滤，也不让一条坏记录卡住整个面板。
 */
function normalize(sessionId: string, raw: unknown): ShellHistory {
  if (typeof raw !== 'object' || raw === null) return emptyShellHistory(sessionId)
  const record = raw as { entries?: unknown; truncated?: unknown; nextSeq?: unknown }
  const list = Array.isArray(record.entries) ? record.entries : []
  const entries: ShellCommandEntry[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Partial<ShellCommandEntry>
    if (typeof entry.id !== 'string' || typeof entry.command !== 'string') continue
    const seq = typeof entry.seq === 'number' && Number.isFinite(entry.seq) ? entry.seq : entries.length + 1
    entries.push({
      id: entry.id,
      seq,
      command: entry.command,
      source: entry.source === 'shell' ? 'shell' : 'bash',
      status:
        entry.status === 'ok' ||
        entry.status === 'failed' ||
        entry.status === 'timeout' ||
        entry.status === 'cancelled'
          ? entry.status
          : // 进程已不在，重启后不可能还在跑：当成提前结束，而不是永远转圈。
            'cancelled',
      startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : Date.now(),
      ...(typeof entry.lastOutputAt === 'number' ? { lastOutputAt: entry.lastOutputAt } : {}),
      ...(typeof entry.endedAt === 'number' ? { endedAt: entry.endedAt } : {}),
      ...(entry.exitCode === null || typeof entry.exitCode === 'number'
        ? { exitCode: entry.exitCode }
        : {}),
      ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
      output: typeof entry.output === 'string' ? entry.output.slice(-SHELL_COMMAND_OUTPUT_LIMIT) : '',
      outputTruncated: entry.outputTruncated === true,
    })
  }

  const kept = entries.slice(-SHELL_COMMAND_LIMIT)
  const maxSeq = kept.reduce((max, entry) => Math.max(max, entry.seq), 0)
  const nextSeq =
    typeof record.nextSeq === 'number' && Number.isFinite(record.nextSeq) && record.nextSeq > maxSeq
      ? record.nextSeq
      : maxSeq + 1

  return {
    sessionId,
    entries: kept,
    truncated: record.truncated === true || kept.length < entries.length,
    nextSeq,
  }
}
