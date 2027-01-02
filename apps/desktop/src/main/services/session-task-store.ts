import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionTaskItem, SessionTaskProgress, SessionTaskStatus } from '@nioma/protocol'
import { isSessionTaskStatus } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

export interface SessionTaskStoreShape {
  version: 1
  items: SessionTaskItem[]
}

export type SessionTaskReadResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'missing' }
  | {
      kind: 'error'
      code: string
      message: string
      retryable: boolean
      recoveryRequired: boolean
    }

export interface SessionTaskPersistence {
  read(sessionId: string): SessionTaskReadResult
  write(sessionId: string, data: SessionTaskStoreShape): void
}

export class SessionTaskStoreError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ) {
    super(message)
    this.name = 'SessionTaskStoreError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

interface StoreShape {
  version: 1
  items: SessionTaskItem[]
}

/** One plan holds at most this many steps; a longer list stops being readable. */
const MAX_STEPS = 50
/** One step is a sentence, not a spec. */
const MAX_TEXT_CHARS = 500
/** 任务目标原文上限（随计划保存，压缩后仍可注入）。 */
const MAX_GOAL_CHARS = 2000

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

export function validateSessionTaskDocument(sessionId: string, value: unknown): SessionTaskItem[] | null {
  if (typeof value !== 'object' || value === null) return null
  const items = (value as Partial<StoreShape>).items
  if (!Array.isArray(items)) return null
  if (items.length > MAX_STEPS) return null
  const result: SessionTaskItem[] = []
  for (const item of items) {
    if (
      typeof item?.id !== 'string' ||
      typeof item?.text !== 'string' ||
      typeof item?.order !== 'number' ||
      !isSessionTaskStatus(item?.status)
    ) {
      return null
    }
    result.push({ ...item, sessionId })
  }
  return result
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
 * deleting a session cleans its plan up without extra cascade logic. In the
 * isolated encryption experiment a persistence adapter stores the same document
 * encrypted (no plaintext tasks.json or plaintext temp file is created), and
 * read/write failures are reported explicitly instead of being treated as an
 * empty plan that could overwrite damaged data.
 */
export class SessionTaskStore {
  private readonly sessionsDir: string
  private readonly persistence: SessionTaskPersistence | null

  constructor(
    sessionsDir: string = join(getConfigDir(), 'sessions'),
    options: { persistence?: SessionTaskPersistence } = {},
  ) {
    this.sessionsDir = sessionsDir
    this.persistence = options.persistence ?? null
  }

  list(sessionId: string): SessionTaskItem[] {
    return this.load(sessionId).sort((a, b) => a.order - b.order)
  }

  /**
   * Replace the plan. The first step starts as `in_progress`: a plan the model
   * wrote right before its first action should show what it is doing now, not
   * an empty "nothing started" state.
   */
  plan(
    sessionId: string,
    steps: string[],
    options: { runId?: string; goal?: string } = {},
  ): SessionTaskItem[] {
    const id = assertSessionId(sessionId)
    // 加密模式下先确认已有计划可读，避免把损坏/密钥不可用的旧计划当成空计划覆盖。
    if (this.persistence) this.load(id)
    const texts = steps
      .map(normalizeText)
      .filter((text) => text.length > 0)
      .map((text) => text.slice(0, MAX_TEXT_CHARS))

    if (texts.length === 0) throw new Error('计划至少要有一个步骤')
    if (texts.length > MAX_STEPS) throw new Error(`计划最多 ${MAX_STEPS} 步`)

    const now = Date.now()
    const goal = options.goal?.trim().slice(0, MAX_GOAL_CHARS)
    const items: SessionTaskItem[] = texts.map((text, index) => ({
      id: randomUUID(),
      sessionId: id,
      text,
      status: index === 0 ? 'in_progress' : 'pending',
      order: index,
      createdAt: now + index,
      updatedAt: now + index,
      ...(goal ? { goal } : {}),
      ...(options.runId ? { originRunId: options.runId, lastAccessedRunId: options.runId } : {}),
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
    options: {
      blockReason?: string
      turnId?: string
      runId?: string
      editedBy?: 'agent' | 'user'
    } = {},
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
        // 非完成终态/阻塞时保留原因：blocked/cancelled/skipped/not_applicable。
        const keepReason =
          status === 'blocked' ||
          status === 'cancelled' ||
          status === 'skipped' ||
          status === 'not_applicable'
        if (keepReason && options.blockReason?.trim()) {
          updated.blockReason = options.blockReason.trim().slice(0, MAX_TEXT_CHARS)
        } else {
          delete updated.blockReason
        }
        if (options.runId) updated.lastAccessedRunId = options.runId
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

  /**
   * 标记当前运行「接管」了这份计划：仅在用户明确要求继续旧任务、模型显式
   * task_list({ mode: 'resume' }) 或 task_set_status 更新步骤时调用。
   * 只读查看（task_list 默认 mode='view'）不会调用它，避免查看进度污染新问题。
   */
  touch(sessionId: string, runId: string): SessionTaskItem[] {
    const id = assertSessionId(sessionId)
    if (!runId) return this.list(id)
    const items = this.load(id)
    if (items.length === 0) return items
    const now = Date.now()
    let changed = false
    const next = items.map((item): SessionTaskItem => {
      if (item.lastAccessedRunId === runId) return item
      changed = true
      return { ...item, lastAccessedRunId: runId, updatedAt: now }
    })
    if (changed) this.persist(id, next)
    return next
  }

  /**
   * 显式跨会话恢复：把源会话的计划复制到当前会话并绑定当前运行（第十九轮）。
   * 保留已完成/已取消步骤（避免重复执行已确认副作用），开放步骤继续推进；
   * 原会话计划保持不变。只有在用户明确选择/要求继续历史任务时由宿主调用。
   */
  resumeFrom(
    fromSessionId: string,
    toSessionId: string,
    options: { runId?: string; goal?: string } = {},
  ): SessionTaskItem[] {
    const fromId = assertSessionId(fromSessionId)
    const toId = assertSessionId(toSessionId)
    if (fromId === toId) return options.runId ? this.touch(toId, options.runId) : this.list(toId)
    const source = this.list(fromId)
    if (source.length === 0) throw new Error('该会话没有可继续的任务计划')
    // 第二十轮 P0：store 层再守一道——目标已有计划时绝不静默覆盖。
    // 主进程入口还会做完整的项目/会话类型/归档/子会话校验（task-resume-policy）。
    const existing = this.list(toId)
    if (existing.length > 0) {
      const sameSource = existing.every((item) => item.resumedFromSessionId === fromId)
      if (sameSource) {
        // 同一来源的重复恢复：幂等返回已有计划（保留已推进的进度），只把运行绑定到本轮。
        return options.runId ? this.touch(toId, options.runId) : existing
      }
      const open = existing.filter(
        (item) => item.status === 'pending' || item.status === 'in_progress' || item.status === 'blocked',
      ).length
      if (open > 0) {
        throw new SessionTaskStoreError(
          'TASK_RESUME_TARGET_HAS_OPEN_PLAN',
          `目标会话已有未完成任务计划（未完成 ${open} 步），拒绝静默覆盖。`,
          { retryable: false, recoveryRequired: false },
        )
      }
      throw new SessionTaskStoreError(
        'TASK_RESUME_TARGET_HAS_COMPLETED_PLAN',
        '目标会话已有已结束的计划，拒绝静默覆盖历史交付记录。',
        { retryable: false, recoveryRequired: false },
      )
    }
    const now = Date.now()
    const goal = source.find((item) => item.goal?.trim())?.goal?.trim() ?? options.goal?.trim().slice(0, MAX_GOAL_CHARS)
    const items: SessionTaskItem[] = source.map((item, index) => {
      const next: SessionTaskItem = {
        ...item,
        id: randomUUID(),
        sessionId: toId,
        order: index,
        updatedAt: now,
        resumedFromSessionId: fromId,
        resumedAt: now,
        sourceTaskId: item.id,
        ...(goal ? { goal } : {}),
        ...(options.runId ? { originRunId: options.runId, lastAccessedRunId: options.runId } : {}),
      }
      // 源会话的 turn 归属与人工标记属于源会话，不复制到目标会话。
      delete next.completedInTurnId
      delete next.editedBy
      return next
    })
    this.persist(toId, items)
    return items
  }

  /**
   * 读取会话计划：默认只读查看（不改变任何运行绑定）；只有显式 mode='resume'
   * 且带 runId 时才把旧计划接管到本轮。
   */
  listForRun(
    sessionId: string,
    runId: string | undefined,
    mode: 'view' | 'resume' = 'view',
  ): SessionTaskItem[] {
    if (mode === 'resume' && runId) return this.touch(sessionId, runId)
    return this.list(sessionId)
  }

  /**
   * 本轮绑定/应参与交付判定的计划步骤：
   * - 本轮 task_plan 建立的（originRunId === runId）；
   * - 本轮显式接管（task_list resume）或 task_set_status 更新过的（lastAccessedRunId === runId）。
   * 其他情况返回空，表示旧计划与本轮独立问题无关。
   */
  planForRun(sessionId: string, runId: string): SessionTaskItem[] {
    const items = this.list(sessionId)
    if (!runId) return items
    const bound = items.some(
      (item) => item.originRunId === runId || item.lastAccessedRunId === runId,
    )
    return bound ? items : []
  }

  /** 最终答复本身就是汇报，发送后模型已没有机会再调用 task_set_status。 */
  completeFinalReply(event: Extract<import('@nioma/protocol').RuntimeEvent, { type: 'run.finished' }>, items: SessionTaskItem[]): boolean {
    if (event.status !== 'done' || event.error || !event.text?.trim() || !event.runId) return false
    const last = items.at(-1)
    if (!last || last.lastAccessedRunId !== event.runId || last.status !== 'in_progress' || last.editedBy === 'user') return false
    if (!items.slice(0, -1).every((item) => item.status === 'completed')) return false
    // 仅匹配纯对话动作，不能把写报告文件、运行验证等复合步骤自动勾掉。
    if (!/^(?:向用户|给用户)?(?:输出|给出|提供|进行|发送)?(?:最终|简洁|简短|简要|简明|精简|的)*(?:汇报|总结|答复|回复|回答|反馈|小结)[。！!]?$/.test(last.text.trim())) return false
    items[items.length - 1] = this.setStatus(event.sessionId, last.id, 'completed', {
      runId: event.runId,
      turnId: event.runId,
    })
    return true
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
    const id = assertSessionId(sessionId)
    if (this.persistence) {
      const result = this.persistence.read(id)
      if (result.kind === 'missing') return []
      if (result.kind === 'error') {
        throw new SessionTaskStoreError(result.code, result.message, {
          retryable: result.retryable,
          recoveryRequired: result.recoveryRequired,
        })
      }
      const items = validateSessionTaskDocument(id, result.value)
      if (items === null) {
        throw new SessionTaskStoreError('TASK_DATA_CORRUPT', '加密任务计划数据结构无效，拒绝按空计划覆盖', {
          recoveryRequired: true,
        })
      }
      return items
    }
    const path = this.storePath(id)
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
        .map((item) => ({ ...item, sessionId: id }))
    } catch {
      // A corrupt plaintext file must not brick the conversation; the plan is
      // cheap to rebuild with task_plan, unlike the event log next to it.
      // (Encrypted mode never reaches this branch: it fails closed above.)
      return []
    }
  }

  private persist(sessionId: string, items: SessionTaskItem[]): void {
    const data: StoreShape = { version: 1, items }
    if (this.persistence) {
      try {
        this.persistence.write(sessionId, data)
      } catch (error) {
        const code =
          typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code
            : 'TASK_WRITE_FAILED'
        const message = error instanceof Error ? error.message : String(error)
        throw new SessionTaskStoreError(code, `任务计划写入失败：${message}`, {
          retryable: true,
          recoveryRequired: false,
        })
      }
      return
    }
    writeJsonFileAtomic(this.storePath(sessionId), data)
  }
}
