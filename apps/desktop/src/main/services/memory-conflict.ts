/**
 * 长期记忆冲突检测与确定性收敛（第十九轮 P0）。
 *
 * 原则：
 * - 不删除用户原始记忆；冲突条目保留在存储与记忆面板，只决定「谁可以作为有效依据注入」；
 * - 当前用户明确编辑/确认（confirmedAt / source=user 的用户操作）优先于较旧推断；
 * - 无法客观确认的冲突（例如两条来源相同的推断）标记 needsConfirmation，暂不注入；
 * - 只对有相同主语与不同简单取值（如「项目使用 npm」vs「项目使用 Bun」、
 *   「回答要详细」vs「回答要简洁」）判冲突，多子句长文本不做自动冲突推断。
 *
 * 纯函数模块：无 IO，可直接单测。
 */
import type { MemoryItem } from '@nioma/protocol'
import { scopeKeyOf } from './memory-scope'

export interface MemoryTopicValue {
  topic: string
  value: string
}

const VALUE_CUE = /(?:使用|采用|选用|改用|改为|换成|偏好|喜欢|倾向于|习惯|要|应该|必须|用|use|using|prefer|prefers)/iu
const SINGLE_VALUE = /^(?:[a-z0-9][a-z0-9._+-]{0,24}|[\u4e00-\u9fa5]{1,8})$/iu

/** 提取「主题 + 单一简单取值」；无法稳定提取时返回 null。 */
export function extractTopicValue(text: string): MemoryTopicValue | null {
  const normalized = text
    .trim()
    .replace(/[\s，,。.!！;；:：]+/g, ' ')
    .toLowerCase()
  const match = VALUE_CUE.exec(normalized)
  if (!match || match.index === undefined) return null
  const topic = normalized.slice(0, match.index).replace(/[\s]+/g, ' ').trim()
  const rawValue = normalized.slice(match.index + match[0].length).replace(/^[\s]+/, '').trim()
  if (topic.length < 2 || topic.length > 24 || !rawValue) return null
  // 技术栈取值常带简短中文补语（「npm 运行测试」）：只把首个拉丁 token 当作取值；
  // 含并列/多子句（并/且/和/以及/逗号）或补语过长时不做自动冲突推断。
  const latin = /^([a-z0-9][a-z0-9._+-]*)(?:\s+([\u4e00-\u9fa5][\u4e00-\u9fa5a-z0-9 ]*))?$/iu.exec(rawValue)
  if (latin) {
    const rest = (latin[2] ?? '').trim()
    if (/[并且和,，;；]|以及/.test(rest)) return null
    if (rest.length > 12) return null
    return { topic, value: latin[1]!.toLowerCase() }
  }
  if (!SINGLE_VALUE.test(rawValue)) return null
  return { topic, value: rawValue }
}

/** 两条记忆是否构成明确冲突：同一作用域、同一主题、不同简单取值。 */
export function isConflictingPair(a: MemoryItem, b: MemoryItem): boolean {
  if (a.id === b.id) return false
  if (scopeKeyOf(a) !== scopeKeyOf(b)) return false
  if (a.invalidatedAt || b.invalidatedAt || a.disabled || b.disabled) return false
  if (a.needsConfirmation || b.needsConfirmation) return false
  const av = extractTopicValue(a.text)
  const bv = extractTopicValue(b.text)
  if (!av || !bv) return false
  return av.topic === bv.topic && av.value !== bv.value
}

function trustRank(item: MemoryItem): number {
  let rank = 0
  if (item.confirmedAt !== undefined) rank += 4
  if (item.source === 'user') rank += 2
  rank += item.confidence
  return rank
}

export interface ConflictResolution {
  items: MemoryItem[]
  /** 被判定失效的旧条目 id → 替代它的新条目 id。 */
  superseded: Array<{ id: string; by: string }>
  /** 无法客观确认而标记待确认的条目 id。 */
  needsConfirmation: string[]
}

/**
 * 针对刚写入/编辑的条目（changedId）收敛冲突：
 * - changed 是用户确认/用户来源且比对方更可信：对方失效（保留原文，invalidatedAt/supersededBy）；
 * - 对方是用户确认/用户来源且比 changed 更可信：changed 标记待确认（不删除、不注入）；
 * - 双方都无法客观分高下：双方都标记 needsConfirmation（保留原文）。
 * 其他旧冲突（与 changed 无关）保持不变。
 */
export function reconcileConflicts(
  items: readonly MemoryItem[],
  changedId: string,
  now: number,
): ConflictResolution {
  const byId = new Map(items.map((item) => [item.id, { ...item }]))
  const changed = byId.get(changedId)
  const superseded: ConflictResolution['superseded'] = []
  const needsConfirmation: string[] = []
  if (!changed || changed.invalidatedAt || changed.disabled || changed.needsConfirmation) {
    return { items: [...byId.values()], superseded, needsConfirmation }
  }

  for (const other of [...byId.values()]) {
    if (!isConflictingPair(changed, other)) continue
    const changedRank = trustRank(changed)
    const otherRank = trustRank(other)
    const changedConfirmed = changed.confirmedAt !== undefined && changed.source === 'user'
    const otherConfirmed = other.confirmedAt !== undefined && other.source === 'user'

    if (changedConfirmed && (!otherConfirmed || changedRank >= otherRank)) {
      const next = { ...other, invalidatedAt: now, supersededBy: changed.id, updatedAt: now }
      byId.set(other.id, next)
      superseded.push({ id: other.id, by: changed.id })
    } else if (otherConfirmed && !changedConfirmed) {
      byId.set(changed.id, { ...changed, needsConfirmation: true, updatedAt: now })
      changed.needsConfirmation = true
      needsConfirmation.push(changed.id)
    } else if (changedRank > otherRank + 0.5) {
      const next = { ...other, invalidatedAt: now, supersededBy: changed.id, updatedAt: now }
      byId.set(other.id, next)
      superseded.push({ id: other.id, by: changed.id })
    } else if (otherRank > changedRank + 0.5) {
      byId.set(changed.id, { ...changed, needsConfirmation: true, updatedAt: now })
      changed.needsConfirmation = true
      needsConfirmation.push(changed.id)
    } else {
      byId.set(changed.id, { ...changed, needsConfirmation: true, updatedAt: now })
      byId.set(other.id, { ...other, needsConfirmation: true, updatedAt: now })
      changed.needsConfirmation = true
      needsConfirmation.push(changed.id, other.id)
    }
  }

  return { items: [...byId.values()], superseded, needsConfirmation }
}

/** 找出当前条目集合里所有尚未收敛的冲突对（用于面板展示/审计）。 */
export function findActiveConflicts(items: readonly MemoryItem[]): Array<[MemoryItem, MemoryItem]> {
  const pairs: Array<[MemoryItem, MemoryItem]> = []
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i]!
      const b = items[j]!
      if (isConflictingPair(a, b)) pairs.push([a, b])
    }
  }
  return pairs
}
