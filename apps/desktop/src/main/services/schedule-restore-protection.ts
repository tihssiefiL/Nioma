import type { ScheduleRun } from '@nioma/protocol'

/**
 * 跨安装恢复后的定时任务保护（第二十五轮 P0）。
 *
 * - 恢复后的任务一律暂停（enabled=false），不会随应用启动自动补跑旧设备错过的触发；
 * - 绑定项目的任务标记 workspace-reauth：项目重新绑定/授权后仍需用户显式重新启用；
 * - 通用/聊天任务标记 restore-confirmation：只需用户显式确认（重新启用）；
 * - 旧设备遗留的 running 运行记录不继承：改写为 failed 并写明原因，不保留运行锁/PID 语义。
 */
export interface ScheduleRestoreProtectionOptions {
  restoredAt: number
}

function sanitizeRunHistory(history: unknown, restoredAt: number): ScheduleRun[] {
  if (!Array.isArray(history)) return []
  return history.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {
        startedAt: restoredAt,
        finishedAt: restoredAt,
        status: 'skipped',
        note: '跨安装恢复后清理了无效运行记录',
      }
    }
    const entry = { ...(raw as Record<string, unknown>) } as unknown as ScheduleRun
    if (entry.status === 'running' || entry.finishedAt === undefined) {
      return {
        ...entry,
        startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : restoredAt,
        finishedAt: restoredAt,
        status: 'failed',
        note: '跨安装恢复后未继承旧设备的运行状态',
      }
    }
    return entry
  })
}

/**
 * 变换归档中的 schedules.json 内容（不修改归档/manifest 原始哈希；恢复验证使用
 * 变换后内容的哈希作为期望值）。
 */
export function prepareRestoredScheduleFile(
  value: unknown,
  options: ScheduleRestoreProtectionOptions,
): { value: unknown; changed: boolean } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { value, changed: false }
  }
  const file = value as { items?: unknown; [key: string]: unknown }
  if (!Array.isArray(file.items)) return { value, changed: false }
  let changed = false
  const items = file.items.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
    const schedule = { ...(raw as Record<string, unknown>) }
    const projectId = typeof schedule.projectId === 'string' ? schedule.projectId : ''
    const mode = schedule.mode === 'chat' ? 'chat' : 'agent'
    const requiresWorkspace = mode !== 'chat' && projectId !== ''
    const next = {
      ...schedule,
      enabled: false,
      authorizationRequired: requiresWorkspace ? 'workspace-reauth' : 'restore-confirmation',
      history: sanitizeRunHistory(schedule.history, options.restoredAt),
      updatedAt: options.restoredAt,
    }
    changed = true
    return next
  })
  return { value: { ...file, items }, changed }
}
