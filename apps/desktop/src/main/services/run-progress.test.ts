import { describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { RunProgressTracker } from './run-progress'

const started = (runId = 'r1', sessionId = 's1', at = 1000): RuntimeEvent => ({
  kind: 'event',
  type: 'run.started',
  runId,
  sessionId,
  startedAt: at,
})
const delta = (text = 'x', at?: number): RuntimeEvent => ({
  kind: 'event',
  type: 'run.delta',
  runId: 'r1',
  sessionId: 's1',
  seq: 1,
  delta: { type: 'text', text },
})
const thinking = (text = '想'): RuntimeEvent => ({
  kind: 'event',
  type: 'run.delta',
  runId: 'r1',
  sessionId: 's1',
  seq: 1,
  delta: { type: 'thinking', text },
})
const tool = (status: 'running' | 'ok' | 'error', name = 'bash'): RuntimeEvent => ({
  kind: 'event',
  type: 'run.tool',
  runId: 'r1',
  sessionId: 's1',
  step: { id: 't1', name, input: {}, status },
})
const interactionRequested = (id = 'i1'): RuntimeEvent => ({
  kind: 'event',
  type: 'interaction.requested',
  runId: 'r1',
  sessionId: 's1',
  interaction: {
    interactionId: id,
    kind: 'approval',
    approval: { sessionId: 's1', toolName: 'bash', summary: 'x' },
  } as never,
})
const interactionResolved = (id = 'i1'): RuntimeEvent => ({
  kind: 'event',
  type: 'interaction.resolved',
  runId: 'r1',
  sessionId: 's1',
  interactionId: id,
})
const compacting = (): RuntimeEvent => ({
  kind: 'event',
  type: 'context.compacting',
  runId: 'r1',
  sessionId: 's1',
  reason: 'manual',
})

describe('运行进度与卡死诊断', () => {
  it('记录阶段与时间戳：首字等待 → 推理/输出 → 工具 → 交互 → 压缩', () => {
    const tracker = new RunProgressTracker({ now: () => 1000 })
    tracker.observe(started(), 1000)
    let snap = tracker.get('r1')!
    expect(snap).toMatchObject({
      startedAt: 1000,
      lastProgressAt: 1000,
      currentPhase: 'waiting-first-token',
      retryCount: 0,
    })
    tracker.observe(thinking(), 1100)
    snap = tracker.get('r1')!
    expect(snap.currentPhase).toBe('model-reasoning')
    expect(snap.lastModelEventAt).toBe(1100)
    tracker.observe(delta(), 1200)
    expect(tracker.get('r1')?.currentPhase).toBe('model-streaming')
    tracker.observe(tool('running', 'bash'), 1300)
    snap = tracker.get('r1')!
    expect(snap.currentPhase).toBe('tool-running')
    expect(snap.currentTool).toBe('bash')
    expect(snap.lastToolEventAt).toBe(1300)
    tracker.observe(tool('ok', 'bash'), 1400)
    expect(tracker.get('r1')?.currentPhase).toBe('waiting-first-token')
    tracker.observe(interactionRequested('i1'), 1500)
    snap = tracker.get('r1')!
    expect(snap.currentPhase).toBe('waiting-interaction')
    expect(snap.pendingInteraction).toBe('i1')
    tracker.observe(interactionResolved('i1'), 1600)
    expect(tracker.get('r1')?.pendingInteraction).toBeUndefined()
    tracker.observe(compacting(), 1700)
    expect(tracker.get('r1')?.currentPhase).toBe('compacting')
  })

  it('等待用户审批/提问不算模型卡死，长时间等待也不判 stalled', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    tracker.observe(interactionRequested('i1'), 1100)
    const diagnosis = tracker.diagnose('r1', 10 * 60_000)!
    expect(diagnosis.stalled).toBe(false)
    expect(diagnosis.stalledReason).toBeUndefined()
    expect(diagnosis.phase).toBe('waiting-interaction')
  })

  it('正常长任务（工具持续有进展/事件）不被误判为卡死', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    tracker.observe(delta(), 2000)
    // 模拟 10 分钟构建：工具持续产出事件，每 20 秒有一次进度更新。
    let now = 2000
    tracker.observe(tool('running', 'bash'), now)
    for (let i = 0; i < 30; i += 1) {
      now += 20_000
      tracker.observe(tool('running', 'bash'), now)
      expect(tracker.diagnose('r1', now)?.stalled).toBe(false)
    }
    expect(tracker.snapshots(true)).toHaveLength(1)
  })

  it('长时间推理持续有 delta 不会被误判为运行时失联；停止进展才给出诊断（不中止）', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    tracker.observe(thinking(), 2000)
    for (let i = 1; i <= 50; i += 1) {
      const now = 2000 + i * 5000
      tracker.observe(thinking(), now)
      expect(tracker.diagnose('r1', now)?.stalled).toBe(false)
    }
    // 超过阈值只返回诊断原因，运行仍保留（没有自动中止 API）。
    const diagnosis = tracker.diagnose('r1', 2000 + 50 * 5000 + 130_000)!
    expect(diagnosis.stalled).toBe(true)
    expect(diagnosis.stalledReason).toBe('model-stream-stalled')
    expect(tracker.snapshots(true)).toHaveLength(1)
  })

  it('等待模型首字超阈值给出诊断；运行时失联单独标记', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    const first = tracker.diagnose('r1', 1000 + 91_000)!
    expect(first).toMatchObject({ stalled: true, stalledReason: 'waiting-first-token-timeout' })
    tracker.markRuntimeLost()
    expect(tracker.get('r1')?.currentPhase).toBe('runtime-disconnected')
    expect(tracker.diagnose('r1', 1000 + 92_000)).toMatchObject({
      stalled: true,
      stalledReason: 'runtime-unreachable',
    })
  })

  it('终态结算等待超阈值可诊断；结算完成不再算卡死', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    tracker.observe(delta(), 2000)
    tracker.markSettling('r1', 3000)
    expect(tracker.diagnose('r1', 3000 + 31_000)).toMatchObject({
      stalled: true,
      stalledReason: 'settlement-pending',
    })
    tracker.markSettled('r1', 40_000)
    expect(tracker.diagnose('r1', 100_000)?.stalled).toBe(false)
    expect(tracker.snapshots(true)).toEqual([])
  })

  it('自动重试等待期间不判卡死，超过最大等待给出诊断原因', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    tracker.markRetrying('r1', 2, 2000)
    expect(tracker.get('r1')?.retryCount).toBe(2)
    expect(tracker.diagnose('r1', 10_000)?.stalled).toBe(false)
    expect(tracker.diagnose('r1', 2000 + 121_000)?.stalledReason).toBe('retry-waiting-too-long')
  })

  it('Pi 自动重试事件（run.retry）真实反映 retryCount 与阶段', () => {
    const tracker = new RunProgressTracker()
    tracker.observe(started(), 1000)
    const retry = (
      phase: 'start' | 'end',
      attempt: number,
      extra: Record<string, unknown> = {},
    ): RuntimeEvent =>
      ({
        kind: 'event',
        type: 'run.retry',
        runId: 'r1',
        sessionId: 's1',
        phase,
        attempt,
        ...extra,
      }) as RuntimeEvent
    tracker.observe(retry('start', 1, { maxAttempts: 3, delayMs: 2000, errorMessage: '500' }), 2000)
    expect(tracker.get('r1')).toMatchObject({ retryCount: 1, currentPhase: 'network-retrying' })
    expect(tracker.diagnose('r1', 10_000)?.stalled).toBe(false)
    tracker.observe(retry('end', 1, { success: true }), 2500)
    expect(tracker.get('r1')?.currentPhase).toBe('waiting-first-token')
    tracker.observe(retry('start', 2, { maxAttempts: 3, delayMs: 4000 }), 3000)
    expect(tracker.get('r1')).toMatchObject({ retryCount: 2, currentPhase: 'network-retrying' })
    tracker.observe(delta(), 3500)
    expect(tracker.get('r1')?.currentPhase).toBe('model-streaming')
    expect(tracker.get('r1')?.retryCount).toBe(2)
  })
})
