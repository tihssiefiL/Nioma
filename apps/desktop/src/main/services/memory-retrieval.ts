/**
 * 长期记忆检索与有界注入（第十九轮 P1）。
 *
 * 不引入向量数据库 / Embedding / 额外收费模型：使用确定性、可单测的
 * 「作用域过滤 + 精确字段匹配 + 关键词/中英文二元组相关性 + 项目关联 +
 * 时间与用户确认权重 + 去重 + 有界 Top-K / 字符预算」。
 *
 * 关键边界：
 * - 作用域过滤先于相关性：其他项目、其他会话、待确认/失效/停用条目永远不会被召回；
 * - 小规模记忆集不做阈值丢弃（避免误丢全局规则）；大规模只取有界 Top-K；
 * - 输出始终保留 全局 → 本项目 → 本会话 的稳定顺序，避免同分抖动。
 */
import type { MemoryItem } from '@nioma/protocol'
import {
  dedupeKey,
  isActiveMemory,
  memoryCoreKey,
  scopeKindOf,
  scopeKeyOf,
  type MemoryViewer,
} from './memory-scope'

export interface MemorySelectionOptions {
  /** 最多注入多少条（缺省 24）。 */
  maxItems?: number
  /** 最多注入多少字符（缺省 6000；超出按得分从低到高裁剪）。 */
  maxChars?: number
  now?: number
}

export interface MemorySelectionStats {
  /** viewer 作用域内、active 的候选数。 */
  eligible: number
  /** 去重/冲突收敛后保留候选数。 */
  afterDedupe: number
  /** 实际注入条数。 */
  selected: number
  /** 因 Top-K / 字符预算被裁剪条数。 */
  dropped: number
  totalChars: number
  estimatedTokens: number
  /** 命中关键词的注入条数（用于诊断相关率）。 */
  matched: number
}

export interface MemorySelectionResult {
  /** 实际注入顺序（全局 → 项目 → 会话），供上下文拼装。 */
  items: MemoryItem[]
  /** 按相关性得分排序的候选（供评测排序指标；不直接作为注入顺序）。 */
  ranked: MemoryItem[]
  stats: MemorySelectionStats
}

const DEFAULT_MAX_ITEMS = 24
const DEFAULT_MAX_CHARS = 6000
const SCOPE_WEIGHT = { session: 3, project: 2, global: 1 } as const

const tokenCache = new WeakMap<MemoryItem, { text: string; tokens: Set<string> }>()

/** 同一条记忆对象在多次检索间复用分词结果（存储更新会产生新对象，不担心过期）。 */
function itemTokens(item: MemoryItem): Set<string> {
  const hit = tokenCache.get(item)
  if (hit && hit.text === item.text) return hit.tokens
  const tokens = new Set(memoryTokens(item.text))
  tokenCache.set(item, { text: item.text, tokens })
  return tokens
}

/** 中英文混合分词：拉丁词/数字 + 中文二元组（对短词也保留单字）。 */
export function memoryTokens(text: string): string[] {
  const lowered = text.toLowerCase()
  const tokens = new Set<string>()
  for (const word of lowered.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
    if (word.length >= 2) tokens.add(word)
  }
  for (const run of lowered.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    if (run.length === 1) tokens.add(run)
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2))
  }
  return [...tokens]
}

interface PreparedQuery {
  queryLower: string
  terms: string[]
  tokens: Set<string>
}

function prepareQuery(query: string): PreparedQuery {
  const queryLower = query.trim().toLowerCase()
  return {
    queryLower,
    terms: queryLower.split(/[\s,，。.!！;；?？]+/).filter((term) => term.length >= 2),
    tokens: new Set(memoryTokens(queryLower)),
  }
}

function scoreWithQuery(
  item: MemoryItem,
  prepared: PreparedQuery,
  viewer: MemoryViewer,
  now: number,
  itemTokens?: Set<string>,
): number {
  const text = item.text.toLowerCase()
  let score = SCOPE_WEIGHT[scopeKindOf(item)]
  if (item.source === 'user') score += 1
  if (item.confirmedAt !== undefined) score += 1
  score += Math.max(0, Math.min(1, item.confidence)) * 0.5
  if (prepared.queryLower.length > 0) {
    // 精确短语 / 字段匹配优先；关键词命中权重必须高于范围基础分，
    // 否则大记忆库里无关的项目条目会压过真正相关的全局偏好。
    if (text.includes(prepared.queryLower)) score += 10
    for (const term of prepared.terms) {
      if (text.includes(term)) score += 4
    }
    const iTokens = itemTokens ?? new Set(memoryTokens(text))
    let overlap = 0
    for (const token of iTokens) if (prepared.tokens.has(token)) overlap += 1
    if (overlap > 0) score += Math.min(12, overlap * 2)
    // 同项目/同会话精确命中只是轻微加成，不压过关键词相关。
    if (viewer.projectId && item.projectId === viewer.projectId) score += 0.5
    if (viewer.sessionId && item.sessionId === viewer.sessionId) score += 0.5
  }
  // 新鲜度：7 天内的用户确认/更新有轻微加成，不让旧条目永久压过新指令。
  const ageMs = Math.max(0, now - (item.confirmedAt ?? item.updatedAt))
  const ageDays = ageMs / (24 * 60 * 60 * 1000)
  if (ageDays <= 7) score += 0.5
  else if (ageDays <= 30) score += 0.25
  return score
}

/** 确定性相关性得分：关键词重合 + 精确短语 + 作用域/来源/确认/时间权重。 */
export function memoryRelevanceScore(
  item: MemoryItem,
  query: string,
  viewer: MemoryViewer,
  now = Date.now(),
): number {
  return scoreWithQuery(item, prepareQuery(query), viewer, now)
}

function byScopeOrder(a: MemoryItem, b: MemoryItem): number {
  const rank = { global: 0, project: 1, session: 2 } as const
  const diff = rank[scopeKindOf(a)] - rank[scopeKindOf(b)]
  if (diff !== 0) return diff
  return b.updatedAt - a.updatedAt
}

/** 先做作用域/active 过滤与同文去重（保留更新/更可信的一条）。 */
function candidateSet(items: readonly MemoryItem[], viewer: MemoryViewer): MemoryItem[] {
  const eligible = items.filter(
    (item) =>
      isActiveMemory(item) &&
      (!item.sessionId || item.sessionId === viewer.sessionId) &&
      (scopeKindOf(item) !== 'project' || (!!viewer.projectId && item.projectId === viewer.projectId)),
  )
  // 精确同文/同义去重：按 scope + 规范化核心文本合并，保留 confirmedAt 更新/版本更高者。
  // 用 Map 做 O(n) 去重（旧实现 findIndex O(n²) 在 1000 条时单次检索 >100ms）。
  const rankOf = (entry: MemoryItem): number =>
    (entry.confirmedAt !== undefined ? 2 : 0) +
    (entry.source === 'user' ? 1 : 0) +
    entry.confidence +
    entry.updatedAt / 1e15
  const slots: MemoryItem[] = []
  const indexByKey = new Map<string, number>()
  for (const item of eligible) {
    const core = memoryCoreKey(item.text)
    const key = `${scopeKeyOf(item)}|${core.length >= 3 ? core : dedupeKey(item.text)}`
    const existingIndex = indexByKey.get(key)
    if (existingIndex === undefined) {
      indexByKey.set(key, slots.length)
      slots.push(item)
      continue
    }
    const existing = slots[existingIndex]!
    if (rankOf(item) > rankOf(existing)) slots[existingIndex] = item
  }
  return slots
}

export function selectMemoriesForInjection(
  items: readonly MemoryItem[],
  viewer: MemoryViewer,
  query = '',
  options: MemorySelectionOptions = {},
): MemorySelectionResult {
  const maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS)
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHARS)
  const now = options.now ?? Date.now()
  const candidates = candidateSet(items, viewer)

  const prepared = prepareQuery(query)
  const scored = candidates.map((item) => {
    const score = scoreWithQuery(item, prepared, viewer, now, itemTokens(item))
    return {
      item,
      score,
      matched: prepared.queryLower.length > 0 && score > SCOPE_WEIGHT[scopeKindOf(item)] + 4,
    }
  })
  // 先按得分降序（同分按作用域具体程度、更新时间、id 稳定排序）。
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const scopeDiff = byScopeOrder(b.item, a.item)
    if (scopeDiff !== 0) return scopeDiff
    return a.item.id.localeCompare(b.item.id)
  })

  const picked: typeof scored = []
  let chars = 0
  for (const entry of scored) {
    if (picked.length >= maxItems) break
    const length = entry.item.text.length + 8 // 列表标记、范围标签、换行的近似开销
    if (picked.length > 0 && chars + length > maxChars) continue
    picked.push(entry)
    chars += length
  }
  // 评测/排序视图保留相关性得分顺序；实际注入顺序保持 全局 → 项目 → 会话。
  const ranked = picked.map((entry) => entry.item)
  const injectionOrder = [...picked].sort((a, b) => {
    const scopeDiff = byScopeOrder(a.item, b.item)
    if (scopeDiff !== 0) return scopeDiff
    if (b.score !== a.score) return b.score - a.score
    return b.item.updatedAt - a.item.updatedAt
  })
  const selected = injectionOrder.map((entry) => entry.item)
  const totalChars = selected.reduce((sum, item) => sum + item.text.length, 0)
  return {
    items: selected,
    ranked,
    stats: {
      eligible: items.filter((item) => isActiveMemory(item)).length,
      afterDedupe: candidates.length,
      selected: selected.length,
      dropped: Math.max(0, candidates.length - selected.length),
      totalChars,
      estimatedTokens: Math.ceil(totalChars / 4),
      matched: picked.filter((entry) => entry.matched).length,
    },
  }
}

/** 便于调用方统一处理的上下文记忆入口：禁用时不注入，启用时做有界相关性检索。 */
export function contextMemories(
  store: { isEnabled(): boolean; all(): MemoryItem[] },
  viewer: MemoryViewer,
  query = '',
  options: MemorySelectionOptions = {},
): MemorySelectionResult {
  if (typeof store.isEnabled === 'function' && !store.isEnabled()) {
    return {
      items: [],
      ranked: [],
      stats: { eligible: 0, afterDedupe: 0, selected: 0, dropped: 0, totalChars: 0, estimatedTokens: 0, matched: 0 },
    }
  }
  return selectMemoriesForInjection(store.all(), viewer, query, options)
}
