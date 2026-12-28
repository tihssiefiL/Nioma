/**
 * Agent utilityProcess 异常退出时的终态合成（第十五轮）。
 *
 * 运行时进程崩溃/被杀后，主进程里仍登记为运行中的会话、定时任务与 Worker 不会
 * 再收到 run.finished：不补终态就会长期停在「运行中」，定时/Worker 任务只能等到
 * 超时或应用重启才被清理。这里把已知活跃 runId 统一合成为 failed 终态事件，
 * 让既有结算链路（会话日志、用量、调度器、Worker、委托、渲染层）按正常路径收口。
 *
 * 纯函数，不访问进程/文件系统，便于单测核对事件数量与字段。
 */

import type { RuntimeEvent } from '@nioma/protocol'

export interface ActiveRunRef {
  runId: string
  sessionId: string
}

export const RUNTIME_CRASH_TEXT = 'Agent 运行时异常退出，本次运行中断'

export function buildRuntimeCrashEvents(
  activeRuns: readonly ActiveRunRef[],
  options: { now?: () => number; text?: string } = {},
): Array<Extract<RuntimeEvent, { type: 'run.finished' }>> {
  const now = options.now ?? (() => Date.now())
  const text = options.text ?? RUNTIME_CRASH_TEXT
  const seen = new Set<string>()
  const events: Array<Extract<RuntimeEvent, { type: 'run.finished' }>> = []
  for (const ref of activeRuns) {
    if (!ref.runId || !ref.sessionId || seen.has(ref.runId)) continue
    seen.add(ref.runId)
    events.push({
      kind: 'event',
      type: 'run.finished',
      runId: ref.runId,
      sessionId: ref.sessionId,
      status: 'failed',
      text,
      finishedAt: now(),
    })
  }
  return events
}

/**
 * 逐个投递崩溃终态事件：单个 run 的结算抛错不得中断其余 run 的收尾。
 * 返回失败 runId 列表供上层诊断/补偿，调用方不会被异常打断。
 */
export function dispatchRuntimeCrashEvents<T extends { runId: string }>(
  events: readonly T[],
  handler: (event: T) => void,
  onError?: (event: T, error: unknown) => void,
): { processed: number; failed: string[] } {
  let processed = 0
  const failed: string[] = []
  for (const event of events) {
    try {
      handler(event)
      processed += 1
    } catch (error) {
      failed.push(event.runId)
      onError?.(event, error)
    }
  }
  return { processed, failed }
}
