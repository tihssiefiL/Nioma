import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AttachmentInfo, ChangedFile, PersistedTurnStatus, ToolStep, TurnRecord, Usage } from '@nioma/protocol'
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
  at: number
}

interface TurnRevertEvent {
  type: 'turn/revert'
  turnId: string
  path: string
  at: number
}

type SessionEvent = TurnStartEvent | TurnEndEvent | TurnRevertEvent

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
    },
  ): void {
    this.append(sessionId, {
      type: 'turn/end',
      turnId: turn.id,
      text: turn.text,
      status: turn.status,
      changes: turn.changes,
      steps: turn.steps ?? [],
      ...(turn.usage ? { usage: turn.usage } : {}),
      at: Date.now(),
    })
  }

  appendRevert(sessionId: string, turnId: string, path: string): void {
    this.append(sessionId, {
      type: 'turn/revert',
      turnId,
      path,
      at: Date.now(),
    })
  }

  getTurn(sessionId: string, turnId: string): TurnRecord | undefined {
    return this.readTurns(sessionId).find((turn) => turn.id === turnId)
  }

  readTurns(sessionId: string): TurnRecord[] {
    const path = this.pathFor(sessionId)
    if (!existsSync(path)) return []

    const starts = new Map<string, { input: string; attachments?: AttachmentInfo[]; at: number }>()
    const ends = new Map<string, Omit<TurnEndEvent, 'type' | 'turnId'>>()
    const reverted = new Map<string, Set<string>>()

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
      } else if (event.type === 'turn/end') {
        ends.set(event.turnId, {
          text: event.text,
          status: event.status,
          changes: event.changes,
          steps: event.steps,
          ...(event.usage ? { usage: event.usage } : {}),
          at: event.at,
        })
      } else if (event.type === 'turn/revert') {
        const set = reverted.get(event.turnId) ?? new Set<string>()
        set.add(event.path)
        reverted.set(event.turnId, set)
      }
    }

    const turns: TurnRecord[] = []

    for (const [turnId, end] of ends) {
      const start = starts.get(turnId)
      const revertedPaths = reverted.get(turnId) ?? new Set<string>()
      const changes = (Array.isArray(end.changes) ? end.changes : []).map((change) => ({
        ...change,
        reverted: revertedPaths.has(change.path) ? true : change.reverted,
      }))
      turns.push({
        id: turnId,
        input: start?.input ?? '',
        attachments: start?.attachments ?? [],
        text: end.text,
        status: end.status,
        changes,
        steps: Array.isArray(end.steps) ? end.steps : [],
        ...(end.usage ? { usage: end.usage } : {}),
        startedAt: start?.at ?? end.at,
        finishedAt: end.at,
      })
    }

    turns.sort((a, b) => a.startedAt - b.startedAt)
    return turns
  }

  private append(sessionId: string, event: SessionEvent): void {
    const path = this.pathFor(sessionId)
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(event)}\n`, 'utf8')
  }

  private pathFor(sessionId: string): string {
    return join(this.sessionsDir, sessionId, 'events.jsonl')
  }
}
