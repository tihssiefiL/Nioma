import type { ImplementationPlan, ImplementationTask } from '@nioma/protocol'

/**
 * 两版计划之间的任务差异。
 *
 * 任务 id 是**按位置重排**的（`t1`…`tn`），跨版本没有稳定身份；因此按标题匹配，
 * 而不是按 id 或下标：改一个词会被算成「新增 + 删除」，这是刻意的取舍——它不会
 * 假装认出了「改名」，但也不会把一次重排误报成一堆改名。
 *
 * 标题相同但内容变了（目标、验收、授权、负责人……）单列在 `modified` 里：只看
 * 「新增/删除」会让用户以为「什么都没改」，而退回重生的计划往往正是这种情况。
 */
export interface PlanDiff {
  /** 这一版新增的任务标题。 */
  added: string[]
  /** 上一版有、这一版没有的任务标题。 */
  removed: string[]
  /** 两版都有的任务数量。 */
  kept: number
  /** 标题相同但字段有变化的任务，以及变了哪些字段（中文标签）。 */
  modified: Array<{ title: string; fields: string[] }>
}

/** 参与对比的字段与展示用中文标签。 */
const DIFF_FIELDS: Array<{ key: keyof ImplementationTask; label: string }> = [
  { key: 'objective', label: '目标' },
  { key: 'ownerAgentId', label: '负责人' },
  { key: 'writeScope', label: '授权' },
  { key: 'acceptanceCriteria', label: '验收' },
  { key: 'expectedOutputs', label: '产物' },
  { key: 'dependencies', label: '依赖' },
  { key: 'allowedTools', label: '工具' },
]

function titles(plan: ImplementationPlan): string[] {
  return plan.tasks.map((task) => task.title.trim()).filter(Boolean)
}

/** 字段归一化成可比较的字符串：数组排序后连接，避免顺序差异被当成变化。 */
function fieldValue(task: ImplementationTask, key: keyof ImplementationTask): string {
  const value = task[key]
  if (Array.isArray(value)) return [...(value as string[])].sort().join('|')
  return typeof value === 'string' ? value.trim() : String(value ?? '')
}

/** 没有上一版时，所有任务都算新增。 */
export function diffPlanTasks(
  previous: ImplementationPlan | undefined,
  current: ImplementationPlan,
): PlanDiff {
  const currentTitles = titles(current)
  if (!previous) return { added: currentTitles, removed: [], kept: 0, modified: [] }

  const before = new Set(titles(previous))
  const after = new Set(currentTitles)
  const added = currentTitles.filter((title) => !before.has(title))
  const removed = titles(previous).filter((title) => !after.has(title))
  const kept = currentTitles.filter((title) => before.has(title)).length

  // 只对「两版都有」的任务做字段级比较；同名任务取上一版第一个匹配。
  const previousByTitle = new Map(previous.tasks.map((task) => [task.title.trim(), task]))
  const modified: Array<{ title: string; fields: string[] }> = []
  for (const task of current.tasks) {
    const title = task.title.trim()
    const before2 = previousByTitle.get(title)
    if (!title || !before2) continue
    const fields = DIFF_FIELDS.filter(
      ({ key }) => fieldValue(before2, key) !== fieldValue(task, key),
    ).map(({ label }) => label)
    if (fields.length > 0) modified.push({ title, fields })
  }

  return { added, removed, kept, modified }
}
