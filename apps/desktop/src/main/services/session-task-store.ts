import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionTaskItem, SessionTaskProgress, SessionTaskStatus } from '@nioma/protocol'
import { isSessionTaskStatus } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

interface StoreShape {
  version: 1
  items: SessionTaskItem[]
}

/** One plan holds at most this many steps; a longer list stops being readable. */
const MAX_STEPS = 50
/** One step is a sentence, not a spec. */
const MAX_TEXT_CHARS = 500

function assertSessionId(sessionId: string): string {
  const trimmed = sessionId.trim()
  // The id becomes a directory name: refuse anything that could escape it.
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error('会话 ID 无效')
  }
  return trimmed
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Session-scoped step plan for the conversation the user is currently in.
 *
 * Deliberately separate from {@link ProjectTodoStore}: the project checklist
 * answers「还有哪些事要跟进」and follows the project across sessions, while this
 * answers「这次需求做到第几步」and dies with the session's own directory. Merging
 * them would push one-off execution steps into the long-lived project list.
 *
 * Files live beside the session's event log (`sessions/<id>/tasks.json`) so
 * deleting a session cleans its plan up without extra cascade logic.
 */
export class SessionTaskStore {
  private readonly sessionsDir: string

  constructor(sessionsDir: string = join(getConfigDir(), 'sessions')) {
    this.sessionsDir = sessionsDir
  }

  list(sessionId: string): SessionTaskItem[] {
    return this.load(sessionId).sort((a, b) => a.order - b.order)
  }

  /**
   * Replace the plan. The first step starts as `in_progress`: a plan the model
   * wrote right before its first action should show what it is doing now, not
   * an empty "nothing started" state.
   */
  plan(sessionId: string, steps: string[]): SessionTaskItem[] {
    const id = assertSessionId(sessionId)
    const texts = steps
      .map(normalizeText)
      .filter((text) => text.length > 0)
      .map((text) => text.slice(0, MAX_TEXT_CHARS))

    if (texts.length === 0) throw new Error('计划至少要有一个步骤')
    if (texts.length > MAX_STEPS) throw new Error(`计划最多 ${MAX_STEPS} 步`)

    const now = Date.now()
    const items: SessionTaskItem[] = texts.map((text, index) => ({
      id: randomUUID(),
      sessionId: id,
      text,
      status: index === 0 ? 'in_progress' : 'pending',
      order: index,
      createdAt: now + index,
      updatedAt: now + index,
    }))

    this.persist(id, items)
    return items
  }

  /**
   * Move one step. Invariants enforced here rather than by the caller:
   * only one step is `in_progress` at a time, and a completed step records the
   * turn it finished in so `turn/revert` can roll it back.
   */
  setStatus(
    sessionId: string,
    taskId: string,
    status: SessionTaskStatus,
    options: { blockReason?: string; turnId?: string; editedBy?: 'agent' | 'user' } = {},
  ): SessionTaskItem {
    const id = assertSessionId(sessionId)
    if (!isSessionTaskStatus(status)) throw new Error('任务状态无效')

    const items = this.load(id).sort((a, b) => a.order - b.order)
    const target = items.find((item) => item.id === taskId)
    if (!target) throw new Error('任务步骤不存在，可能计划已被替换')

    const now = Date.now()
    const next = items.map((item): SessionTaskItem => {
      if (item.id === target.id) {
        const updated: SessionTaskItem = { ...item, status, updatedAt: now }
        if (status === 'completed') {
          if (options.turnId) updated.completedInTurnId = options.turnId
        } else {
          delete updated.completedInTurnId
        }
        if (status === 'blocked' && options.blockReason?.trim()) {
          updated.blockReason = options.blockReason.trim().slice(0, MAX_TEXT_CHARS)
        } else {
          delete updated.blockReason
        }
        // 只有用户通道留下的标记会保留：Agent 一旦自己改过这一步，就说明它已经
        // 接管了这个状态，再挂着「用户手动标记」会让模型误判。
        if (options.editedBy === 'user') updated.editedBy = 'user'
        else delete updated.editedBy
        return updated
      }
      // Starting another step retires the previous one instead of leaving two
      // steps running: the chip shows exactly one「正在做」at any moment.
      if (status === 'in_progress' && item.status === 'in_progress') {
        const demoted: SessionTaskItem = { ...item, status: 'pending', updatedAt: now }
        delete demoted.completedInTurnId
        delete demoted.editedBy
        return demoted
      }
      return item
    })

    this.persist(id, next)
    const updated = next.find((item) => item.id === target.id)
    if (!updated) throw new Error('任务步骤更新失败')
    return updated
  }

  clear(sessionId: string): number {
    const id = assertSessionId(sessionId)
    const removed = this.load(id).length
    this.persist(id, [])
    return removed
  }

  progress(sessionId: string): SessionTaskProgress {
    const items = this.list(sessionId)
    const completed = items.filter((item) => item.status === 'completed').length
    const current = items.find((item) => item.status === 'in_progress')
    return {
      sessionId,
      total: items.length,
      completed,
      ...(current ? { currentId: current.id, currentText: current.text } : {}),
    }
  }

  /**
   * Roll back the steps a reverted turn marked complete. Returns how many were
   * reset so the caller can decide whether the chip needs a push.
   */
  rollbackTurn(sessionId: string, turnId: string): number {
    const id = assertSessionId(sessionId)
    const items = this.load(id)
    let changed = 0
    const next = items.map((item): SessionTaskItem => {
      if (item.completedInTurnId !== turnId) return item
      changed += 1
      const reverted: SessionTaskItem = { ...item, status: 'pending', updatedAt: Date.now() }
      delete reverted.completedInTurnId
      return reverted
    })
    if (changed > 0) this.persist(id, next)
    return changed
  }

  private storePath(sessionId: string): string {
    return join(this.sessionsDir, assertSessionId(sessionId), 'tasks.json')
  }

  private load(sessionId: string): SessionTaskItem[] {
    const path = this.storePath(sessionId)
    if (!existsSync(path)) return []

    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return []
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) return []
      return items
        .filter(
          (item): item is SessionTaskItem =>
            typeof item?.id === 'string' &&
            typeof item?.text === 'string' &&
            typeof item?.order === 'number' &&
            isSessionTaskStatus(item?.status),
        )
        .map((item) => ({ ...item, sessionId }))
    } catch {
      // A corrupt file must not brick the conversation; the plan is cheap to
      // rebuild with task_plan, unlike the event log next to it.
      return []
    }
  }

  private persist(sessionId: string, items: SessionTaskItem[]): void {
    const data: StoreShape = { version: 1, items }
    writeJsonFileAtomic(this.storePath(sessionId), data)
  }
}
