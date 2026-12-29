/**
 * 第二十二轮任务选择：CLI、预检、预算、执行器、报告生成器共享的唯一任务选择逻辑。
 *
 * 规则：
 * - `--tasks A1` / `--tasks A1,B1`：严格使用显式指定的任务子集；未知/重复/空/非法 ID 一律报错，
 *   不做静默丢弃或回退到首批 10 项；
 * - `--first-batch`：固定使用首批 10 项任务（与目录 FIRST_BATCH_TASK_IDS 一致）；
 * - 两者同时出现视为冲突参数，报错拒绝；
 * - 未指定任务范围时：dry-run / preflight / real-provider 默认首批 10 项，
 *   offline / mock-provider 默认演练子集（A1/B1/C1/E1）。
 */
import type { TaskDef } from './types'
import { FIRST_BATCH_TASK_IDS, ROUND22_TASKS, firstBatchTasks, getTask } from './catalog'

export const REHEARSAL_TASK_IDS = ['A1', 'B1', 'C1', 'E1'] as const

export type TaskSelectionSource = 'explicit-tasks' | 'first-batch' | 'rehearsal-tasks' | 'launch-check-tasks'

export interface TaskSelection {
  tasks: TaskDef[]
  taskIds: string[]
  source: TaskSelectionSource
  errors: string[]
}

const TASK_ID_PATTERN = /^[A-F][1-5]$/

/** 解析并校验 `--tasks` 的值；返回合法 ID（已去重前先报重复）与所有错误。 */
export function parseTaskIds(raw: string): { ids: string[]; errors: string[] } {
  const errors: string[] = []
  const ids: string[] = []
  const seen = new Set<string>()
  const parts = raw.split(',').map((item) => item.trim())
  if (parts.every((item) => item.length === 0)) {
    return { ids: [], errors: ['--tasks 不能为空：需要至少一个任务 ID（例如 A1 或 A1,B1）'] }
  }
  for (const part of parts) {
    if (!part) {
      errors.push('--tasks 含空任务项（例如连续逗号或末尾逗号），请检查任务列表')
      continue
    }
    const id = part.toUpperCase()
    if (!TASK_ID_PATTERN.test(id)) {
      if (/^[A-Z][0-9]{1,2}$/.test(id)) {
        errors.push(`未知任务：${part}（任务目录中不存在该任务 ID）`)
      } else {
        errors.push(`非法任务 ID：${part}（格式应为 A1–F5，例如 A1、B2）`)
      }
      continue
    }
    if (!ROUND22_TASKS.some((task) => task.id === id)) {
      errors.push(`未知任务：${part}（任务目录中不存在该任务 ID）`)
      continue
    }
    if (seen.has(id)) {
      errors.push(`--tasks 存在重复任务：${id}（请去重后再执行）`)
      continue
    }
    seen.add(id)
    ids.push(id)
  }
  return { ids, errors }
}

/** 唯一任务选择入口：所有报告与预算计划都必须通过它得到任务集合。 */
export function selectRound22Tasks(input: {
  mode: string
  tasks: readonly string[]
  firstBatchRequested: boolean
  runRehearsal: boolean
  /** 命令行是否显式出现过 `--tasks`（即使值非法导致 tasks 为空也不得回退到首批）。 */
  tasksRequested?: boolean
}): TaskSelection {
  if (input.tasks.length > 0) {
    return {
      tasks: input.tasks.map((id) => getTask(id)),
      taskIds: [...input.tasks],
      source: 'explicit-tasks',
      errors: [],
    }
  }
  if (input.tasksRequested) {
    // 显式 --tasks 但解析失败（未知/重复/空/非法）：返回空集合，绝不静默扩回首批 10 项。
    return { tasks: [], taskIds: [], source: 'explicit-tasks', errors: [] }
  }
  if (input.firstBatchRequested) {
    return {
      tasks: firstBatchTasks(),
      taskIds: [...FIRST_BATCH_TASK_IDS],
      source: 'first-batch',
      errors: [],
    }
  }
  if (input.mode === 'offline' || input.mode === 'mock-provider') {
    return {
      tasks: REHEARSAL_TASK_IDS.map((id) => getTask(id)),
      taskIds: [...REHEARSAL_TASK_IDS],
      source: 'rehearsal-tasks',
      errors: [],
    }
  }
  if (input.mode === 'offline-launch-check') {
    return {
      tasks: [getTask('A1')],
      taskIds: ['A1'],
      source: 'launch-check-tasks',
      errors: [],
    }
  }
  return {
    tasks: firstBatchTasks(),
    taskIds: [...FIRST_BATCH_TASK_IDS],
    source: 'first-batch',
    errors: [],
  }
}
