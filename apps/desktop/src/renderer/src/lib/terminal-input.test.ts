import { describe, expect, it, vi } from 'vitest'
import {
  splitUtf8Chunks,
  TerminalInputQueue,
  utf8ByteLength,
  type TerminalInputWriteResult,
} from './terminal-input'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('splitUtf8Chunks', () => {
  it('keeps characters whole and joins back to the original text', () => {
    const text = '中文😀abcé汉字😀'.repeat(300)
    const chunks = splitUtf8Chunks(text, 256)
    expect(chunks.join('')).toBe(text)
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(256)
    }
  })

  it('never splits a surrogate pair', () => {
    const chunks = splitUtf8Chunks('😀😀😀', 5)
    expect(chunks).toEqual(['😀', '😀', '😀'])
  })

  it('returns an empty list for empty text', () => {
    expect(splitUtf8Chunks('', 16)).toEqual([])
  })
})

describe('TerminalInputQueue', () => {
  it('writes chunks serially within the byte budget', async () => {
    const writes: Array<{ id: string; data: string }> = []
    const gates: Array<ReturnType<typeof deferred<void>>> = []
    const queue = new TerminalInputQueue(
      async (id, data) => {
        writes.push({ id, data })
        const gate = deferred<void>()
        gates.push(gate)
        await gate.promise
        return { accepted: true } as TerminalInputWriteResult
      },
      { maxChunkBytes: 4, maxPendingBytes: 64 },
    )
    const text = 'ab中文😀z'
    const result = queue.enqueue('t1', text)
    expect(result).toEqual({ accepted: true, bytes: utf8ByteLength(text) })
    // 串行：一次只写第一片
    expect(writes).toHaveLength(1)
    expect(writes[0]?.data).toBe('ab')
    gates[0]?.resolve()
    await new Promise((done) => setTimeout(done, 0))
    expect(writes).toHaveLength(2)
    expect(writes[1]?.data).toBe('中')
    // 逐个放行剩余分片
    for (let i = 1; i < 20 && queue.pendingBytes('t1') > 0; i += 1) {
      gates[i]?.resolve()
      await new Promise((done) => setTimeout(done, 0))
    }
    expect(writes.map((item) => item.data).join('')).toBe(text)
    expect(queue.pendingBytes('t1')).toBe(0)
  })

  it('rejects the whole paste when the pending budget cannot hold it', () => {
    const writes: string[] = []
    const queue = new TerminalInputQueue(
      async (_id, data) => {
        writes.push(data)
        return { accepted: true }
      },
      { maxChunkBytes: 4, maxPendingBytes: 8 },
    )
    const result = queue.enqueue('t1', '一二三') // 9 字节 > 8
    expect(result).toEqual({ accepted: false, reason: 'TERMINAL_INPUT_LIMIT' })
    expect(writes).toHaveLength(0)
  })

  it('stops remaining chunks and reports once when a write is rejected', async () => {
    const writes: string[] = []
    const failures: Array<{ id: string; reason: string }> = []
    let calls = 0
    const queue = new TerminalInputQueue(
      async (_id, data) => {
        calls += 1
        writes.push(data)
        if (calls === 2) return { accepted: false, reason: 'TERMINAL_CLOSED' }
        return { accepted: true }
      },
      {
        maxChunkBytes: 2,
        maxPendingBytes: 64,
        onFailure: (id, reason) => failures.push({ id, reason }),
      },
    )
    queue.enqueue('t1', 'abcdef')
    await new Promise((done) => setTimeout(done, 0))
    expect(writes).toEqual(['ab', 'cd'])
    expect(failures).toEqual([{ id: 't1', reason: 'TERMINAL_CLOSED' }])
    expect(queue.pendingBytes('t1')).toBe(0)
    // 不自动重发：再等一轮也没有新写入
    await new Promise((done) => setTimeout(done, 0))
    expect(writes).toHaveLength(2)
  })

  it('reports failure on write timeout', async () => {
    const failures: string[] = []
    const queue = new TerminalInputQueue(
      () => new Promise(() => undefined),
      { writeTimeoutMs: 10, onFailure: (_id, reason) => failures.push(reason) },
    )
    queue.enqueue('t1', 'x')
    await new Promise((done) => setTimeout(done, 30))
    expect(failures).toHaveLength(1)
  })

  it('clear drops pending chunks without writing to another tab', async () => {
    const writes: string[] = []
    const gate = deferred<void>()
    let first = true
    const queue = new TerminalInputQueue(
      async (id, data) => {
        writes.push(`${id}:${data}`)
        if (first) {
          first = false
          await gate.promise
        }
        return { accepted: true }
      },
      { maxChunkBytes: 2, maxPendingBytes: 64 },
    )
    queue.enqueue('old', 'abcdef')
    queue.clear('old')
    gate.resolve()
    await new Promise((done) => setTimeout(done, 0))
    expect(writes).toEqual(['old:ab'])
    expect(queue.pendingBytes('old')).toBe(0)

    // 新标签的写入不受旧标签清理影响
    queue.enqueue('new', 'hi')
    await new Promise((done) => setTimeout(done, 0))
    expect(writes).toEqual(['old:ab', 'new:hi'])
  })

  it('rejects input after close and keeps protocol replies separate', async () => {
    const writes: string[] = []
    const queue = new TerminalInputQueue(async (id, data) => {
      writes.push(`${id}:${data}`)
      return { accepted: true }
    })
    queue.enqueue('t1', 'a')
    await new Promise((done) => setTimeout(done, 0))
    queue.close('t1')
    expect(queue.enqueue('t1', 'b')).toEqual({ accepted: false, reason: 'TERMINAL_CLOSED' })
    queue.enqueueProtocol('t1', 'reply')
    expect(writes).toEqual(['t1:a'])
  })

  it('protocol replies bypass the user pending budget', async () => {
    const writes: string[] = []
    const queue = new TerminalInputQueue(
      async (_id, data) => {
        writes.push(data)
        return { accepted: true }
      },
      { maxChunkBytes: 4, maxPendingBytes: 8 },
    )
    queue.enqueueProtocol('t1', '\x1b[?1;2c')
    expect(writes).toEqual(['\x1b[?1;2c'])
  })
})
