import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionInfo, UsageQuery, UsageSource, UsageSummary } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import type { SessionLog } from './session-log'
import { aggregateUsage } from './usage-aggregate'
import {
  UsageLedger,
  backfillEntries,
  type BackfillSession,
  type UsageLedgerEntry,
} from './usage-ledger'

export interface UsageProjectStore {
  listAllSessions(): ReadonlyArray<
    Pick<
      SessionInfo,
      'id' | 'projectId' | 'mode' | 'channelId' | 'origin' | 'flow' | 'workerTaskId' | 'parentSessionId'
    >
  >
  getProject(id: string): { id: string; name: string } | undefined
}

export interface UsageChannelSource {
  list(): ReadonlyArray<{ id: string; label: string }>
}

export interface UsageServiceOptions {
  ledger?: UsageLedger
  /** 老会话日志目录；缺省与 SessionLog 一致。 */
  sessionsDir?: string
  store: UsageProjectStore
  channels?: UsageChannelSource
  now?: () => number
}

/**
 * 统计查询服务：首次查询时完成一次历史回填，再交给纯函数聚合。
 *
 * 回填是同步扫描全部会话日志；只在首次（或账本 meta 未标记）发生一次，
 * 结果写进账本后后续查询只扫账本。
 */
export class UsageService {
  private readonly ledger: UsageLedger
  private readonly now: () => number
  private readonly store: UsageProjectStore
  private readonly channels?: UsageChannelSource
  private readonly sessionsDir: string
  private readonly log: SessionLog

  constructor(
    options: UsageServiceOptions & {
      log: SessionLog
    },
  ) {
    this.ledger = options.ledger ?? new UsageLedger()
    this.now = options.now ?? (() => Date.now())
    this.store = options.store
    this.channels = options.channels
    this.sessionsDir = options.sessionsDir ?? join(getConfigDir(), 'sessions')
    this.log = options.log
  }

  /** 供 run.finished / git 记账调用。 */
  record(entry: Omit<UsageLedgerEntry, 'version'>): void {
    this.ledger.append(entry)
  }

  private sourceFor(
    session: Pick<SessionInfo, 'origin' | 'flow' | 'workerTaskId' | 'parentSessionId'>,
  ): UsageSource {
    if (session.workerTaskId) return 'worker'
    if (session.flow === 'analysis') return 'child'
    if (session.origin === 'child' || session.parentSessionId) return 'child'
    return 'user'
  }

  private toBackfillTurn(turn: {
    id: string
    modelId?: string
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
    startedAt: number
    durationMs?: number
    status: 'done' | 'stopped' | 'failed' | 'interrupted'
    steps?: unknown[]
    changes?: unknown[]
  }): BackfillSession['turns'][number] {
    return {
      id: turn.id,
      ...(turn.modelId ? { modelId: turn.modelId } : {}),
      ...(turn.usage
        ? {
            usage: {
              input: turn.usage.input,
              output: turn.usage.output,
              cacheRead: turn.usage.cacheRead,
              cacheWrite: turn.usage.cacheWrite,
              total: turn.usage.total,
            },
          }
        : {}),
      startedAt: turn.startedAt,
      ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
      status: turn.status,
      steps: turn.steps,
      changes: turn.changes,
    }
  }

  /** 首次查询时用老日志差分回填；按 turnId 去重，可重复调用。 */
  private ensureBackfilled(): void {
    const meta = this.ledger.readMeta()
    if (meta.backfilledAt !== undefined) return
    const existing = new Set(this.ledger.readAll().map((entry) => entry.turnId))
    const sessions = this.store.listAllSessions()
    const known = new Map(sessions.map((session) => [session.id, session]))
    const extras: BackfillSession[] = []
    for (const session of sessions) {
      try {
        const turns = this.log.readAllTurns(session.id)
        if (turns.length === 0) continue
        extras.push({
          sessionId: session.id,
          ...(session.projectId ? { projectId: session.projectId } : {}),
          mode: session.mode,
          ...(session.channelId ? { channelId: session.channelId } : {}),
          source: this.sourceFor(session),
          turns: turns.map((turn) => this.toBackfillTurn(turn)),
        })
      } catch {
        // 读不动的日志只影响估算精度，不阻塞统计页。
      }
    }
    // 目录里还有索引缺失的会话（如索引损坏后尚未恢复）：同样尝试回填。
    if (existsSync(this.sessionsDir)) {
      try {
        for (const entry of readdirSync(this.sessionsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || known.has(entry.name)) continue
          try {
            const turns = this.log.readAllTurns(entry.name)
            if (turns.length === 0) continue
            extras.push({
              sessionId: entry.name,
              source: 'user',
              turns: turns.map((turn) => this.toBackfillTurn(turn)),
            })
          } catch {
            // 同上。
          }
        }
      } catch {
        // 目录读不了时跳过额外回填。
      }
    }
    const entries = backfillEntries(extras, existing)
    this.ledger.appendMany(entries)
    this.ledger.markBackfilled(this.now())
  }

  summary(query: UsageQuery): UsageSummary {
    this.ensureBackfilled()
    const entries = this.ledger.readAll()
    const channelNames = new Map(
      (this.channels?.list() ?? []).map((channel) => [channel.id, channel.label]),
    )
    const projectNames = new Map<string, string>()
    for (const session of this.store.listAllSessions()) {
      const project = this.store.getProject(session.projectId)
      if (project) projectNames.set(project.id, project.name)
    }
    return aggregateUsage(entries, query, {
      labelFor: (kind, key) => {
        if (kind === 'channel') return channelNames.get(key)
        if (kind === 'project') return projectNames.get(key)
        return undefined
      },
    })
  }
}
