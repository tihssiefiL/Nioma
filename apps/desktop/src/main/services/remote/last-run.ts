import type { PersistedTurnStatus } from '@nioma/protocol'

export interface LastRunInfo {
  id: string
  status: PersistedTurnStatus
}

/**
 * 启动恢复：从会话日志推导每个会话最近一条可见轮次（id 与状态）。
 *
 * 远控摘要的 `lastRunId` / `lastRunStatus`、手机未读游标、失败聚合与通知都以它为准；
 * 只用会话日志（已落盘）而不是内存表，PC 重启后仍能得到可靠依据。
 * 未正常结束的轮次由会话日志读作 `interrupted`（不计失败）。
 */
export function hydrateLastRuns(input: {
  sessionIds: Iterable<string>
  readTurns: (sessionId: string) => Array<Pick<LastRunInfo, 'id' | 'status'>>
  /**
   * 可选快速路径：直接返回会话最后一条可见轮次。提供时优先使用，
   * 由实现方在缓存失效时自行回退完整解析（例如 SessionLog.readLastRun）。
   */
  readLastRun?: (sessionId: string) => Pick<LastRunInfo, 'id' | 'status'> | undefined
}): Map<string, LastRunInfo> {
  const result = new Map<string, LastRunInfo>()
  for (const sessionId of input.sessionIds) {
    let last: Pick<LastRunInfo, 'id' | 'status'> | undefined
    try {
      last = input.readLastRun
        ? input.readLastRun(sessionId)
        : input.readTurns(sessionId).slice(-1)[0]
    } catch {
      // 单个会话日志不可读不影响其他会话的恢复。
      continue
    }
    if (last && typeof last.id === 'string' && last.id) {
      result.set(sessionId, { id: last.id, status: last.status })
    }
  }
  return result
}
