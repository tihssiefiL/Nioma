/**
 * 第二十五轮 P0：跨安装恢复后的定时任务与自动执行保护。
 *
 * 覆盖：恢复后任务一律暂停并标记需确认/重新授权、旧运行记录/锁不继承、
 * 待授权项目不会自动补跑或通过立即运行/调度器执行、项目重新授权后仍需用户
 * 显式重新启用任务、通用任务需用户确认、重启不补跑、重复恢复不覆盖。
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { readEncryptedArchive } from './prototype/backup'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'
import { Scheduler } from '../services/scheduler'
import { ScheduleStore } from '../services/schedule-store'
import { startScheduledRun } from '../services/schedule-runner'
import { projectGrants } from '../services/project-session-store'
import { isWorkspacePending } from '../services/workspace-authorization'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})
const now = () => 1_700_000_000_000
const PASSPHRASE = 'r25-schedule-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'

function makeInstall(prefix: string, rootKey: Buffer) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, keyring, provider, bundle }
}

function makeRestoreTarget(prefix: string, rootKey: Buffer) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  return { home, root, keyring, provider }
}

describe('round25 schedule restore protection', () => {
  it('suspends restored schedules, clears running state, blocks auto-run until explicit confirmation and project reauthorization', async () => {
    const installA = makeInstall('nioma-r25-sched-a-', randomBytes(32))
    const projectDir = tempDir('nioma-r25-sched-project-')
    const storeA = installA.bundle.projectStoreFactory(installA.home)
    const project = storeA.createProject({ name: 'R25_SCHED', root: projectDir })
    const schedulesA = installA.bundle.scheduleStoreFactory()
    const projectSchedule = schedulesA.create(
      {
        title: '项目定时任务',
        projectId: project.id,
        prompt: 'run project task',
        kind: 'interval',
        intervalMinutes: 30,
      },
      now(),
    )
    schedulesA.advance(projectSchedule.id, now() + 1, undefined, now())
    schedulesA.pushRun(projectSchedule.id, {
      startedAt: now() - 1000,
      status: 'running',
      runId: 'old-run-id',
      sessionId: 'old-session',
    })
    const chatSchedule = schedulesA.create(
      {
        title: '通用定时任务',
        mode: 'chat',
        projectId: '',
        prompt: 'chat task',
        kind: 'interval',
        intervalMinutes: 30,
      },
      now(),
    )
    // 归档打包：确认不包含运行状态/远程配对/密钥。
    const archive = join(tempDir('nioma-r25-sched-archive-'), 'sched.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const archivePaths = Object.keys(readEncryptedArchive(archive, PASSPHRASE).files)
    expect(archivePaths.some((p) => p.startsWith('state/') || p.startsWith('keys/'))).toBe(false)
    expect(archivePaths.some((p) => /remote|iroh|worker-config|channels/.test(p))).toBe(false)

    const targetB = makeRestoreTarget('nioma-r25-sched-b-', randomBytes(32))
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const bundleB = createEncryptedExperimentStorage({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const storeB = bundleB.projectStoreFactory(targetB.home)
    const restoredProject = storeB.getProject(project.id)!
    expect(isWorkspacePending(restoredProject)).toBe(true)

    const readSchedules = (): ScheduleStore => bundleB.scheduleStoreFactory()
    const restored = readSchedules().list()
    expect(restored).toHaveLength(2)
    const restoredProjectSchedule = restored.find((s) => s.id === projectSchedule.id)!
    const restoredChatSchedule = restored.find((s) => s.id === chatSchedule.id)!
    expect(restoredProjectSchedule.enabled).toBe(false)
    expect(restoredProjectSchedule.authorizationRequired).toBe('workspace-reauth')
    expect(restoredChatSchedule.enabled).toBe(false)
    expect(restoredChatSchedule.authorizationRequired).toBe('restore-confirmation')
    // 旧设备运行中的历史记录不继承为 running（无运行锁/PID 语义）。
    const runningEntry = restoredProjectSchedule.history.find((r) => r.runId === 'old-run-id')!
    expect(runningEntry.status).toBe('failed')
    expect(runningEntry.finishedAt).toBe(now())
    expect(runningEntry.note).toContain('未继承旧设备')

    // 调度器：即使记录被错误置为启用（模拟非正常路径），待授权项目/挂起任务也不会执行。
    const runs: string[] = []
    const workspaceBlockedReason = (schedule: { mode?: string; projectId: string }): string | null => {
      if (schedule.mode === 'chat') return null
      const project = storeB.getProject(schedule.projectId)
      if (!project) return '项目不存在'
      return isWorkspacePending(project) ? '项目工作区待重新绑定/授权' : null
    }
    const makeScheduler = (store: ScheduleStore, clock: () => number): Scheduler =>
      new Scheduler({
        store,
        run: async (schedule) => {
          runs.push(schedule.id)
          return { sessionId: 's', runId: `run-${runs.length}` }
        },
        isBusy: () => false,
        workspaceBlockedReason,
        now: clock,
      })

    // 手动「立即运行」在挂起状态被拒绝（不执行、不产生副作用）。
    const schedulerPending = makeScheduler(readSchedules(), () => now() + 3600_000)
    const runNowProject = await schedulerPending.runNow(projectSchedule.id)
    expect(runNowProject.status).toBe('skipped')
    if (runNowProject.status === 'skipped') expect(runNowProject.note).toMatch(/跨安装恢复/)
    const runNowChat = await schedulerPending.runNow(chatSchedule.id)
    expect(runNowChat.status).toBe('skipped')
    if (runNowChat.status === 'skipped') expect(runNowChat.note).toMatch(/跨安装恢复/)
    expect(runs).toEqual([])

    // 直接篡改 schedule 文件为 enabled=true 且去掉标记（模拟非正常路径）：
    // 调度器仍必须因项目待授权而暂停且不运行。
    const rawFile = bundleB.schedulePersistence.read()
    expect(rawFile.kind).toBe('ok')
    if (rawFile.kind !== 'ok') throw new Error('schedules unreadable')
    const tampered = JSON.parse(JSON.stringify(rawFile.value)) as {
      items: Array<Record<string, unknown>>
    }
    for (const item of tampered.items) {
      if (item.id === projectSchedule.id) {
        item.enabled = true
        delete item.authorizationRequired
        item.nextRunAt = now() + 1000
      }
    }
    bundleB.schedulePersistence.write(tampered as never)
    const tamperedScheduler = makeScheduler(readSchedules(), () => now() + 3600_000)
    await tamperedScheduler.tick()
    expect(runs).toEqual([])
    const pausedAfterTick = readSchedules().get(projectSchedule.id)!
    expect(pausedAfterTick.enabled).toBe(false)
    expect(pausedAfterTick.authorizationRequired).toBe('workspace-reauth')
    expect(pausedAfterTick.history[0]?.status).toBe('skipped')
    expect(pausedAfterTick.history[0]?.note).toMatch(/待重新绑定\/授权/)

    // 恢复原归档内容（重新写入正确挂起状态），然后用户在当前安装重新绑定项目。
    // 注意这里仅撤销测试内篡改，不改变真实恢复语义：重新读取已持久化状态后
    // 先重新设置挂起标记以验证后续流程。
    bundleB.schedulePersistence.write(rawFile.value as never)
    storeB.rebindWorkspace(project.id, { root: projectDir, mode: 'write' })
    const activeProject = storeB.getProject(project.id)!
    expect(projectGrants(activeProject)[0]).toMatchObject({ root: realpathSync(projectDir), mode: 'write' })

    // 项目已授权，但恢复的任务仍需用户显式重新启用（不会自动恢复调度）。
    await makeScheduler(readSchedules(), () => now() + 3600_000).tick()
    expect(runs).toEqual([])
    const stillPaused = readSchedules().get(projectSchedule.id)!
    expect(stillPaused.enabled).toBe(false)
    expect(stillPaused.authorizationRequired).toBe('workspace-reauth')

    // 用户显式重新启用：清掉挂起标记并重算排期（不补跑旧时间点）。
    const enabled = readSchedules().update(projectSchedule.id, { enabled: true }, now() + 3600_000)
    expect(enabled.enabled).toBe(true)
    expect(enabled.authorizationRequired).toBeUndefined()
    expect(enabled.nextRunAt).toBeGreaterThan(now() + 3600_000)
    // 还未到新排期：tick 不运行。
    await makeScheduler(readSchedules(), () => now() + 3600_000).tick()
    expect(runs).toEqual([])
    // 到达新排期后正常触发一次。
    await makeScheduler(readSchedules(), () => enabled.nextRunAt + 1).tick()
    expect(runs).toEqual([projectSchedule.id])

    // 通用（chat）任务：重新授权不相关，但必须用户显式确认启用后才调度。
    const chatEnabled = readSchedules().update(chatSchedule.id, { enabled: true }, now() + 3600_000)
    expect(chatEnabled.authorizationRequired).toBeUndefined()
    await makeScheduler(readSchedules(), () => chatEnabled.nextRunAt + 1).tick()
    expect(runs).toEqual([projectSchedule.id, chatSchedule.id])

    // 重启：错过触发不补跑，只记录 skipped 并推进排期。
    const storeRepo = readSchedules()
    storeRepo.advance(projectSchedule.id, now() + 1, undefined, now())
    const restartRuns: string[] = []
    const restarted = new Scheduler({
      store: readSchedules(),
      run: async (schedule) => {
        restartRuns.push(schedule.id)
        return { sessionId: 's', runId: 'r' }
      },
      isBusy: () => false,
      workspaceBlockedReason,
      now: () => now() + 7200_000,
    })
    restarted.start()
    restarted.stop()
    expect(restartRuns).toEqual([])
    expect(readSchedules().get(projectSchedule.id)?.history[0]?.status).toBe('skipped')
    expect(readSchedules().get(projectSchedule.id)?.nextRunAt).toBeGreaterThan(now() + 7200_000)

    // 重复恢复到已有安装目录：拒绝覆盖，现有定时任务状态不被改变。
    const beforeRepeated = JSON.stringify(readSchedules().list())
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: targetB.root,
        provider: targetB.provider,
        now,
      }),
    ).toThrow(/恢复目标已有数据/)
    expect(JSON.stringify(readSchedules().list())).toBe(beforeRepeated)
  })

  it('scheduled runner refuses pending workspace even if invoked directly', async () => {
    const installA = makeInstall('nioma-r25-schedrun-a-', randomBytes(32))
    const projectDir = tempDir('nioma-r25-schedrun-project-')
    const storeA = installA.bundle.projectStoreFactory(installA.home)
    const project = storeA.createProject({ name: 'R25_SCHED_RUN', root: projectDir })
    const schedule = installA.bundle.scheduleStoreFactory().create(
      {
        title: 'direct',
        projectId: project.id,
        prompt: 'p',
        kind: 'interval',
        intervalMinutes: 30,
      },
      now(),
    )
    const archive = join(tempDir('nioma-r25-schedrun-archive-'), 'schedrun.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const targetB = makeRestoreTarget('nioma-r25-schedrun-b-', randomBytes(32))
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const bundleB = createEncryptedExperimentStorage({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    let started = 0
    await expect(
      startScheduledRun(
        {
          store: bundleB.projectStoreFactory(targetB.home),
          channelService: { list: () => [{ id: 'c1' }] } as never,
          sessionLog: bundleB.sessionLog,
          memoryStore: { all: () => [] } as never,
          skillStore: { catalogForSession: () => [] } as never,
          runtime: {
            startRun: async () => {
              started += 1
              return { runId: 'should-not-start' }
            },
          },
        },
        schedule,
      ),
    ).rejects.toThrow(/WORKSPACE_REAUTH_REQUIRED/)
    expect(started).toBe(0)
  })
})
