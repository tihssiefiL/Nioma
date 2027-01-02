/**
 * 启动期非首屏任务队列（O4）。
 *
 * 首屏最小集合同步完成、主窗口创建并加载页面后，再把目录清理、项目监听同步、
 * 分析任务对账等非交互必需任务按顺序逐项执行；每项之间让出事件循环，避免多个
 * 重任务同时争用主线程与磁盘。关闭开关（defer: false）时保持原同步执行行为。
 */
export interface StartupTaskQueueOptions {
  /** true 时先排队，等 run() 逐项执行；false 时 add() 当场执行（回退原行为）。 */
  defer: boolean
  /** 任务之间让出事件循环的方式；默认 setImmediate。 */
  schedule?: (task: () => void) => void
  /** 单个任务失败只记录，不阻断后续任务。 */
  onError?: (name: string, error: unknown) => void
}

interface QueuedTask {
  name: string
  run: () => unknown
}

export class StartupTaskQueue {
  private readonly tasks: QueuedTask[] = []
  private readonly defer: boolean
  private readonly schedule: (task: () => void) => void
  private readonly onError?: (name: string, error: unknown) => void
  private started = false

  constructor(options: StartupTaskQueueOptions) {
    this.defer = options.defer
    this.schedule = options.schedule ?? ((task) => setImmediate(task))
    this.onError = options.onError
  }

  /** 待执行任务数（仅 defer 模式下有意义）。 */
  get pending(): number {
    return this.tasks.length
  }

  add(name: string, run: () => unknown): void {
    if (!this.defer) {
      this.invoke(name, run)
      return
    }
    if (this.started) {
      // run() 之后才追加的任务：按顺序排进下一次让出，不再阻塞调用方。
      this.schedule(() => this.invoke(name, run))
      return
    }
    this.tasks.push({ name, run })
  }

  /**
   * 按注册顺序依次执行排队任务；异步任务会等其落定后再执行下一项。
   * 重复调用幂等。
   */
  run(): void {
    if (!this.defer || this.started) return
    this.started = true
    const next = (): void => {
      const task = this.tasks.shift()
      if (!task) return
      const result = this.invoke(task.name, task.run)
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        void Promise.resolve(result)
          .catch((error: unknown) => this.report(task.name, error))
          .then(() => this.schedule(next))
      } else {
        this.schedule(next)
      }
    }
    this.schedule(next)
  }

  private invoke(name: string, run: () => unknown): unknown {
    try {
      return run()
    } catch (error) {
      this.report(name, error)
      return undefined
    }
  }

  private report(name: string, error: unknown): void {
    if (this.onError) {
      try {
        this.onError(name, error)
      } catch {
        // 记录失败不影响其余任务。
      }
      return
    }
    console.warn(`[startup] deferred task failed: ${name}`, error)
  }
}
