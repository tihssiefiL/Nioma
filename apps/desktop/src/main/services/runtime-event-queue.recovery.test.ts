import { setFixtureMode } from '../test-permissions'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from './runtime-event-queue'

function delta(sessionId: string, runId: string, text: string, type: 'text' | 'thinking' = 'text'): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId, seq: 0, delta: { type, text } }
}

function tool(sessionId: string, runId: string, id: string, status: 'running' | 'ok' | 'error' = 'ok'): RuntimeEvent {
  return { kind: 'event', type: 'run.tool', sessionId, runId, step: { id, name: 'read', input: {}, status } }
}

function finished(
  sessionId: string,
  runId: string,
  status: 'done' | 'failed' | 'stopped' = 'done',
): RuntimeEvent {
  return { kind: 'event', type: 'run.finished', sessionId, runId, status }
}

function approval(sessionId: string, runId: string, interactionId: string): RuntimeEvent {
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

function label(event: RuntimeEvent): string {
  if (event.type === 'run.tool') return `tool:${event.step.id}`
  if (event.type === 'run.delta') return `delta:${event.sessionId}:${event.delta.text}`
  if (event.type === 'run.finished') return `finished:${event.sessionId}:${event.status}`
  if (event.type === 'interaction.requested') return `approval:${event.interaction.interactionId}`
  return event.type
}

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-queue-recovery-'))
  tempDirs.push(dir)
  return dir
}

function spoolIn(dir: string): string {
  return join(dir, 'spool', 'events.jsonl')
}

function blockerDir(dir: string): string {
  return join(dir, 'spool')
}

/** 让 spool 目录暂时不可写（目录去掉写权限 + 已有 spool 文件只读），不删除已有数据。 */
function blockDir(path: string): void {
  mkdirSync(path, { recursive: true })
  const file = join(path, 'events.jsonl')
  if (existsSync(file)) setFixtureMode(file, 0o400)
  setFixtureMode(path, 0o500)
}

/** 恢复 spool 目录可写。 */
function unblockDir(path: string): void {
  mkdirSync(path, { recursive: true })
  setFixtureMode(path, 0o700)
  const file = join(path, 'events.jsonl')
  if (existsSync(file)) setFixtureMode(file, 0o600)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('RuntimeEventQueue 异常恢复（Q17–Q28，第十五轮）', () => {
  it('Q17 磁盘不可写后恢复写入：乱序复现场景不再反转', () => {
    const dir = tempDir()
    const blocker = blockerDir(dir)
    const spoolPath = join(blocker, 'events.jsonl')
    blockDir(blocker)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 2 })
    for (let i = 1; i <= 7; i += 1) queue.push(tool('s1', 'r1', `e${i}`))
    // 磁盘不可写阶段：事件落入 memorySpill，但内存有界。
    expect(queue.statsSnapshot().spoolWriteFailures).toBeGreaterThan(0)
    expect(queue.size()).toBeLessThanOrEqual(2)
    // 恢复磁盘写入后继续产生事件。
    unblockDir(blocker)
    for (let i = 8; i <= 10; i += 1) queue.push(tool('s1', 'r1', `e${i}`))
    const events = queue.drain()
    expect(events.map(label)).toEqual(Array.from({ length: 10 }, (_, i) => `tool:e${i + 1}`))
    expect(new Set(events.map((e) => (e.type === 'run.tool' ? e.step.id : ''))).size).toBe(10)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    expect(queue.statsSnapshot().criticalDropped).toBe(0)
  })

  it('Q18 磁盘与内存多次交替回退：顺序完整、无重复、关键事件不丢', () => {
    const dir = tempDir()
    const blocker = blockerDir(dir)
    const spoolPath = join(blocker, 'events.jsonl')
    const queue = new RuntimeEventQueue({ spoolPath, limit: 3, byteLimit: 2048 })
    let pushed = 0
    for (let round = 0; round < 5; round += 1) {
      if (round % 2 === 0) blockDir(blocker)
      else unblockDir(blocker)
      for (let i = 0; i < 6; i += 1) {
        pushed += 1
        queue.push(tool('s1', 'r1', `t${pushed}`))
      }
    }
    // 最后一次恢复可写，再追加一批。
    unblockDir(blocker)
    for (let i = 0; i < 4; i += 1) {
      pushed += 1
      queue.push(tool('s1', 'r1', `t${pushed}`))
    }
    const events = queue.drain()
    expect(events).toHaveLength(pushed)
    expect(events.map(label)).toEqual(Array.from({ length: pushed }, (_, i) => `tool:t${i + 1}`))
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    expect(queue.statsSnapshot().criticalDropped).toBe(0)
    expect(queue.pendingCount()).toBe(0)
    expect(queue.size()).toBe(0)
  })

  it('Q19 spool 读取暂时失败后恢复：失败期间不提前交付更晚事件', async () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 2 })
    for (let i = 1; i <= 5; i += 1) queue.push(tool('s1', 'r1', `d${i}`))
    // 先确认磁盘已写入。
    expect(queue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    // 制造读取失败：spool 路径变成目录（open 成功但 read 抛 EISDIR）。
    const backup = `${spoolPath}.bak`
    renameSync(spoolPath, backup)
    mkdirSync(spoolPath)
    queue.push(tool('s1', 'r1', 'mem-after-fail'))
    const blocked = await queue.pollAsync()
    expect(blocked.events).toHaveLength(0)
    expect(blocked.blocked).toBe(true)
    expect(queue.statsSnapshot().spoolReadFailures).toBeGreaterThan(0)
    // 失败期间诊断可见，且更晚的内存事件没有被提前交付。
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    // 恢复 spool 文件。
    rmSync(spoolPath, { recursive: true, force: true })
    renameSync(backup, spoolPath)
    const recovered = await queue.pollAsync()
    expect(recovered.events.map(label)).toEqual([
      'tool:d1',
      'tool:d2',
      'tool:d3',
      'tool:d4',
      'tool:d5',
    'tool:mem-after-fail',
    ])
  })

  it('Q20 磁盘容量不足模拟：明确降级到内存、顺序与诊断正确', () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({
      spoolPath,
      limit: 2,
      maxSpoolBytes: 2048,
      maxMemorySpillBytes: 256 * 1024,
    })
    for (let i = 1; i <= 60; i += 1) queue.push(tool('s1', 'r1', `c${i}`))
    const stats = queue.statsSnapshot()
    expect(stats.diskCapReached).toBe(true)
    expect(stats.criticalDropped).toBe(0)
    expect(stats.droppedEvents).toBe(0)
    const events = queue.drain()
    expect(events.map(label)).toEqual(Array.from({ length: 60 }, (_, i) => `tool:c${i + 1}`))
    expect(queue.statsSnapshot().memorySpillBytes).toBe(0)
    expect(queue.pendingCount()).toBe(0)
  })

  it('Q21 部分损坏的 JSONL 记录：跳过损坏行、保留有效事件、计数诊断', () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 2 })
    const eventsInput: RuntimeEvent[] = []
    for (let i = 1; i <= 5; i += 1) {
      const event = tool('s1', 'r1', `v${i}`)
      eventsInput.push(event)
      queue.push(event)
    }
    // 强制刷盘（同步模式已写）；追加损坏行与未写完的半行。
    appendFileSync(spoolPath, '{"t":1,"b":"x","o":999,"e":{"broken"\n')
    appendFileSync(spoolPath, '{"t":1,"b":"x","o":1000,"e":')
    // 再推一条内存事件，进入同一 drain 归并。
    queue.push(tool('s1', 'r1', 'v6'))
    const events = queue.drain()
    expect(events.map(label)).toEqual(['tool:v1', 'tool:v2', 'tool:v3', 'tool:v4', 'tool:v5', 'tool:v6'])
    const stats = queue.statsSnapshot()
    expect(stats.corruptSpoolLines + stats.incompleteSpoolLines).toBeGreaterThanOrEqual(1)
    expect(stats.criticalDropped).toBe(0)
    // 恢复后继续工作。
    queue.push(tool('s1', 'r1', 'v7'))
    expect(queue.drain().map(label)).toEqual(['tool:v7'])
  })

  it('Q22 溢出期间出现审批请求：审批位置正确且不丢失', () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 3, byteLimit: 2048 })
    for (let i = 0; i < 8; i += 1) queue.push(delta('s1', 'r1', `pre${i};`))
    queue.push(approval('s1', 'r1', 'ap-1'))
    for (let i = 0; i < 8; i += 1) queue.push(delta('s1', 'r1', `post${i};`))
    queue.push(finished('s1', 'r1', 'done'))
    const events = queue.drain()
    const order = events.map(label)
    const approvalIndex = order.indexOf('approval:ap-1')
    expect(approvalIndex).toBeGreaterThan(0)
    // 审批前只有前置文本，审批后只有后置文本与终态。
    const beforeText = order.slice(0, approvalIndex).filter((v) => v.startsWith('delta:'))
    expect(beforeText.join('')).toContain('pre0;')
    expect(beforeText.join('')).not.toContain('post')
    const after = order.slice(approvalIndex + 1)
    expect(after.some((v) => v.includes('post0;'))).toBe(true)
    expect(after.at(-1)).toBe('finished:s1:done')
    const stitched = events
      .filter((e): e is Extract<RuntimeEvent, { type: 'run.delta' }> => e.type === 'run.delta')
      .map((e) => e.delta.text)
      .join('')
    expect(stitched).toBe(
      Array.from({ length: 8 }, (_, i) => `pre${i};`).join('') +
        Array.from({ length: 8 }, (_, i) => `post${i};`).join(''),
    )
    expect(events.filter((e) => e.type === 'interaction.requested')).toHaveLength(1)
  })

  it('Q23 溢出期间出现取消和 run.finished：终态顺序正确且只出现一次', () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 2, byteLimit: 1024 })
    queue.push(delta('s1', 'r1', 'partial'))
    for (let i = 0; i < 10; i += 1) queue.push(tool('s1', 'r1', `work-${i}`))
    queue.push({ kind: 'event', type: 'run.started', sessionId: 's1', runId: 'r1' } as RuntimeEvent)
    queue.push(finished('s1', 'r1', 'stopped'))
    const events = queue.drain()
    const labels = events.map(label)
    expect(labels.filter((v) => v === 'finished:s1:stopped')).toHaveLength(1)
    expect(labels.at(-1)).toBe('finished:s1:stopped')
    expect(labels).toContain('delta:s1:partial')
    // 工具保持在取消之前。
    const cancelIndex = labels.indexOf('finished:s1:stopped')
    for (let i = 0; i < 10; i += 1) {
      expect(labels.indexOf(`tool:work-${i}`)).toBeLessThan(cancelIndex)
    }
  })

  it('Q24 多个会话同时溢出：会话内严格有序、互不串扰', () => {
    const dir = tempDir()
    const blocker = blockerDir(dir)
    const spoolPath = join(blocker, 'events.jsonl')
    const queue = new RuntimeEventQueue({ spoolPath, limit: 4, byteLimit: 2048 })
    const sessions = ['a', 'b', 'c', 'd']
    let stage = 0
    for (let i = 0; i < 20; i += 1) {
      if (i === 7) {
        blockDir(blocker)
        stage = 1
      }
      if (i === 13) {
        unblockDir(blocker)
        stage = 2
      }
      for (const s of sessions) {
        queue.push(tool(s, `r-${s}`, `${s}-${stage}-${i}`))
        queue.push(delta(s, `r-${s}`, `${s}${i};`))
      }
    }
    const events = queue.drain()
    const stats = queue.statsSnapshot()
    expect(stats.criticalDropped).toBe(0)
    for (const s of sessions) {
      const tools = events.filter((e) => e.sessionId === s && e.type === 'run.tool')
      expect(tools).toHaveLength(20)
      expect(
        tools.map((e) => (e.type === 'run.tool' ? e.step.id : '')),
      ).toEqual(
        Array.from({ length: 20 }, (_, i) => {
          const stageForIndex = i < 7 ? 0 : i < 13 ? 1 : 2
          return `${s}-${stageForIndex}-${i}`
        }),
      )
      const text = events
        .filter((e): e is Extract<RuntimeEvent, { type: 'run.delta' }> => e.sessionId === s && e.type === 'run.delta')
        .map((e) => e.delta.text)
        .join('')
      expect(text).toBe(Array.from({ length: 20 }, (_, i) => `${s}${i};`).join(''))
    }
  })

  it('Q25 多批次 poll/ack：未确认重放同一批次、确认后推进且不重复', async () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 2, writeMode: 'async' })
    for (let i = 1; i <= 3; i += 1) queue.push(tool('s1', 'r1', `b${i}`))
    const first = await queue.pollAsync(undefined, 'client-1')
    expect(first.events.map(label)).toEqual(['tool:b1', 'tool:b2', 'tool:b3'])
    expect(first.batchId).toBeGreaterThan(0)
    // 未确认：重放同一批次（相同 batchId，不提前交付后续事件）。
    queue.push(tool('s1', 'r1', 'b4'))
    const replay = await queue.pollAsync(undefined, 'client-1')
    expect(replay.batchId).toBe(first.batchId)
    expect(replay.replay).toBe(true)
    expect(replay.events.map(label)).toEqual(['tool:b1', 'tool:b2', 'tool:b3'])
    // 确认后推进到下一批。
    const next = await queue.pollAsync(first.batchId, 'client-1')
    expect(next.batchId).toBeGreaterThan(first.batchId)
    expect(next.events.map(label)).toEqual(['tool:b4'])
    const done = await queue.pollAsync(next.batchId, 'client-1')
    expect(done.events).toHaveLength(0)
    const stats = queue.statsSnapshot()
    expect(stats.inflightEvents).toBe(0)
    expect(stats.ackedEvents).toBe(4)
    expect(stats.droppedEvents).toBe(0)
    // 已确认批次不会重复交付。
    const again = await queue.pollAsync(first.batchId, 'client-1')
    expect(again.events).toHaveLength(0)
  })

  it('Q29 页面刷新生命周期切换：旧生命周期迟到确认不误清新生命周期 inflight', async () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 4, writeMode: 'async' })
    queue.push(tool('s1', 'r1', 'old-page-event'))
    const first = await queue.pollAsync(undefined, 'client-old')
    expect(first.events.map(label)).toEqual(['tool:old-page-event'])
    // 旧页面刷新：新生命周期首次（无 ack）轮询，旧 inflight 作废并计数。
    queue.push(tool('s1', 'r1', 'new-page-event'))
    const fresh = await queue.pollAsync(undefined, 'client-new')
    expect(fresh.events.map(label)).toEqual(['tool:new-page-event'])
    expect(fresh.batchId).not.toBe(first.batchId)
    expect(queue.statsSnapshot().staleInflightDiscarded).toBe(1)
    // 旧页面迟到确认（仍带旧 batchId）：必须被忽略，不能确认新页面批次。
    const late = await queue.pollAsync(first.batchId, 'client-old')
    expect(late.staleClient).toBe(true)
    expect(late.events).toHaveLength(0)
    expect(queue.statsSnapshot().ackedEvents).toBe(0)
    expect(queue.statsSnapshot().inflightEvents).toBe(1)
    // 新页面确认自己的批次后正常推进。
    const acked = await queue.pollAsync(fresh.batchId, 'client-new')
    expect(acked.events).toHaveLength(0)
    expect(queue.statsSnapshot().ackedEvents).toBe(1)
    expect(queue.statsSnapshot().inflightEvents).toBe(0)
  })

  it('Q26 Renderer 暂停消费后恢复：积压完整、顺序正确、资源释放', async () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const queue = new RuntimeEventQueue({ spoolPath, limit: 8, byteLimit: 4096, writeMode: 'async' })
    // Renderer 暂停（不 poll）：大量生产触发真实磁盘溢出。
    for (let i = 0; i < 120; i += 1) {
      queue.push(tool('s1', 'r1', `p${i}`))
      if (i % 10 === 0) queue.push(delta('s1', 'r1', `chunk${i};`))
    }
    const before = queue.statsSnapshot()
    expect(before.spilledEvents).toBeGreaterThan(0)
    expect(before.droppedEvents).toBe(0)
    expect(queue.size()).toBeLessThanOrEqual(8)
    // 恢复消费。
    const first = await queue.pollAsync(undefined, 'client-resume')
    const collected = [...first.events]
    let ack = first.batchId
    for (let guard = 0; guard < 10; guard += 1) {
      const next = await queue.pollAsync(ack, 'client-resume')
      if (next.events.length === 0) break
      collected.push(...next.events)
      ack = next.batchId
    }
    const tools = collected.filter((e) => e.type === 'run.tool')
    expect(tools).toHaveLength(120)
    expect(tools[0]?.type === 'run.tool' && tools[0].step.id).toBe('p0')
    expect(tools[119]?.type === 'run.tool' && tools[119].step.id).toBe('p119')
    const text = collected
      .filter((e): e is Extract<RuntimeEvent, { type: 'run.delta' }> => e.type === 'run.delta')
      .map((e) => e.delta.text)
      .join('')
    expect(text).toBe(Array.from({ length: 12 }, (_, i) => `chunk${i * 10};`).join(''))
    expect(queue.pendingCount()).toBe(0)
    expect(queue.statsSnapshot().inflightEvents).toBe(0)
  })

  it('Q27 异常退出后旧 spool 恢复或安全清理：跨进程 bootId 不误投递', () => {
    const dir = tempDir()
    const spoolPath = spoolIn(dir)
    const oldQueue = new RuntimeEventQueue({ spoolPath, limit: 2, bootId: 'boot-old' })
    for (let i = 1; i <= 5; i += 1) oldQueue.push(tool('s1', 'r1', `old${i}`))
    expect(oldQueue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    // 新进程（不同 bootId）：同 spool 文件里的旧事件不投递，安全清理并计数。
    const newQueue = new RuntimeEventQueue({ spoolPath, limit: 10, bootId: 'boot-new' })
    newQueue.purgeStaleSpool()
    expect(newQueue.drain()).toHaveLength(0)
    expect(newQueue.statsSnapshot().staleSpoolEvents).toBeGreaterThan(0)
    // 清理后新事件正常。
    newQueue.push(tool('s1', 'r2', 'fresh'))
    expect(newQueue.drain().map(label)).toEqual(['tool:fresh'])
    // 同进程重建队列（同 bootId）仍可恢复 spool 中未消费事件。
    const sameBoot = new RuntimeEventQueue({ spoolPath, limit: 2, bootId: 'boot-same' })
    for (let i = 0; i < 5; i += 1) sameBoot.push(tool('s1', 'r3', `same${i}`))
    const reopened = new RuntimeEventQueue({ spoolPath, limit: 2, bootId: 'boot-same' })
    expect(reopened.purgeStaleSpool).toBeTypeOf('function')
    reopened.purgeStaleSpool()
    const recovered = reopened.drain().map(label)
    // 崩溃时仍在内存里的最新事件由会话日志/run.snapshot 恢复；spool 中已落盘的按序恢复。
    expect(recovered.length).toBeGreaterThanOrEqual(4)
    expect(recovered[0]).toBe('tool:same0')
    const indices = recovered.map((v) => Number(v.replace('tool:same', '')))
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
    expect(new Set(indices).size).toBe(indices.length)
  })

  it('Q28 超大事件与大量小事件混合：切分与归并后顺序完整、内存有界', async () => {
    const dir = tempDir()
    const blocker = blockerDir(dir)
    const spoolPath = join(blocker, 'events.jsonl')
    const queue = new RuntimeEventQueue({
      spoolPath,
      limit: 6,
      byteLimit: 2048,
      writeMode: 'async',
    })
    queue.push(delta('s1', 'r1', 'head:'))
    for (let i = 0; i < 100; i += 1) queue.push(delta('s2', 'r2', `m${i},`))
    blockDir(blocker)
    for (let i = 0; i < 20; i += 1) queue.push(tool('s2', 'r2', `mid${i}`))
    unblockDir(blocker)
    const big = '大'.repeat(600 * 1024)
    queue.push(delta('s1', 'r1', big))
    queue.push(tool('s1', 'r1', 'after-big'))
    queue.push(delta('s1', 'r1', ':tail'))
    const events = await queue.drainAsync()
    const s1Text = events
      .filter((e): e is Extract<RuntimeEvent, { type: 'run.delta' }> => e.sessionId === 's1' && e.type === 'run.delta')
      .map((e) => e.delta.text)
      .join('')
    expect(s1Text).toBe(`head:${big}:tail`)
    const labels = events.map(label)
    expect(labels.indexOf('tool:after-big')).toBeGreaterThan(-1)
    expect(labels.indexOf('tool:mid19')).toBeGreaterThan(-1)
    expect(labels.filter((v) => v === 'tool:after-big')).toHaveLength(1)
    const s2Text = events
      .filter((e): e is Extract<RuntimeEvent, { type: 'run.delta' }> => e.sessionId === 's2' && e.type === 'run.delta')
      .map((e) => e.delta.text)
      .join('')
    expect(s2Text).toBe(Array.from({ length: 100 }, (_, i) => `m${i},`).join(''))
    const stats = queue.statsSnapshot()
    expect(stats.droppedEvents).toBe(0)
    expect(stats.criticalDropped).toBe(0)
    expect(stats.peakBytes).toBeLessThanOrEqual(2048)
  })
})
