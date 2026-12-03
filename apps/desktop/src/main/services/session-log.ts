import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ChangedFile, PersistedTurnStatus, TurnRecord } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'

interface TurnStartEvent {
  type: 'turn/start'
  turnId: string
  input: string
  at: number
}

interface TurnEndEvent {
  type: 'turn/end'
  turnId: string
  text: string
  status: PersistedTurnStatus
  changes: ChangedFile[]
  at: number
}

type SessionEvent = TurnStartEvent | TurnEndEvent

export class SessionLog {
  constructor(private readonly sessionsDir: string = join(getConfigDir(), 'sessions')) {}

  appendTurnStart(sessionId: string, turnId: string, input: string): void {
    this.append(sessionId, {
      type: 'turn/start',
      turnId,
      input,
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
    },
  ): void {
    this.append(sessionId, {
      type: 'turn/end',
      turnId: turn.id,
      text: turn.text,
      status: turn.status,
      changes: turn.changes,
      at: Date.now(),
    })
  }

  readTurns(sessionId: string): TurnRecord[] {
    const path = this.pathFor(sessionId)
    if (!existsSync(path)) return []

    const starts = new Map<string, { input: string; at: number }>()
    const ends = new Map<string, Omit<TurnEndEvent, 'type' | 'turnId'>>()

    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue

      let event: SessionEvent
      try {
        event = JSON.parse(line) as SessionEvent
      } catch {
        continue
      }

      if (event.type === 'turn/start') {
        starts.set(event.turnId, { input: event.input, at: event.at })
      } else if (event.type === 'turn/end') {
        ends.set(event.turnId, {
          text: event.text,
          status: event.status,
          changes: event.changes,
          at: event.at,
        })
      }
    }

    const turns: TurnRecord[] = []

    for (const [turnId, end] of ends) {
      const start = starts.get(turnId)
      turns.push({
        id: turnId,
        input: start?.input ?? '',
        text: end.text,
        status: end.status,
        changes: Array.isArray(end.changes) ? end.changes : [],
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
