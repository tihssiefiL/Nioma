import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKER_CONFIG, normalizeWorkerTaskInput, type WorkerTask } from '@nioma/protocol'
import { pickNextQueued } from './worker-queue'
import { WorkerAuth, generateWorkerToken } from './worker-auth'
import { MemorySecretStore } from '../../storage/secret-store'

function task(id: string, overrides: Partial<WorkerTask> & { projectId?: string } = {}): WorkerTask {
  const projectId = overrides.projectId ?? 'p1'
  const input = normalizeWorkerTaskInput({
    projectId,
    title: id,
    description: 'do it',
    ...(overrides.input ?? {}),
  })
  const mergedInput = { ...input, ...(overrides.input ?? {}) }
  return {
    id,
    projectId,
    status: 'queued',
    attempt: 1,
    createdAt: overrides.createdAt ?? 1,
    messages: [],
    ...overrides,
    input: mergedInput,
  }
}

describe('pickNextQueued', () => {
  it('respects the global concurrency cap', () => {
    const running = [task('r1', { status: 'running', projectId: 'a' })]
    expect(pickNextQueued([task('q1', { projectId: 'b' })], running, 1)).toBeUndefined()
  })

  it('serializes write tasks within the same project', () => {
    const running = [task('r1', { status: 'running', projectId: 'a' })]
    expect(pickNextQueued([task('q1', { projectId: 'a' })], running, 3)).toBeUndefined()
  })

  it('allows readonly tasks to run alongside a write task in the same project', () => {
    const running = [task('r1', { status: 'running', projectId: 'a' })]
    const readonly = task('q1', { projectId: 'a', input: { projectId: 'a', title: 'q1', description: 'x', mode: 'readonly' } })
    expect(pickNextQueued([readonly], running, 3)?.id).toBe('q1')
  })

  it('allows write tasks for other projects and picks by priority then age', () => {
    const running = [task('r1', { status: 'running', projectId: 'a' })]
    const low = task('low', { projectId: 'b', createdAt: 1, input: { projectId: 'b', title: 'low', description: 'x', priority: 'low' } })
    const high = task('high', { projectId: 'c', createdAt: 2, input: { projectId: 'c', title: 'high', description: 'x', priority: 'high' } })
    expect(pickNextQueued([low, high], running, 3)?.id).toBe('high')
  })
})

describe('WorkerAuth', () => {
  it('verifies a token against the right client and rejects unknown ones', () => {
    const auth = new WorkerAuth(new MemorySecretStore())
    const tokenA = auth.setToken('a')
    const tokenB = auth.setToken('b')
    expect(auth.verify(tokenA, ['a', 'b'])).toBe('a')
    expect(auth.verify(tokenB, ['a', 'b'])).toBe('b')
    expect(auth.verify('wrong-token', ['a', 'b'])).toBeUndefined()
    expect(auth.verify('', ['a', 'b'])).toBeUndefined()
    expect(tokenA).not.toBe(tokenB)
  })

  it('revoking or rotating invalidates the old token', () => {
    const secrets = new MemorySecretStore()
    const auth = new WorkerAuth(secrets)
    const old = auth.setToken('a')
    const rotated = auth.setToken('a')
    expect(rotated).not.toBe(old)
    expect(auth.verify(old, ['a'])).toBeUndefined()
    expect(auth.verify(rotated, ['a'])).toBe('a')
    auth.revokeToken('a')
    expect(auth.verify(rotated, ['a'])).toBeUndefined()
    expect(generateWorkerToken().length).toBeGreaterThanOrEqual(40)
  })

  it('default config targets restricted auto with no allowed projects', () => {
    expect(DEFAULT_WORKER_CONFIG.approvalPolicy).toBe('restricted_auto')
    expect(DEFAULT_WORKER_CONFIG.allowedProjectIds).toEqual([])
  })
})
