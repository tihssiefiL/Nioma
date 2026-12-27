import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from './runtime-event-queue'

function delta(
  sessionId: string,
  runId: string,
  text: string,
  type: 'text' | 'thinking' = 'text',
  seq = 0,
): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId, seq, delta: { type, text } }
}

function tool(
  sessionId: string,
  runId: string,
  id: string,
  status: 'running' | 'ok' | 'error' = 'running',
  name = 'read',
): RuntimeEvent {
  return { kind: 'event', type: 'run.tool', sessionId, runId, step: { id, name, input: {}, status } }
}

function finished(
  sessionId: string,
  runId: string,
  status: 'done' | 'failed' | 'stopped' = 'done',
  text?: string,
): RuntimeEvent {
  return { kind: 'event', type: 'run.finished', sessionId, runId, status, ...(text === undefined ? {} : { text }) }
}

function interaction(
  sessionId: string,
  runId: string,
  interactionId: string,
): RuntimeEvent {
  return {
    kind: 'event',
    type: 'interaction.requested',
    sessionId,
    runId,
    interaction: {
      interactionId,
      kind: 'approval',
      approval: {
        sessionId,
        runId,
        tool: 'bash',
        summary: '测试审批',
        input: {},
        risk: 'write',
        createdAt: 1,
        expiresAt: 2,
      } as never,
    },
  }
}

/** 还原某个会话的文本增量拼接（只取 text 类型 delta）。 */
function sessionText(events: RuntimeEvent[], sessionId: string, runId?: string): string {
  let text = ''
  for (const event of events) {
    if (event.type !== 'run.delta' || event.sessionId !== sessionId) continue
    if (runId && event.runId !== runId) continue
    if (event.delta.type === 'text') text += event.delta.text
  }
  return text
}

function sessionOrder(events: RuntimeEvent[], sessionId: string): string[] {
  return events
    .filter((event) => event.sessionId === sessionId)
    .map((event) => {
      if (event.type === 'run.delta') return `delta:${event.runId}:${event.delta.type}:${event.delta.text}`
      if (event.type === 'run.tool') return `tool:${event.runId}:${event.step.id}:${event.step.status}`
      if (event.type === 'run.finished') return `finished:${event.runId}:${event.status}`
      if (event.type === 'interaction.requested') return `interaction:${event.interaction.interactionId}`
      return `${event.type}:${'runId' in event ? event.runId : ''}`
    })
}

const tempDirs: string[] = []
function tempSpool(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-event-queue-'))
  tempDirs.push(dir)
  return { dir, path: join(dir, 'spool', 'events.jsonl') }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('RuntimeEventQueue 可靠性（Q1–Q16）', () => {
  it('Q1 单会话连续 10000 个增量：合并为 1 条、内容完整、零丢失', () => {
    const queue = new RuntimeEventQueue()
    const expected: string[] = []
    for (let i = 0; i < 10000; i += 1) {
      const text = `c${i}-`
      expected.push(text)
      queue.push(delta('s1', 'r1', text, 'text', i))
    }
    const events = queue.drain()
    expect(events).toHaveLength(1)
    expect(sessionText(events, 's1')).toBe(expected.join(''))
    const stats = queue.statsSnapshot()
    expect(stats.inputEvents).toBe(10000)
    expect(stats.mergedEvents).toBe(9999)
    expect(stats.droppedEvents).toBe(0)
    expect(stats.criticalDropped).toBe(0)
  })

  it('Q2 两个会话交替 10000 个增量：不溢出、不丢字、不串会话', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 50 })
    const expected = { a: [] as string[], b: [] as string[] }
    for (let i = 0; i < 5000; i += 1) {
      const ta = `a${i},`
      const tb = `b${i},`
      expected.a.push(ta)
      expected.b.push(tb)
      queue.push(delta('sa', 'ra', ta, 'text', i))
      queue.push(delta('sb', 'rb', tb, 'text', i))
    }
    const events = queue.drain()
    expect(sessionText(events, 'sa')).toBe(expected.a.join(''))
    expect(sessionText(events, 'sb')).toBe(expected.b.join(''))
    const stats = queue.statsSnapshot()
    expect(stats.inputEvents).toBe(10000)
    expect(stats.droppedEvents).toBe(0)
    expect(stats.mergedEvents).toBe(9998)
    // 主进程内存队列不超过上限，溢出的事件通过 spool 完整回放。
    expect(stats.peakEntries).toBeLessThanOrEqual(50)
  })

  it('Q3 四个会话交替高频输出：各自完整、顺序正确、内存有界', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 40, byteLimit: 64 * 1024 })
    const sessions = ['s1', 's2', 's3', 's4']
    const expected = new Map(sessions.map((id) => [id, '']))
    for (let i = 0; i < 2500; i += 1) {
      for (const id of sessions) {
        const text = `${id}:${i};`
        expected.set(id, (expected.get(id) ?? '') + text)
        queue.push(delta(id, `r-${id}`, text, 'text', i))
      }
    }
    const events = queue.drain()
    for (const id of sessions) expect(sessionText(events, id)).toBe(expected.get(id))
    expect(queue.statsSnapshot().peakEntries).toBeLessThanOrEqual(40)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
  })

  it('Q4 八个会话并发压力（含关键事件）', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 80, byteLimit: 96 * 1024 })
    const sessions = Array.from({ length: 8 }, (_, i) => `s${i}`)
    const expected = new Map(sessions.map((id) => [id, '']))
    for (let i = 0; i < 1500; i += 1) {
      for (const id of sessions) {
        const text = `${id}-${i}|`
        expected.set(id, (expected.get(id) ?? '') + text)
        queue.push(delta(id, `r-${id}`, text, 'text', i))
        if (i % 500 === 0) queue.push(tool(id, `r-${id}`, `t-${i}`, 'running'))
      }
    }
    for (const id of sessions) queue.push(finished(id, `r-${id}`, 'done', expected.get(id)))
    const events = queue.drain()
    for (const id of sessions) {
      expect(sessionText(events, id)).toBe(expected.get(id))
      expect(events.some((e) => e.type === 'run.finished' && e.sessionId === id)).toBe(true)
      expect(events.filter((e) => e.type === 'run.tool' && e.sessionId === id)).toHaveLength(3)
    }
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    expect(queue.statsSnapshot().peakEntries).toBeLessThanOrEqual(80)
  })

  it('Q5 文本与 thinking 交替：不混淆、顺序一致', () => {
    const queue = new RuntimeEventQueue()
    queue.push(delta('s1', 'r1', 'T1'))
    queue.push(delta('s1', 'r1', 'K1', 'thinking'))
    queue.push(delta('s1', 'r1', 'T2'))
    queue.push(delta('s1', 'r1', 'T3'))
    queue.push(delta('s1', 'r1', 'K2', 'thinking'))
    const events = queue.drain()
    expect(sessionOrder(events, 's1')).toEqual([
      'delta:r1:text:T1',
      'delta:r1:thinking:K1',
      'delta:r1:text:T2T3',
      'delta:r1:thinking:K2',
    ])
  })

  it('Q6 增量之间穿插工具开始和结束：工具是顺序边界，前后文本不跨边界拼接', () => {
    const queue = new RuntimeEventQueue()
    queue.push(delta('s1', 'r1', 'before'))
    queue.push(tool('s1', 'r1', 'tool-1', 'running'))
    queue.push(delta('s1', 'r1', 'middle'))
    queue.push(tool('s1', 'r1', 'tool-1', 'ok'))
    queue.push(delta('s1', 'r1', 'after'))
    const events = queue.drain()
    expect(sessionOrder(events, 's1')).toEqual([
      'delta:r1:text:before',
      'tool:r1:tool-1:running',
      'delta:r1:text:middle',
      'tool:r1:tool-1:ok',
      'delta:r1:text:after',
    ])
  })

  it('Q7 输出期间出现审批请求：审批不丢失、位置与后续增量顺序正确', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 10 })
    const huge = 'x'.repeat(500)
    for (let i = 0; i < 30; i += 1) queue.push(delta('s1', 'r1', huge))
    queue.push(interaction('s1', 'r1', 'ia-1'))
    queue.push(delta('s1', 'r1', 'post'))
    queue.push(finished('s1', 'r1', 'done'))
    const events = queue.drain()
    const order = sessionOrder(events, 's1')
    expect(order.at(-3)).toBe('interaction:ia-1')
    expect(order.at(-2)).toBe(`delta:r1:text:post`)
    expect(order.at(-1)).toBe('finished:r1:done')
    expect(sessionText(events, 's1', 'r1')).toBe(`${huge.repeat(30)}post`)
  })

  it('Q8 输出期间取消：stopped 终态保留，取消后没有错误完成状态', () => {
    const queue = new RuntimeEventQueue()
    queue.push(delta('s1', 'r1', 'partial'))
    queue.push(finished('s1', 'r1', 'stopped'))
    const events = queue.drain()
    expect(sessionOrder(events, 's1')).toEqual(['delta:r1:text:partial', 'finished:r1:stopped'])
    const ending = events.find((e) => e.type === 'run.finished')
    expect(ending?.type === 'run.finished' && ending.status).toBe('stopped')
  })

  it('Q9 输出期间模型错误：错误终态与关键信息不丢失', () => {
    const queue = new RuntimeEventQueue()
    queue.push(delta('s1', 'r1', 'a'))
    queue.push({
      kind: 'event',
      type: 'context.compacted',
      sessionId: 's1',
      runId: 'r1',
      ok: false,
      error: 'provider down',
    })
    queue.push(finished('s1', 'r1', 'failed'))
    const events = queue.drain()
    expect(sessionOrder(events, 's1')).toEqual([
      'delta:r1:text:a',
      'context.compacted:r1',
      'finished:r1:failed',
    ])
  })

  it('Q10 停止消费一段时间后恢复：事件全部保留、顺序完整（落盘恢复）', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 5, byteLimit: 8 * 1024 })
    for (let i = 0; i < 500; i += 1) {
      queue.push(delta('s1', 'r1', `chunk-${i};`))
      if (i % 100 === 0) queue.push(tool('s1', 'r1', `t${i}`, 'running'))
    }
    // 长时间没有 drain：内存有界，事件在 spool 中。
    expect(queue.size()).toBeLessThanOrEqual(5)
    expect(queue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    const events = queue.drain()
    expect(events.some((e) => e.type === 'run.tool')).toBe(true)
    const expected = Array.from({ length: 500 }, (_, i) => `chunk-${i};`).join('')
    expect(sessionText(events, 's1')).toBe(expected)
    // 完整的工具顺序
    expect(events.filter((e) => e.type === 'run.tool').map((e) => (e.type === 'run.tool' ? e.step.id : ''))).toEqual([
      't0',
      't100',
      't200',
      't300',
      't400',
    ])
  })

  it('Q11 达到高水位：内存条目不超过上限，溢出内容完整回放且零丢失', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 500, byteLimit: 1024 * 1024 })
    for (let i = 0; i < 1000; i += 1) {
      queue.push(tool('s1', 'r1', `t-${i}`, 'ok'))
      expect(queue.size()).toBeLessThanOrEqual(500)
    }
    expect(queue.size()).toBeLessThanOrEqual(500)
    const stats = queue.statsSnapshot()
    expect(stats.spilledEvents).toBeGreaterThan(0)
    expect(stats.peakEntries).toBeLessThanOrEqual(500)
    const events = queue.drain()
    expect(events).toHaveLength(1000)
    expect(events.map((e) => (e.type === 'run.tool' ? e.step.id : ''))).toEqual(
      Array.from({ length: 1000 }, (_, i) => `t-${i}`),
    )
    expect(stats.droppedEvents).toBe(0)
  })

  it('Q12 关键事件数量超过旧上限 2000：零丢失、顺序完整、磁盘 spool 生效', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 200, byteLimit: 256 * 1024 })
    for (let i = 0; i < 3000; i += 1) {
      queue.push(tool('s1', 'r1', `tool-${i}`, 'ok'))
    }
    const stats = queue.statsSnapshot()
    expect(stats.criticalInput).toBe(3000)
    expect(stats.criticalSpilled).toBeGreaterThan(0)
    expect(stats.criticalDropped).toBe(0)
    expect(stats.droppedEvents).toBe(0)
    const events = queue.drain()
    const drainedStats = queue.statsSnapshot()
    expect(events).toHaveLength(3000)
    expect(drainedStats.criticalOutput).toBe(3000)
    expect(events[0]?.type === 'run.tool' && events[0].step.id).toBe('tool-0')
    expect(events[2999]?.type === 'run.tool' && events[2999].step.id).toBe('tool-2999')
  })

  it('Q13 多个运行同时结束与交错增量：每个 run 的终态和文本都完整', () => {
    const queue = new RuntimeEventQueue()
    const runs = [
      { s: 's1', r: 'r1' },
      { s: 's2', r: 'r2' },
      { s: 's1', r: 'r3' },
      { s: 's3', r: 'r4' },
    ]
    for (const run of runs) queue.push(delta(run.s, run.r, `start-${run.r};`))
    for (const run of runs) queue.push(delta(run.s, run.r, `end-${run.r};`))
    for (const run of runs) queue.push(finished(run.s, run.r, 'done'))
    const events = queue.drain()
    for (const run of runs) {
      expect(sessionText(events, run.s, run.r)).toBe(`start-${run.r};end-${run.r};`)
      expect(
        events.some((e) => e.type === 'run.finished' && e.sessionId === run.s && e.runId === run.r),
      ).toBe(true)
    }
    // 同一会话内不同 run 的顺序：r1 的所有事件先于 r3 的增量（r3 的 delta 在最后）。
    const s1 = sessionOrder(events, 's1')
    expect(s1.indexOf('delta:r1:text:start-r1;')).toBeGreaterThan(-1)
    expect(s1.indexOf('delta:r3:text:start-r3;')).toBeGreaterThan(s1.indexOf('delta:r1:text:start-r1;'))
    expect(s1.indexOf('finished:r1:done')).toBeGreaterThan(s1.indexOf('delta:r1:text:end-r1;'))
    expect(s1.indexOf('finished:r3:done')).toBeGreaterThan(s1.indexOf('finished:r1:done'))
  })

  it('Q14 spool 跨队列实例恢复（窗口关闭/重开、进程重启）', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 4 })
    for (let i = 0; i < 12; i += 1) queue.push(tool('s1', 'r1', `persist-${i}`, 'ok'))
    expect(queue.size()).toBeLessThanOrEqual(4)
    // 窗口关闭/重开（主进程继续运行）：未消费事件仍在队列与 spool 中，重开后一次取全。
    const events = queue.drain()
    const ids = events.map((e) => (e.type === 'run.tool' ? e.step.id : ''))
    expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => `persist-${i}`))
    // 主进程重启场景：spool 文件里的事件仍可被新队列读回（内存中未落盘的部分由 run.snapshot 恢复）。
    const crashQueue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 4 })
    for (let i = 0; i < 12; i += 1) crashQueue.push(tool('s1', 'r1', `crash-${i}`, 'ok'))
    const reopened = new RuntimeEventQueue({ spoolPath: spool.path, limit: 4 })
    const recovered = reopened.drain().map((e) => (e.type === 'run.tool' ? e.step.id : ''))
    expect(recovered.length).toBeGreaterThanOrEqual(8)
    expect(recovered[0]).toBe('crash-0')
  })

  it('Q15 消费确认后不会重复返回同一批事件', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 4 })
    queue.push(delta('s1', 'r1', 'a'))
    queue.push(tool('s1', 'r1', 't1', 'ok'))
    const first = queue.drain()
    expect(first.length).toBeGreaterThan(0)
    expect(queue.drain()).toHaveLength(0)
    expect(queue.size()).toBe(0)
  })

  it('Q16 单个超大增量与大量小增量混合：切分后仍按顺序无损拼接', () => {
    const spool = tempSpool()
    const queue = new RuntimeEventQueue({ spoolPath: spool.path, limit: 30, byteLimit: 128 * 1024 })
    const big = '大'.repeat(700 * 1024)
    queue.push(delta('s1', 'r1', 'head:'))
    for (let i = 0; i < 200; i += 1) queue.push(delta('s2', 'r2', `m${i},`))
    queue.push(delta('s1', 'r1', big))
    queue.push(tool('s1', 'r1', 'after-big', 'ok'))
    queue.push(delta('s1', 'r1', ':tail'))
    const events = queue.drain()
    expect(sessionText(events, 's1')).toBe(`head:${big}:tail`)
    const order = sessionOrder(events, 's1')
    const toolIndex = order.indexOf('tool:r1:after-big:ok')
    expect(toolIndex).toBeGreaterThan(-1)
    // tail 必须在 tool 之后
    expect(order.findIndex((item) => item.startsWith('delta:r1:text::tail'))).toBeGreaterThan(toolIndex)
    expect(sessionText(events, 's2')).toBe(Array.from({ length: 200 }, (_, i) => `m${i},`).join(''))
    expect(queue.statsSnapshot().peakBytes).toBeLessThanOrEqual(128 * 1024)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
  })

  it('run.usage 快照只保留最新值，不被当作丢失事件', () => {
    const queue = new RuntimeEventQueue()
    const usage = (total: number): RuntimeEvent => ({
      kind: 'event',
      type: 'run.usage',
      sessionId: 's1',
      runId: 'r1',
      usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
    })
    queue.push(usage(1))
    queue.push(usage(2))
    queue.push(usage(3))
    const events = queue.drain()
    expect(events).toHaveLength(1)
    const only = events[0]
    expect(only?.type === 'run.usage' && only.usage.total).toBe(3)
    expect(queue.statsSnapshot().replacedSnapshots).toBe(2)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
  })
})
