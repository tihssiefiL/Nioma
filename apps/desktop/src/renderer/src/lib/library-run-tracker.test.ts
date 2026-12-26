import { afterEach, describe, expect, it, vi } from 'vitest'
import { finishStatusForTurn, resetLibraryRunTracker, settleLibraryRun, trackLibraryRun } from './library-run-tracker'

afterEach(() => {
  resetLibraryRunTracker()
  delete (globalThis as { window?: unknown }).window
})

function installBridge() {
  const finishRun = vi.fn(async () => ({}))
  ;(globalThis as { window?: unknown }).window = { nioma: { library: { finishRun } } }
  return { finishRun }
}

describe('library run tracker', () => {
  it('writes the turn outcome back once for a tracked task run', async () => {
    const { finishRun } = installBridge()
    trackLibraryRun({ projectId: 'p1', taskId: 't1', runId: 'run-1', sessionId: 's2', turnId: 'turn-9' })

    await settleLibraryRun({ sessionId: 's2', runId: 'turn-9', status: 'done' })
    expect(finishRun).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 't1',
      runId: 'run-1',
      status: 'finished',
      sessionId: 's2',
    })

    // 同一轮再收到结束事件不会重复写回
    await settleLibraryRun({ sessionId: 's2', runId: 'turn-9', status: 'failed' })
    expect(finishRun).toHaveBeenCalledTimes(1)
  })

  it('ignores turns that were not started from the task library', async () => {
    const { finishRun } = installBridge()
    trackLibraryRun({ projectId: 'p1', taskId: 't1', runId: 'run-1', sessionId: 's2', turnId: 'turn-9' })
    await settleLibraryRun({ sessionId: 'other', runId: 'turn-9', status: 'done' })
    expect(finishRun).not.toHaveBeenCalled()
  })

  it('maps turn statuses to task run statuses', () => {
    expect(finishStatusForTurn('done')).toBe('finished')
    expect(finishStatusForTurn('failed')).toBe('failed')
    expect(finishStatusForTurn('stopped')).toBe('cancelled')
  })

  it('still consumes the tracked entry when the write fails', async () => {
    const finishRun = vi.fn(async () => {
      throw new Error('boom')
    })
    ;(globalThis as { window?: unknown }).window = { nioma: { library: { finishRun } } }
    trackLibraryRun({ projectId: 'p1', taskId: 't1', runId: 'run-1', sessionId: 's2', turnId: 'turn-9' })
    await settleLibraryRun({ sessionId: 's2', runId: 'turn-9', status: 'failed' })
    await settleLibraryRun({ sessionId: 's2', runId: 'turn-9', status: 'failed' })
    expect(finishRun).toHaveBeenCalledTimes(1)
  })
})
