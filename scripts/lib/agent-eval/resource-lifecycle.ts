/**
 * 评测脚本资源生命周期管理（Round 22.2 第三阶段）。
 *
 * 设计目标：
 * - 从每个隔离资源被创建的那一刻起登记，统一通过 scope 释放；
 * - 单项清理失败不阻断其他资源释放，失败必须进入报告（不静默吞掉）；
 * - dispose 幂等：重复调用不会再次执行清理回调，也不会报错；
 * - 保留原始异常：清理失败只作为附加信息记录，不覆盖最初的失败原因；
 * - 提供全局活动 scope 注册表，供进程信号/未捕获异常做兜底清理。
 */

export interface CleanupStepResult {
  id: string
  kind: string
  ok: boolean
  error?: string
  durationMs: number
}

export interface CleanupReport {
  scope: string
  ok: boolean
  disposed: boolean
  startedAt: number
  finishedAt: number
  steps: CleanupStepResult[]
  failures: string[]
}

export interface ResourceCleanupStep {
  id: string
  kind: string
  cleanup: () => void | Promise<void>
}

const activeScopes = new Set<ResourceScope>()

export class ResourceScope {
  readonly name: string
  private readonly steps: ResourceCleanupStep[] = []
  private disposed = false
  private report: CleanupReport | null = null
  private disposing: Promise<CleanupReport> | null = null
  private readonly onFailure?: (message: string) => void

  constructor(name: string, options: { autoRegister?: boolean; onFailure?: (message: string) => void } = {}) {
    this.name = name
    if (options.autoRegister !== false) activeScopes.add(this)
    this.onFailure = options.onFailure
  }

  register(id: string, kind: string, cleanup: () => void | Promise<void>): () => void {
    if (this.disposed || this.disposing) {
      throw new Error(`资源 scope 已释放，不能再登记清理步骤：${id}`)
    }
    if (this.steps.some((step) => step.id === id)) {
      throw new Error(`资源 scope 中已存在同名清理步骤：${id}`)
    }
    this.steps.push({ id, kind, cleanup })
    return () => {
      const index = this.steps.findIndex((step) => step.id === id)
      if (index >= 0) this.steps.splice(index, 1)
    }
  }

  has(id: string): boolean {
    return this.steps.some((step) => step.id === id)
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get stepIds(): string[] {
    return this.steps.map((step) => step.id)
  }

  /** 异步释放：LIFO 执行所有清理步骤；重复调用返回同一份结果（幂等）。 */
  async dispose(): Promise<CleanupReport> {
    if (this.report) return this.report
    if (this.disposing) return this.disposing
    this.disposing = (async () => {
      const startedAt = Date.now()
      const results: CleanupStepResult[] = []
      // LIFO：后创建的资源先释放。
      for (const step of [...this.steps].reverse()) {
        const stepStart = Date.now()
        try {
          await step.cleanup()
          results.push({ id: step.id, kind: step.kind, ok: true, durationMs: Date.now() - stepStart })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          results.push({
            id: step.id,
            kind: step.kind,
            ok: false,
            error: message,
            durationMs: Date.now() - stepStart,
          })
        }
      }
      const failures = results.filter((step) => !step.ok).map((step) => `${step.id}: ${step.error ?? '未知错误'}`)
      this.report = {
        scope: this.name,
        ok: failures.length === 0,
        disposed: true,
        startedAt,
        finishedAt: Date.now(),
        steps: results,
        failures,
      }
      this.disposed = true
      this.steps.length = 0
      activeScopes.delete(this)
      for (const failure of failures) this.onFailure?.(failure)
      return this.report
    })()
    try {
      return await this.disposing
    } finally {
      this.disposing = null
    }
  }

  /**
   * 同步兜底释放（用于 process exit / 极端崩溃路径）。
   * 异步清理步骤会被启动但无法等待完成；失败仍会记录。
   */
  disposeSync(): CleanupReport {
    if (this.report) return this.report
    const startedAt = Date.now()
    const results: CleanupStepResult[] = []
    for (const step of [...this.steps].reverse()) {
      const stepStart = Date.now()
      try {
        const result = step.cleanup()
        if (result && typeof (result as Promise<void>).then === 'function') {
          void (result as Promise<void>).catch((error: unknown) => {
            console.error(
              `[cleanup] 异步清理步骤 ${step.id} 在同步兜底路径中失败：${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
        results.push({ id: step.id, kind: step.kind, ok: true, durationMs: Date.now() - stepStart })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        results.push({
          id: step.id,
          kind: step.kind,
          ok: false,
          error: message,
          durationMs: Date.now() - stepStart,
        })
      }
    }
    const failures = results.filter((step) => !step.ok).map((step) => `${step.id}: ${step.error ?? '未知错误'}`)
    this.report = {
      scope: this.name,
      ok: failures.length === 0,
      disposed: true,
      startedAt,
      finishedAt: Date.now(),
      steps: results,
      failures,
    }
    this.disposed = true
    this.steps.length = 0
    activeScopes.delete(this)
    for (const failure of failures) this.onFailure?.(failure)
    return this.report
  }
}

export function activeResourceScopes(): ResourceScope[] {
  return [...activeScopes]
}

/** 异步兜底释放所有活动 scope。 */
export async function disposeAllActiveScopes(): Promise<CleanupReport[]> {
  const scopes = activeResourceScopes()
  const reports: CleanupReport[] = []
  for (const scope of scopes) {
    reports.push(await scope.dispose())
  }
  return reports
}

/** 同步兜底释放所有活动 scope。 */
export function disposeAllActiveScopesSync(): CleanupReport[] {
  const scopes = activeResourceScopes()
  const reports: CleanupReport[] = []
  for (const scope of scopes) {
    reports.push(scope.disposeSync())
  }
  return reports
}

/**
 * 执行一段逻辑并保证 scope 释放；永远不吞掉原始异常。
 * 返回 body/error 与清理报告，便于调用方把清理失败写入结构化报告。
 */
export async function runWithScope<T>(
  scope: ResourceScope,
  body: () => Promise<T>,
): Promise<{ value?: T; error?: unknown; cleanup: CleanupReport }> {
  let value: T | undefined
  let error: unknown
  try {
    value = await body()
  } catch (caught) {
    error = caught
  }
  const cleanup = await scope.dispose()
  if (error !== undefined) {
    return { error, cleanup }
  }
  return { ...(value !== undefined ? { value } : {}), cleanup }
}

/** 清理失败信息的人类可读摘要。 */
export function formatCleanupFailures(report: CleanupReport | null | undefined): string {
  if (!report || report.ok) return ''
  return report.failures.join('；')
}
