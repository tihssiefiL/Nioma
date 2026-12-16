import { describe, expect, it, vi } from 'vitest'
import type { TerminalEvent, TerminalSpawnInput } from '@nioma/protocol'
import { PtyManager, type PtyHandle } from './pty-manager'

class FakePty implements PtyHandle {
  readonly pid: number
  private dataListener: ((data: string) => void) | null = null
  private exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null
  written: string[] = []
  resized: Array<[number, number]> = []
  paused = 0
  resumed = 0
  killed = 0
  disposed = 0
  killThrows = false
  /** 模拟正常 kill：触发真实 exit 事件。 */
  killEmitsExit = false
  killExitCode = 0

  constructor(pid = 4242) {
    this.pid = pid
  }

  onData(listener: (data: string) => void): { dispose(): void } {
    this.dataListener = listener
    return {
      dispose: () => {
        this.dataListener = null
        this.disposed += 1
      },
    }
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.exitListener = listener
    return {
      dispose: () => {
        this.exitListener = null
        this.disposed += 1
      },
    }
  }

  write(data: string): void {
    this.written.push(data)
  }

  resize(cols: number, rows: number): void {
    this.resized.push([cols, rows])
  }

  pause(): void {
    this.paused += 1
  }

  resume(): void {
    this.resumed += 1
  }

  kill(): void {
    this.killed += 1
    if (this.killThrows) throw new Error('kill failed')
    if (this.killEmitsExit) this.emitExit(this.killExitCode)
  }

  emitData(data: string): void {
    this.dataListener?.(data)
  }

  emitExit(exitCode: number, signal?: number): void {
    this.exitListener?.({ exitCode, ...(signal === undefined ? {} : { signal }) })
  }
}

function createHarness(overrides: Partial<ConstructorParameters<typeof PtyManager>[0]> = {}) {
  const events: TerminalEvent[] = []
  const pty = new FakePty()
  const manager = new PtyManager({
    emit: (event) => events.push(event),
    spawn: () => pty,
    flushMs: 5,
    flushBytes: 1024,
    highWaterBytes: 100,
    lowWaterBytes: 40,
    hardLimitBytes: 400,
    closeGraceMs: 50,
    ...overrides,
  })
  return { manager, pty, events }
}

const spawnInput: TerminalSpawnInput = {
  id: 'term-1',
  file: '/bin/zsh',
  args: ['-l'],
  cwd: '/tmp',
  env: { TERM: 'xterm-256color' },
  cols: 80,
  rows: 24,
}

describe('PtyManager', () => {
  it('emits started on spawn and refuses duplicate ids', () => {
    const { manager, events } = createHarness()
    expect(manager.spawn(spawnInput)).toEqual({ pid: 4242 })
    expect(events[0]).toEqual({ kind: 'started', id: 'term-1' })
    expect(manager.spawn(spawnInput)).toBeNull()
    expect(manager.size()).toBe(1)
  })

  it('batches output with increasing sequence numbers and flushes on threshold', () => {
    vi.useFakeTimers()
    try {
      const { manager, pty, events } = createHarness({ flushMs: 10, flushBytes: 8 })
      manager.spawn(spawnInput)

      pty.emitData('ab')
      pty.emitData('cd') // 4 < 8：等待合并
      expect(events).toHaveLength(1)

      pty.emitData('efgh') // 8 >= 8：立即发送
      expect(events[1]).toEqual({ kind: 'data', id: 'term-1', seq: 1, data: 'abcdefgh' })

      pty.emitData('ij')
      vi.advanceTimersByTime(10)
      expect(events[2]).toEqual({ kind: 'data', id: 'term-1', seq: 2, data: 'ij' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('pauses above the high-water mark and resumes after ack drops below low-water', () => {
    const { manager, pty, events } = createHarness({
      flushBytes: 1,
      highWaterBytes: 10,
      lowWaterBytes: 4,
      hardLimitBytes: 100,
    })
    manager.spawn(spawnInput)

    pty.emitData('123456') // 6 bytes，<= 高水位
    expect(pty.paused).toBe(0)
    pty.emitData('123456') // 累计 12 > 10 → pause
    expect(pty.paused).toBe(1)

    // 确认第一块后仍有 6 字节 > 低水位：不恢复
    expect(manager.ack('term-1', 1)).toBe(true)
    expect(pty.resumed).toBe(0)
    // 再确认第二块：0 < 4 → resume
    expect(manager.ack('term-1', 2)).toBe(true)
    expect(pty.resumed).toBe(1)

    // 重复确认幂等；未来序号与非法值拒绝
    expect(manager.ack('term-1', 2)).toBe(true)
    expect(manager.ack('term-1', 99)).toBe(false)
    expect(manager.ack('term-1', -1)).toBe(false)
    expect(events.filter((e) => e.kind === 'data')).toHaveLength(2)
  })

  it('stops the terminal with an error event when output crosses the hard limit', () => {
    const { manager, pty, events } = createHarness({
      flushBytes: 1000,
      highWaterBytes: 100,
      hardLimitBytes: 20,
    })
    manager.spawn(spawnInput)
    pty.killEmitsExit = true
    pty.emitData('x'.repeat(21))

    expect(events.at(-1)).toEqual({
      kind: 'error',
      id: 'term-1',
      lastSeq: 0,
      code: 'TERMINAL_OUTPUT_LIMIT',
      truncated: true,
    })
    expect(pty.killed).toBe(1)
    expect(manager.has('term-1')).toBe(false)
  })

  it('flushes pending output before reporting a natural exit', () => {
    vi.useFakeTimers()
    try {
      const { manager, pty, events } = createHarness({ flushMs: 50, flushBytes: 1000 })
      manager.spawn(spawnInput)
      pty.emitData('tail')

      pty.emitExit(7)
      expect(events).toEqual([
        { kind: 'started', id: 'term-1' },
        { kind: 'data', id: 'term-1', seq: 1, data: 'tail' },
        { kind: 'exit', id: 'term-1', lastSeq: 1, code: 7 },
      ])
      // 事件只结算一次，计时器与监听器都已释放
      vi.advanceTimersByTime(100)
      pty.emitExit(7)
      expect(events).toHaveLength(3)
      expect(manager.size()).toBe(0)
      expect(pty.disposed).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports signal on abrupt exits', () => {
    const { manager, pty, events } = createHarness()
    manager.spawn(spawnInput)
    pty.emitExit(137, 9)
    expect(events.at(-1)).toEqual({
      kind: 'exit',
      id: 'term-1',
      lastSeq: 0,
      code: 137,
      signal: 9,
    })
  })

  it('closes an active terminal once after real exit and is idempotent afterwards', async () => {
    const { manager, pty, events } = createHarness()
    manager.spawn(spawnInput)
    pty.killEmitsExit = true
    await expect(manager.close('term-1')).resolves.toEqual({ released: true })
    expect(pty.killed).toBe(1)
    expect(events.at(-1)).toEqual({ kind: 'exit', id: 'term-1', lastSeq: 0, code: 0 })
    // 重复关闭：幂等，不再产生事件或再次 kill
    await expect(manager.close('term-1')).resolves.toEqual({ released: true })
    expect(events).toHaveLength(2)
    expect(pty.killed).toBe(1)
    // 已结算后迟到的事件被忽略
    pty.emitData('late')
    pty.emitExit(0)
    expect(events).toHaveLength(2)
  })

  it('shares one close work for concurrent close calls', async () => {
    const { manager, pty } = createHarness()
    manager.spawn(spawnInput)
    pty.killEmitsExit = true
    const [a, b] = await Promise.all([manager.close('term-1'), manager.close('term-1')])
    expect(a).toEqual({ released: true })
    expect(b).toEqual({ released: true })
    expect(pty.killed).toBe(1)
    expect(manager.size()).toBe(0)
  })

  it('reports released=false and keeps the instance when exit is never confirmed', async () => {
    vi.useFakeTimers()
    try {
      const { manager, pty, events } = createHarness({ closeGraceMs: 50 })
      manager.spawn(spawnInput)
      const promise = manager.close('term-1')
      await vi.advanceTimersByTimeAsync(49)
      expect(manager.has('term-1')).toBe(true)
      await vi.advanceTimersByTimeAsync(2)
      await expect(promise).resolves.toEqual({
        released: false,
        reason: 'TERMINAL_CLEANUP_TIMEOUT',
      })
      // 未能确认：实例保留可重试，且不伪装成自然退出
      expect(events).toHaveLength(1)
      expect(manager.has('term-1')).toBe(true)
      expect(pty.killed).toBe(1)

      // 退出事件迟到：结算该次关闭并只发一次 exit
      const retry = manager.close('term-1')
      pty.emitExit(143)
      await expect(retry).resolves.toEqual({ released: true })
      expect(events.at(-1)).toEqual({ kind: 'exit', id: 'term-1', lastSeq: 0, code: 143 })
      expect(events).toHaveLength(2)
      expect(manager.has('term-1')).toBe(false)
      expect(pty.killed).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a throwing kill as unconfirmed unless the process already exited', async () => {
    vi.useFakeTimers()
    try {
      const { manager, pty } = createHarness({ closeGraceMs: 20 })
      manager.spawn(spawnInput)
      pty.killThrows = true
      const first = manager.close('term-1')
      await vi.advanceTimersByTimeAsync(25)
      await expect(first).resolves.toEqual({
        released: false,
        reason: 'TERMINAL_CLEANUP_TIMEOUT',
      })
      expect(manager.has('term-1')).toBe(true)

      // 自然退出已经发生：kill 抛错也不影响确认释放
      pty.emitExit(0)
      expect(manager.has('term-1')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('emits the error event once and rejects input while reclaiming after the hard limit', async () => {
    const { manager, pty, events } = createHarness({
      flushBytes: 1000,
      highWaterBytes: 100,
      hardLimitBytes: 20,
    })
    manager.spawn(spawnInput)
    pty.emitData('x'.repeat(21))
    // kill 没有触发退出：保留实例直到确认，但拒绝输入
    expect(events).toHaveLength(2)
    expect(manager.has('term-1')).toBe(true)
    expect(manager.write('term-1', 'input')).toEqual({
      accepted: false,
      reason: 'TERMINAL_CLOSED',
    })
    pty.emitExit(9)
    // 退出迟到也不发第二份结算事件
    expect(events).toHaveLength(2)
    expect(manager.has('term-1')).toBe(false)
  })

  it('writes and resizes only while alive; rejects oversized writes', () => {
    const { manager, pty } = createHarness()
    manager.spawn(spawnInput)
    expect(manager.write('term-1', 'echo hi\r')).toEqual({ accepted: true })
    expect(pty.written).toEqual(['echo hi\r'])
    expect(manager.resize('term-1', 120, 40)).toBe(true)
    expect(pty.resized).toEqual([[120, 40]])

    expect(manager.write('term-1', 'x'.repeat(131_073))).toEqual({
      accepted: false,
      reason: 'TERMINAL_INPUT_LIMIT',
    })
    expect(manager.write('missing', 'x')).toEqual({
      accepted: false,
      reason: 'TERMINAL_CLOSED',
    })

    void manager.close('term-1')
    expect(manager.write('term-1', 'x')).toEqual({ accepted: false, reason: 'TERMINAL_CLOSED' })
    expect(manager.resize('term-1', 80, 24)).toBe(false)
  })
})
