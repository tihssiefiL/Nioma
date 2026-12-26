/**
 * 每一轮用户消息决定的「模型记忆工具写入上限」（第四轮 P0）。
 *
 * 背景：自动推断与会话绑定能正确区分作用域，但模型工具 `memory_add` 过去只按
 * 「项目会话 → 当前项目」决定写入范围。用户在某一轮里明确限定「仅本会话」后，
 * 模型再次调用 `memory_add` 会把同一条内容写成项目级记忆，同项目其他会话都能
 * 看到——用户授权被模型悄悄扩大。
 *
 * 设计：
 * - 上限由**主进程**在 `send()` 拿到用户原始输入后推导（`deriveTurnMemoryCeiling`），
 *   与自动推断使用同一套作用域意图解析；
 * - 上限绑定到这一轮的真实 `runId`（由运行时/主进程生成），只在本轮生效；
 *   模型工具参数里没有 runId，运行时在工具闭包里注入；模型无法伪造或改写；
 * - `run.finished` / 停止 / 取消时清理；新的一轮使用新的 runId 重新推导，不残留；
 * - 只收窄、不放宽：`deny` < `session` < `project`。追加指令（steer）只能把上限
 *   收窄，不能扩大。
 * - 第五轮 P0：显式 runId 必须仍然有效（已结束 / 取消 / 超时 / 未知 / 跨会话 /
 *   容量淘汰 / 过期一律拒绝写入，不退恢复到更宽的默认范围）。只有**没有 runId 且该
 *   会话没有任何活跃运行**时才视为旧路径 / 单元测试的合法兼容调用（沿用默认
 *   范围，永不写全局）。
 */

import {
  parseScopeIntent,
  resolveToolWriteScope,
  type MemoryScopeRef,
  type MemoryViewer,
} from './memory-scope'

/** 模型记忆工具在某一轮允许写入的最大范围。 */
export type MemoryWriteCeiling = 'deny' | 'session' | 'project'

const CEILING_RANK: Record<MemoryWriteCeiling, number> = { deny: 0, session: 1, project: 2 }

export function narrowerCeiling(a: MemoryWriteCeiling, b: MemoryWriteCeiling): MemoryWriteCeiling {
  return CEILING_RANK[a] <= CEILING_RANK[b] ? a : b
}

/**
 * 从用户原始消息与可信会话身份推导本轮模型记忆工具的写入上限。
 *
 * - 「不要记住 / 不需要保存」→ deny（模型不能换个说法绕过拒绝）；
 * - 「仅本次任务 / 本轮 / 当前操作」→ deny（临时要求不落长期记忆）；
 * - 「仅本会话 / 当前对话 / 这个聊天」→ session；
 * - 其他（含明确项目规则、普通任务、全局偏好）：项目绑定会话 → project，
 *   普通 Chat / 通用助手 → session。全局意图也不会让模型工具写全局
 *   （`resolveToolWriteScope` 从不返回全局）。
 *
 * 同一消息里出现多种限定时取更窄范围（保守），不把整轮统一放宽到最宽。
 */
export function deriveTurnMemoryCeiling(input: string, viewer: MemoryViewer): MemoryWriteCeiling {
  if (!viewer.projectId && !viewer.sessionId) return 'deny'
  const intent = parseScopeIntent(input)
  if (intent === 'none' || intent === 'temporary') return 'deny'
  if (intent === 'session') return 'session'
  if (viewer.projectId) return 'project'
  return 'session'
}

/** 上限对应的可写作用域；null 表示本轮不允许写入（或没有可用作用域）。 */
export function writeScopeForCeiling(
  ceiling: MemoryWriteCeiling | undefined,
  viewer: MemoryViewer,
): MemoryScopeRef | null {
  if (ceiling === 'deny') return null
  if (ceiling === 'session') {
    return viewer.sessionId ? { kind: 'session', sessionId: viewer.sessionId } : null
  }
  return resolveToolWriteScope(viewer)
}

interface TurnScopeEntry {
  sessionId: string
  ceiling: MemoryWriteCeiling
  at: number
}

const DEFAULT_MAX_ENTRIES = 4096
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000

/** 显式 runId 无效的原因（仅用于诊断与文案，不放宽权限）。 */
export type MemoryRunInvalidReason = 'unknown' | 'session-mismatch' | 'identity-omitted'

/**
 * 一次运行级写入权限查询的明确结果（第五轮 P0）。
 *
 * 之前用 `undefined` 同时表达「没有 runId（合法兼容调用）」与「runId 无效」
 * （未知 / 已结束 / 超时 / 跨会话 / 容量淘汰），导致迟到的工具请求退回项目默认
 * 写权限。这里拆成三种状态：
 * - `valid`：记录有效且未过期，按 ceiling 收窄；
 * - `invalid`：显式 runId 无效，或会话仍有活跃运行时省略了 runId → 写入必须拒绝；
 * - `missing`：没有 runId 且该会话没有任何活跃运行 → 旧路径 / 单元测试的合法兼容调用。
 */
export type MemoryRunResolution =
  | { status: 'valid'; ceiling: MemoryWriteCeiling }
  | { status: 'invalid'; reason: MemoryRunInvalidReason }
  | { status: 'missing' }

/**
 * 运行级记忆写入上限登记表（主进程内存，不落盘、不依赖进程级单例）。
 * 以 runId 为键并校验 sessionId：并发会话 / 并发 run 互不污染。
 */
export class MemoryTurnScopes {
  private readonly entries = new Map<string, TurnScopeEntry>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  register(sessionId: string, runId: string, ceiling: MemoryWriteCeiling): void {
    if (!sessionId || !runId) return
    this.pruneExpired()
    // 容量上限：只丢最早的记录（不写入任何永久 tombstone / 无限运行历史）。
    // 被淘汰的旧 runId 之后查不到 → 归为 invalid 并拒绝写入，不会因此恢复或
    // 放宽任何权限（要求：容量超限不得移除活跃记录导致权限恢复）。
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.entries.set(runId, { sessionId, ceiling, at: this.now() })
  }

  /** 追加指令只能把本轮上限收窄（不能放宽）；同一轮之外的 runId 忽略。 */
  narrowForSteer(sessionId: string, runId: string, ceiling: MemoryWriteCeiling): void {
    const existing = this.entries.get(runId)
    if (!existing || existing.sessionId !== sessionId) return
    existing.ceiling = narrowerCeiling(existing.ceiling, ceiling)
  }

  /**
   * 解析一次 runId 的写入上限（显式状态，不做默认回落）。
   *
   * - 有效记录且未过期 → `valid`（刷新时间戳：活跃的长任务不会因为登记很久
   *   而丢失权限；但过期本身永不放宽权限，过期即 `invalid`）；
   * - 显式 runId 查不到 / 会话不匹配 / 已过期 → `invalid`；
   * - 没有 runId：会话没有任何活跃运行时才是合法兼容调用（`missing`）；仍有
   *   活跃运行时属于省略运行身份，同样 `invalid`（不能靠省略绕过运行级限制）。
   */
  resolve(sessionId: string, runId: string | undefined): MemoryRunResolution {
    if (!sessionId) return { status: 'invalid', reason: 'unknown' }
    if (!runId) {
      return this.hasActiveRun(sessionId)
        ? { status: 'invalid', reason: 'identity-omitted' }
        : { status: 'missing' }
    }
    const entry = this.entries.get(runId)
    if (!entry) return { status: 'invalid', reason: 'unknown' }
    if (entry.sessionId !== sessionId) return { status: 'invalid', reason: 'session-mismatch' }
    if (this.now() - entry.at > this.ttlMs) {
      this.entries.delete(runId)
      return { status: 'invalid', reason: 'unknown' }
    }
    entry.at = this.now()
    return { status: 'valid', ceiling: entry.ceiling }
  }

  /** 会话当前是否有未过期的运行级权限记录（deny 也是限制，同样算活跃）。 */
  hasActiveRun(sessionId: string): boolean {
    this.pruneExpired()
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  expireRun(runId: string): void {
    this.entries.delete(runId)
  }

  clearSession(sessionId: string): void {
    for (const [runId, entry] of this.entries) {
      if (entry.sessionId === sessionId) this.entries.delete(runId)
    }
  }

  /** 运行时进程异常退出：所有运行都不再可信，全部清空（之后一律 invalid）。 */
  clearAll(): void {
    this.entries.clear()
  }

  size(): number {
    return this.entries.size
  }

  private pruneExpired(): void {
    const cutoff = this.now() - this.ttlMs
    for (const [runId, entry] of this.entries) {
      if (entry.at < cutoff) this.entries.delete(runId)
    }
  }
}
