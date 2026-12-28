import { isIconValue } from './icon'

/**
 * 有限的本地定时任务。
 *
 * 刻意的边界：
 * - 只在应用运行时触发（主进程定时器），不装守护进程、不承诺重启补偿；
 * - 沿用项目或通用会话的工具边界，导出目录不授予模型；
 * - 不排期「需要即时判断」的任务：它是提醒与例行工作的补充，不是无人值守平台。
 */

export type ScheduleKind = 'interval' | 'daily'

export interface ScheduleInput {
  title: string
  icon?: string
  /** 旧任务默认 agent。Chat 使用通用助手，projectId 为空字符串。 */
  mode?: 'agent' | 'chat'
  output?: 'session' | 'workspace' | 'directory'
  directory?: string
  filename?: string
  projectId: string
  prompt: string
  kind: ScheduleKind
  /** interval：间隔分钟数（≥5）。 */
  intervalMinutes?: number
  /** daily：本地时间 HH:MM。 */
  timeOfDay?: string
  channelId?: string
  modelId?: string
  /** 目标会话：第一次触发时自动建一条并记住，后续复用同一段对话。 */
  sessionId?: string
}

export type ScheduleRunStatus = 'running' | 'done' | 'failed' | 'skipped'

/** 一次触发的记录。只保留最近若干条，历史不是审计库。 */
export interface ScheduleRun {
  startedAt: number
  finishedAt?: number
  status: ScheduleRunStatus
  /** 失败原因或跳过原因（会话正在运行、渠道不可用…）。 */
  note?: string
  sessionId?: string
  runId?: string
  /** 本轮任务交付结果类别（第十五轮）；旧记录缺省。 */
  resultKind?: import('./task-result').TaskResultKind
  /** 本轮结构化结果摘要（第十五轮）；用于历史恢复后的结果核对。 */
  outcome?: import('./runtime').TurnOutcomeSummary
}

/** “立即运行”的真实结果：区分已启动、已跳过和启动失败。 */
export type ScheduleRunNowResult =
  | { status: 'started'; sessionId: string }
  | { status: 'skipped'; note: string }
  | { status: 'failed'; note: string }

export type ScheduleSuspensionReason = 'workspace-reauth' | 'restore-confirmation'

export interface Schedule extends ScheduleInput {
  id: string
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** 下一次该触发的时间；暂停时保留原值，恢复时重算。 */
  nextRunAt: number
  lastRunAt?: number
  history: ScheduleRun[]
  /**
   * 跨安装恢复后需要用户明确确认/重新授权才能恢复调度；缺省表示无挂起。
   * 用户显式重新启用任务时清除该标记。
   */
  authorizationRequired?: ScheduleSuspensionReason
}

export const SCHEDULE_IPC = {
  LIST: 'schedule:list',
  PICK_DIRECTORY: 'schedule:pickDirectory',
  CREATE: 'schedule:create',
  UPDATE: 'schedule:update',
  REMOVE: 'schedule:remove',
  /** 立刻跑一次，不影响既定排期。 */
  RUN_NOW: 'schedule:runNow',
} as const

/** main → renderer：任务列表或运行记录变了（定时触发或手动运行）。 */
export const SCHEDULE_PUSH = {
  CHANGED: 'schedule:changed',
} as const

/** 间隔下限：再短就不是“例行”，而是在烧 token。 */
export const MIN_SCHEDULE_INTERVAL_MINUTES = 5
/** 每个任务保留的运行记录条数。 */
export const SCHEDULE_HISTORY_LIMIT = 20

/** `HH:MM` → 当天的分钟数；非法返回 null。 */
export function parseTimeOfDay(value: string | undefined): number | null {
  if (typeof value !== 'string') return null
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim())
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

/**
 * 计算下一次触发时间。
 *
 * - interval：从 `from` 起算（创建/恢复时传当前时间，触发后传触发时间）；
 * - daily：下一次到达该本地时刻，今天已过就顺延到明天。
 */
export function nextRunAt(input: ScheduleInput, from: number): number {
  if (input.kind === 'interval') {
    const minutes = Math.max(MIN_SCHEDULE_INTERVAL_MINUTES, input.intervalMinutes ?? 60)
    return from + minutes * 60_000
  }

  const minuteOfDay = parseTimeOfDay(input.timeOfDay) ?? 9 * 60
  const at = new Date(from)
  const target = new Date(at)
  target.setHours(Math.floor(minuteOfDay / 60), minuteOfDay % 60, 0, 0)
  if (target.getTime() <= from) target.setDate(target.getDate() + 1)
  return target.getTime()
}

/** 校验用户输入；返回错误文案而不是抛异常，表单直接显示。 */
export function validateScheduleInput(input: Partial<ScheduleInput>): string | null {
  if (input.icon !== undefined && !isIconValue(input.icon)) return '请选择图标或输入一个 Emoji'
  if (!input.title?.trim()) return '标题不能为空'
  if (input.mode === 'chat' ? !!input.projectId : !input.projectId)
    return input.mode === 'chat' ? 'Chat 任务不能绑定项目' : '必须绑定一个项目'
  if (input.output === 'directory' && !input.directory) return '请选择保存目录'
  if (input.output === 'directory' || input.output === 'workspace') {
    if (!input.filename || !validScheduleFilename(input.filename)) return '请填写有效的 Markdown 文件名，例如 新闻日报-{date}.md'
  }
  if (!input.prompt?.trim()) return '任务内容不能为空'
  if (input.prompt.length > 4000) return '任务内容过长（上限 4000 字）'
  if (input.kind === 'interval') {
    const minutes = input.intervalMinutes
    if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return '请填写间隔分钟数'
    if (minutes < MIN_SCHEDULE_INTERVAL_MINUTES) return `间隔不能小于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟`
    if (minutes > 7 * 24 * 60) return '间隔不能超过 7 天'
  } else if (parseTimeOfDay(input.timeOfDay) === null) {
    return '时间格式应为 HH:MM'
  }
  return null
}

/** 只允许普通 Markdown 文件名，目录单独授权。 */
export function validScheduleFilename(name: string): boolean {
  return name.length <= 72 && /^[^ .][^\\/]*\.md$/i.test(name) &&
    !/[<>:"/\\|?*{}\x00-\x1f]/.test(name.replaceAll('{date}', '')) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name)
}
