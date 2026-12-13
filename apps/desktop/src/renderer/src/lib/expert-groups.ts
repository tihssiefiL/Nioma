import {
  EXPERT_CATEGORIES,
  EXPERT_CATEGORY_LABELS,
  type ExpertCategory,
  type ExpertProfile,
} from '@nioma/protocol'

export interface ExpertCategoryGroup {
  category: ExpertCategory
  label: string
  experts: ExpertProfile[]
}

/** 分类在界面上的固定次序；未知分类排到最后，不因为一个坏值整组丢失。 */
export function categoryRank(category: ExpertCategory | undefined): number {
  const index = category ? (EXPERT_CATEGORIES as readonly string[]).indexOf(category) : -1
  return index === -1 ? EXPERT_CATEGORIES.length : index
}

/**
 * 按分类分组。
 *
 * 选择列表与设置页读同一份分组结果：两边排序一旦不一致，用户会以为自己选的
 * 和设置里看到的不是同一套角色。没有成员的分类不返回——空标题只会增加噪音。
 */
export function groupExpertsByCategory(experts: ExpertProfile[]): ExpertCategoryGroup[] {
  const buckets = new Map<ExpertCategory, ExpertProfile[]>()
  for (const expert of experts) {
    const category: ExpertCategory = EXPERT_CATEGORIES.includes(expert.category)
      ? expert.category
      : 'general'
    const bucket = buckets.get(category)
    if (bucket) bucket.push(expert)
    else buckets.set(category, [expert])
  }

  return EXPERT_CATEGORIES.filter((category) => buckets.has(category)).map((category) => ({
    category,
    label: EXPERT_CATEGORY_LABELS[category],
    experts: buckets.get(category) ?? [],
  }))
}

/** 下拉选项：供设置页选择分类，顺序与分组一致。 */
export const EXPERT_CATEGORY_OPTIONS = EXPERT_CATEGORIES.map((category) => ({
  value: category,
  label: EXPERT_CATEGORY_LABELS[category],
}))
