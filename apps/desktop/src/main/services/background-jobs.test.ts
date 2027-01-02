import { describe, expect, it } from 'vitest'
import { BackgroundJobs, JOB_READ_LIMIT, MAX_RETAINED_JOBS } from './background-jobs'

/** A job whose completion the test controls by hand. */
function deferredRun() {
  let chunks: (text: string) => void = () => undefined
  let finish: () => void = () => undefined
  let fail: (error: Error) => void = () => undefined
  const run = (
    _signal: AbortSignal,
    onChunk: (text: string) => void,
  ): Promise<void> => {
    chunks = onChunk
    return new Promise<void>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
  }
  return {
    run,
    chunk: (text: string) => chunks(text),
    done: () => finish(),
    error: (message: string) => fail(new Error(message)),
  }
}

function setup(maxChars?: number) {
  let clock = 1_000
  const jobs = new BackgroundJobs({ ...(maxChars ? { maxChars } : {}), now: () => clock })
  return { jobs, tick: (ms: number) => { clock += ms } }
}

describe('BackgroundJobs', () => {
  it('starts immediately and settles as done when the command ends', async () => {
    const { jobs, tick } = setup()
    const control = deferredRun()

    const snapshot = jobs.start({
      id: 'j1',
      sessionId: 's1',
      command: 'bun run build',
      run: control.run,
    })
    expect(snapshot).toMatchObject({ id: 'j1', status: 'running', droppedChars: 0, size: 0 })

    control.chunk('building\n')
    control.chunk('done\n')
    expect(jobs.get('j1')?.size).toBe(14)

    tick(5_000)
    control.done()
    await Promise.resolve()

    expect(jobs.get('j1')).toMatchObject({ status: 'done', finishedAt: 6_000 })
    expect(jobs.output('j1')?.output).toBe('building\ndone\n')
  })

  it('records a failure reason', async () => {
    const { jobs } = setup()
    const control = deferredRun()
    jobs.start({ id: 'j1', sessionId: 's1', command: 'false', run: control.run })

    control.error('退出码 1')
    await Promise.resolve()

    expect(jobs.get('j1')).toMatchObject({ status: 'failed', error: '退出码 1' })
  })

  it('cancels by aborting the signal and keeps the first verdict', async () => {
    const { jobs } = setup()
    let signal: AbortSignal | undefined
    const control = deferredRun()
    jobs.start({
      id: 'j1',
      sessionId: 's1',
      command: 'sleep 100',
      run: (given, onChunk) => {
        signal = given
        return control.run(given, onChunk)
      },
    })

    const cancelled = jobs.cancel('j1')
    expect(cancelled?.status).toBe('cancelled')
    expect(signal?.aborted).toBe(true)

    // The aborted command rejects afterwards; it must not be re-labelled failed.
    control.error('aborted')
    await Promise.resolve()
    expect(jobs.get('j1')?.status).toBe('cancelled')
    expect(jobs.get('j1')?.error).toBeUndefined()
  })

  it('reads from an offset and reports what fell out of the window', () => {
    const { jobs } = setup(10)
    const control = deferredRun()
    jobs.start({ id: 'j1', sessionId: 's1', command: 'x', run: control.run })

    control.chunk('0123456789abc')
    const job = jobs.get('j1')
    expect(job).toMatchObject({ droppedChars: 3, size: 10 })

    const first = jobs.output('j1', 0)
    expect(first?.output).toBe('3456789abc')
    expect(first?.skipped).toBe(3)

    const rest = jobs.output('j1', first!.nextOffset)
    expect(rest?.output).toBe('')
    expect(rest?.nextOffset).toBe(13)
  })

  it('returns at most the read limit and points at the next offset', () => {
    const { jobs } = setup(50_000)
    const control = deferredRun()
    jobs.start({ id: 'j1', sessionId: 's1', command: 'x', run: control.run })
    control.chunk('a'.repeat(JOB_READ_LIMIT + 500))

    const read = jobs.output('j1', 0)
    expect(read?.output.length).toBe(JOB_READ_LIMIT)
    expect(read?.nextOffset).toBe(JOB_READ_LIMIT)

    const tail = jobs.output('j1', read!.nextOffset)
    expect(tail?.output.length).toBe(500)
  })

  it('caps concurrent jobs per session', () => {
    const { jobs } = setup()
    for (const id of ['j1', 'j2', 'j3']) {
      jobs.start({ id, sessionId: 's1', command: 'sleep 1', run: deferredRun().run })
    }

    expect(() =>
      jobs.start({ id: 'j4', sessionId: 's1', command: 'sleep 1', run: deferredRun().run }),
    ).toThrow(/JOB_LIMIT_REACHED/)
    // Another session has its own budget.
    expect(() =>
      jobs.start({ id: 'j5', sessionId: 's2', command: 'sleep 1', run: deferredRun().run }),
    ).not.toThrow()
  })

  it('lists a session’s jobs newest first and cancels all on shutdown', () => {
    const { jobs, tick } = setup()
    const a = deferredRun()
    const b = deferredRun()
    jobs.start({ id: 'j1', sessionId: 's1', command: 'a', run: a.run })
    tick(10)
    jobs.start({ id: 'j2', sessionId: 's1', command: 'b', run: b.run })

    expect(jobs.list('s1').map((job) => job.id)).toEqual(['j2', 'j1'])

    jobs.cancelAll()
    expect(jobs.list('s1').every((job) => job.status === 'cancelled')).toBe(true)
  })

  it('reports aggregate counts for diagnostics', () => {
    const { jobs } = setup()
    const finished = deferredRun()
    jobs.start({ id: 'j1', sessionId: 's1', command: 'a', run: finished.run })
    jobs.start({ id: 'j2', sessionId: 's1', command: 'b', run: deferredRun().run })

    finished.done()

    return Promise.resolve().then(() => {
      expect(jobs.stats()).toEqual({ total: 2, running: 1 })
    })
  })

  it('retains only the newest finished jobs so the map cannot grow forever', async () => {
    const { jobs } = setup()
    // 逐个启动并立刻结束：同时只会有 1 个 running，不会撞到并发上限。
    for (let index = 0; index < MAX_RETAINED_JOBS + 5; index += 1) {
      const control = deferredRun()
      jobs.start({ id: `j${index}`, sessionId: 's1', command: `cmd ${index}`, run: control.run })
      control.done()
      await Promise.resolve()
    }

    expect(jobs.stats()).toMatchObject({ running: 0, total: MAX_RETAINED_JOBS })
    // 最新的留下，最旧的被回收。
    expect(jobs.get(`j${MAX_RETAINED_JOBS + 4}`)).toBeDefined()
    expect(jobs.get('j0')).toBeUndefined()
  })

  it('refuses to read or cancel another session’s job', () => {
    const { jobs } = setup()
    const control = deferredRun()
    jobs.start({ id: 'j1', sessionId: 's1', command: 'secret build', run: control.run })
    control.chunk('secret output')

    expect(jobs.output('j1', 0, 's2')).toBeUndefined()
    expect(jobs.cancel('j1', 's2')).toBeUndefined()
    // 归属正确时照常可用。
    expect(jobs.output('j1', 0, 's1')?.output).toContain('secret output')
    expect(jobs.get('j1')?.status).toBe('running')
  })

  it('rejects an unknown job id', () => {
    const { jobs } = setup()
    expect(jobs.get('missing')).toBeUndefined()
    expect(jobs.output('missing')).toBeUndefined()
    expect(jobs.cancel('missing')).toBeUndefined()
  })
})

it('limits task center summaries to the selected sessions and excludes output', () => {
  const { jobs, tick } = setup()
  for (const id of ['first', 'other', 'last']) {
    const control = deferredRun()
    jobs.start({ id, sessionId: id, command: 'x'.repeat(250), run: control.run })
    control.chunk('private output')
    tick(1)
  }
  const rows = jobs.forSessions(new Set(['first', 'last']))
  expect(rows.map(row => row.id)).toEqual(['last', 'first'])
  expect(rows[0]?.command).toHaveLength(200)
  expect(JSON.stringify(rows)).not.toContain('private output')
  expect(jobs.cancel('last', 'other')).toBeUndefined()
  expect(jobs.list('last')[0]?.status).toBe('running')
  jobs.cancelAll()
})

it('cancelSession 只取消目标会话的运行中作业，不影响其他会话', () => {
  const { jobs, tick } = setup()
  const first = deferredRun()
  const second = deferredRun()
  const other = deferredRun()
  jobs.start({ id: 'a', sessionId: 's1', command: 'a', run: first.run })
  jobs.start({ id: 'b', sessionId: 's1', command: 'b', run: second.run })
  jobs.start({ id: 'c', sessionId: 's2', command: 'c', run: other.run })
  tick(1)
  expect(jobs.cancelSession('s1')).toBe(2)
  expect(jobs.get('a')?.status).toBe('cancelled')
  expect(jobs.get('b')?.status).toBe('cancelled')
  expect(jobs.get('c')?.status).toBe('running')
  // 重复调用不会再次计入已结束作业。
  expect(jobs.cancelSession('s1')).toBe(0)
  jobs.cancelAll()
})
