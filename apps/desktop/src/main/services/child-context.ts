/**
 * 子 Agent 上下文精简（第十一轮 P1）。
 *
 * 只做「有上限的保留」而不是清空：
 * - 项目规则（AGENTS.md 等）与安全约束不裁剪；
 * - 长期记忆保留最新的项目级/全局条目，项目级优先，超过预算才裁剪最旧条目；
 * - 待办只保留未完成项（子任务不需要已完成清单）；
 * - 技能目录截断超长描述并限制条数；
 * - 不删除用户最新纠正：按 updatedAt 降序保留最新。
 */

export const CHILD_MEMORY_MAX_ENTRIES = 24
export const CHILD_MEMORY_MAX_CHARS = 3500
export const CHILD_TODO_LIMIT = 20
export const CHILD_TASK_LIMIT = 20
export const CHILD_SKILL_LIMIT = 40
export const CHILD_SKILL_DESCRIPTION_LIMIT = 200

export interface ChildMemoryLike {
  text: string
  updatedAt?: number
  projectId?: string
}

export function trimChildMemories<T extends ChildMemoryLike>(
  items: readonly T[],
  options: { maxEntries?: number; maxChars?: number } = {},
): T[] {
  const maxEntries = options.maxEntries ?? CHILD_MEMORY_MAX_ENTRIES
  const maxChars = options.maxChars ?? CHILD_MEMORY_MAX_CHARS
  const ordered = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.text.trim().length > 0)
    .sort((a, b) => {
      // 项目级记忆优先，其次按更新时间降序；稳定排序保留原顺序作为 tie-break。
      const aProject = a.item.projectId ? 1 : 0
      const bProject = b.item.projectId ? 1 : 0
      if (aProject !== bProject) return bProject - aProject
      const aTime = a.item.updatedAt ?? 0
      const bTime = b.item.updatedAt ?? 0
      if (aTime !== bTime) return bTime - aTime
      return a.index - b.index
    })
    .map(({ item }) => item)
  const kept: T[] = []
  let chars = 0
  for (const item of ordered) {
    if (kept.length >= maxEntries) break
    const cost = item.text.length + 8
    // 第二十轮：第一条同样受预算约束，不因 kept.length===0 而突破上限。
    if (chars + cost > maxChars) continue
    kept.push(item)
    chars += cost
  }
  return kept
}

export function trimChildTodos<T extends { done: boolean }>(
  todos: readonly T[],
  limit = CHILD_TODO_LIMIT,
): T[] {
  return todos.filter((todo) => !todo.done).slice(0, limit)
}

export function trimChildTasks<T>(tasks: readonly T[], limit = CHILD_TASK_LIMIT): T[] {
  return tasks.slice(0, limit)
}

export function trimChildSkills<T extends { description?: string }>(
  skills: readonly T[],
  limit = CHILD_SKILL_LIMIT,
): T[] {
  return skills.slice(0, limit).map((skill) => {
    const description = skill.description ?? ''
    if (description.length <= CHILD_SKILL_DESCRIPTION_LIMIT) return skill
    return { ...skill, description: `${description.slice(0, CHILD_SKILL_DESCRIPTION_LIMIT)}…` }
  })
}
