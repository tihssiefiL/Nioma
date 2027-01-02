import { describe, expect, it } from 'vitest'
import type { TurnRecord } from '@nioma/protocol'
import { buildChangeHistory } from './change-history'

function turn(id: string, changes: TurnRecord['changes'] = []): TurnRecord {
  return {
    id,
    input: `输入 ${id}`,
    text: '很长的正文'.repeat(100),
    status: 'done',
    attachments: [],
    changes,
    steps: [{ id: 's1', name: 'bash', input: {}, status: 'ok', output: '大输出'.repeat(100) }],
    startedAt: 10,
    finishedAt: 20,
  }
}

describe('buildChangeHistory（O12 改动历史 IPC 裁剪）', () => {
  it('只返回 id/input/status/时间/changes，过滤无改动的轮次并标记隐藏分支', () => {
    const change = { path: '/p/a.txt', added: 1, removed: 0, diff: '+a' }
    const entries = buildChangeHistory(
      [turn('t1', [change]), turn('t2'), turn('t3', [change])],
      new Set(['t3']),
    )
    expect(entries.map((entry) => [entry.turn.id, entry.hidden])).toEqual([
      ['t1', true],
      ['t3', false],
    ])
    const entry = entries[0]!
    expect(entry.turn).toEqual({
      id: 't1',
      input: '输入 t1',
      status: 'done',
      startedAt: 10,
      finishedAt: 20,
      changes: [change],
    })
    // 不携带正文/工具步骤等大字段。
    expect('text' in entry.turn).toBe(false)
    expect('steps' in entry.turn).toBe(false)
    expect('attachments' in entry.turn).toBe(false)
    // changes 引用保持只读语义（不复制 diff 内容），且不影响入参。
    expect(entry.turn.changes[0]).toBe(change)
  })
})
