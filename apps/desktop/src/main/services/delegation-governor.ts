/**
 * 有界并发与公平排队（第十二轮 P1）。
 *
 * 设计依据（与实际架构对齐）：
 * - 运行时进程最多 8 个并发 run（第十二轮由 6 提到 8）；父 Agent 等待子任务时
 *   本身仍占 1 个 run。全局子任务默认最多 4，最坏情况（2 个父 + 4 个子 = 6）
 *   仍预留 2 个 run 槽位给用户直接发起的新会话，避免后台子任务占满运行时。
 * - 单父最多 4 个活跃子任务（保持第十一轮行为）；单项目最多 4 个；全局最多 4。
 * - 等待队列按父任务公平轮转（优先活跃子任务更少的父任务，再按入队顺序），
 *   每个父任务排队上限 12、全局上限 64，队列满直接拒绝（有界）。
 * - 声明路径冲突（writePaths/readPaths）仅作为调度提示：与活跃任务冲突时
 *   暂不启动并记录原因；未声明路径仍由底层文件协调器保护。
 * - 取消/超时/异常后释放槽位；已取消的排队任务从未启动，之后也不会被启动。
 * - 不同模型/渠道的并发约束通过可选 `maxByModel` 扩展点支持，缺省不限制。
 * - 默认值是保守基线；没有可信运行数据支持自适应，不伪造动态调优效果。
 */

export interface DelegationLimits {
  maxPerParent: number
  maxPerProject: number
  maxGlobal: number
  /** 有多个父任务拥有活跃子任务时收紧到的全局上限（为前台预留空位）。 */
  maxGlobalMultiParent: number
  maxQueuePerParent: number
  maxQueueGlobal: number
  maxByModel?: Record<string, number>
}

export const DEFAULT_DELEGATION_LIMITS: DelegationLimits = {
  maxPerParent: 4,
  maxPerProject: 4,
  maxGlobal: 4,
  maxGlobalMultiParent: 4,
  maxQueuePerParent: 12,
  maxQueueGlobal: 64,
}

export interface DelegationSlotDescriptor {
  childId: string
  parentRunId: string
  parentSessionId: string
  projectId: string
  modelKey?: string
  readPaths?: readonly string[]
  writePaths?: readonly string[]
}

export type QueueReason = 'concurrency-limit' | 'project-limit' | 'file-write-conflict' | 'model-limit'

interface ActiveSlot extends DelegationSlotDescriptor {
  startedAt: number
}

interface QueueItem extends DelegationSlotDescriptor {
  enqueuedAt: number
  queueReason: string
  resolve: (info: { queuedMs: number; queueReason: string }) => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

export interface GovernorStats {
  active: number
  queued: number
  activeByParent: Record<string, number>
  activeByProject: Record<string, number>
  queuedByParent: Record<string, number>
  maxObservedActive: number
  maxObservedQueue: number
  started: number
  cancelledQueued: number
  rejections: number
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function pathsOverlap(
  a: { readPaths?: readonly string[]; writePaths?: readonly string[] },
  b: { readPaths?: readonly string[]; writePaths?: readonly string[] },
): boolean {
  const aWrite = a.writePaths ?? []
  const aRead = a.readPaths ?? []
  const bWrite = b.writePaths ?? []
  const bRead = b.readPaths ?? []
  if (aWrite.length === 0 && bWrite.length === 0) return false
  const intersects = (left: readonly string[], right: readonly string[]) =>
    left.some((path) => right.includes(path))
  return (
    intersects(aWrite, bWrite) ||
    intersects(aWrite, bRead) ||
    intersects(aRead, bWrite)
  )
}

export class DelegationConcurrencyGovernor {
  readonly limits: DelegationLimits
  private readonly active = new Map<string, ActiveSlot>()
  /** parentSessionId → FIFO 队列（该父任务自己的任务保持顺序） */
  private readonly queues = new Map<string, QueueItem[]>()
  private readonly cancelled = new Set<string>()
  private maxObservedActive = 0
  private maxObservedQueue = 0
  private startedCount = 0
  private cancelledQueued = 0
  private rejections = 0
  private roundRobin = 0

  constructor(limits: Partial<DelegationLimits> = {}) {
    this.limits = { ...DEFAULT_DELEGATION_LIMITS, ...limits }
  }

  activeCount(): number {
    return this.active.size
  }

  queuedCount(): number {
    let count = 0
    for (const list of this.queues.values()) count += list.length
    return count
  }

  isActive(childId: string): boolean {
    return this.active.has(childId)
  }

  /** 该子任务当前是否在队列里（诊断用）。 */
  queuePosition(childId: string): { parentSessionId: string; position: number; reason?: string } | null {
    for (const [parent, list] of this.queues) {
      const index = list.findIndex((item) => item.childId === childId)
      if (index >= 0) return { parentSessionId: parent, position: index }
    }
    return null
  }

  private activeForParent(parentSessionId: string): number {
    let count = 0
    for (const slot of this.active.values()) if (slot.parentSessionId === parentSessionId) count += 1
    return count
  }

  private activeForProject(projectId: string): number {
    let count = 0
    for (const slot of this.active.values()) if (slot.projectId === projectId) count += 1
    return count
  }

  private activeForModel(modelKey: string | undefined): number {
    if (!modelKey) return 0
    let count = 0
    for (const slot of this.active.values()) if (slot.modelKey === modelKey) count += 1
    return count
  }

  private activeParents(): Set<string> {
    return new Set([...this.active.values()].map((slot) => slot.parentSessionId))
  }

  effectiveGlobalLimit(): number {
    const parents = this.activeParents()
    if (parents.size >= 2) return Math.min(this.limits.maxGlobal, this.limits.maxGlobalMultiParent)
    return this.limits.maxGlobal
  }

  private canAdmit(descriptor: DelegationSlotDescriptor): { ok: boolean; reason?: QueueReason } {
    if (this.active.size >= this.effectiveGlobalLimit()) return { ok: false, reason: 'concurrency-limit' }
    if (this.activeForParent(descriptor.parentSessionId) >= this.limits.maxPerParent) {
      return { ok: false, reason: 'concurrency-limit' }
    }
    if (this.activeForProject(descriptor.projectId) >= this.limits.maxPerProject) {
      return { ok: false, reason: 'project-limit' }
    }
    const modelKey = descriptor.modelKey
    if (modelKey && this.limits.maxByModel?.[modelKey] !== undefined) {
      if (this.activeForModel(modelKey) >= this.limits.maxByModel[modelKey]!) {
        return { ok: false, reason: 'model-limit' }
      }
    }
    for (const slot of this.active.values()) {
      if (pathsOverlap(slot, descriptor)) return { ok: false, reason: 'file-write-conflict' }
    }
    return { ok: true }
  }

  /**
   * 申请执行槽位：立即可用则立刻 resolve；否则进入有界等待队列。
   * AbortSignal 或 cancelQueued/cancelParent 会从队列移除并 reject AbortError。
   */
  acquire(
    descriptor: DelegationSlotDescriptor,
    options: { signal?: AbortSignal; onQueued?: (reason: string) => void } = {},
  ): Promise<{ queuedMs: number; queueReason: string }> {
    if (options.signal?.aborted) return Promise.reject(abortError())
    if (this.cancelled.has(descriptor.childId)) return Promise.reject(abortError())
    const admitted = this.canAdmit(descriptor)
    if (admitted.ok) {
      this.activate(descriptor)
      return Promise.resolve({ queuedMs: 0, queueReason: 'none' })
    }
    const perParent = this.queues.get(descriptor.parentSessionId)?.length ?? 0
    if (perParent >= this.limits.maxQueuePerParent || this.queuedCount() >= this.limits.maxQueueGlobal) {
      this.rejections += 1
      return Promise.reject(new Error('DELEGATION_LIMIT: 排队队列已满，请稍后重试或减少子任务数量'))
    }
    const reason = admitted.reason ?? 'concurrency-limit'
    options.onQueued?.(reason)
    return new Promise((resolve, reject) => {
      const item: QueueItem = {
        ...descriptor,
        enqueuedAt: Date.now(),
        queueReason: reason,
        resolve,
        reject,
        ...(options.signal ? { signal: options.signal } : {}),
      }
      if (options.signal) {
        const onAbort = () => {
          this.removeQueued(descriptor.childId, true, 'cancelled-while-queued')
        }
        item.onAbort = onAbort
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      const list = this.queues.get(descriptor.parentSessionId) ?? []
      list.push(item)
      this.queues.set(descriptor.parentSessionId, list)
      this.maxObservedQueue = Math.max(this.maxObservedQueue, this.queuedCount())
    })
  }

  private activate(descriptor: DelegationSlotDescriptor): void {
    this.active.set(descriptor.childId, { ...descriptor, startedAt: Date.now() })
    this.startedCount += 1
    this.maxObservedActive = Math.max(this.maxObservedActive, this.active.size)
  }

  private clearQueuedItem(item: QueueItem): void {
    if (item.signal && item.onAbort) item.signal.removeEventListener('abort', item.onAbort)
    const list = this.queues.get(item.parentSessionId)
    if (!list) return
    const index = list.indexOf(item)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) this.queues.delete(item.parentSessionId)
  }

  private removeQueued(childId: string, countCancel: boolean, reason: string): boolean {
    for (const [parent, list] of this.queues) {
      const index = list.findIndex((item) => item.childId === childId)
      if (index < 0) continue
      const [item] = list.splice(index, 1)
      if (list.length === 0) this.queues.delete(parent)
      if (item) {
        if (item.signal && item.onAbort) item.signal.removeEventListener('abort', item.onAbort)
        if (countCancel) this.cancelledQueued += 1
        this.cancelled.add(childId)
        item.reject(Object.assign(new Error(`DELEGATION_CANCELLED: ${reason}`), { name: 'AbortError' }))
      }
      return true
    }
    return false
  }

  /** 取消一个仍在排队的子任务（running 任务由调用方通过 runtime 取消后 release）。 */
  cancelQueued(childId: string, reason = 'cancelled'): boolean {
    return this.removeQueued(childId, true, reason)
  }

  /** 取消某个父 run 的所有排队子任务，返回取消数量。 */
  cancelParent(parentRunId: string, reason = 'parent-cancelled'): number {
    let count = 0
    for (const list of [...this.queues.values()]) {
      for (const item of [...list]) {
        if (item.parentRunId !== parentRunId) continue
        if (this.removeQueued(item.childId, true, reason)) count += 1
      }
    }
    return count
  }

  /** 释放运行槽位并触发下一轮公平调度；幂等。 */
  release(childId: string): void {
    if (!this.active.delete(childId)) return
    this.pump()
  }

  private pickNext(): { item: QueueItem; reason: string } | null {
    const parents = [...this.queues.keys()]
    if (parents.length === 0) return null
    // 公平性：优先活跃子任务较少的父任务；相同则按上次调度轮转顺序。
    const ordered = parents
      .map((parent, index) => ({
        parent,
        active: this.activeForParent(parent),
        order: (index - this.roundRobin + parents.length) % parents.length,
      }))
      .sort((a, b) => a.active - b.active || a.order - b.order)
    for (const { parent } of ordered) {
      const list = this.queues.get(parent)
      if (!list || list.length === 0) continue
      for (const item of list) {
        const admitted = this.canAdmit(item)
        if (admitted.ok) {
          this.roundRobin = (parents.indexOf(parent) + 1) % Math.max(1, parents.length)
          return { item, reason: 'admitted' }
        }
        // 记录当前阻塞原因（用于可观测性）；同父保持 FIFO，不同父之间轮转。
        if (admitted.reason) item.queueReason = admitted.reason
      }
    }
    return null
  }

  /** 尝试启动等待队列中的任务（内部在 release 后调用，也可被诊断触发）。 */
  pump(): void {
    for (;;) {
      const next = this.pickNext()
      if (!next) break
      const { item } = next
      this.clearQueuedItem(item)
      if (this.cancelled.has(item.childId) || item.signal?.aborted) {
        item.reject(abortError())
        continue
      }
      const queuedMs = Date.now() - item.enqueuedAt
      const reason = item.queueReason
      this.activate(item)
      item.resolve({ queuedMs, queueReason: reason })
    }
  }

  /** 运行时异常退出/服务销毁时清空所有排队与占用（拒绝未启动的等待任务）。 */
  reset(reason = 'runtime-reset'): void {
    for (const list of [...this.queues.values()]) {
      for (const item of [...list]) {
        if (item.signal && item.onAbort) item.signal.removeEventListener('abort', item.onAbort)
        item.reject(Object.assign(new Error(`DELEGATION_CANCELLED: ${reason}`), { name: 'AbortError' }))
      }
    }
    this.queues.clear()
    this.active.clear()
    this.cancelled.clear()
  }

  stats(): GovernorStats {
    const activeByParent: Record<string, number> = {}
    const activeByProject: Record<string, number> = {}
    const queuedByParent: Record<string, number> = {}
    for (const slot of this.active.values()) {
      activeByParent[slot.parentSessionId] = (activeByParent[slot.parentSessionId] ?? 0) + 1
      activeByProject[slot.projectId] = (activeByProject[slot.projectId] ?? 0) + 1
    }
    for (const [parent, list] of this.queues) queuedByParent[parent] = list.length
    return {
      active: this.active.size,
      queued: this.queuedCount(),
      activeByParent,
      activeByProject,
      queuedByParent,
      maxObservedActive: this.maxObservedActive,
      maxObservedQueue: this.maxObservedQueue,
      started: this.startedCount,
      cancelledQueued: this.cancelledQueued,
      rejections: this.rejections,
    }
  }
}
