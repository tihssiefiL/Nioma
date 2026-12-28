import type { TaskResult, TaskRunStatus } from '@nioma/protocol'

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

export function finishStatusForTurn(
  status: 'done' | 'failed' | 'stopped',
  result?: TaskResult,
): TaskRunStatus {
  if (status === 'done') {
    if (!result) return 'finished'
    if (!result.succeeded) return 'failed'
    // 运行正常结束不等于通过验收：未验证时写「待核实」而不是「已结束」。
    return result.verified ? 'finished' : 'unverified'
  }
  if (status === 'failed') return 'failed'
  return 'cancelled'
}

/** 一轮结束：如果它属于某条任务的执行，把结果写回任务库（只写一次）。 */
export async function settleLibraryRun(input: {
  sessionId: string
  runId: string
  status: 'done' | 'failed' | 'stopped'
  /** 统一任务结果判定（第十五轮）；缺省时为旧调用兼容。 */
  result?: TaskResult
  /** 额外错误信息（缺省从 result.reason 取）。 */
  error?: string
}): Promise<void> {
  const key = keyOf(input.sessionId, input.runId)
  const tracked = activeRuns.get(key)
  if (!tracked) return
  activeRuns.delete(key)
  const error =
    input.error ?? (input.result && !input.result.succeeded ? input.result.reason : undefined)
  try {
    await window.nioma.library.finishRun({
      projectId: tracked.projectId,
      taskId: tracked.taskId,
      runId: tracked.runId,
      status: finishStatusForTurn(input.status, input.result),
      sessionId: input.sessionId,
      ...(error ? { error } : {}),
    })
  } catch {
    // 状态回写失败不打断对话：任务库里仍保留「运行中」记录，用户可主动重试。
  }
}

/** 仅供测试：清空登记表。 */
export function resetLibraryRunTracker(): void {
  activeRuns.clear()
}
