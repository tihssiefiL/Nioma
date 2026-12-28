/**
 * 任务计划工具（taskList/taskPlan/taskSetStatus/taskClear）的宿主实现（第二十轮）。
 *
 * 从 index.ts 抽出，便于对「主进程实际执行恢复的入口」做真实业务调用链测试：
 * 跨项目恢复拒绝、目标计划保护、恢复成功后的桌面与 Remote 通知都在这里收口，
 * 而不是依赖模型工具描述或渲染层自觉。
 */
import type { HostRequest, SessionTaskItem, TaskHistorySummary, TaskResumeOutcome } from '@nioma/protocol'
import { SessionTaskStore, SessionTaskStoreError } from './session-task-store'
import {
  decideTaskResume,
  isProjectAgentSession,
  visibleTaskHistorySessions,
  type TaskScopeSessionView,
} from './task-resume-policy'

export type TaskHostRequest = Extract<
  HostRequest,
  { method: 'taskList' | 'taskPlan' | 'taskSetStatus' | 'taskClear' }
>

export interface TaskHostDeps {
  projectStore: {
    getSession(sessionId: string): TaskScopeSessionView | undefined
    listSessions(projectId: string): TaskScopeSessionView[]
    getProject(projectId: string): unknown
  }
  taskStore: SessionTaskStore
  /** 计划变化后通知桌面与 Remote（TASK_PROGRESS 推送 + 会话变更）。 */
  notify: (sessionId: string) => void
}

function summarizeHistoryPlan(sessionId: string, plan: SessionTaskItem[], title?: string): TaskHistorySummary {
  const completed = plan.filter((step) => step.status === 'completed').length
  const open = plan.filter(
    (step) => step.status === 'pending' || step.status === 'in_progress' || step.status === 'blocked',
  ).length
  const goal = plan.find((step) => step.goal?.trim())?.goal
  return {
    sessionId,
    ...(title ? { title } : {}),
    ...(goal ? { goal } : {}),
    total: plan.length,
    completed,
    open,
    updatedAt: Math.max(...plan.map((step) => step.updatedAt)),
  }
}

export function createTaskHostHandler(deps: TaskHostDeps): (request: TaskHostRequest) => unknown {
  const { projectStore, taskStore, notify } = deps

  return (request) => {
    const { sessionId } = request.payload
    const changed = (): void => notify(sessionId)

    switch (request.method) {
      case 'taskList': {
        // 第十九轮：查看计划本身不接管旧任务；只有显式 resume / resumeFrom 才绑定本轮。
        if (request.payload.resumeFrom) {
          const sourceSessionId = request.payload.resumeFrom.trim()
          const targetSession = projectStore.getSession(sessionId)
          const sourceSession = projectStore.getSession(sourceSessionId)
          const targetItems = targetSession ? taskStore.list(sessionId) : []
          const sourceItems = sourceSession ? taskStore.list(sourceSessionId) : []
          const decision = decideTaskResume({
            ...(targetSession ? { targetSession } : {}),
            ...(sourceSession ? { sourceSession } : {}),
            targetProjectExists: targetSession ? Boolean(projectStore.getProject(targetSession.projectId)) : false,
            sourceProjectExists: sourceSession ? Boolean(projectStore.getProject(sourceSession.projectId)) : false,
            targetItems,
            sourceItems,
          })
          if (!decision.ok) {
            return { items: [], resume: decision.outcome }
          }

          let items: SessionTaskItem[]
          try {
            if (decision.alreadyResumed) {
              // 幂等：不重新复制、不覆盖目标已推进的进度；仅按本轮 runId 绑定访问。
              items = request.payload.runId ? taskStore.touch(sessionId, request.payload.runId) : targetItems
            } else {
              items = taskStore.resumeFrom(sourceSessionId, sessionId, {
                ...(request.payload.runId ? { runId: request.payload.runId } : {}),
                ...(request.payload.goal ? { goal: request.payload.goal } : {}),
              })
            }
          } catch (error) {
            const code = error instanceof SessionTaskStoreError ? error.code : 'TASK_RESUME_FAILED'
            const message = error instanceof Error ? error.message : String(error)
            const resume: TaskResumeOutcome = {
              ok: false,
              code,
              message,
              sourceSessionId,
            }
            return { items: [], resume }
          }
          // 只有成功恢复 / 幂等接手才通知桌面与 Remote 刷新。
          changed()
          return { items, resume: decision.outcome }
        }

        const items = taskStore.listForRun(
          sessionId,
          request.payload.runId,
          request.payload.mode === 'resume' ? 'resume' : 'view',
        )
        if (!request.payload.history) return { items }
        const currentSession = projectStore.getSession(sessionId)
        const projectId = isProjectAgentSession(currentSession) ? currentSession.projectId : undefined
        const projectHistory: TaskHistorySummary[] = projectId
          ? visibleTaskHistorySessions(projectStore.listSessions(projectId), currentSession)
              .map((candidate) => {
                const plan = taskStore.list(candidate.id)
                if (plan.length === 0) return null
                return summarizeHistoryPlan(candidate.id, plan, candidate.title)
              })
              .filter((entry): entry is TaskHistorySummary => entry !== null)
          : []
        return { items, projectHistory }
      }
      case 'taskPlan': {
        const items = taskStore.plan(sessionId, request.payload.steps, {
          ...(request.payload.runId ? { runId: request.payload.runId } : {}),
          ...(request.payload.goal ? { goal: request.payload.goal } : {}),
        })
        changed()
        return { items }
      }
      case 'taskSetStatus': {
        const item = taskStore.setStatus(sessionId, request.payload.id, request.payload.status, {
          ...(request.payload.blockReason ? { blockReason: request.payload.blockReason } : {}),
          ...(request.payload.turnId
            ? { turnId: request.payload.turnId }
            : request.payload.runId
              ? { turnId: request.payload.runId }
              : {}),
          ...(request.payload.runId ? { runId: request.payload.runId } : {}),
        })
        changed()
        return { item, items: taskStore.list(sessionId) }
      }
      case 'taskClear': {
        const removed = taskStore.clear(sessionId)
        changed()
        return { removed }
      }
    }
  }
}
