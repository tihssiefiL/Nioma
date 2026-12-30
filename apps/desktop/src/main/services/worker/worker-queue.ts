import type { WorkerTask } from '@nioma/protocol'

const PRIORITY_RANK: Record<NonNullable<WorkerTask['input']['priority']>, number> = {
  high: 0,
  normal: 1,
  low: 2,
}

/**
 * 队列调度规则（纯函数，便于单测）：
 *
 * - 总并发不超过 maxConcurrent（活跃 = running / waiting_approval）；
 * - 同一项目的写任务串行：项目里已有写任务在跑时，后面的写任务继续排队；
 * - 只读任务允许与写任务并行（也可能互相并行）。
 *
 * V1 不做 Worktree 隔离：同项目写任务串行是防止两个任务改同一份文件的最小代价。
 */
export function pickNextQueued(
  queued: readonly WorkerTask[],
  active: readonly WorkerTask[],
  maxConcurrent: number,
): WorkerTask | undefined {
  if (active.length >= maxConcurrent) return undefined
  const busyWriteProjects = new Set(
    active
      .filter((task) => (task.input.mode ?? 'write') === 'write')
      .map((task) => task.projectId),
  )
  const candidates = queued
    .filter((task) => task.status === 'queued' || task.status === 'resuming')
    .filter((task) => {
      const mode = task.input.mode ?? 'write'
      return mode === 'readonly' || !busyWriteProjects.has(task.projectId)
    })
    .sort((a, b) => {
      const rank =
        PRIORITY_RANK[a.input.priority ?? 'normal'] - PRIORITY_RANK[b.input.priority ?? 'normal']
      if (rank !== 0) return rank
      return a.createdAt - b.createdAt
    })
  return candidates[0]
}
