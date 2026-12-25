import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Scheduler } from './scheduler'
import { ScheduleStore } from './schedule-store'

let dir: string | null = null

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

const input = {
  title: '每天跑测试',
  projectId: 'p1',
  prompt: '跑一遍测试',
  kind: 'interval' as const,
  intervalMinutes: 30,
}

function setup(options: { busy?: boolean; fail?: boolean } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-sched-'))
  const store = new ScheduleStore(join(dir, 'schedules.json'))
  const runs: string[] = []
  const scheduler = new Scheduler({
    store,
    run: async (schedule) => {
      runs.push(schedule.id)
      if (options.fail) throw new Error('渠道不可用')
      return { sessionId: 's1', runId: 'r1' }
    },
    isBusy: () => options.busy === true,
    now: () => 10_000,
  })
  return { store, scheduler, runs }
}

describe('Scheduler', () => {
  it('rechecks pending schedules after awaiting another launch', async () => {
    const { store, scheduler, runs } = setup()
    const [first, removed, paused, delayed] = Array.from({ length: 4 }, () => {
      const { id } = store.create(input, 0)
      store.advance(id, 5_000)
      return id
    }) as [string, string, string, string]
    const tick = scheduler.tick()
    expect(runs).toEqual([first])
    store.remove(removed)
    store.update(paused, { enabled: false }, 10_000)
    store.update(delayed, { intervalMinutes: 60 }, 10_000)
    await tick
    expect(runs).toEqual([first])
  })

  it('fires a due schedule, advances it and records a running entry', async () => {
    const { store, scheduler, runs } = setup()
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)

    await scheduler.tick()

    expect(runs).toEqual([created.id])
    const after = store.get(created.id)
    expect(after?.nextRunAt).toBe(10_000 + 30 * 60_000)
    expect(after?.lastRunAt).toBe(10_000)
    expect(after?.history[0]).toMatchObject({ status: 'running', runId: 'r1', sessionId: 's1' })
  })

  it('skips while the session is busy, and still advances', async () => {
    const { store, scheduler, runs } = setup({ busy: true })
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)

    await scheduler.tick()

    expect(runs).toEqual([])
    expect(store.get(created.id)?.history[0]).toMatchObject({
      status: 'skipped',
      note: '会话正在运行，本次跳过',
    })
    expect(store.get(created.id)?.nextRunAt).toBeGreaterThan(10_000)
  })

  it('records a failure with its reason', async () => {
    const { store, scheduler } = setup({ fail: true })
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)

    await scheduler.tick()

    expect(store.get(created.id)?.history[0]).toMatchObject({
      status: 'failed',
      note: '渠道不可用',
    })
  })

  it('ignores paused and not-yet-due schedules', async () => {
    const { store, scheduler, runs } = setup()
    const paused = store.create(input, 1_000)
    store.update(paused.id, { enabled: false }, 1_000)
    store.advance(paused.id, 5_000, undefined, 1_000)

    const future = store.create({ ...input, title: '未来的任务' }, 1_000)
    store.advance(future.id, 99_000, undefined, 1_000)

    await scheduler.tick()
    expect(runs).toEqual([])
  })

  it('runs on demand without touching the next scheduled time', async () => {
    const { store, scheduler, runs } = setup()
    const created = store.create(input, 1_000)
    store.advance(created.id, 99_000, undefined, 1_000)

    await scheduler.runNow(created.id)

    expect(runs).toEqual([created.id])
    expect(store.get(created.id)?.nextRunAt).toBe(99_000)
    expect(store.get(created.id)?.history[0]).toMatchObject({ status: 'running' })
  })

  it('does not start the same task twice while the runtime has not reported yet', async () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-sched-'))
    const store = new ScheduleStore(join(dir, 'schedules.json'))
    let release: (() => void) | undefined
    const runs: string[] = []
    const scheduler = new Scheduler({
      store,
      run: async (schedule) => {
        runs.push(schedule.id)
        // 模拟 run.started 还没到：启动调用本身是慢的。
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { sessionId: 's1', runId: `r${runs.length}` }
      },
      isBusy: () => false,
      now: () => 10_000,
    })
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)

    const first = scheduler.runNow(created.id)
    // 定时扫描在启动窗口内又到期一次：必须跳过，而不是并发起第二轮。
    await scheduler.tick()
    expect(runs).toEqual([created.id])
    expect(scheduler.isStarting(created.id)).toBe(true)

    release?.()
    await first
    expect(scheduler.isStarting(created.id)).toBe(false)
  })

  it('settles a run when the turn finishes', async () => {
    const { store, scheduler } = setup()
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)
    await scheduler.tick()

    scheduler.settle('r1', false, '模型报错')

    expect(store.get(created.id)?.history[0]).toMatchObject({
      status: 'failed',
      note: '模型报错',
    })
  })
})


describe('Scheduler startup & collisions', () => {
  it('skips a trigger missed while the app was closed and advances the schedule', () => {
    const { store, scheduler, runs } = setup()
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)

    scheduler.start()
    try {
      expect(runs).toEqual([])
      const after = store.get(created.id)
      expect(after?.history[0]).toMatchObject({
        status: 'skipped',
        note: '应用关闭期间错过触发，本次跳过',
      })
      expect(after?.nextRunAt).toBeGreaterThan(10_000)
    } finally {
      scheduler.stop()
    }
  })

  it('does not write a stale nextRunAt back when manual run collides with a due scan', async () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-sched-'))
    const store = new ScheduleStore(join(dir, 'schedules.json'))
    let release: (() => void) | undefined
    const runs: string[] = []
    const scheduler = new Scheduler({
      store,
      run: async (schedule) => {
        runs.push(schedule.id)
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { sessionId: 's1', runId: 'r1' }
      },
      isBusy: () => false,
      now: () => 10_000,
    })
    const created = store.create(input, 1_000)
    store.advance(created.id, 5_000, undefined, 1_000)

    const manual = scheduler.runNow(created.id)
    // 手动运行还在启动窗口内时，定时扫描到期并推进排期。
    await scheduler.tick()
    expect(runs).toEqual([created.id])

    release?.()
    const result = await manual
    expect(result).toEqual({ status: 'started', sessionId: 's1' })

    const after = store.get(created.id)
    expect(after?.nextRunAt).toBe(10_000 + 30 * 60_000)
    expect(after?.sessionId).toBe('s1')

    // 首轮完成后再次扫描：排期已被推进，不应多触发一轮。
    await scheduler.tick()
    expect(runs).toEqual([created.id])
  })

  it('reports skipped and failed outcomes from runNow', async () => {
    const busy = setup({ busy: true })
    const busyTask = busy.store.create(input, 1_000)
    await expect(busy.scheduler.runNow(busyTask.id)).resolves.toEqual({
      status: 'skipped',
      note: '会话正在运行，本次跳过',
    })

    const failing = setup({ fail: true })
    const failingTask = failing.store.create(input, 1_000)
    await expect(failing.scheduler.runNow(failingTask.id)).resolves.toEqual({
      status: 'failed',
      note: '渠道不可用',
    })
  })
})

it('only exports successful replies and reports a failed write without losing the session', async () => {
  const { store } = setup()
  const { id } = store.create(input)
  const texts: string[] = []
  let index = 0
  const scheduler = new Scheduler({
    store, isBusy: () => false,
    run: async () => ({ sessionId: 's', runId: String(++index), saveReply: text => {
      texts.push(text)
      if (!text) throw new Error('empty')
      return 'reports.md'
    } }),
  })
  await scheduler.runNow(id)
  scheduler.settle('1', false, undefined, 'partial')
  await scheduler.runNow(id)
  scheduler.settle('2', true, undefined, 'final')
  expect(store.get(id)?.history[0]?.note).toContain('reports.md')
  await scheduler.runNow(id)
  scheduler.settle('3', true)
  expect(texts).toEqual(['final', ''])
  expect(store.get(id)?.history[0]).toMatchObject({ status: 'failed', sessionId: 's' })
})
