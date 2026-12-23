import { describe, expect, it } from 'vitest'
import type { HostRequest } from '@nioma/protocol'
import { createWorkerInteractionPolicy, workerToolDenyList } from './worker-policy'
import { DEFAULT_WORKER_CONFIG } from '@nioma/protocol'

function approval(command: string, rule = { id: 'r', title: '需要确认', reason: 'x' }): HostRequest {
  return {
    kind: 'request',
    id: 'i1',
    method: 'approval',
    payload: {
      sessionId: 's1',
      runId: 'r1',
      toolName: 'bash',
      command,
      cwd: '/tmp/project',
      signature: 'sig',
      rule,
      preview: [],
      timeoutMs: 120_000,
    },
  } as HostRequest
}

describe('worker interaction policy', () => {
  const workerSessions = () => true
  const policy = createWorkerInteractionPolicy('restricted_auto', () => ['/tmp/project'], workerSessions)

  it('is not installed for manual or full_auto', () => {
    expect(createWorkerInteractionPolicy('manual', () => [], workerSessions)).toBeUndefined()
    expect(createWorkerInteractionPolicy('full_auto', () => [], workerSessions)).toBeUndefined()
  })

  it('never decides for sessions outside external takeover tasks', () => {
    // 普通会话（包括手机发起的项目对话）：即使默认策略是 restricted_auto，
    // 提问也要弹给用户回答，不能自动记成「用户跳过」。
    const notWorker = createWorkerInteractionPolicy('restricted_auto', () => ['/tmp/project'], () => false)
    expect(notWorker?.(approval('ls -la'))).toBeNull()
    expect(
      notWorker?.({
        kind: 'request',
        id: 'q1',
        method: 'askUser',
        payload: { sessionId: 's1', runId: 'r1', questions: [], timeoutMs: 1 },
      } as unknown as HostRequest),
    ).toBeNull()
    expect(
      notWorker?.({
        kind: 'request',
        id: 'p1',
        method: 'planApproval',
        payload: { sessionId: 's1', runId: 'r1', goal: 'x', steps: [], scope: [], verification: [], timeoutMs: 1 },
      } as unknown as HostRequest),
    ).toBeNull()
  })

  it('auto-approves the plan gate and answers askUser as skipped', () => {
    const plan = policy?.({
      kind: 'request',
      id: 'p1',
      method: 'planApproval',
      payload: { sessionId: 's1', runId: 'r1', goal: 'x', steps: [], scope: [], verification: [], timeoutMs: 1 },
    } as unknown as HostRequest)
    expect(plan?.answer).toMatchObject({ decision: 'approve', source: 'auto' })

    const ask = policy?.({
      kind: 'request',
      id: 'q1',
      method: 'askUser',
      payload: { sessionId: 's1', runId: 'r1', questions: [], timeoutMs: 1 },
    } as unknown as HostRequest)
    expect(ask?.answer).toMatchObject({ answers: [], source: 'auto' })
  })

  it('auto-approves safe commands but leaves risky ones and out-of-grant writes to the user', () => {
    expect(policy?.(approval('ls -la'))?.answer).toMatchObject({ decision: 'once', source: 'auto' })
    // 删除类命令风险评级不是 allow，必须弹层由人确认。
    expect(policy?.(approval('rm -rf /tmp/project/dist'))).toBeNull()
    expect(
      policy?.(approval('touch /etc/hosts', { id: 'sandbox-write-scope', title: '写入授权目录之外', reason: 'x' })),
    ).toBeNull()
  })

  it('builds tool deny lists from permissions and readonly mode', () => {
    expect(workerToolDenyList(DEFAULT_WORKER_CONFIG, 'write')).toEqual([])
    expect(workerToolDenyList({ ...DEFAULT_WORKER_CONFIG, allowCommands: false }, 'write')).toEqual(
      expect.arrayContaining(['bash', 'shell_run']),
    )
    expect(workerToolDenyList({ ...DEFAULT_WORKER_CONFIG, allowFileWrite: false }, 'write')).toEqual(
      expect.arrayContaining(['write', 'edit', 'bash']),
    )
    expect(workerToolDenyList(DEFAULT_WORKER_CONFIG, 'readonly')).toEqual(
      expect.arrayContaining(['write', 'edit', 'bash']),
    )
  })
})
