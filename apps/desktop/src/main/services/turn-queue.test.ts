import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TurnQueueService } from './turn-queue'

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

let dir: string | null = null

function makeQueue(
  options: {
    running?: Set<string>
    missing?: Set<string>
    send?: (sessionId: string, text: string) => Promise<unknown>
  } = {},
) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-turn-queue-'))
  const running = options.running ?? new Set<string>()
  const missing = options.missing ?? new Set<string>()
  const sent: Array<[string, string]> = []
  const send =
    options.send ??
    (async (sessionId: string, text: string) => {
      sent.push([sessionId, text])
      running.add(sessionId)
      return `run-${sent.length}`
    })
  const changed: string[] = []
  const queue = new TurnQueueService({
    file: join(dir, 'turn-queues.json'),
    isRunning: (sessionId) => running.has(sessionId),
    sessionExists: (sessionId) => !missing.has(sessionId),
    send,
    onChanged: (sessionId) => changed.push(sessionId),
  })
  return { queue, sent, running, missing, changed, file: join(dir, 'turn-queues.json') }
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

describe('TurnQueueService（主进程唯一队列与调度者）', () => {
  it('dedupes by real queue state: position follows the actual queue, sent means no longer queued', async () => {
    // 会话正在运行：期间的追加不会触发派发，模拟运行中接收两端追加。
    const { queue, sent, running } = makeQueue({ running: new Set(['s1']) })
    const first = queue.enqueue('s1', '追加一句', 'req-1')
    expect(first).toMatchObject({ position: 1, status: 'queued' })
    // 桌面又追加一条：同一请求重试返回真实位置（2），不是旧位置
    queue.append('s1', '桌面追加')
    expect(queue.enqueue('s1', '追加一句', 'req-1')).toEqual({
      queueId: first.queueId,
      position: 1,
      status: 'queued',
    })
    // 另一请求追加在手机消息之后，位置是 3
    const third = queue.enqueue('s1', '手机第二条', 'req-2')
    expect(third.position).toBe(3)
    expect(queue.snapshot('s1').items.map((item) => item.text)).toEqual(['追加一句', '桌面追加', '手机第二条'])
    expect(sent).toEqual([])

    // 本轮结束成功派发队首（正在发送）：重复请求返回 sending
    running.delete('s1')
    queue.onRunFinished('s1', 'done')
    expect(queue.enqueue('s1', '追加一句', 'req-1')).toEqual({
      queueId: first.queueId,
      position: 1,
      status: 'sending',
    })
    await flush()
    // 发出后离队：重试返回 sent（position 0），不重新入队、也不假称仍在排队
    running.delete('s1')
    expect(queue.enqueue('s1', '追加一句', 'req-1')).toEqual({
      queueId: first.queueId,
      position: 0,
      status: 'sent',
    })
    expect(queue.snapshot('s1').items.map((item) => item.text)).toEqual(['桌面追加', '手机第二条'])
    expect(sent).toEqual([['s1', '追加一句']])
  })

  it('keeps phone appends when the desktop performs incremental operations from its own view', async () => {
    const { queue } = makeQueue()
    // 手机先追加
    const phone = queue.enqueue('s1', '手机消息', 'req-phone')
    // 桌面随后追加、编辑自己那条、移动自己那条、暂停：都按队列项 id 增量作用在真实队列上
    const desktop = queue.append('s1', '桌面前')
    const desktopId = desktop.items.find((item) => item.text === '桌面前')!.id
    queue.append('s1', '桌面后')
    queue.edit('s1', desktopId, '桌面改')
    const afterEdit = queue.snapshot('s1')
    expect(afterEdit.items.map((item) => item.text)).toEqual(['手机消息', '桌面改', '桌面后'])
    queue.move('s1', afterEdit.items[2]!.id, 0)
    queue.setPaused('s1', true)
    // 手机消息仍然在队列里（没有被桌面旧视图覆盖），只是顺序按操作移动
    const snapshot = queue.snapshot('s1')
    expect(snapshot.items.map((item) => item.text)).toEqual(['桌面后', '手机消息', '桌面改'])
    expect(snapshot.items.map((item) => item.id)).toContain(phone.queueId)
    expect(snapshot.paused).toBe(true)
    // 旧的队列项 id 不会误删别的消息
    queue.remove('s1', 'q-missing')
    expect(queue.snapshot('s1').items).toHaveLength(3)
    // 移除桌面项不影响手机项
    queue.remove('s1', desktopId)
    expect(queue.snapshot('s1').items.map((item) => item.text)).toEqual(['桌面后', '手机消息'])
  })

  it('marks a removed / cleared phone item as removed (not sent) so retries do not resurrect it', () => {
    const { queue } = makeQueue()
    const phone = queue.enqueue('s1', '手机消息', 'req-phone')
    queue.remove('s1', phone.queueId)
    expect(queue.snapshot('s1').items).toEqual([])
    // 被移除不是已发出：重试返回 removed，明确区分 sent / removed
    expect(queue.enqueue('s1', '手机消息', 'req-phone')).toEqual({
      queueId: phone.queueId,
      position: 0,
      status: 'removed',
    })
    expect(queue.snapshot('s1').items).toEqual([])
    // 清空队列同理
    const second = queue.enqueue('s1', '再一条', 'req-2')
    queue.clear('s1')
    expect(queue.enqueue('s1', '再一条', 'req-2')).toEqual({
      queueId: second.queueId,
      position: 0,
      status: 'removed',
    })
    // 真实发出的是 sent，两者不混用
    const queued = queue.enqueue('s1', '会发出', 'req-3')
    queue.remove('s1', queued.queueId)
    expect(queue.enqueue('s1', '会发出', 'req-3').status).toBe('removed')
  })

  it('keeps sent, removed and queued as three distinct outcomes across operations', async () => {
    const { queue, sent, running } = makeQueue({ running: new Set(['s1']) })
    const a = queue.enqueue('s1', '第一条', 'req-a')
    const b = queue.enqueue('s1', '第二条', 'req-b')
    queue.remove('s1', b.queueId)
    // 仍在队列：queued（真实位置）
    expect(queue.enqueue('s1', '第一条', 'req-a')).toEqual({
      queueId: a.queueId,
      position: 1,
      status: 'queued',
    })
    // 已被移除：removed
    expect(queue.enqueue('s1', '第二条', 'req-b').status).toBe('removed')
    // 本轮结束后真正发出：sent
    running.delete('s1')
    queue.onRunFinished('s1', 'done')
    expect(queue.enqueue('s1', '第一条', 'req-a')).toEqual({
      queueId: a.queueId,
      position: 1,
      status: 'sending',
    })
    await flush()
    // 真正发出后：sent（与 removed / queued 区分开）
    expect(queue.enqueue('s1', '第一条', 'req-a')).toEqual({
      queueId: a.queueId,
      position: 0,
      status: 'sent',
    })
    expect(sent).toEqual([['s1', '第一条']])
  })

  it('dispatches the head only after a successful turn finishes, one at a time', async () => {
    const { queue, sent, running } = makeQueue({ running: new Set(['s1']) })
    const { queueId } = queue.enqueue('s1', '第一条', 'req-1')
    queue.enqueue('s1', '第二条', 'req-2')
    // 运行中：不派发
    queue.pump('s1')
    expect(sent).toEqual([])
    expect(queue.snapshot('s1').items.map((item) => item.id)).toContain(queueId)

    // 本轮成功结束：派发队首，队列项随即离队（进入 run 由界面跟踪）
    running.delete('s1')
    queue.onRunFinished('s1', 'done')
    await flush()
    expect(sent).toEqual([['s1', '第一条']])
    // 单调度者：run 已开始后不会把第二条也发出去
    queue.pump('s1')
    await flush()
    expect(sent).toEqual([['s1', '第一条']])
    expect(queue.snapshot('s1').items.map((item) => item.text)).toEqual(['第二条'])

    // 下一轮结束后再派发第二条
    running.delete('s1')
    queue.onRunFinished('s1', 'done')
    await flush()
    expect(sent).toEqual([
      ['s1', '第一条'],
      ['s1', '第二条'],
    ])
  })

  it('pauses after a failed or stopped turn and waits for an explicit resume', async () => {
    const { queue, sent } = makeQueue()
    queue.enqueue('s1', '失败后续发', 'req-1')
    queue.onRunFinished('s1', 'failed')
    expect(queue.snapshot('s1').paused).toBe(true)
    expect(queue.hasPending('s1')).toBe(true)
    expect(sent).toEqual([])
    // 继续（空闲且显式带 resume）才派发
    queue.setPaused('s1', false, true)
    await flush()
    expect(sent).toEqual([['s1', '失败后续发']])
  })

  it('pauses without retrying when the send startup fails', async () => {
    const { queue, sent } = makeQueue({
      send: async (sessionId, text) => {
        sent.push([sessionId, text])
        throw new Error('startup failed')
      },
    })
    queue.enqueue('s1', '会失败的一条', 'req-1')
    queue.onRunFinished('s1', 'done')
    await flush()
    expect(sent).toHaveLength(1)
    expect(queue.snapshot('s1').paused).toBe(true)
    // 不自动重试：再 pump 也不会重复发送
    queue.pump('s1')
    await flush()
    expect(sent).toHaveLength(1)
    expect(queue.snapshot('s1').items).toHaveLength(1)
  })

  it('protects the head being sent from edits, moves, removals and clears', async () => {
    let release: (() => void) | undefined
    const sent: string[] = []
    const { queue } = makeQueue({
      send: async (_sessionId, text) => {
        sent.push(text)
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
    })
    const head = queue.enqueue('s1', '正在发', 'req-head')
    queue.enqueue('s1', '后面一条', 'req-2')
    queue.onRunFinished('s1', 'done')
    expect(queue.snapshot('s1').sending).toBe(true)
    // 发送中：队首不可编辑/移动/移除，清空保留队首
    queue.edit('s1', head.queueId, '改掉了')
    queue.move('s1', head.queueId, 1)
    queue.remove('s1', head.queueId)
    queue.clear('s1')
    expect(queue.snapshot('s1').items.map((item) => item.text)).toEqual(['正在发'])
    release?.()
    await flush()
    await flush()
    // 发出成功后队首离队；清空时被清掉的那条记为已离队
    expect(sent).toEqual(['正在发'])
  })

  it('restores persisted queues paused and remembers sent / removed requests across restarts', async () => {
    const { queue, file } = makeQueue()
    const dispatched = queue.enqueue('s1', '已发出', 'req-sent')
    queue.onRunFinished('s1', 'done')
    await flush()
    const removed = queue.enqueue('s1', '被移除的', 'req-removed')
    queue.remove('s1', removed.queueId)
    queue.enqueue('s1', '重启前', 'req-keep')
    queue.append('s1', '桌面项')
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      v: number
      queues: Record<string, unknown>
      records: Array<{ requestId: string; outcome: string }>
    }
    expect(persisted.v).toBe(2)
    expect(Object.keys(persisted.queues)).toEqual(['s1'])
    expect(persisted.records.map((entry) => `${entry.requestId}:${entry.outcome}`).sort()).toEqual([
      'req-removed:removed',
      'req-sent:sent',
    ])

    const restored = new TurnQueueService({
      file,
      isRunning: () => false,
      sessionExists: () => true,
      send: async () => 'run',
    })
    expect(restored.snapshot('s1').paused).toBe(true)
    expect(restored.snapshot('s1').items.map((item) => item.text)).toEqual(['重启前', '桌面项'])
    // 重启后重试已发出的请求：仍是 sent，不重复入队
    expect(restored.enqueue('s1', '已发出', 'req-sent')).toEqual({
      queueId: dispatched.queueId,
      position: 0,
      status: 'sent',
    })
    // 重启后重试已移除的请求：仍是 removed（不是 sent），也不重新入队
    expect(restored.enqueue('s1', '被移除的', 'req-removed')).toEqual({
      queueId: removed.queueId,
      position: 0,
      status: 'removed',
    })
    expect(restored.snapshot('s1').items).toHaveLength(2)
  })

  it('drops queues of deleted sessions and reports paused queues as pending', async () => {
    const { queue, missing } = makeQueue()
    queue.enqueue('s1', '保留', 'req-1')
    queue.enqueue('s2', '删除会话', 'req-2')
    queue.setPaused('s1', true)
    expect(queue.hasPending('s1')).toBe(true)
    expect(queue.hasPending('s2')).toBe(true)
    missing.add('s2')
    expect(queue.list().map((item) => item.sessionId)).toEqual(['s1'])
    expect(queue.snapshot('s2').items).toEqual([])
    expect(queue.hasPending('s2')).toBe(false)
  })

  it('tracks the sending flag while the dispatcher is starting a run', async () => {
    let release: (() => void) | undefined
    const { queue } = makeQueue({
      send: async () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    })
    queue.enqueue('s1', '启动慢', 'req-1')
    queue.onRunFinished('s1', 'done')
    expect(queue.snapshot('s1').sending).toBe(true)
    release?.()
    await flush()
    await flush()
    expect(queue.snapshot('s1').sending).toBe(false)
    expect(queue.snapshot('s1').items).toEqual([])
  })
})
