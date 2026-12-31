import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('独立写入收尾阶段，轮转旧日志并在宿主停发心跳时记录缺口和恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-hang-'))
  const file = join(dir, 'main.jsonl')
  writeFileSync(file, 'x'.repeat(4 * 1024 * 1024))
  const worker = new Worker(join(__dirname, 'hang-worker.ts'), {
    workerData: { dir, role: 'main' },
  })
  try {
    const send = async (phase: string) => {
      const ack = once(worker, 'message')
      worker.postMessage({ phase, ts: Date.now(), runId: 'run-1', text: 'private message' })
      await ack
    }
    await send('step.session-log.begin')
    const read = () => readFileSync(file, 'utf8')
    await expect.poll(read, { timeout: 9000, interval: 200 }).toContain('heartbeat.missing')
    await send('heartbeat')
    await expect.poll(read).toContain('heartbeat.recovered')
    expect(read()).toContain('step.session-log.begin')
    expect(read()).not.toContain('private message')
    expect(readFileSync(file + '.1').length).toBe(4 * 1024 * 1024)
  } finally {
    await worker.terminate()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15000)
