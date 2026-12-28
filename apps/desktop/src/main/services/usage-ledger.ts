import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { UsageSource } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import type { TurnRecord } from '@nioma/protocol'

/**
 * 用量账本：每轮追加一条扁平的 token 用量记录。
 *
 * 为什么不每次查询都扫会话日志：日志里有正文、diff、steps，又大又持续增长；
 * 账本只有数值和标识，聚合、按时间段查询都快。账本是追加式 JSONL，损坏行
 * 单行跳过，绝不让一行坏数据拖垮整份统计。
 *
 * 新数据在 run.finished 时由主进程写入；老日志由 {@link backfill} 用「相邻
 * 轮次累计 usage 差分」回填，估算标记为 `estimated: true`。
 */
export interface UsageLedgerEntry {
  version: 1
  turnId: string
  sessionId: string
  projectId?: string
  mode?: 'agent' | 'chat'
  source: UsageSource
  channelId?: string
  provider?: string
  modelId?: string
  status: 'done' | 'stopped' | 'failed' | 'interrupted'
  /** 本轮开始时间（turn/start.at）。 */
  at: number
  timings?: import('@nioma/protocol').ModelTiming[]
  durationMs?: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 本轮费用金额与来源（第十一轮：来自 usage.billing；缺失不填）。 */
  cost?: number
  costCurrency?: 'CNY' | 'USD'
  costSource?: 'reported' | 'official' | 'catalog'
  toolCalls?: number
  changedFiles?: number
  /** 子会话归属的父 run / 委派批次（第十一轮）；父自身记录无此字段。 */
  parentRunId?: string
  batchId?: string
  delegationRole?: import('@nioma/protocol').DelegationRole
  /** 由老会话日志差分回填，不是运行时增量。 */
  estimated?: true
}

export interface UsageLedgerMeta {
  version: 1
  backfilledAt?: number
}

export interface BackfillTurn {
  id: string
  modelId?: string
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
  startedAt: number
  durationMs?: number
  status: TurnRecord['status']
  steps?: unknown[]
  changes?: unknown[]
}

export interface BackfillSession {
  sessionId: string
  projectId?: string
  mode?: 'agent' | 'chat'
  channelId?: string
  source: UsageSource
  turns: ReadonlyArray<BackfillTurn>
}

export interface UsageLedgerOptions {
  ledgerPath?: string
  metaPath?: string
  /**
   * 追加时按 turnId 幂等（生产记账开启，用于终态结算补偿不重复记账）。
   * 缺省关闭：直接读取账本原始视图（如索引/审计）仍按原始行计数。
   */
  dedupeByTurnId?: boolean
}

interface SanitizedUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function sanitizeUsage(usage: unknown): SanitizedUsage | null {
  if (typeof usage !== 'object' || usage === null) return null
  const raw = usage as Record<string, unknown>
  const input = toCount(raw.input)
  const output = toCount(raw.output)
  const cacheRead = toCount(raw.cacheRead)
  const cacheWrite = toCount(raw.cacheWrite)
  const total = input + output + cacheRead + cacheWrite
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null
  return { input, output, cacheRead, cacheWrite, total }
}

/** 单行解析；字段缺失或类型不对时返回 null，由调用方跳过。 */
export function parseUsageLedgerLine(line: string): UsageLedgerEntry | null {
  if (!line.trim()) return null
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (typeof value.turnId !== 'string' || !value.turnId) return null
  if (typeof value.sessionId !== 'string' || !value.sessionId) return null
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return null
  if (typeof value.source !== 'string') return null
  if (
    value.status !== 'done' &&
    value.status !== 'stopped' &&
    value.status !== 'failed' &&
    value.status !== 'interrupted'
  ) {
    return null
  }
  const usage = sanitizeUsage(value)
  if (!usage) return null
  return {
    version: 1,
    turnId: value.turnId,
    sessionId: value.sessionId,
    ...(typeof value.projectId === 'string' && value.projectId ? { projectId: value.projectId } : {}),
    ...(value.mode === 'agent' || value.mode === 'chat' ? { mode: value.mode } : {}),
    source: value.source as UsageSource,
    ...(typeof value.channelId === 'string' && value.channelId ? { channelId: value.channelId } : {}),
    ...(typeof value.provider === 'string' && value.provider ? { provider: value.provider } : {}),
    ...(typeof value.modelId === 'string' && value.modelId ? { modelId: value.modelId } : {}),
    status: value.status,
    ...(Array.isArray(value.timings) ? {
      timings: value.timings.filter(t => t && Number.isFinite(t.firstTokenMs) &&
        t.firstTokenMs >= 0 && Number.isFinite(t.durationMs) && t.durationMs >= t.firstTokenMs &&
        Number.isSafeInteger(t.output) && t.output >= 0),
    } : {}),
    at: value.at,
    ...(typeof value.durationMs === 'number' && Number.isFinite(value.durationMs)
      ? { durationMs: Math.max(0, value.durationMs) }
      : {}),
    ...usage,
    ...(typeof value.cost === 'number' && Number.isFinite(value.cost) && value.cost >= 0
      ? { cost: value.cost }
      : {}),
    ...(value.costCurrency === 'CNY' || value.costCurrency === 'USD'
      ? { costCurrency: value.costCurrency }
      : {}),
    ...(value.costSource === 'reported' ||
    value.costSource === 'official' ||
    value.costSource === 'catalog'
      ? { costSource: value.costSource }
      : {}),
    ...(typeof value.toolCalls === 'number' && value.toolCalls > 0
      ? { toolCalls: Math.round(value.toolCalls) }
      : {}),
    ...(typeof value.changedFiles === 'number' && value.changedFiles > 0
      ? { changedFiles: Math.round(value.changedFiles) }
      : {}),
    ...(typeof value.parentRunId === 'string' && value.parentRunId
      ? { parentRunId: value.parentRunId }
      : {}),
    ...(typeof value.batchId === 'string' && value.batchId ? { batchId: value.batchId } : {}),
    ...(typeof value.delegationRole === 'string' &&
    ['general', 'explore', 'implement', 'verify'].includes(value.delegationRole)
      ? { delegationRole: value.delegationRole as import('@nioma/protocol').DelegationRole }
      : {}),
    ...(value.estimated === true ? { estimated: true } : {}),
  }
}

export class UsageLedger {
  private readonly ledgerPath: string
  private readonly metaPath: string
  private readonly dedupeByTurnId: boolean
  /** 已记账 turnId 缓存：保证同一轮终态补偿重试时不会重复记账。 */
  private seenTurnIds: Set<string> | null = null

  constructor(options: UsageLedgerOptions = {}) {
    this.ledgerPath = options.ledgerPath ?? join(getConfigDir(), 'usage-ledger.jsonl')
    this.metaPath = options.metaPath ?? join(getConfigDir(), 'usage-ledger.meta.json')
    this.dedupeByTurnId = options.dedupeByTurnId === true
  }

  /** 账本文件是否存在。 */
  exists(): boolean {
    return existsSync(this.ledgerPath)
  }

  /** 读取能解析的全部记录；文件不存在或损坏行直接跳过。 */
  readAll(): UsageLedgerEntry[] {
    if (!existsSync(this.ledgerPath)) return []
    let text = ''
    try {
      text = readFileSync(this.ledgerPath, 'utf8')
    } catch {
      return []
    }
    const entries: UsageLedgerEntry[] = []
    for (const line of text.split('\n')) {
      const entry = parseUsageLedgerLine(line)
      if (entry) entries.push(entry)
    }
    return entries
  }

  private ensureSeenTurnIds(): Set<string> {
    if (!this.seenTurnIds) {
      this.seenTurnIds = new Set(this.readAll().map((entry) => entry.turnId))
    }
    return this.seenTurnIds
  }

  /**
   * 追加一条记录。写入失败不抛错：统计不是主流程，不能影响 turn 落盘。
   *
   * 按 turnId 幂等：同一轮终态重复投递或失败补偿重试只记一次账。
   */
  append(entry: Omit<UsageLedgerEntry, 'version'>): boolean {
    try {
      if (this.dedupeByTurnId) {
        const seen = this.ensureSeenTurnIds()
        if (seen.has(entry.turnId)) return true
        mkdirSync(dirname(this.ledgerPath), { recursive: true })
        appendFileSync(this.ledgerPath, `${JSON.stringify({ version: 1, ...entry })}\n`, 'utf8')
        seen.add(entry.turnId)
        return true
      }
      mkdirSync(dirname(this.ledgerPath), { recursive: true })
      appendFileSync(this.ledgerPath, `${JSON.stringify({ version: 1, ...entry })}\n`, 'utf8')
      return true
    } catch {
      return false
    }
  }

  /** 批量追加（回填时一次写盘，避免逐行 open/close）；同样按 turnId 去重。 */
  appendMany(entries: ReadonlyArray<Omit<UsageLedgerEntry, 'version'>>): void {
    if (entries.length === 0) return
    try {
      const seen = this.dedupeByTurnId ? this.ensureSeenTurnIds() : null
      const fresh = seen ? entries.filter((entry) => !seen.has(entry.turnId)) : entries
      if (fresh.length === 0) return
      mkdirSync(dirname(this.ledgerPath), { recursive: true })
      appendFileSync(
        this.ledgerPath,
        fresh.map((entry) => JSON.stringify({ version: 1, ...entry })).join('\n') + '\n',
        'utf8',
      )
      if (seen) for (const entry of fresh) seen.add(entry.turnId)
    } catch {
      // 回填失败下次打开统计页会重试。
    }
  }

  readMeta(): UsageLedgerMeta {
    if (!existsSync(this.metaPath)) return { version: 1 }
    try {
      const raw = JSON.parse(readFileSync(this.metaPath, 'utf8')) as { backfilledAt?: unknown }
      return typeof raw.backfilledAt === 'number'
        ? { version: 1, backfilledAt: raw.backfilledAt }
        : { version: 1 }
    } catch {
      return { version: 1 }
    }
  }

  markBackfilled(at: number = Date.now()): void {
    try {
      mkdirSync(dirname(this.metaPath), { recursive: true })
      writeFileSync(this.metaPath, JSON.stringify({ version: 1, backfilledAt: at }), 'utf8')
    } catch {
      // 只是回填标记；失败最多导致下次再扫一遍（按 turnId 去重，不会翻倍）。
    }
  }
}

/**
 * 把老会话日志折成增量条目。
 *
 * 老日志里每轮 `usage` 是「截至该轮结束的会话累计值」。对每个会话按时间顺序
 * 做相邻差分：第一轮取全量；差值出现下降（回退到更早分支或 transcript 重建）
 * 就把本轮重新当基准全量记。全部标记 `estimated: true`。
 *
 * 同会话里 turnId 重复（重写日志）时只保留第一次；已有账本里的 turnId 会被
 * 跳过，避免重复回填。
 */
export function backfillEntries(
  sessions: ReadonlyArray<BackfillSession>,
  existingTurnIds: ReadonlySet<string> = new Set(),
): Array<Omit<UsageLedgerEntry, 'version'>> {
  const entries: Array<Omit<UsageLedgerEntry, 'version'>> = []
  // 账本里已有的记录按 turnId 去重（不区分会话，与 append 的幂等口径一致）。
  const seen = new Set(existingTurnIds)
  for (const session of sessions) {
    let previous: SanitizedUsage | null = null
    const ordered = [...session.turns].sort((a, b) => a.startedAt - b.startedAt)
    for (const turn of ordered) {
      const current = sanitizeUsage(turn.usage)
      if (!current) continue
      let delta: SanitizedUsage
      if (!previous) {
        delta = current
      } else {
        const input = Math.max(0, current.input - previous.input)
        const output = Math.max(0, current.output - previous.output)
        const cacheRead = Math.max(0, current.cacheRead - previous.cacheRead)
        const cacheWrite = Math.max(0, current.cacheWrite - previous.cacheWrite)
        const diff = {
          input,
          output,
          cacheRead,
          cacheWrite,
          total: input + output + cacheRead + cacheWrite,
        }
        // 累计值没增长且任何字段都下降：视为分支回退，本轮重新按全量估算。
        const shrank =
          diff.input === 0 &&
          diff.output === 0 &&
          diff.cacheRead === 0 &&
          diff.cacheWrite === 0 &&
          (current.input < previous.input ||
            current.output < previous.output ||
            current.cacheRead < previous.cacheRead ||
            current.cacheWrite < previous.cacheWrite)
        delta = shrank ? current : diff
      }
      previous = current
      if (delta.total === 0) continue
      if (seen.has(turn.id)) continue
      seen.add(turn.id)
      entries.push({
        turnId: turn.id,
        sessionId: session.sessionId,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        ...(session.mode ? { mode: session.mode } : {}),
        source: session.source,
        ...(session.channelId ? { channelId: session.channelId } : {}),
        ...(turn.modelId ? { modelId: turn.modelId } : {}),
        status: turn.status,
        at: turn.startedAt,
        ...(typeof turn.durationMs === 'number' ? { durationMs: turn.durationMs } : {}),
        ...delta,
        ...(Array.isArray(turn.steps) && turn.steps.length > 0
          ? { toolCalls: turn.steps.length }
          : {}),
        ...(Array.isArray(turn.changes) && turn.changes.length > 0
          ? { changedFiles: turn.changes.length }
          : {}),
        estimated: true,
      })
    }
  }
  return entries
}
