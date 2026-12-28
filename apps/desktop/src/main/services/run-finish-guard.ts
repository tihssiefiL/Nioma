/**
 * run.finished 幂等守卫（第十五轮）。
 *
 * 运行时事件经 utilityProcess 消息通道传输；重复投递、重连补发或异常重放都可能让
 * 同一 runId 的终态到达两次。终态处理会写会话日志、用量账本、定时任务历史、Worker
 * 结果与委托批次，重复消费会造成重复结算（用量翻倍、任务状态被二次改写）。
 *
 * 这里只做「同一 runId 终态只处理一次」的有界内存去重；不改变首次事件的任何语义。
 */
export class RunFinishGuard {
  private readonly finished = new Set<string>()
  private readonly limit: number

  constructor(limit = 2048) {
    this.limit = Math.max(16, limit)
  }

  /** 首次见到该终态返回 true；重复到达返回 false。 */
  markFinished(runId: string): boolean {
    if (!runId) return true
    if (this.finished.has(runId)) return false
    this.finished.add(runId)
    if (this.finished.size > this.limit) {
      const oldest = this.finished.values().next().value
      if (typeof oldest === 'string') this.finished.delete(oldest)
    }
    return true
  }

  has(runId: string): boolean {
    return this.finished.has(runId)
  }

  reset(): void {
    this.finished.clear()
  }

  get size(): number {
    return this.finished.size
  }
}
