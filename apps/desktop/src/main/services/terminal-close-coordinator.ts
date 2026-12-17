/**
 * 终端关闭协调器：关窗、退出、重载、移除项目共用一条单飞流程。
 *
 * 流程（实施文档 4.1）：
 * 请求操作 → 确定范围 → 冻结范围内的新建与启动 → 获取最新实例集合
 *   ├─ 没有需确认的任务 → 释放预留与只读记录 → 执行原操作
 *   ├─ 用户取消或确认失效 → 解锁 → 保持原工作区
 *   └─ 用户确认 → 并行关闭对应实例
 *        ├─ 成功 → 放行一次 → 执行原操作
 *        └─ 未完成 → 保留入口与失败记录 → 解锁并提示重试
 *
 * 确认请求带短期 requestId、操作类型、项目与数量；主进程持有目标集合，
 * 渲染层只返回决定。页面失效或超时不按同意处理。
 */
import { randomUUID } from 'node:crypto'
import {
  TERMINAL_LIMITS,
  type TerminalConfirmOperation,
  type TerminalConfirmReply,
  type TerminalConfirmRequest,
  type TerminalCoordinatorResult,
} from '@nioma/protocol'
import type { TerminalScope, TerminalService } from './terminal-service'

export interface TerminalCloseCoordinatorOptions {
  service: TerminalService
  /** 向渲染层发送定向确认请求；返回是否真正送达（没有可用页面时按取消处理）。 */
  sendConfirm: (request: TerminalConfirmRequest) => boolean
  /** 向渲染层广播协调结果（部分失败时提示重试入口）。 */
  broadcastResult?: (result: TerminalCoordinatorResult) => void
  projectName?: (projectId: string) => string | undefined
  now?: () => number
  confirmTimeoutMs?: number
}

export interface CoordinatorOutcome {
  approved: boolean
  canceled: boolean
  released: number
  failed: number
  projectId?: string
}

interface PendingConfirm {
  requestId: string
  resolve: (confirmed: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

export class TerminalCloseCoordinator {
  private readonly service: TerminalService
  private readonly sendConfirm: (request: TerminalConfirmRequest) => boolean
  private readonly broadcastResult: ((result: TerminalCoordinatorResult) => void) | undefined
  private readonly projectName: (projectId: string) => string | undefined
  private readonly now: () => number
  private readonly confirmTimeoutMs: number
  private readonly flows = new Map<string, Promise<CoordinatorOutcome>>()
  private pending: PendingConfirm | null = null

  constructor(options: TerminalCloseCoordinatorOptions) {
    this.service = options.service
    this.sendConfirm = options.sendConfirm
    this.broadcastResult = options.broadcastResult
    this.projectName = options.projectName ?? (() => undefined)
    this.now = options.now ?? (() => Date.now())
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? TERMINAL_LIMITS.confirmTimeoutMs
  }

  /**
   * 请求协调一次关闭范围。同一范围同时只运行一个流程，重复请求共享结果。
   */
  request(options: {
    operation: TerminalConfirmOperation
    projectId?: string
  }): Promise<CoordinatorOutcome> {
    const key =
      options.operation === 'remove-project'
        ? `remove-project:${options.projectId ?? ''}`
        : options.operation
    const existing = this.flows.get(key)
    if (existing) return existing
    const flow = this.run(options).finally(() => {
      if (this.flows.get(key) === flow) this.flows.delete(key)
    })
    this.flows.set(key, flow)
    return flow
  }

  /** 渲染层对定向确认请求的答复；只认当前未过期的 requestId。 */
  reply(reply: TerminalConfirmReply): boolean {
    const pending = this.pending
    if (!pending || pending.requestId !== reply.requestId) return false
    this.pending = null
    clearTimeout(pending.timer)
    pending.resolve(reply.confirmed === true)
    return true
  }

  /** 页面失效（销毁、导航、崩溃）：待定确认一律按取消处理。 */
  cancelPending(): void {
    const pending = this.pending
    if (!pending) return
    this.pending = null
    clearTimeout(pending.timer)
    pending.resolve(false)
  }

  private async run(options: {
    operation: TerminalConfirmOperation
    projectId?: string
  }): Promise<CoordinatorOutcome> {
    const scope: TerminalScope =
      options.operation === 'remove-project' && options.projectId
        ? { projectId: options.projectId }
        : {}
    const freezeKey = scope.projectId ? `project:${scope.projectId}` : 'all'
    this.service.freeze(freezeKey)
    try {
      const tasks = this.service.scopeTasks(scope)
      if (tasks.length === 0) {
        // 没有需确认的任务：释放预留与只读记录后直接放行。
        this.service.releaseReviewable(scope)
        return this.result(options, { approved: true, canceled: false, released: 0, failed: 0 })
      }

      const byProject = new Map<string, number>()
      for (const task of tasks) {
        byProject.set(task.projectId, (byProject.get(task.projectId) ?? 0) + 1)
      }
      const request: TerminalConfirmRequest = {
        requestId: randomUUID(),
        operation: options.operation,
        projects: [...byProject.entries()].map(([projectId, count]) => ({
          projectId,
          projectName: this.projectName(projectId) ?? projectId,
          count,
        })),
        total: tasks.length,
        expiresAt: this.now() + this.confirmTimeoutMs,
      }

      const confirmed = await this.ask(request)
      if (!confirmed) {
        // 取消或确认失效：解锁，保持原工作区；不关任何实例。
        return this.result(options, { approved: false, canceled: true, released: 0, failed: 0 })
      }

      const closed = await this.service.closeScope(scope)
      const outcome: CoordinatorOutcome = {
        approved: closed.failed.length === 0,
        canceled: false,
        released: closed.released,
        failed: closed.failed.length,
      }
      if (outcome.failed > 0) {
        this.broadcastResult?.({
          operation: options.operation,
          approved: false,
          canceled: false,
          released: outcome.released,
          failed: outcome.failed,
          ...(options.projectId ? { projectId: options.projectId } : {}),
        })
      }
      return this.result(options, outcome)
    } finally {
      this.service.unfreeze(freezeKey)
    }
  }

  private result(
    options: { operation: TerminalConfirmOperation; projectId?: string },
    outcome: Omit<CoordinatorOutcome, 'projectId'>,
  ): CoordinatorOutcome {
    return {
      ...outcome,
      ...(options.projectId ? { projectId: options.projectId } : {}),
    }
  }

  private ask(request: TerminalConfirmRequest): Promise<boolean> {
    if (this.pending) return Promise.resolve(false)
    const delivered = this.sendConfirm(request)
    if (!delivered) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(
        () => {
          if (this.pending?.requestId === request.requestId) {
            this.pending = null
            resolve(false)
          }
        },
        Math.max(0, request.expiresAt - this.now()),
      )
      timer.unref?.()
      this.pending = { requestId: request.requestId, resolve, timer }
    })
  }
}
