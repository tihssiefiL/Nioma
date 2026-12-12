import type { ImplementationPlan } from '@nioma/protocol'

/**
 * 两版计划之间的任务差异。
 *
 * 任务 id 是**按位置重排**的（`t1`…`tn`），跨版本没有稳定身份；因此按标题匹配，
 * 而不是按 id 或下标：改一个词会被算成「新增 + 删除」，这是刻意的取舍——它不会
 * 假装认出了「改名」，但也不会把一次重排误报成一堆改名。
 */
export interface PlanDiff {
  /** 这一版新增的任务标题。 */
  added: string[]
  /** 上一版有、这一版没有的任务标题。 */
  removed: string[]
  /** 两版都有的任务数量。 */
  kept: number
}

function titles(plan: ImplementationPlan): string[] {
  return plan.tasks.map((task) => task.title.trim()).filter(Boolean)
}

/** 没有上一版时，所有任务都算新增。 */
export function diffPlanTasks(
  previous: ImplementationPlan | undefined,
  current: ImplementationPlan,
): PlanDiff {
  const currentTitles = titles(current)
  if (!previous) return { added: currentTitles, removed: [], kept: 0 }

  const before = new Set(titles(previous))
  const after = new Set(currentTitles)
  return {
    added: currentTitles.filter((title) => !before.has(title)),
    removed: titles(previous).filter((title) => !after.has(title)),
    kept: currentTitles.filter((title) => before.has(title)).length,
  }
}
