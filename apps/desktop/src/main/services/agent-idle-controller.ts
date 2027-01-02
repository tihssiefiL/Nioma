/**
 * Agent Runtime 空闲退出控制器（O8）。
 *
 * 只负责“最后活动后空闲多久触发退出”的计时与条件复核：真正是否可退出
 * （无运行中 run、无待处理请求）由 canStop 决定；不可退出时自动顺延一个
 * 周期。空闲超时设为 0 或负数表示禁用，用于回滚到常驻进程。
 */
export interface AgentIdleControllerOptions {
  timeoutMs: number
  /** 空闲到期时是否允许退出；不允许则顺延一个周期。 */
  canStop: () => boolean
  /** 执行退出（异步结果忽略，由调用方记录）。 */
  stop: () => void
  setTimer?: (task: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export class AgentIdleController {
  private readonly timeoutMs: number
  private readonly canStop: () => boolean
  private readonly stop: () => void
  private readonly setTimer: NonNullable<AgentIdleControllerOptions['setTimer']>
  private readonly clearTimer: NonNullable<AgentIdleControllerOptions['clearTimer']>
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: AgentIdleControllerOptions) {
    this.timeoutMs = options.timeoutMs
    this.canStop = options.canStop
    this.stop = options.stop
    this.setTimer =
      options.setTimer ??
      ((task, ms) => {
        const timer = setTimeout(task, ms)
        timer.unref?.()
        return timer
      })
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
  }

  get enabled(): boolean {
    return this.timeoutMs > 0
  }

  /** 有活动：重置空闲计时。禁用/已销毁时不动作。 */
  noteActivity(): void {
    if (!this.enabled || this.disposed) return
    this.cancel()
    this.timer = this.setTimer(() => {
      this.timer = null
      if (this.disposed) return
      if (!this.canStop()) {
        this.noteActivity()
        return
      }
      this.stop()
    }, this.timeoutMs)
  }

  /** 取消当前计时（停止进程/清理时调用）。 */
  cancel(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
  }

  dispose(): void {
    this.disposed = true
    this.cancel()
  }
}
