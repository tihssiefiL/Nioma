import { describe, expect, it } from 'vitest'
import { IpcMetrics, estimateIpcPayloadBytes, trackIpcResult } from './ipc-metrics'

describe('ipc-metrics（D1/O12 IPC 载荷计数）', () => {
  it('估算大小不序列化整份对象且覆盖常见类型', () => {
    expect(estimateIpcPayloadBytes('abc')).toBe(3)
    expect(estimateIpcPayloadBytes('中文')).toBe(6)
    expect(estimateIpcPayloadBytes({ a: 'x', b: [1, 'yy'] })).toBeGreaterThan(10)
    expect(estimateIpcPayloadBytes(new Uint8Array(1024))).toBe(1024)
    // 循环引用不会无限递归。
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(estimateIpcPayloadBytes(cyclic)).toBeGreaterThan(0)
  })

  it('按通道累计次数/字节/最大值，超上限淘汰最久未使用通道', () => {
    let now = 100
    const metrics = new IpcMetrics({ maxChannels: 2, now: () => ++now })
    metrics.record('a', 100)
    metrics.record('a', 300)
    metrics.record('b', 50)
    expect(metrics.snapshot()).toEqual([
      { channel: 'a', count: 2, totalBytes: 400, maxBytes: 300, lastAt: 102 },
      { channel: 'b', count: 1, totalBytes: 50, maxBytes: 50, lastAt: 103 },
    ])
    // 访问 a 后 b 变成最旧；再记录 c 淘汰 b。
    metrics.record('a', 1)
    metrics.record('c', 10)
    expect(metrics.snapshot().map((item) => item.channel)).toEqual(['a', 'c'])
    // 快照返回副本，修改不影响内部状态。
    const snapshot = metrics.snapshot()
    snapshot[0]!.totalBytes = 0
    expect(metrics.snapshot()[0]!.totalBytes).toBe(401)
    metrics.reset()
    expect(metrics.snapshot()).toEqual([])
  })

  it('trackIpcResult 原样返回结果并写入统计', () => {
    const metrics = new IpcMetrics({ now: () => 1 })
    const value = { turns: ['a', 'b'] }
    expect(trackIpcResult('session:history', value, metrics)).toBe(value)
    const channels = metrics.snapshot()
    expect(channels).toHaveLength(1)
    expect(channels[0]).toMatchObject({ channel: 'session:history', count: 1, maxBytes: channels[0]!.totalBytes })
  })
})
