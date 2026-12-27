/** 第十五轮复现：磁盘溢出与内存回退混合时的事件顺序（修复前应输出 3,4,5,6,1,2,7）。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from '../apps/desktop/src/main/services/runtime-event-queue'

const dir = mkdtempSync(join(tmpdir(), 'nioma-order-repro-'))
const blocker = join(dir, 'spool')
const spoolPath = join(blocker, 'events.jsonl')
// 让 spool 目录暂时不可写：父路径是普通文件。
writeFileSync(blocker, 'blocked')
const queue = new RuntimeEventQueue({ spoolPath, limit: 2 })
const tool = (id: string): RuntimeEvent => ({
  kind: 'event', type: 'run.tool', sessionId: 's1', runId: 'r1',
  step: { id, name: 'read', input: {}, status: 'ok' },
})
queue.push(tool('1'))
queue.push(tool('2'))
queue.push(tool('3'))
// 恢复磁盘可写。
rmSync(blocker, { force: true })
mkdirSync(blocker, { recursive: true })
for (let i = 4; i <= 7; i += 1) queue.push(tool(String(i)))
const events = queue.drain()
const order = events.map((event) => (event.type === 'run.tool' ? event.step.id : '?'))
console.log(JSON.stringify({
  limit: 2,
  input: ['1', '2', '3', '4', '5', '6', '7'],
  output: order,
  inOrder: order.join(',') === '1,2,3,4,5,6,7',
  unique: new Set(order).size === order.length,
  count: order.length,
}, null, 2))
rmSync(dir, { recursive: true, force: true })
