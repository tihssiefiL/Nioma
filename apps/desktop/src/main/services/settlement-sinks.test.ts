import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageLedger } from './usage-ledger'
import { SessionLog, type SessionLogStorage } from './session-log'
import { Scheduler } from './scheduler'
import { ScheduleStore, type ScheduleFile } from './schedule-store'
import { WorkerTaskStore } from './worker/worker-task-store'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-settle-sink-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function usageEntry(turnId: string) {
  return {
    turnId,
    sessionId: 's1',
    source: 'user' as const,
    status: 'done' as const,
    at: 1000,
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
  }
}

describe('终态结算下沉幂等保护', () => {
  it('UsageLedger 按 turnId 幂等：重复/补偿 append 不重复记账，写入失败返回 false', () => {
    const dir = tempDir()
    const ledgerPath = join(dir, 'usage-ledger.jsonl')
    const ledger = new UsageLedger({ ledgerPath, metaPath: join(dir, 'meta.json'), dedupeByTurnId: true })
    expect(ledger.append(usageEntry('turn-1'))).toBe(true)
    expect(ledger.append(usageEntry('turn-1'))).toBe(true)
    ledger.appendMany([usageEntry('turn-1'), usageEntry('turn-2')])
    const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines.map((line) => (JSON.parse(line) as { turnId: string }).turnId)).toEqual([
      'turn-1',
      'turn-2',
    ])

    // 不可写路径：返回 false 供结算状态机进入待补偿，不抛出。
    const blockedDir = tempDir()
    const blocked = new UsageLedger({
      ledgerPath: blockedDir,
      metaPath: join(blockedDir, 'meta.json'),
    })
    expect(blocked.append(usageEntry('turn-x'))).toBe(false)
  })

  it('SessionLog.appendTurnEnd 幂等：补偿重试不会重复写入同一 turn/end', () => {
    const events: unknown[] = []
    let failOnce = true
    const storage: SessionLogStorage = {
      readText: () => null,
      appendEvent: (_sessionId, event) => {
        if (failOnce) {
          failOnce = false
          throw new Error('append failed')
        }
        events.push(event)
      },
      readThinking: () => null,
      writeThinking: () => undefined,
      dirFor: () => tempDir(),
    }
    const log = new SessionLog(undefined, storage)
    const turn = {
      id: 'run-1',
      text: '完成',
      status: 'done' as const,
      changes: [],
      steps: [],
    }
    expect(() => log.appendTurnEnd('s1', turn)).toThrow('append failed')
    log.appendTurnEnd('s1', turn)
    log.appendTurnEnd('s1', turn)
    expect(events.filter((event) => (event as { type: string }).type === 'turn/end')).toHaveLength(1)
  })

  it('Scheduler.settle 在存储失败时返回 false 并保留待补偿；补偿不重复导出报告', async () => {
    let failWrites = 0
    let stored: ScheduleFile | undefined
    const persistence = {
      read: () =>
        stored ? ({ kind: 'ok' as const, value: stored }) : ({ kind: 'missing' as const }),
      write: (value: ScheduleFile) => {
        if (failWrites > 0) {
          failWrites -= 1
          throw new Error('disk full')
        }
        stored = value
      },
    }
    const store = new ScheduleStore(join(tempDir(), 'schedules.json'), persistence)
    let saves = 0
    const scheduler = new Scheduler({
      store,
      run: async () => ({
        sessionId: 's1',
        runId: 'run-1',
        saveReply: () => {
          saves += 1
          return 'report.md'
        },
      }),
      isBusy: () => false,
      now: () => 1000,
    })
    const created = store.create({
      title: '每日报告',
      projectId: 'p1',
      prompt: '生成报告',
      kind: 'interval',
      intervalMinutes: 30,
      output: 'session',
    }, 100)
    store.advance(created.id, 200, undefined, 100)
    await scheduler.runNow(created.id)
    const outcome = {
      toolFailureCount: 0,
      unresolvedFailures: 0,
      unresolvedTools: [],
      unresolvedDetails: [],
      verification: 'not-run' as const,
    }
    failWrites = 1
    expect(
      scheduler.settle('run-1', true, undefined, '报告正文', { status: 'done', outcome }),
    ).toBe(false)
    // 落盘失败回滚内存：仍是 running，可被补偿重新结算。
    expect(store.list()[0]?.history[0]?.status).toBe('running')
    expect(
      scheduler.settle('run-1', true, undefined, '报告正文', { status: 'done', outcome }),
    ).toBe(true)
    expect(saves).toBe(1)
    const run = store.list()[0]?.history[0]
    expect(run?.status).toBe('done')
    expect(run?.finishedAt).toBe(1000)
    expect(run?.note).toContain('report.md')
  })

  it('ScheduleStore 启动对账把遗留 running 标记为 interrupted 的失败记录', () => {
    const dir = tempDir()
    const file = join(dir, 'schedules.json')
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        items: [
          {
            id: 'schedule-1',
            title: '定时任务',
            projectId: 'p1',
            prompt: 'x',
            kind: 'interval',
            intervalMinutes: 30,
            enabled: true,
            nextRunAt: 9999,
            history: [{ startedAt: 100, runId: 'run-1', status: 'running' }],
          },
        ],
      }),
    )
    const store = new ScheduleStore(file)
    const run = store.list()[0]?.history[0]
    expect(run?.status).toBe('failed')
    expect(run?.resultKind).toBe('interrupted')
    expect(run?.finishedAt).toBe(100)
    expect(run?.note).toContain('中断')
  })

  it('WorkerTaskStore 落盘失败回滚内存；重启对账清理旧审批请求', () => {
    const dir = tempDir()
    const file = join(dir, 'tasks.json')
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 'wt-1',
            projectId: 'p1',
            input: { projectId: 'p1', title: '等待审批', description: 'x' },
            status: 'waiting_approval',
            attempt: 1,
            createdAt: 1000,
            startedAt: 2000,
            awaitingApproval: { interactionId: 'i-old', since: 2100 },
            messages: [],
          },
        ],
      }),
    )
    const store = new WorkerTaskStore(file)
    const loaded = store.get('wt-1')
    expect(loaded?.status).toBe('interrupted')
    expect(loaded?.awaitingApproval).toBeUndefined()

    // 落盘失败：内存不残留半写状态，重试仍可生效。
    const blocker = `${file}.tmp`
    mkdirSync(blocker)
    expect(() => store.update('wt-1', { error: 'write-fail' })).toThrow()
    expect(store.get('wt-1')?.error).toContain('重启')
    rmSync(blocker, { recursive: true, force: true })
    store.update('wt-1', { error: 'retry-ok' })
    expect(store.get('wt-1')?.error).toBe('retry-ok')
  })
})
