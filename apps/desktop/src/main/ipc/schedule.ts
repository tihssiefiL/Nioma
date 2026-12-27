import { realpathSync } from 'node:fs'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  SCHEDULE_IPC,
  SCHEDULE_PUSH,
  type Schedule,
  type ScheduleInput,
  type ScheduleRunNowResult,
} from '@nioma/protocol'
import type { Scheduler } from '../services/scheduler'
import type { ScheduleStore } from '../services/schedule-store'
import { describeError } from '@nioma/protocol'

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
  /** 项目工作区是否已在当前安装重新绑定/授权（缺省不做额外拦截）。 */
  isProjectAuthorized?: (projectId: string) => boolean,
): void {
  function assertScheduleProjectAuthorized(input: { mode?: string; projectId?: string }, current?: Schedule) {
    const mode = input.mode ?? current?.mode ?? 'agent'
    const projectId = input.projectId ?? current?.projectId ?? ''
    if (mode === 'chat' || !projectId) return
    if (isProjectAuthorized && !isProjectAuthorized(projectId)) {
      throw new Error(
        describeError('WORKSPACE_REAUTH_REQUIRED', '定时任务依赖的项目工作区待重新绑定/授权'),
      )
    }
  }
  // 原生选择器只授权这次配置的回复导出，不能通过渲染层直接提交任意路径。
  const picked = new Map<number, string>()
  ipcMain.handle(SCHEDULE_IPC.PICK_DIRECTORY, async ({ sender }) => {
    const result = await dialog.showOpenDialog({
      title: '允许定时任务在此目录保存 Markdown 回复', buttonLabel: '选择并授权',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || !result.filePaths[0]) return null
    const root = realpathSync(result.filePaths[0])
    picked.set(sender.id, root)
    return root
  })
  function authorize(sender: number, input: Partial<ScheduleInput>, current?: Schedule) {
    if (input.directory && input.directory !== current?.directory) {
      if (picked.get(sender) !== input.directory) throw new Error('请重新选择并授权保存目录')
    }
  }
  ipcMain.handle(SCHEDULE_IPC.LIST, (): Schedule[] => store.list())

  ipcMain.handle(SCHEDULE_IPC.CREATE, ({ sender }, input: unknown): Schedule => {
    const fields = asInput(input)
    authorize(sender.id, fields)
    assertScheduleProjectAuthorized(fields)
    const created = store.create(fields)
    picked.delete(sender.id)
    broadcast()
    return created
  })

  ipcMain.handle(SCHEDULE_IPC.UPDATE, ({ sender }, id: unknown, patch: unknown): Schedule => {
    const fields = asPatch(patch)
    const current = store.get(assertId(id))
    authorize(sender.id, fields, current)
    if (fields.enabled === true) {
      assertScheduleProjectAuthorized(fields, current)
    }
    const updated = store.update(assertId(id), fields)
    if (fields.output) picked.delete(sender.id)
    broadcast()
    return updated
  })

  ipcMain.handle(SCHEDULE_IPC.REMOVE, (_event, id: unknown): void => {
    store.remove(assertId(id))
    broadcast()
  })

  ipcMain.handle(
    SCHEDULE_IPC.RUN_NOW,
    async (_event, id: unknown): Promise<ScheduleRunNowResult> => {
      const target = assertId(id)
      const result = await scheduler.runNow(target)
      broadcast()
      return result
    },
  )
}

/** IPC 入参来自渲染层，字段逐个收窄，不直接落库。 */
function asInput(value: unknown): ScheduleInput {
  const fields = asPatch(value)
  return {
    ...fields,
    title: fields.title ?? '',
    projectId: fields.projectId ?? '',
    prompt: fields.prompt ?? '',
    kind: fields.kind ?? 'interval',
  }
}

function asPatch(value: unknown): Partial<ScheduleInput> & { enabled?: boolean } {
  const raw = (value ?? {}) as Record<string, unknown>
  const patch: Partial<ScheduleInput> & { enabled?: boolean } = {}
  if (typeof raw.title === 'string') patch.title = raw.title
  if (typeof raw.icon === 'string') patch.icon = raw.icon
  if (raw.mode === 'chat' || raw.mode === 'agent') patch.mode = raw.mode
  if (raw.output === 'session' || raw.output === 'workspace' || raw.output === 'directory') patch.output = raw.output
  if (typeof raw.filename === 'string') patch.filename = raw.filename.trim()
  if (typeof raw.directory === 'string') patch.directory = raw.directory
  if (typeof raw.sessionId === 'string') patch.sessionId = raw.sessionId || undefined
  if (typeof raw.projectId === 'string') patch.projectId = raw.projectId
  if (typeof raw.prompt === 'string') patch.prompt = raw.prompt
  if (typeof raw.channelId === 'string') patch.channelId = raw.channelId || undefined
  if (typeof raw.modelId === 'string') patch.modelId = raw.modelId || undefined
  if (raw.kind === 'daily' || raw.kind === 'interval') patch.kind = raw.kind
  if (typeof raw.intervalMinutes === 'number') patch.intervalMinutes = raw.intervalMinutes
  if (typeof raw.timeOfDay === 'string') patch.timeOfDay = raw.timeOfDay
  if (typeof raw.enabled === 'boolean') patch.enabled = raw.enabled
  return patch
}
