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

import type { TurnOutcomeSummary } from '@nioma/protocol'

function outcome(overrides: Partial<TurnOutcomeSummary> = {}): TurnOutcomeSummary {
  return {
    toolFailureCount: 0,
    unresolvedFailures: 0,
    unresolvedTools: [],
    unresolvedDetails: [],
    verification: 'not-run',
    ...overrides,
  }
}

describe('Scheduler 任务完成真实性（S1–S12）', () => {
  async function start() {
    const ctx = setup()
    const created = ctx.store.create(input, 1_000)
    ctx.store.advance(created.id, 5_000, undefined, 1_000)
    await ctx.scheduler.tick()
    return { ...ctx, id: created.id }
  }

  it('S1 模型正常回答且无未解决失败 → done', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '目录已整理完成', { status: 'done', outcome: outcome() })
    expect(store.get(id)?.history[0]).toMatchObject({ status: 'done', resultKind: 'completed' })
  })

  it('S2 工具失败未恢复，模型直接声称完成 → failed 而不是 done', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '已经全部修改完成', {
      status: 'done',
      outcome: outcome({
        toolFailureCount: 1,
        unresolvedFailures: 1,
        unresolvedTools: ['edit'],
        unresolvedDetails: ['edit(a.ts): EDIT_TARGET_NOT_FOUND'],
      }),
      changes: [{ path: 'a.ts', added: 1, removed: 0 }],
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('partial')
    expect(run?.note).toContain('未解决')
  })

  it('S3 工具失败后同一任务成功恢复 → done', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '修复完成并通过测试', {
      status: 'done',
      outcome: outcome({ toolFailureCount: 1, unresolvedFailures: 0 }),
    })
    expect(store.get(id)?.history[0]).toMatchObject({ status: 'done', resultKind: 'completed' })
  })

  it('S4 自动验收失败 → failed，不标记完成', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '全部通过', {
      status: 'done',
      outcome: outcome({ verification: 'failed' }),
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('verification-failed')
    expect(run?.note).toContain('验收')
  })

  it('S5 配置了验收命令但未执行 → failed（验收未执行）', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '完成', {
      status: 'done',
      outcome: { ...outcome(), verificationConfigured: true },
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('verification-not-run')
  })

  it('S6 用户取消任务 → failed 且标记 cancelled，不当正常完成', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', false, undefined, '', {
      status: 'stopped',
      outcome: outcome(),
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('cancelled')
  })

  it('S7 运行时异常退出 → failed 且标记 interrupted', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', false, undefined, 'Agent 运行时异常退出，本次运行中断', {
      status: 'failed',
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('interrupted')
    expect(run?.note).toContain('异常')
  })

  it('S8 模型输出为空 → failed（结果待确认）', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '   ', { status: 'done', outcome: outcome() })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('unconfirmed')
  })

  it('S9 子 Agent 部分失败通过结构化失败暴露 → failed', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '所有子任务成功', {
      status: 'done',
      outcome: outcome({
        toolFailureCount: 1,
        unresolvedFailures: 1,
        unresolvedTools: ['delegate_agents'],
        unresolvedDetails: ['delegate_agents: 1 个子任务失败'],
      }),
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('unresolved-failures')
  })

  it('S11 声明的交付物缺少实际改动 → failed/partial', async () => {
    const { store, scheduler, id } = await start()
    scheduler.settle('r1', true, undefined, '两个文件都已完成', {
      status: 'done',
      outcome: outcome(),
      deliverables: [
        { path: 'src/a.ts', note: '补齐实现' },
        { path: 'src/b.ts', note: '补齐测试' },
      ],
      changes: [{ path: '/work/src/a.ts', added: 3, removed: 1 }],
    })
    const run = store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('partial')
    expect(run?.note).toContain('b.ts')
  })

  it('S10 任务完成但回复保存失败 → failed 且明确原因', async () => {
    const ctx = setup()
    let n = 0
    const scheduler = new Scheduler({
      store: ctx.store,
      isBusy: () => false,
      run: async () => ({ sessionId: 's', runId: String(++n), saveReply: () => { throw new Error('disk full') } }),
    })
    const { id } = ctx.store.create(input)
    await scheduler.runNow(id)
    scheduler.settle('1', true, undefined, '结果正文', { status: 'done', outcome: outcome() })
    const run = ctx.store.get(id)?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.note).toContain('文件保存失败')
  })

  it('S12 重启后历史结果与结构化字段保持一致', async () => {
    const localDir = mkdtempSync(join(tmpdir(), 'nioma-sched-reload-'))
    try {
      const file = join(localDir, 'schedules.json')
      const store = new ScheduleStore(file)
      let scheduler = new Scheduler({
        store,
        run: async () => ({ sessionId: 's1', runId: 'r1' }),
        isBusy: () => false,
        now: () => 10_000,
      })
      const created = store.create(input, 1_000)
      store.advance(created.id, 5_000, undefined, 1_000)
      await scheduler.tick()
      scheduler.settle('r1', true, undefined, '声称完成', {
        status: 'done',
        outcome: outcome({ unresolvedFailures: 1, unresolvedTools: ['bash'], unresolvedDetails: ['bash: FAIL'] }),
        changes: [{ path: 'a.ts', added: 1, removed: 0 }],
      })
      const reloaded = new ScheduleStore(file)
      scheduler = new Scheduler({ store: reloaded, run: async () => ({ sessionId: 's1', runId: 'r2' }), isBusy: () => false, now: () => 20_000 })
      expect(reloaded.get(created.id)?.history[0]).toMatchObject({
        status: 'failed',
        resultKind: 'partial',
        outcome: { unresolvedFailures: 1, verification: 'not-run' },
      })
    } finally {
      rmSync(localDir, { recursive: true, force: true })
    }
  })
})
