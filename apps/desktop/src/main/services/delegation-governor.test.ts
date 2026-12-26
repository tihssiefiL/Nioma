import { describe, expect, it } from 'vitest'
import { DelegationConcurrencyGovernor } from './delegation-governor'

function descriptor(childId: string, parent = 'parent-a', project = 'proj-1', extra: Partial<{ modelKey: string; writePaths: string[]; readPaths: string[] }> = {}) {
  return {
    childId,
    parentRunId: `run-${parent}`,
    parentSessionId: parent,
    projectId: project,
    ...extra,
  }
}

describe('DelegationConcurrencyGovernor 有界并发与公平排队', () => {
  it('按父/项目/全局限制准入，超限进入队列，release 后按公平顺序启动', async () => {
    const governor = new DelegationConcurrencyGovernor({ maxGlobal: 2, maxGlobalMultiParent: 2, maxPerParent: 2, maxPerProject: 2 })
    await governor.acquire(descriptor('c1', 'p1'))
    await governor.acquire(descriptor('c2', 'p1'))
    const queued = governor.acquire(descriptor('c3', 'p2'), { onQueued: (reason) => expect(reason).toBe('concurrency-limit') })
    expect(governor.queuedCount()).toBe(1)
    let released = false
    void queued.then((info) => {
      released = true
      expect(info.queuedMs).toBeGreaterThanOrEqual(0)
    })
    governor.release('c1')
    await Promise.resolve()
    expect(released).toBe(true)
    expect(governor.isActive('c3')).toBe(true)
    expect(governor.activeCount()).toBe(2)
    governor.release('c2')
    governor.release('c3')
    expect(governor.activeCount()).toBe(0)
  })

  it('队列有界：超过上限直接拒绝，不无限增长', async () => {
    const governor = new DelegationConcurrencyGovernor({ maxGlobal: 1, maxQueuePerParent: 1, maxQueueGlobal: 1 })
    await governor.acquire(descriptor('c1'))
    const first = governor.acquire(descriptor('c2'))
    await expect(governor.acquire(descriptor('c3'))).rejects.toThrow(/DELEGATION_LIMIT/)
    expect(governor.queuedCount()).toBe(1)
    governor.cancelQueued('c2')
    await expect(first).rejects.toThrow(/DELEGATION_CANCELLED/)
    governor.release('c1')
    expect(governor.activeCount()).toBe(0)
    expect(governor.queuedCount()).toBe(0)
  })

  it('取消排队任务后资源释放时不会重新启动', async () => {
    const governor = new DelegationConcurrencyGovernor({ maxGlobal: 1 })
    await governor.acquire(descriptor('c1'))
    const pending = governor.acquire(descriptor('c2'))
    expect(governor.cancelQueued('c2')).toBe(true)
    await expect(pending).rejects.toThrow(/DELEGATION_CANCELLED/)
    governor.release('c1')
    expect(governor.activeCount()).toBe(0)
    expect(governor.stats().cancelledQueued).toBe(1)
  })

  it('文件写入/读写路径冲突提示会阻止同时启动，只读共享不阻塞', async () => {
    const governor = new DelegationConcurrencyGovernor({ maxGlobal: 4 })
    await governor.acquire(descriptor('w1', 'p1', 'proj-1', { writePaths: ['/p/a.ts'] }))
    const conflicting = governor.acquire(descriptor('r1', 'p2', 'proj-1', { readPaths: ['/p/a.ts'] }), {
      onQueued: (reason) => expect(reason).toBe('file-write-conflict'),
    })
    expect(governor.isActive('r1')).toBe(false)
    expect(governor.queuedCount()).toBe(1)
    await governor.acquire(descriptor('r2', 'p2', 'proj-1', { readPaths: ['/p/b.ts'] }))
    expect(governor.isActive('r2')).toBe(true)
    governor.cancelQueued('r1')
    await expect(conflicting).rejects.toThrow(/DELEGATION_CANCELLED/)
    governor.release('w1')
    governor.release('r2')
    expect(governor.activeCount()).toBe(0)
  })

  it('模型并发约束与控制 parent 取消', async () => {
    const governor = new DelegationConcurrencyGovernor({ maxGlobal: 4, maxByModel: { m1: 1 } })
    await governor.acquire(descriptor('a1', 'p1', 'proj-1', { modelKey: 'm1' }))
    const blocked = governor.acquire(descriptor('a2', 'p1', 'proj-1', { modelKey: 'm1' }), {
      onQueued: (reason) => expect(reason).toBe('model-limit'),
    })
    const other = governor.acquire(descriptor('a3', 'p1', 'proj-1', { modelKey: 'm2' }))
    await expect(other).resolves.toMatchObject({ queueReason: 'none' })
    expect(governor.cancelParent('run-p1')).toBe(1)
    await expect(blocked).rejects.toThrow(/DELEGATION_CANCELLED/)
    governor.release('a1')
    governor.release('a3')
    expect(governor.activeCount()).toBe(0)
  })

  it('reset 清理占用与队列（运行时异常退出）', async () => {
    const governor = new DelegationConcurrencyGovernor({ maxGlobal: 1 })
    await governor.acquire(descriptor('c1'))
    const pending = governor.acquire(descriptor('c2'))
    governor.reset()
    await expect(pending).rejects.toThrow(/DELEGATION_CANCELLED/)
    expect(governor.activeCount()).toBe(0)
    expect(governor.queuedCount()).toBe(0)
  })
})
