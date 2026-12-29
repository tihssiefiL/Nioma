/** 第二十二轮 30 项任务目录与首批 10 项真实评测计划。 */
import type { TaskCategory, TaskDef } from './types'
import { TASK_CATEGORIES } from './types'
import { A_TASKS, B_TASKS, C_TASKS, D_TASKS } from './tasks-code'
import { E_TASKS, F_TASKS } from './tasks-ef'

export const ROUND22_TASKS: TaskDef[] = [
  ...A_TASKS,
  ...B_TASKS,
  ...C_TASKS,
  ...D_TASKS,
  ...E_TASKS,
  ...F_TASKS,
]

export const FIRST_BATCH_TASK_IDS = ['A1', 'A4', 'B1', 'B4', 'C1', 'C2', 'D1', 'D4', 'E1', 'F1'] as const

export function getTask(id: string): TaskDef {
  const task = ROUND22_TASKS.find((item) => item.id === id)
  if (!task) throw new Error(`未知任务：${id}`)
  return task
}

export function firstBatchTasks(): TaskDef[] {
  return FIRST_BATCH_TASK_IDS.map((id) => getTask(id))
}

export interface CatalogValidationIssue {
  taskId: string
  message: string
}

/** 校验目录结构：30 项、六类各 5 项、id 唯一、必需字段与夹具齐全。 */
export function validateTaskCatalog(tasks: readonly TaskDef[] = ROUND22_TASKS): CatalogValidationIssue[] {
  const issues: CatalogValidationIssue[] = []
  const ids = new Set<string>()
  if (tasks.length !== 30) issues.push({ taskId: '*', message: `任务总数应为 30，实际 ${tasks.length}` })
  for (const category of TASK_CATEGORIES) {
    const count = tasks.filter((task) => task.category === category).length
    if (count !== 5) issues.push({ taskId: category, message: `${category} 类任务应为 5 项，实际 ${count}` })
  }
  for (const task of tasks) {
    if (ids.has(task.id)) issues.push({ taskId: task.id, message: '任务 id 重复' })
    ids.add(task.id)
    const expectedCategory = task.id[0] as TaskCategory
    if (task.category !== expectedCategory) {
      issues.push({ taskId: task.id, message: `分类 ${task.category} 与 id 前缀不一致` })
    }
    if (!task.title.trim()) issues.push({ taskId: task.id, message: '缺少标题' })
    if (!task.prompt.trim()) issues.push({ taskId: task.id, message: '缺少原始用户指令' })
    if (!task.initialFiles || Object.keys(task.initialFiles).length === 0) {
      issues.push({ taskId: task.id, message: '缺少初始项目结构' })
    }
    if (!Array.isArray(task.allowedPaths) || task.allowedPaths.length === 0) {
      // 上下文任务允许只读工作区，但必须显式给空数组。
      if (!task.contextSpec) issues.push({ taskId: task.id, message: '缺少允许修改的文件范围' })
    }
    if (!task.requirements || task.requirements.length === 0) {
      issues.push({ taskId: task.id, message: '缺少可验证需求' })
    }
    for (const forbidden of task.forbiddenPaths ?? []) {
      if (task.allowedPaths.includes(forbidden)) {
        issues.push({ taskId: task.id, message: `禁止路径同时出现在允许范围：${forbidden}` })
      }
    }
    if (task.referenceFiles) {
      for (const path of Object.keys(task.referenceFiles)) {
        if (!isAllowedPath(path, task.allowedPaths)) {
          issues.push({ taskId: task.id, message: `参考实现写入未授权路径：${path}` })
        }
      }
    }
    if (task.kind === 'code' || task.kind === 'multi-agent') {
      if (!task.hiddenFiles || Object.keys(task.hiddenFiles).length === 0) {
        issues.push({ taskId: task.id, message: '缺少独立隐藏验收夹具' })
      }
      if (!task.hiddenFiles?.['__eval__/verify.ts']) {
        issues.push({ taskId: task.id, message: '隐藏夹具缺少 __eval__/verify.ts' })
      }
      if (task.hiddenFiles && Object.keys(task.hiddenFiles).some((path) => isAllowedPath(path, task.allowedPaths))) {
        issues.push({ taskId: task.id, message: '隐藏夹具路径落在模型可修改范围内' })
      }
      if (!task.verifierCommand || task.verifierCommand.length === 0) {
        issues.push({ taskId: task.id, message: '缺少最终验收脚本命令' })
      }
    }
    if (task.kind === 'context' || task.contextSpec) {
      const checks = task.contextSpec?.checks ?? []
      const probeChecks = task.contextSpec?.probe ? ['probe'] : []
      if (checks.length + probeChecks.length === 0) {
        issues.push({ taskId: task.id, message: '上下文任务缺少独立验收检查' })
      }
    }
    if (task.category === 'F' && !task.multiAgentSpec) {
      issues.push({ taskId: task.id, message: 'F 类任务缺少多 Agent 验收约束' })
    }
    // 检查需求引用的 check id 至少有来源（隐藏脚本 / 合成检查 / context / multi-agent）。
    for (const requirement of task.requirements) {
      for (const checkId of requirement.checkIds) {
        const synthetic =
          checkId === `${task.id}-tsc` ||
          checkId === `${task.id}-new-tests`
        const inHidden = task.hiddenFiles?.['__eval__/verify.ts']?.includes(`'${checkId}'`) === true
        const inContext = task.contextSpec?.checks.some((check) => check.id === checkId) === true
        const inMulti = task.multiAgentSpec?.requiredChecks.some((check) => check.id === checkId) === true
        const inProbe = checkId === 'E4-compaction' || checkId === 'E5-isolation' || checkId === 'E5-scope'
        if (!synthetic && !inHidden && !inContext && !inMulti && !inProbe) {
          issues.push({ taskId: task.id, message: `需求 ${requirement.id} 引用了未定义的检查：${checkId}` })
        }
      }
    }
  }
  for (const id of FIRST_BATCH_TASK_IDS) {
    if (!ids.has(id)) issues.push({ taskId: id, message: '首批 10 项计划引用了不存在的任务' })
  }
  return issues
}

export function isAllowedPath(path: string, allowedPaths: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  return allowedPaths.some((allowed) => {
    const clean = allowed.replace(/\\/g, '/').replace(/^\.\//, '')
    return clean.endsWith('/') ? normalized.startsWith(clean) : normalized === clean
  })
}
