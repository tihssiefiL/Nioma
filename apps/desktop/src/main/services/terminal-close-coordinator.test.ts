import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalConfirmRequest, TerminalCoordinatorResult } from '@nioma/protocol'
import type { TerminalScope, TerminalScopeCloseResult, TerminalService, TerminalTaskRef } from './terminal-service'
import { TerminalCloseCoordinator } from './terminal-close-coordinator'

class FakeService {
  frozen = new Set<string>()
  tasks: TerminalTaskRef[] = []
  releaseReviewableCalls: TerminalScope[] = []
  closeScopeCalls: TerminalScope[] = []
  closeResult: TerminalScopeCloseResult = { released: 0, failed: [], cleaned: 0 }

  freeze(key: string): void {
    this.frozen.add(key)
  }
  unfreeze(key: string): void {
    this.frozen.delete(key)
  }
  scopeTasks(scope: TerminalScope): TerminalTaskRef[] {
    return this.tasks.filter((task) => scope.projectId === undefined || task.projectId === scope.projectId)
  }
  releaseReviewable(scope: TerminalScope): number {
    this.releaseReviewableCalls.push(scope)
    return 0
  }
  async closeScope(scope: TerminalScope): Promise<TerminalScopeCloseResult> {
    this.closeScopeCalls.push(scope)
    return this.closeResult
  }
}

function task(id: string, projectId: string): TerminalTaskRef {
  return { id, projectId, state: 'running', ownerId: 1 }
}

let service: FakeService
let sent: TerminalConfirmRequest[]
let results: TerminalCoordinatorResult[]
let deliver = true
let coordinator: TerminalCloseCoordinator

function createCoordinator(overrides: { confirmTimeoutMs?: number } = {}): TerminalCloseCoordinator {
  return new TerminalCloseCoordinator({
    service: service as unknown as TerminalService,
    sendConfirm: (request) => {
      sent.push(request)
      return deliver
    },
    broadcastResult: (result) => results.push(result),
    projectName: (id) => (id === 'p1' ? '项目一' : id === 'p2' ? '项目二' : undefined),
    now: () => 1_000,
    confirmTimeoutMs: overrides.confirmTimeoutMs ?? 30_000,
  })
}

beforeEach(() => {
  service = new FakeService()
  sent = []
  results = []
  deliver = true
  coordinator = createCoordinator()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TerminalCloseCoordinator', () => {
  it('releases readonly records and approves immediately when nothing needs confirmation', async () => {
    const outcome = await coordinator.request({ operation: 'quit' })
    expect(outcome).toMatchObject({ approved: true, canceled: false, released: 0, failed: 0 })
    expect(sent).toHaveLength(0)
    expect(service.releaseReviewableCalls).toEqual([{}])
    expect(service.frozen.size).toBe(0)
  })

  it('asks once with per-project counts and closes after confirmation', async () => {
    service.tasks = [task('t1', 'p1'), task('t2', 'p1'), task('t3', 'p2')]
    service.closeResult = { released: 3, failed: [], cleaned: 0 }
    let outcomeResolved = false
    const flow = coordinator.request({ operation: 'quit' }).then((outcome) => {
      outcomeResolved = true
      return outcome
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(outcomeResolved).toBe(false)
    // 范围在确认期间保持冻结
    expect(service.frozen.has('all')).toBe(true)
    const request = sent[0]!
    expect(request.operation).toBe('quit')
    expect(request.total).toBe(3)
    expect(request.projects).toEqual([
      { projectId: 'p1', projectName: '项目一', count: 2 },
      { projectId: 'p2', projectName: '项目二', count: 1 },
    ])
    // 不包含命令原文或路径：只有项目名与数量
    expect(JSON.stringify(request)).not.toContain('echo')
    expect(coordinator.reply({ requestId: 'wrong-id', confirmed: true })).toBe(false)
    expect(coordinator.reply({ requestId: request.requestId, confirmed: true })).toBe(true)
    await expect(flow).resolves.toMatchObject({ approved: true, canceled: false, released: 3, failed: 0 })
    expect(service.closeScopeCalls).toEqual([{}])
    expect(service.frozen.size).toBe(0)
  })

  it('keeps the workspace untouched when canceled', async () => {
    service.tasks = [task('t1', 'p1')]
    const flow = coordinator.request({ operation: 'close-window' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    coordinator.reply({ requestId: sent[0]!.requestId, confirmed: false })
    await expect(flow).resolves.toMatchObject({ approved: false, canceled: true })
    expect(service.closeScopeCalls).toEqual([])
    expect(service.frozen.size).toBe(0)
  })

  it('treats an undeliverable request as canceled (page invalid is not consent)', async () => {
    service.tasks = [task('t1', 'p1')]
    deliver = false
    const outcome = await coordinator.request({ operation: 'reload' })
    expect(outcome).toMatchObject({ approved: false, canceled: true })
    expect(service.closeScopeCalls).toEqual([])
    expect(service.frozen.size).toBe(0)
  })

  it('treats timeout and page invalidation as canceled', async () => {
    vi.useFakeTimers({ now: 1_000 })
    coordinator = createCoordinator({ confirmTimeoutMs: 50 })
    service.tasks = [task('t1', 'p1')]
    const flow = coordinator.request({ operation: 'quit' })
    await vi.advanceTimersByTimeAsync(60)
    await expect(flow).resolves.toMatchObject({ approved: false, canceled: true })

    const flow2 = coordinator.request({ operation: 'quit' })
    coordinator.cancelPending()
    await expect(flow2).resolves.toMatchObject({ approved: false, canceled: true })
    expect(service.closeScopeCalls).toEqual([])
  })

  it('shares one flow for repeated requests of the same scope', async () => {
    service.tasks = [task('t1', 'p1')]
    const first = coordinator.request({ operation: 'remove-project', projectId: 'p1' })
    const second = coordinator.request({ operation: 'remove-project', projectId: 'p1' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    coordinator.reply({ requestId: sent[0]!.requestId, confirmed: true })
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(sent).toHaveLength(1)
    expect(service.closeScopeCalls).toEqual([{ projectId: 'p1' }])
  })

  it('reports partial failures, keeps records and does not approve the operation', async () => {
    service.tasks = [task('t1', 'p1'), task('t2', 'p1')]
    service.closeResult = {
      released: 1,
      failed: [{ id: 't2', projectId: 'p1', state: 'closing', ownerId: 1 }],
      cleaned: 0,
    }
    const flow = coordinator.request({ operation: 'remove-project', projectId: 'p1' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    coordinator.reply({ requestId: sent[0]!.requestId, confirmed: true })
    await expect(flow).resolves.toMatchObject({
      approved: false,
      canceled: false,
      released: 1,
      failed: 1,
      projectId: 'p1',
    })
    expect(results).toEqual([
      {
        operation: 'remove-project',
        approved: false,
        canceled: false,
        released: 1,
        failed: 1,
        projectId: 'p1',
      },
    ])
    expect(service.frozen.size).toBe(0)
  })
})
