import { describe, expect, it } from 'vitest'
import { resolveTaskResult } from '@nioma/protocol'
import { foldSessionEvents } from './session-log'
import { RunSnapshotStore } from './run-snapshot'
import { recoverPendingToolCalls } from '../../runtime/pi-transcript'

describe('中断后继续上下文与副作用保护（第十六轮）', () => {
  it('未结束轮次保留原始目标与已确认改动，但不得判定为完成', () => {
    const events = [
      { type: 'session/header', formatVersion: 1, createdAt: 1 },
      { type: 'turn/start', turnId: 'run-1', input: '修复登录页并跑测试', at: 1000 },
      {
        type: 'turn/recovered-change',
        turnId: 'run-1',
        path: '/project/a.ts',
        change: { path: '/project/a.ts', added: 1, removed: 0, diff: '+x' },
        at: 1100,
      },
    ] as never
    const { turns } = foldSessionEvents(events, {})
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      id: 'run-1',
      input: '修复登录页并跑测试',
      status: 'interrupted',
    })
    expect(turns[0]?.changes?.[0]?.path).toBe('/project/a.ts')
    const result = resolveTaskResult({
      status: 'failed',
      text: '运行时异常退出',
      changes: turns[0]?.changes ?? [],
      failureReason: '上次运行异常中断',
    })
    expect(result.kind).toBe('interrupted')
    expect(result.succeeded).toBe(false)
  })

  it('崩溃前已累积的文件改动/步骤可被终态结算读取且不提前删除快照', () => {
    const store = new RunSnapshotStore()
    store.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 })
    store.observe({
      kind: 'event',
      type: 'run.change',
      runId: 'r1',
      sessionId: 's1',
      changes: [{ path: 'a.ts', added: 2, removed: 1, diff: '+a\n-b' }],
    })
    store.observe({
      kind: 'event',
      type: 'run.tool',
      runId: 'r1',
      sessionId: 's1',
      step: { id: 't1', name: 'write', input: {}, status: 'ok', output: 'ok' },
    })
    const snap = store.snapshotOf('r1')
    expect(snap?.changes[0]?.path).toBe('a.ts')
    expect(snap?.steps[0]?.name).toBe('write')
    // 读取不等于消费：后续终态事件仍能清理快照。
    expect(store.snapshotOf('r1')?.changes).toHaveLength(1)
  })

  it('工具执行结果未知时合成 isError 说明且不自动重放（无副作用执行入口）', () => {
    const appended: unknown[] = []
    const manager = {
      buildContextEntries: () => [
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'rm -rf x' } }],
          },
        },
      ],
      appendMessage: (message: unknown) => {
        appended.push(message)
      },
    }
    const recovered = recoverPendingToolCalls(manager as never)
    expect(recovered.syntheticResults).toBe(1)
    expect(appended).toHaveLength(1)
    const message = appended[0] as { role: string; isError: boolean; content: Array<{ text: string }> }
    expect(message.role).toBe('toolResult')
    expect(message.isError).toBe(true)
    expect(message.content[0]?.text).toContain('结果未知')
    expect(message.content[0]?.text).toContain('不会自动重新执行')
  })
})
