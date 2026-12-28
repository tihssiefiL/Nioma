/**
 * 跨会话任务计划恢复的访问策略（第二十轮 P0）。
 *
 * 唯一权威：主进程在真正执行恢复的入口（task-host）用这里的判定；
 * `task_list({mode:'history'})` 的可见范围也复用同一个谓词，保证「能看到的
 * 历史计划」与「实际允许 resumeFrom 的来源」完全一致，而不是各写一套过滤。
 *
 * 安全边界：
 * - 作用域 = 会话自身绑定的项目；只有同项目的项目级 Agent 会话可互相恢复；
 * - 普通 Chat / 通用助手 / 分析子会话 / 外部接管 Worker 会话不参与；
 * - 子 Agent（origin='child'）不能读取或接管父/兄弟子任务计划，父会话也不能接管
 *   子会话计划：子任务计划属于委派运行，不是用户的历史任务；
 * - 已归档、已删除、其他项目、未知项目一律拒绝；
 * - 不复制工作区 / 目录授权，也不修改源计划；仅复制步骤文本与状态。
 */
import type { SessionMode, SessionOrigin, SessionScope, SessionTaskItem, TaskResumeOutcome } from '@nioma/protocol'
import { isSessionTaskTerminalStatus, sessionScopeOf } from '@nioma/protocol'

/** 策略只看会话记录里的这些字段（与 SessionRecord / SessionInfo 兼容）。 */
export interface TaskScopeSessionView {
  id: string
  projectId: string
  mode: SessionMode
  scope?: SessionScope
  archived?: boolean
  origin?: SessionOrigin
  parentSessionId?: string
  workerTaskId?: string
  title?: string
}

export type TaskResumeRejectCode =
  | 'TASK_RESUME_SOURCE_SESSION_NOT_FOUND'
  | 'TASK_RESUME_TARGET_SESSION_NOT_FOUND'
  | 'TASK_RESUME_CROSS_PROJECT'
  | 'TASK_RESUME_NOT_PROJECT_AGENT'
  | 'TASK_RESUME_CHILD_SESSION'
  | 'TASK_RESUME_SOURCE_ARCHIVED'
  | 'TASK_RESUME_TARGET_ARCHIVED'
  | 'TASK_RESUME_SOURCE_NOT_ACCESSIBLE'
  | 'TASK_RESUME_SOURCE_PLAN_EMPTY'
  | 'TASK_RESUME_TARGET_HAS_OPEN_PLAN'
  | 'TASK_RESUME_TARGET_HAS_COMPLETED_PLAN'

export interface TaskResumeInput {
  targetSession?: TaskScopeSessionView
  sourceSession?: TaskScopeSessionView
  /** 目标 / 源所在项目是否仍然存在于项目登记表。 */
  targetProjectExists?: boolean
  sourceProjectExists?: boolean
  targetItems: readonly SessionTaskItem[]
  sourceItems: readonly SessionTaskItem[]
}

export interface TaskResumeDecision {
  ok: boolean
  outcome: TaskResumeOutcome
  /** 允许恢复时：目标计划是否已由同一来源恢复过（幂等，不覆盖进度）。 */
  alreadyResumed?: boolean
  /** 源计划相对目标中记录的来源步骤是否变化（仍不静默覆盖）。 */
  sourceChanged?: boolean
}

function reject(
  code: TaskResumeRejectCode,
  message: string,
  extra: Partial<TaskResumeOutcome> = {},
): TaskResumeDecision {
  return { ok: false, outcome: { ok: false, code, message, ...extra } }
}

export function isProjectAgentSession(session: TaskScopeSessionView | undefined): session is TaskScopeSessionView {
  return (
    !!session &&
    session.mode === 'agent' &&
    sessionScopeOf(session) === 'project' &&
    typeof session.projectId === 'string' &&
    session.projectId.length > 0
  )
}

export function isWorkerSession(session: TaskScopeSessionView | undefined): boolean {
  return typeof session?.workerTaskId === 'string' && session.workerTaskId.length > 0
}

export function isChildSession(session: TaskScopeSessionView | undefined): boolean {
  return session?.origin === 'child'
}

/**
 * 历史任务 / 跨会话恢复的可见性谓词（history 与 resumeFrom 共用）。
 *
 * 注意：当前会话自身是否可操作还要另看 target 的归档状态；这里描述的是
 * 「这条会话的计划能否出现在同项目历史里，并作为 resumeFrom 来源」。
 */
export function isTaskHistoryVisibleSession(
  session: TaskScopeSessionView | undefined,
  projectId: string,
): boolean {
  if (!session) return false
  if (session.projectId !== projectId) return false
  if (session.archived === true) return false
  if (isChildSession(session)) return false
  if (isWorkerSession(session)) return false
  if (!isProjectAgentSession(session)) return false
  return true
}

/** 历史列表候选：先应用统一可见性谓词。 */
export function visibleTaskHistorySessions<T extends TaskScopeSessionView>(
  sessions: readonly T[],
  targetSession: TaskScopeSessionView | undefined,
): T[] {
  if (!isProjectAgentSession(targetSession) || targetSession.archived === true) return []
  const projectId = targetSession.projectId
  return sessions.filter(
    (candidate) =>
      candidate.id !== targetSession.id && isTaskHistoryVisibleSession(candidate, projectId),
  )
}

function planSummary(items: readonly SessionTaskItem[]): {
  total: number
  completed: number
  open: number
} {
  const completed = items.filter((item) => item.status === 'completed').length
  const open = items.filter(
    (item) => item.status === 'pending' || item.status === 'in_progress' || item.status === 'blocked',
  ).length
  return { total: items.length, completed, open }
}

/** 目标计划是否由同一来源会话恢复而来。 */
function derivedFrom(targetItems: readonly SessionTaskItem[], sourceSessionId: string): boolean {
  return (
    targetItems.length > 0 &&
    targetItems.every((item) => item.resumedFromSessionId === sourceSessionId)
  )
}

/** 源计划自首次恢复后是否已变化：按 sourceTaskId 对照文本与状态。 */
function sourceFingerprintChanged(
  targetItems: readonly SessionTaskItem[],
  sourceItems: readonly SessionTaskItem[],
): boolean {
  if (targetItems.length !== sourceItems.length) return true
  const byId = new Map(sourceItems.map((item) => [item.id, item]))
  for (const item of targetItems) {
    if (!item.sourceTaskId) return true
    const source = byId.get(item.sourceTaskId)
    if (!source) return true
    if (source.text !== item.text || source.status !== item.status) return true
  }
  return false
}

/** 目标已有计划时的冲突判定（open 优先于 completed）。 */
function targetConflict(targetItems: readonly SessionTaskItem[]): TaskResumeDecision | null {
  if (targetItems.length === 0) return null
  const summary = planSummary(targetItems)
  if (summary.open > 0) {
    return reject(
      'TASK_RESUME_TARGET_HAS_OPEN_PLAN',
      `目标会话已有未完成任务计划（共 ${summary.total} 步，未完成 ${summary.open} 步），拒绝静默覆盖；` +
        '请先完成/清空当前计划，或明确要求保留现有进度。',
      {
        conflict: {
          kind: 'target-open-plan',
          total: summary.total,
          open: summary.open,
          completed: summary.completed,
        },
      },
    )
  }
  return reject(
    'TASK_RESUME_TARGET_HAS_COMPLETED_PLAN',
    `目标会话已有已结束的计划（共 ${summary.total} 步，已完成 ${summary.completed} 步），拒绝静默覆盖历史交付记录；` +
      '如确需继续旧任务，请先明确清空当前计划。',
    {
      conflict: {
        kind: 'target-completed-plan',
        total: summary.total,
        open: summary.open,
        completed: summary.completed,
      },
    },
  )
}

/**
 * 决定一次 resumeFrom 是否被允许。
 *
 * 校验顺序刻意先做「双方会话存在且同项目、类型合法、未归档」，再做计划冲突，
 * 最后才看源计划是否为空/是否幂等。任何拒绝都发生在写盘之前，因此原计划完整。
 */
export function decideTaskResume(input: TaskResumeInput): TaskResumeDecision {
  const { targetSession, sourceSession, targetItems, sourceItems } = input

  if (!targetSession) {
    return reject('TASK_RESUME_TARGET_SESSION_NOT_FOUND', '当前会话不存在，拒绝恢复历史任务。')
  }
  if (!sourceSession) {
    return reject('TASK_RESUME_SOURCE_SESSION_NOT_FOUND', '历史会话不存在或已被删除，无法恢复其任务计划。')
  }
  if (sourceSession.id === targetSession.id) {
    // 同会话「继续」走 resume 语义；这里直接视为允许的原计划继续。
    if (!isProjectAgentSession(targetSession)) {
      return reject('TASK_RESUME_NOT_PROJECT_AGENT', '只有项目级 Agent 会话可以接管任务计划。')
    }
    if (sourceItems.length === 0) {
      return reject('TASK_RESUME_SOURCE_PLAN_EMPTY', '该会话没有可继续的任务计划。')
    }
    return {
      ok: true,
      outcome: { ok: true, sourceSessionId: sourceSession.id, resumed: true, alreadyResumed: true },
      alreadyResumed: true,
    }
  }

  if (isChildSession(sourceSession) || isChildSession(targetSession)) {
    return reject(
      'TASK_RESUME_CHILD_SESSION',
      '子 Agent 会话的任务计划属于委派运行，不能与其他会话互相恢复或接管。',
    )
  }
  if (!isProjectAgentSession(targetSession)) {
    return reject('TASK_RESUME_NOT_PROJECT_AGENT', '只有项目级 Agent 会话可以恢复历史任务计划。')
  }
  if (!isProjectAgentSession(sourceSession)) {
    return reject('TASK_RESUME_NOT_PROJECT_AGENT', '只能恢复同项目 Agent 会话的任务计划；聊天/通用会话不在可恢复范围内。')
  }
  if (isWorkerSession(sourceSession) || isWorkerSession(targetSession)) {
    return reject('TASK_RESUME_SOURCE_NOT_ACCESSIBLE', '外部接管任务会话的任务计划不在当前会话可访问范围内。')
  }
  if (input.targetProjectExists === false || input.sourceProjectExists === false) {
    return reject('TASK_RESUME_SOURCE_NOT_ACCESSIBLE', '会话所属项目不在当前可访问范围内。')
  }
  if (sourceSession.projectId !== targetSession.projectId) {
    return reject('TASK_RESUME_CROSS_PROJECT', '不允许跨项目恢复或接管任务计划：源会话属于另一个项目。')
  }
  if (sourceSession.archived === true) {
    return reject('TASK_RESUME_SOURCE_ARCHIVED', '源会话已归档，不能恢复其任务计划。')
  }
  if (targetSession.archived === true) {
    return reject('TASK_RESUME_TARGET_ARCHIVED', '当前会话已归档，不能恢复历史任务计划。')
  }

  if (sourceItems.length === 0) {
    return reject('TASK_RESUME_SOURCE_PLAN_EMPTY', '该历史会话没有可继续的任务计划。')
  }
  const sourceSummary = planSummary(sourceItems)

  // 同一任务的重复恢复：幂等返回目标现有计划，不覆盖已推进的进度。
  if (derivedFrom(targetItems, sourceSession.id)) {
    const sourceChanged = sourceFingerprintChanged(targetItems, sourceItems)
    return {
      ok: true,
      alreadyResumed: true,
      sourceChanged,
      outcome: {
        ok: true,
        sourceSessionId: sourceSession.id,
        resumed: true,
        alreadyResumed: true,
        ...(sourceChanged ? { sourceChanged: true } : {}),
        source: sourceSummary,
      },
    }
  }

  const conflict = targetConflict(targetItems)
  if (conflict) {
    return {
      ok: false,
      outcome: { ...conflict.outcome, sourceSessionId: sourceSession.id, source: sourceSummary },
    }
  }

  return {
    ok: true,
    outcome: {
      ok: true,
      sourceSessionId: sourceSession.id,
      resumed: true,
      source: sourceSummary,
    },
  }
}

/** 目标计划是否完全由同一来源恢复（供 store 层防御性自检复用）。 */
export function isPlanDerivedFrom(items: readonly SessionTaskItem[], sourceSessionId: string): boolean {
  return derivedFrom(items, sourceSessionId)
}

/** 计划是否有任何未结束步骤（用于冲突提示；终态步骤不算未完成）。 */
export function countOpenSteps(items: readonly SessionTaskItem[]): number {
  return items.filter((item) => !isSessionTaskTerminalStatus(item.status)).length
}
