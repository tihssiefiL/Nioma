import type { TaskRunStatus } from '@nioma/protocol'

interface TrackedLibraryRun {
  projectId: string
  taskId: string
  runId: string
}

/** 已启动的任务执行，按 `会话:轮次` 索引；run.finished 到达时据此回写库内状态。 */
const activeRuns = new Map<string, TrackedLibraryRun>()

function keyOf(sessionId: string, turnId: string): string {
  return `${sessionId}:${turnId}`
}

/** 任务「新会话执行」发送受理后登记，供 run.finished 回写状态。 */
export function trackLibraryRun(input: {
  projectId: string
  taskId: string
  runId: string
  sessionId: string
  turnId: string
}): void {
  activeRuns.set(keyOf(input.sessionId, input.turnId), {
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
  })
}

export function finishStatusForTurn(status: 'done' | 'failed' | 'stopped'): TaskRunStatus {
  if (status === 'done') return 'finished'
  if (status === 'failed') return 'failed'
  return 'cancelled'
}

/** 一轮结束：如果它属于某条任务的执行，把结果写回任务库（只写一次）。 */
export async function settleLibraryRun(input: {
  sessionId: string
  runId: string
  status: 'done' | 'failed' | 'stopped'
}): Promise<void> {
  const key = keyOf(input.sessionId, input.runId)
  const tracked = activeRuns.get(key)
  if (!tracked) return
  activeRuns.delete(key)
  try {
    await window.nioma.library.finishRun({
      projectId: tracked.projectId,
      taskId: tracked.taskId,
      runId: tracked.runId,
      status: finishStatusForTurn(input.status),
      sessionId: input.sessionId,
    })
  } catch {
    // 状态回写失败不打断对话：任务库里仍保留「运行中」记录，用户可主动重试。
  }
}

/** 仅供测试：清空登记表。 */
export function resetLibraryRunTracker(): void {
  activeRuns.clear()
}
