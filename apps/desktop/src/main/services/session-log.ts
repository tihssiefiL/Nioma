import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  THINKING_CHAR_LIMIT,
  type AttachmentInfo,
  type ChangedFile,
  type InteractionSource,
  type InteractionVerdict,
  type PersistedTurnStatus,
  type ToolStep,
  type TurnInteraction,
  type TurnRecord,
  type TurnThinking,
  type Usage,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'

interface TurnStartEvent {
  type: 'turn/start'
  turnId: string
  input: string
  attachments?: AttachmentInfo[]
  at: number
}

interface TurnEndEvent {
  type: 'turn/end'
  turnId: string
  text: string
  status: PersistedTurnStatus
  changes: ChangedFile[]
  steps: ToolStep[]
  usage?: Usage
  /** Runtime-measured turn timing; absent in events written before it existed. */
  startedAt?: number
  durationMs?: number
  /** Reasoning size only; the body lives in `thinking/{turnId}.md`. */
  thinkingChars?: number
  thinkingTruncated?: boolean
  thinkingRedacted?: boolean
  /** Pi leaf ids bracketing this turn; absent on turns logged before them. */
  piLeafId?: string
  piLeafIdBefore?: string
  at: number
}

interface TurnRevertEvent {
  type: 'turn/revert'
  turnId: string
  path: string
  at: number
}

/**
 * 分支点：当前分支只保留到 `fromTurnId` 为止（含），后面的轮次退到隐藏分支。
 *
 * 只追加、不删除：日志仍是完整历史，回退只是重新划定“哪一段是当前分支”，
 * 所以被回退的轮次仍可审计，也不需要重写文件。
 */
interface TurnBranchEvent {
  type: 'turn/branch'
  /** null 表示连第一轮也不要（从头重来）。 */
  fromTurnId: string | null
  /** 被移出分支的最后一轮，便于排查与将来的“撤销回退”。 */
  droppedFromTurnId: string | null
  at: number
}

type SessionEvent =
  | TurnStartEvent
  | TurnEndEvent
  | TurnRevertEvent
  | TurnBranchEvent
  | InteractionSettledEvent

/**
 * 一次人工交互的裁决事实，按轮次归档。
 *
 * 它是 log-only：进会话日志、不进模型上下文。记在会话里而不是只进按天分文件的
 * 审计日志，是因为"这轮为什么被拒"必须能从对话本身回答 —— 导出、分叉、回退
 * 都会带走它，而改不了审计文件。
 */
interface InteractionSettledEvent {
  type: 'interaction/settled'
  /** 发生在这条轮次里（就是 runId）。 */
  turnId: string
  interactionId: string
  kind: TurnInteraction['kind']
  verdict: InteractionVerdict
  source: InteractionSource
  tool?: string
  ruleId?: string
  ruleTitle?: string
  waitedMs?: number
  at: number
}

/** 一段会话日志的解析结果。 */
export interface SessionLogView {
  /** 当前分支上的轮次，按发生顺序。 */
  turns: TurnRecord[]
  /** 日志里出现过分支点（会话被回退过）。 */
  branched: boolean
}

/** 读日志时需要外部告知的事实。 */
export interface ReadSessionOptions {
  /**
   * 这个会话此刻有 run 在跑。运行中的轮会正常缺少 `turn/end`，不能当成中断。
   * 由调用方（知道 run 状态的一层）传入，日志层不自己猜。
   */
  activeSession?: boolean
}

export class SessionLog {
  constructor(private readonly sessionsDir: string = join(getConfigDir(), 'sessions')) {}

  appendTurnStart(
    sessionId: string,
    turnId: string,
    input: string,
    attachments: AttachmentInfo[] = [],
  ): void {
    this.append(sessionId, {
      type: 'turn/start',
      turnId,
      input,
      ...(attachments.length > 0 ? { attachments } : {}),
      at: Date.now(),
    })
  }

  appendTurnEnd(
    sessionId: string,
    turn: {
      id: string
      text: string
      status: PersistedTurnStatus
      changes: ChangedFile[]
      steps?: ToolStep[]
      usage?: Usage
      startedAt?: number
      durationMs?: number
      /** Full reasoning for this turn; written to the sidecar, not the log. */
      thinking?: string
      thinkingRedacted?: boolean
      /** Pi leaf ids bracketing this turn; used to anchor a fork. */
      piLeafId?: string
      piLeafIdBefore?: string
    },
  ): void {
    const thinking = turn.thinking?.trim() ?? ''
    const stored = thinking ? this.appendThinking(sessionId, turn.id, thinking) : undefined

    this.append(sessionId, {
      type: 'turn/end',
      turnId: turn.id,
      text: turn.text,
      status: turn.status,
      changes: turn.changes,
      steps: turn.steps ?? [],
      ...(turn.usage ? { usage: turn.usage } : {}),
      ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
      ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
      ...(stored
        ? {
            thinkingChars: stored.chars,
            ...(stored.truncated ? { thinkingTruncated: true } : {}),
          }
        : {}),
      // A redacted marker only makes sense when nothing readable was stored.
      ...(turn.thinkingRedacted && !thinking ? { thinkingRedacted: true } : {}),
      ...(turn.piLeafId ? { piLeafId: turn.piLeafId } : {}),
      ...(turn.piLeafIdBefore ? { piLeafIdBefore: turn.piLeafIdBefore } : {}),
      at: Date.now(),
    })
  }

  /**
   * Reasoning body of one turn, for the UI to load on expand. Returns null when
   * the turn never persisted reasoning (non-reasoning model, or an old turn).
   */
  readThinking(sessionId: string, turnId: string): TurnThinking | null {
    const path = this.thinkingPathFor(sessionId, turnId)
    if (!existsSync(path)) return null
    return { text: readFileSync(path, 'utf8') }
  }

  /**
   * Sidecar write, bounded by the protocol's sanity limit. Kept in its own file
   * so `events.jsonl` stays small enough to read whole on session open.
   */
  private appendThinking(
    sessionId: string,
    turnId: string,
    text: string,
  ): { chars: number; truncated: boolean } {
    const truncated = text.length > THINKING_CHAR_LIMIT
    const stored = truncated ? text.slice(0, THINKING_CHAR_LIMIT) : text
    const path = this.thinkingPathFor(sessionId, turnId)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, stored, 'utf8')
    return { chars: stored.length, truncated }
  }

  appendRevert(sessionId: string, turnId: string, path: string): void {
    this.append(sessionId, {
      type: 'turn/revert',
      turnId,
      path,
      at: Date.now(),
    })
  }

  /**
   * Record how one approval / question ended.
   *
   * Best effort by design: a failed audit write must never abort a run or a
   * tool call. The daily audit file still gets its own line; this one makes the
   * conversation self-describing.
   */
  appendInteraction(sessionId: string, record: TurnInteraction & { turnId: string }): void {
    const { turnId, ...rest } = record
    try {
      this.append(sessionId, {
        type: 'interaction/settled',
        turnId,
        interactionId: rest.id,
        kind: rest.kind,
        verdict: rest.verdict,
        source: rest.source,
        ...(rest.tool ? { tool: rest.tool } : {}),
        ...(rest.ruleId ? { ruleId: rest.ruleId } : {}),
        ...(rest.ruleTitle ? { ruleTitle: rest.ruleTitle } : {}),
        ...(typeof rest.waitedMs === 'number' ? { waitedMs: rest.waitedMs } : {}),
        at: rest.at,
      })
    } catch {
      // Audit is not worth failing a turn over.
    }
  }

  getTurn(sessionId: string, turnId: string): TurnRecord | undefined {
    return this.readTurns(sessionId).find((turn) => turn.id === turnId)
  }

  /**
   * 回退到某一轮之前：当前分支只保留到 `fromTurnId` 为止。
   * `droppedFromTurnId` 只是记录被移走的末轮，供排查与以后的撤销使用。
   */
  appendBranch(sessionId: string, fromTurnId: string | null, droppedFromTurnId: string | null): void {
    this.append(sessionId, { type: 'turn/branch', fromTurnId, droppedFromTurnId, at: Date.now() })
  }

  readTurns(sessionId: string, options?: ReadSessionOptions): TurnRecord[] {
    return this.readSession(sessionId, options).turns
  }

  /**
   * 解析日志为“当前分支 + 分支标记”。
   *
   * 遍历时维护一个 `visible` 序列：普通事件追加，`turn/branch` 把尾部截掉。
   * 这样多次回退、回退后再发新消息都能自然叠加，不需要递归回溯。
   *
   * 只有 `turn/start` 没有 `turn/end` 的轮次（进程在运行中死了）会被补成
   * `interrupted` 而非丢弃：丢掉它等于让用户发过的那句话在重启后消失。
   * 补的是**读模型**，不往日志里写任何事件：日志层无法区分“这轮还在跑”
   * 和“这轮已经死了”，只有调用方知道，所以是否当成中断由 `activeSession`
   * 决定。
   */
  readSession(sessionId: string, options: ReadSessionOptions = {}): SessionLogView {
    const path = this.pathFor(sessionId)
    if (!existsSync(path)) return { turns: [], branched: false }

    const starts = new Map<string, { input: string; attachments?: AttachmentInfo[]; at: number }>()
    const ends = new Map<string, Omit<TurnEndEvent, 'type' | 'turnId'>>()
    const reverted = new Map<string, Set<string>>()
    /** turnId → 这轮里结算过的交互（审批 / 提问）。 */
    const interactions = new Map<string, TurnInteraction[]>()
    /** 当前分支上的轮次（按发生顺序）。 */
    const visible: string[] = []
    const seen = new Set<string>()
    let branched = false

    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue

      let event: SessionEvent
      try {
        event = JSON.parse(line) as SessionEvent
      } catch {
        continue
      }

      if (event.type === 'turn/start') {
        starts.set(event.turnId, {
          input: event.input,
          ...(event.attachments ? { attachments: event.attachments } : {}),
          at: event.at,
        })
        // A turn appears on the branch when it starts, even if its end event is
        // still pending (the pane shows it as running).
        if (!seen.has(event.turnId)) {
          seen.add(event.turnId)
          visible.push(event.turnId)
        }
      } else if (event.type === 'turn/end') {
        ends.set(event.turnId, {
          text: event.text,
          status: event.status,
          changes: event.changes,
          steps: event.steps,
          ...(event.usage ? { usage: event.usage } : {}),
          ...(typeof event.startedAt === 'number' ? { startedAt: event.startedAt } : {}),
          ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
          ...(typeof event.thinkingChars === 'number' ? { thinkingChars: event.thinkingChars } : {}),
          ...(event.thinkingTruncated ? { thinkingTruncated: true } : {}),
          ...(event.thinkingRedacted ? { thinkingRedacted: true } : {}),
          ...(typeof event.piLeafId === 'string' ? { piLeafId: event.piLeafId } : {}),
          ...(typeof event.piLeafIdBefore === 'string'
            ? { piLeafIdBefore: event.piLeafIdBefore }
            : {}),
          at: event.at,
        })
      } else if (event.type === 'turn/revert') {
        const set = reverted.get(event.turnId) ?? new Set<string>()
        set.add(event.path)
        reverted.set(event.turnId, set)
      } else if (event.type === 'interaction/settled') {
        const list = interactions.get(event.turnId) ?? []
        list.push({
          id: event.interactionId,
          kind: event.kind,
          verdict: event.verdict,
          source: event.source,
          ...(event.tool ? { tool: event.tool } : {}),
          ...(event.ruleId ? { ruleId: event.ruleId } : {}),
          ...(event.ruleTitle ? { ruleTitle: event.ruleTitle } : {}),
          ...(typeof event.waitedMs === 'number' ? { waitedMs: event.waitedMs } : {}),
          at: event.at,
        })
        interactions.set(event.turnId, list)
      } else if (event.type === 'turn/branch') {
        branched = true
        if (event.fromTurnId === null) {
          visible.length = 0
          continue
        }
        const index = visible.indexOf(event.fromTurnId)
        // 目标不在当前分支上（日志被手改、或引用了已回退的轮次）：忽略这条
        // 分支事件，宁可少截也不要把用户看得见的对话误删。
        if (index >= 0) visible.length = index + 1
      }
    }

    const turns: TurnRecord[] = []

    /** Interactions survive an unfinished turn too: a crash does not undo a decision. */
    const withInteractions = (turnId: string): { interactions?: TurnInteraction[] } => {
      const list = interactions.get(turnId)
      return list && list.length > 0 ? { interactions: list } : {}
    }

    for (const turnId of visible) {
      const end = ends.get(turnId)
      const start = starts.get(turnId)
      // A turn with no end event either is still running or died with the
      // process. Report the latter as interrupted instead of hiding the user's
      // own message; a session with a live run keeps its turn out of history
      // because the live event stream is already rendering it.
      if (!end) {
        if (options.activeSession || !start) continue
        turns.push({
          id: turnId,
          input: start.input,
          attachments: start.attachments ?? [],
          text: '',
          status: 'interrupted',
          changes: [],
          steps: [],
          startedAt: start.at,
          // When it died is unknowable; reusing the start keeps the span at zero
          // instead of inventing a duration.
          finishedAt: start.at,
          ...withInteractions(turnId),
        })
        continue
      }
      const revertedPaths = reverted.get(turnId) ?? new Set<string>()
      const changes = (Array.isArray(end.changes) ? end.changes : []).map((change) => ({
        ...change,
        reverted: revertedPaths.has(change.path) ? true : change.reverted,
      }))
      // Prefer the runtime's own stamp so `startedAt + durationMs` stays
      // self-consistent; legacy events only have the turn/start stamp.
      const startedAt = end.startedAt ?? start?.at
      // A turn logged without turn/start has no measurable start: report no
      // duration instead of a misleading 0 ms.
      const durationMs =
        typeof end.durationMs === 'number'
          ? end.durationMs
          : startedAt !== undefined
            ? Math.max(0, end.at - startedAt)
            : undefined
      turns.push({
        id: turnId,
        input: start?.input ?? '',
        attachments: start?.attachments ?? [],
        text: end.text,
        status: end.status,
        changes,
        steps: Array.isArray(end.steps) ? end.steps : [],
        ...(end.usage ? { usage: end.usage } : {}),
        startedAt: startedAt ?? end.at,
        finishedAt: end.at,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(typeof end.thinkingChars === 'number' ? { thinkingChars: end.thinkingChars } : {}),
        ...(end.thinkingTruncated ? { thinkingTruncated: true } : {}),
        ...(end.thinkingRedacted ? { thinkingRedacted: true } : {}),
        ...(end.piLeafId ? { piLeafId: end.piLeafId } : {}),
        ...(end.piLeafIdBefore ? { piLeafIdBefore: end.piLeafIdBefore } : {}),
        ...withInteractions(turnId),
      })
    }

    return { turns, branched }
  }

  private append(sessionId: string, event: SessionEvent): void {
    const path = this.pathFor(sessionId)
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(event)}\n`, 'utf8')
  }

  private pathFor(sessionId: string): string {
    return join(this.sessionsDir, sessionId, 'events.jsonl')
  }

  /**
   * Directory holding one session's files (log, reasoning sidecars, uploads,
   * generated output). Exposed so the fork service copies from the same root
   * this log writes to instead of recomputing it.
   */
  dirFor(sessionId: string): string {
    return join(this.sessionsDir, sessionId)
  }

  /** Reasoning sidecar: one file per turn, named by the turn id. */
  private thinkingPathFor(sessionId: string, turnId: string): string {
    return join(this.sessionsDir, sessionId, 'thinking', `${turnId}.md`)
  }
}
