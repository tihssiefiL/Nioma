import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEDULE_HISTORY_LIMIT } from '@nioma/protocol'
import { ScheduleStore } from './schedule-store'

let dir: string | null = null

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function store(): { store: ScheduleStore; file: string } {
  dir = mkdtempSync(join(tmpdir(), 'nioma-schedule-'))
  const file = join(dir, 'schedules.json')
  return { store: new ScheduleStore(file), file }
}

const input = {
  title: '每天跑测试',
  projectId: 'p1',
  prompt: '跑一遍测试',
  kind: 'interval' as const,
  intervalMinutes: 30,
}

describe('ScheduleStore', () => {
  it('persists lastRunAt and distinguishes omitted bindings from explicit resets', () => {
    const { store: schedules, file } = store()
    const bindings = { channelId: 'c', modelId: 'm' }
    const { id } = schedules.create({ ...input, ...bindings })
    schedules.advance(id, 5_000, 's', 1_000)
    expect(schedules.update(id, { title: 'changed' })).toMatchObject(bindings)
    schedules.update(id, { channelId: undefined, modelId: undefined })
    const saved = new ScheduleStore(file).get(id)
    expect(saved).toMatchObject({ lastRunAt: 1_000, sessionId: 's' })
    expect(saved?.channelId).toBeUndefined()
    expect(saved?.modelId).toBeUndefined()
  })

  it('creates a schedule, persists it and reloads it', () => {
    const { store: scheduleStore, file } = store()
    const created = scheduleStore.create(input, 1_000)

    expect(created).toMatchObject({ title: '每天跑测试', enabled: true, nextRunAt: 1_000 + 30 * 60_000 })
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1)

    const reloaded = new ScheduleStore(file).list()
    expect(reloaded.map((item) => item.id)).toEqual([created.id])
  })

  it('rejects invalid input instead of writing a broken schedule', () => {
    const { store: scheduleStore } = store()
    expect(() => scheduleStore.create({ ...input, prompt: '  ' })).toThrow('任务内容不能为空')
    expect(scheduleStore.list()).toHaveLength(0)
  })

  it('recomputes the next run when the timing changes, and on resume', () => {
    const { store: scheduleStore } = store()
    const created = scheduleStore.create(input, 1_000)

    const same = scheduleStore.update(created.id, { title: '改名' }, 2_000)
    expect(same.nextRunAt).toBe(created.nextRunAt)

    const retimed = scheduleStore.update(created.id, { intervalMinutes: 60 }, 2_000)
    expect(retimed.nextRunAt).toBe(2_000 + 60 * 60_000)

    scheduleStore.update(created.id, { enabled: false }, 3_000)
    const resumed = scheduleStore.update(created.id, { enabled: true }, 4_000)
    expect(resumed.enabled).toBe(true)
    expect(resumed.nextRunAt).toBe(4_000 + 60 * 60_000)
  })

  it('advances the schedule and remembers the target session', () => {
    const { store: scheduleStore } = store()
    const created = scheduleStore.create(input, 1_000)

    scheduleStore.advance(created.id, 9_000, 's2', 5_000)

    expect(scheduleStore.get(created.id)).toMatchObject({
      nextRunAt: 9_000,
      lastRunAt: 5_000,
      sessionId: 's2',
    })
  })

  it('keeps the history bounded and settles a running record', () => {
    const { store: scheduleStore } = store()
    const created = scheduleStore.create(input, 1_000)

    for (let index = 0; index < SCHEDULE_HISTORY_LIMIT + 5; index += 1) {
      scheduleStore.pushRun(created.id, {
        startedAt: index,
        finishedAt: index,
        status: 'done',
      })
    }
    expect(scheduleStore.get(created.id)?.history).toHaveLength(SCHEDULE_HISTORY_LIMIT)

    scheduleStore.pushRun(created.id, { startedAt: 99, status: 'running', runId: 'r1' })
    scheduleStore.settleRun('r1', 'failed', '渠道不可用', 120)

    expect(scheduleStore.get(created.id)?.history[0]).toMatchObject({
      status: 'failed',
      note: '渠道不可用',
      finishedAt: 120,
    })
  })

  it('starts empty when the file is corrupt instead of crashing the app', () => {
    const { store: scheduleStore, file } = store()
    scheduleStore.create(input)
    rmSync(file)
    writeFileSync(file, '{ not json', 'utf8')

    const recovered = new ScheduleStore(file)
    expect(recovered.list()).toEqual([])
    recovered.create(input)
    const backup = readdirSync(dir!).find(name => name.startsWith('schedules.json.corrupt-'))
    expect(readFileSync(join(dir!, backup!), 'utf8')).toBe('{ not json')
    expect(new ScheduleStore(file).list()).toHaveLength(1)
  })
})

describe('ScheduleStore startup hygiene', () => {
  it('marks runs left over from a previous process as interrupted', () => {
    const { store: scheduleStore, file } = store()
    const created = scheduleStore.create(input, 1_000)
    // 模拟“触发后应用直接退出”：磁盘上留下的是一条 running 记录。
    scheduleStore.pushRun(created.id, { startedAt: 5_000, status: 'running', runId: 'r1' })

    const reloaded = new ScheduleStore(file).get(created.id)

    expect(reloaded?.history[0]).toMatchObject({
      status: 'failed',
      note: '应用重启，本次运行中断',
      finishedAt: 5_000,
    })
  })
})

describe('ScheduleStore project migration', () => {
  it('clears the bound session when the project changes and keeps history', () => {
    let dir: string | null = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'nioma-sched-mig-'))
      const store = new ScheduleStore(join(dir, 'schedules.json'))
      const created = store.create(
        {
          title: 't',
          projectId: 'p1',
          prompt: 'do',
          kind: 'interval',
          intervalMinutes: 30,
        },
        1_000,
      )
      store.advance(created.id, 5_000, 's1', 1_000)
      store.pushRun(created.id, { startedAt: 1_000, status: 'done', sessionId: 's1' })

      const updated = store.update(created.id, { projectId: 'p2', prompt: 'new task' }, 2_000)
      expect(updated.projectId).toBe('p2')
      expect(updated.prompt).toBe('new task')
      expect(updated.sessionId).toBeUndefined()
      expect(updated.history).toHaveLength(1)

      // 同一项目内更新内容不会解绑会话。
      store.advance(created.id, 9_000, 's2', 3_000)
      const same = store.update(created.id, { projectId: 'p2', prompt: 'again' }, 4_000)
      expect(same.sessionId).toBe('s2')
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('migrates project tasks and resets old session and output bindings', () => {
  const { store: schedules, file } = store()
  const old = schedules.create({ ...input, sessionId: 'old' })
  expect(old.mode).toBe('agent')
  schedules.update(old.id, { mode: 'chat', projectId: '', output: 'directory',
    directory: '/reports', filename: '{date}.md', sessionId: 'general' })
  const restored = new ScheduleStore(file)
  expect(restored.get(old.id)).toMatchObject({ mode: 'chat', projectId: '', sessionId: 'general',
    output: 'directory', filename: '{date}.md', directory: '/reports' })
  const next = restored.update(old.id, { output: 'session', sessionId: undefined })
  expect(next.directory).toBeUndefined()
  expect(next.filename).toBeUndefined()
  expect(next.sessionId).toBeUndefined()
})

it('persists preset and custom icons across edits and reloads', () => {
  const { store: schedules, file } = store()
  const task = schedules.create(input)
  expect(task.icon).toBe('clock')
  schedules.update(task.id, { icon: 'news' })
  expect(new ScheduleStore(file).get(task.id)?.icon).toBe('news')
  schedules.update(task.id, { icon: '👩🏽‍💻' })
  schedules.update(task.id, { enabled: false })
  expect(new ScheduleStore(file).get(task.id)?.icon).toBe('👩🏽‍💻')
  for (const icon of ['<svg>', '🔥🔥', '../icon.png', 'abc']) {
    expect(() => schedules.update(task.id, { icon })).toThrow('图标')
  }
})
