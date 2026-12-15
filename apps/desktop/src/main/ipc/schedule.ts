import { BrowserWindow, ipcMain } from 'electron'
import { SCHEDULE_IPC, SCHEDULE_PUSH, type Schedule, type ScheduleInput } from '@nioma/protocol'
import type { Scheduler } from '../services/scheduler'
import type { ScheduleStore } from '../services/schedule-store'

function assertId(id: unknown): string {
  if (typeof id !== 'string' || !id) throw new Error('定时任务 ID 无效')
  return id
}

/** 列表或记录变化时通知所有窗口：定时触发不经过渲染层，靠推送刷新。 */
export function broadcastSchedules(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(SCHEDULE_PUSH.CHANGED)
  }
}

export function registerScheduleIpc(
  store: ScheduleStore,
  scheduler: Scheduler,
  broadcast: () => void = broadcastSchedules,
): void {
  ipcMain.handle(SCHEDULE_IPC.LIST, (): Schedule[] => store.list())

  ipcMain.handle(SCHEDULE_IPC.CREATE, (_event, input: unknown): Schedule => {
    const created = store.create(asInput(input))
    broadcast()
    return created
  })

  ipcMain.handle(SCHEDULE_IPC.UPDATE, (_event, id: unknown, patch: unknown): Schedule => {
    const updated = store.update(assertId(id), asPatch(patch))
    broadcast()
    return updated
  })

  ipcMain.handle(SCHEDULE_IPC.REMOVE, (_event, id: unknown): void => {
    store.remove(assertId(id))
    broadcast()
  })

  ipcMain.handle(SCHEDULE_IPC.RUN_NOW, async (_event, id: unknown): Promise<Schedule> => {
    const target = assertId(id)
    await scheduler.runNow(target)
    broadcast()
    const updated = store.get(target)
    if (!updated) throw new Error('定时任务不存在，请刷新列表')
    return updated
  })
}

/** IPC 入参来自渲染层，字段逐个收窄，不直接落库。 */
function asInput(value: unknown): ScheduleInput {
  const raw = (value ?? {}) as Record<string, unknown>
  return {
    title: typeof raw.title === 'string' ? raw.title : '',
    projectId: typeof raw.projectId === 'string' ? raw.projectId : '',
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    kind: raw.kind === 'daily' ? 'daily' : 'interval',
    ...(typeof raw.intervalMinutes === 'number' ? { intervalMinutes: raw.intervalMinutes } : {}),
    ...(typeof raw.timeOfDay === 'string' ? { timeOfDay: raw.timeOfDay } : {}),
    ...(typeof raw.channelId === 'string' && raw.channelId ? { channelId: raw.channelId } : {}),
    ...(typeof raw.modelId === 'string' && raw.modelId ? { modelId: raw.modelId } : {}),
  }
}

function asPatch(value: unknown): Partial<ScheduleInput> & { enabled?: boolean } {
  const raw = (value ?? {}) as Record<string, unknown>
  const patch: Partial<ScheduleInput> & { enabled?: boolean } = {}
  if (typeof raw.title === 'string') patch.title = raw.title
  if (typeof raw.projectId === 'string' && raw.projectId.trim()) patch.projectId = raw.projectId
  if (typeof raw.prompt === 'string') patch.prompt = raw.prompt
  if (typeof raw.channelId === 'string') patch.channelId = raw.channelId || undefined
  if (typeof raw.modelId === 'string') patch.modelId = raw.modelId || undefined
  if (raw.kind === 'daily' || raw.kind === 'interval') patch.kind = raw.kind
  if (typeof raw.intervalMinutes === 'number') patch.intervalMinutes = raw.intervalMinutes
  if (typeof raw.timeOfDay === 'string') patch.timeOfDay = raw.timeOfDay
  if (typeof raw.enabled === 'boolean') patch.enabled = raw.enabled
  return patch
}
