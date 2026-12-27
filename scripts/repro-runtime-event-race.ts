/**
 * 复现 RuntimeEventQueue「异步生产与消费并发乱序」（第十六轮 Q29）。
 *
 * 用法：bun run scripts/repro-runtime-event-race.ts [queueModulePath] [outJson]
 * 默认加载仓库当前实现；传入旧版本文件路径可复现修复前序列。
 * 只使用内存事件与临时 spool 文件，不触碰任何用户数据。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const queueModule = resolve(
  process.argv[2] ?? 'apps/desktop/src/main/services/runtime-event-queue.ts',
)
const outJson = process.argv[3] ? resolve(process.argv[3]) : null

const { RuntimeEventQueue } = await import(queueModule)
const dir = mkdtempSync(join(tmpdir(), 'nioma-repro-event-race-'))
const spoolPath = join(dir, 'spool', 'events.jsonl')

const tool = (id: number) => ({
  kind: 'event',
  type: 'run.tool',
  sessionId: 's1',
  runId: 'r1',
  step: { id: String(id), name: 'read', input: {}, status: 'ok' },
})

const queue = new RuntimeEventQueue({
  limit: 2048,
  byteLimit: 4 * 1024 * 1024,
  writeMode: 'async',
  spoolPath,
})

queue.push(tool(1))
const firstPoll = queue.pollAsync(undefined, 'c')
queueMicrotask(() => {
  for (let i = 2; i <= 2500; i += 1) queue.push(tool(i))
})
const first = await firstPoll
await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
const second = await queue.pollAsync(first.batchId, 'c')

const seq = (events: Array<{ type: string; step?: { id: string } }>) =>
  events.filter((event) => event.type === 'run.tool').map((event) => Number(event.step?.id))
const firstSeq = seq(first.events as never)
const secondSeq = seq(second.events as never)
const combined = [...firstSeq, ...secondSeq]
const ordered = combined.every((value, index) => value === index + 1)
const summary = {
  batchId: first.batchId,
  firstCount: firstSeq.length,
  firstHead: firstSeq.slice(0, 5),
  firstTail: firstSeq.slice(-3),
  secondCount: secondSeq.length,
  secondHead: secondSeq.slice(0, 5),
  secondTail: secondSeq.slice(-3),
  ordered,
  duplicated: new Set(combined).size !== combined.length,
  total: combined.length,
}
if (outJson) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(outJson, `${JSON.stringify(summary, null, 2)}\n`)
}
console.log(JSON.stringify(summary, null, 2))
await queue.dispose?.()
rmSync(dir, { recursive: true, force: true })
