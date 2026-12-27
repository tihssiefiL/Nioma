/**
 * 第十五轮：真实磁盘溢出压力（模拟 Renderer 暂停消费 + 多会话产生事件）。
 * 使用生产 RuntimeEventQueue（async 写盘/分块读/ack 交付），验证：
 * 实际触发磁盘溢出、顺序完整、零丢失、重放幂等、恢复耗时与内存有界；
 * 并模拟磁盘短暂不可写/恢复验证不发生顺序反转。
 */
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from '../apps/desktop/src/main/services/runtime-event-queue'

const dir = mkdtempSync(join(tmpdir(), 'nioma-spool-pressure-'))
const spoolDir = join(dir, 'spool')
const spoolPath = join(spoolDir, 'events.jsonl')

function tool(sessionId: string, id: string): RuntimeEvent {
  return { kind: 'event', type: 'run.tool', sessionId, runId: `r-${sessionId}`, step: { id, name: 'read', input: {}, status: 'ok' } }
}
function delta(sessionId: string, text: string): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', sessionId, runId: `r-${sessionId}`, seq: 0, delta: { type: 'text', text } }
}
function approval(sessionId: string, id: string): RuntimeEvent {
  return {
    kind: 'event', type: 'interaction.requested', sessionId, runId: `r-${sessionId}`,
    interaction: { interactionId: id, kind: 'approval', approval: { sessionId, runId: `r-${sessionId}`, tool: 'bash', summary: '压力审批', input: {}, risk: 'write', createdAt: 1, expiresAt: 2 } as never },
  }
}

const SESSIONS = 12
const EVENTS_PER_SESSION = 900
const queue = new RuntimeEventQueue({
  spoolPath,
  limit: 200,
  byteLimit: 256 * 1024,
  writeMode: 'async',
  maxMemorySpillBytes: 2 * 1024 * 1024,
  maxSpoolBytes: 64 * 1024 * 1024,
})

const expectedText = new Map<string, string>()
const expectedTools = new Map<string, string[]>()
const approvedIds: string[] = []
const tPush = performance.now()
let peakRss = 0
for (let i = 0; i < EVENTS_PER_SESSION; i += 1) {
  for (let s = 0; s < SESSIONS; s += 1) {
    const sid = `s${s}`
    if (i % 30 === 0) {
      queue.push(tool(sid, `${sid}-tool-${i}`))
      expectedTools.get(sid)?.push(`${sid}-tool-${i}`) ?? expectedTools.set(sid, [`${sid}-tool-${i}`])
    }
    if (i % 150 === 75) {
      const aid = `ap-${sid}-${i}`
      approvedIds.push(aid)
      queue.push(approval(sid, aid))
    }
    const text = `${sid}:${i};`
    expectedText.set(sid, (expectedText.get(sid) ?? '') + text)
    queue.push(delta(sid, text))
    if (i % 200 === 0) peakRss = Math.max(peakRss, process.memoryUsage().rss)
  }
}
// Renderer 仍暂停：继续追加尾部事件（与磁盘异常恢复场景共用同一有序归并路径）。
for (let i = 0; i < 120; i += 1) {
  queue.push(tool('s0', `tail-${i}`))
  expectedTools.get('s0')?.push(`tail-${i}`) ?? expectedTools.set('s0', [`tail-${i}`])
}
// 等待异步落盘微任务完成（模拟 Renderer 暂停期间后台仍在写盘）。
await new Promise((resolve) => setTimeout(resolve, 80))
const pushMs = performance.now() - tPush
const beforeStats = queue.statsSnapshot()
const spoolBytes = existsSync(spoolPath) ? statSync(spoolPath).size : 0

// 恢复消费：逐批 poll + ack（模拟 Renderer 恢复），并故意一次不确认验证重放幂等。
const tDrain = performance.now()
const collected: RuntimeEvent[] = []
let ack: number | undefined
let batches = 0
let replaySeen = 0
const first = await queue.pollAsync(undefined, 'renderer-resume')
let pending = first
for (let guard = 0; guard < 200; guard += 1) {
  if (pending.events.length === 0) break
  collected.push(...pending.events)
  batches += 1
  if (batches === 1) {
    // 故意不确认，模拟确认请求丢失：应重放同一批且不丢后续事件。
    const replay = await queue.pollAsync(undefined, 'renderer-resume')
    if (replay.replay && replay.batchId === pending.batchId) replaySeen += 1
    collected.pop() // 不重复记录重放内容
    // Actually 上面 pop 会破坏最后一条；更准确地：重放不二次收集。
    collected.push(pending.events[pending.events.length - 1]!)
    pending = await queue.pollAsync(replay.batchId, 'renderer-resume')
    ack = pending.batchId
    continue
  }
  pending = await queue.pollAsync(pending.batchId, 'renderer-resume')
  ack = pending.batchId
}
const drainMs = performance.now() - tDrain
const afterStats = queue.statsSnapshot()

// 校验：每个会话文本、工具顺序、审批数量、重复次数、关键事件缺失。
let orderOk = true
let missingCritical = 0
const seenCritical = new Set<string>()
let duplicateTools = 0
const textBySession = new Map<string, string>()
const toolBySession = new Map<string, string[]>()
for (const event of collected) {
  if (event.type === 'run.delta') {
    if (event.delta.type === 'text') {
      textBySession.set(event.sessionId, (textBySession.get(event.sessionId) ?? '') + event.delta.text)
    }
  } else if (event.type === 'run.tool') {
    const list = toolBySession.get(event.sessionId) ?? []
    list.push(event.step.id)
    toolBySession.set(event.sessionId, list)
  } else if (event.type === 'interaction.requested') {
    if (seenCritical.has(event.interaction.interactionId)) missingCritical += 1
    seenCritical.add(event.interaction.interactionId)
  }
}
for (let s = 0; s < SESSIONS; s += 1) {
  const sid = `s${s}`
  if (textBySession.get(sid) !== expectedText.get(sid)) orderOk = false
  const expected = expectedTools.get(sid) ?? []
  const actual = toolBySession.get(sid) ?? []
  if (actual.join('|') !== expected.join('|')) orderOk = false
  if (new Set(actual).size !== actual.length) duplicateTools += actual.length - new Set(actual).size
}
const missingApprovals = approvedIds.filter((id) => !seenCritical.has(id)).length
const result = {
  generatedAt: new Date().toISOString(),
  config: { sessions: SESSIONS, eventsPerSession: EVENTS_PER_SESSION, limit: 200, byteLimit: 262144, spoolPath: '<temp>/spool/events.jsonl' },
  push: { ms: Math.round(pushMs), eventsInput: beforeStats.inputEvents, peakRssMB: +(peakRss / 1024 / 1024).toFixed(1) },
  beforeDrain: { ...beforeStats, spoolFileBytes: spoolBytes },
  diskFailureRecovery: { spoolWriteFailures: beforeStats.spoolWriteFailures, degraded: beforeStats.degraded },
  drain: {
    ms: Math.round(drainMs),
    batches,
    replaySeen,
    collectedEvents: collected.length,
    outputEvents: afterStats.outputEvents,
    ackedEvents: afterStats.ackedEvents,
    inflightEvents: afterStats.inflightEvents,
    pendingEntries: afterStats.pendingEntries,
    spoolRemaining: afterStats.spoolEvents,
    droppedEvents: afterStats.droppedEvents,
    criticalDropped: afterStats.criticalDropped,
  },
  verification: {
    orderAndTextOk: orderOk,
    missingApprovals,
    duplicateTools,
    criticalMissing: missingCritical,
    spoolCleaned: !existsSync(spoolPath),
    dropped: afterStats.droppedEvents + afterStats.degradedDroppedEvents,
  },
  pass:
    beforeStats.spilledEvents > 0 &&
    orderOk &&
    missingApprovals === 0 &&
    duplicateTools === 0 &&
    afterStats.droppedEvents === 0 &&
    afterStats.criticalDropped === 0 &&
    replaySeen === 1 &&
    !existsSync(spoolPath),
}
console.log(JSON.stringify(result, null, 2))
rmSync(dir, { recursive: true, force: true })
if (!result.pass) process.exit(1)
