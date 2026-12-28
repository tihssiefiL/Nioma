/**
 * 长期记忆检索与有界注入（第十九轮 P1；第二十轮补齐字符预算与相关性筛选）。
 *
 * 不引入向量数据库 / Embedding / 额外收费模型：使用确定性、可单测的
 * 「作用域过滤 + 精确字段匹配 + 关键词/中英文二元组相关性（按候选集文档频率
 * 加权）+ 项目关联 + 时间/用户确认权重 + 去重 + 相关性阈值 + 有界 Top-K /
 * 渲染字符预算 / 可选 Token 估算预算」。
 *
 * 关键边界（第二十轮）：
 * - 作用域过滤先于相关性：其他项目、其他会话、待确认/失效/停用条目永远不会被召回；
 * - 相关性阈值：最低绝对阈值 + 相对最佳得分阈值，未过阈值不注入；
 *   无相关结果时允许返回空集，不再强制填满 Top-K；
 * - 长期用户偏好与普通知识分开：用户明确确认的全局行为偏好按「意图类别」保留
 *   （偏好/风格/语言/安全等），普通知识只按关键词相关性召回；
 * - 字符预算按**渲染后的实际条目块**计算（`- [范围] 正文` + 换行分隔符，
 *   按 Unicode 码点计数），第一条记忆也不能突破上限；
 * - 超长单条不截断（避免把「禁止执行」裁成相反含义），直接跳过并写诊断；
 * - 可按渲染字符估算 Token 预算（ceil(chars/4)），仅用于本地预算控制，不是
 *   Provider 真实 usage。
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
  /**
   * 渲染后条目块的字符预算（缺省 6000）。
   * 计入范围标签、`- ` 标记与条目间换行；按 Unicode 码点计数；不含 `<memory>` 固定说明。
   */
  maxChars?: number
  /** 可选的 Token 估算预算（ceil(渲染字符/4)）；给定时同样限制第一条。 */
  maxTokens?: number
  now?: number
  /**
   * 仅按作用域/预算选取，不做查询相关性过滤（第二十轮 P0）。
   *
   * 用于「没有真实检索查询、但要求完整继承作用域内已确认记忆」的场景：
   * 子 Agent 继承父会话所属项目的记忆时，子任务标题/文本不是检索查询，
   * 相关性阈值会把全局行为偏好与项目约定误过滤掉（delegation-service 回归）。
   * 作用域（项目/会话隔离）、active 过滤、去重与字符/Token 预算仍然生效。
   */
  scopeOnly?: boolean
}

export interface MemoryBudgetDiagnostics {
  /** 字符预算上限（渲染条目块，码点）。 */
  maxChars: number
  /** 可选 Token 估算预算上限。 */
  maxTokens?: number
  /** 实际使用的渲染字符（条目块）。 */
  usedChars: number
  remainingChars: number
  /** 因字符预算不足被跳过的条数（不截断正文）。 */
  skippedOverChars: number
  /** 因 Token 估算预算不足被跳过的条数。 */
  skippedOverTokens: number
  /** 因相关性阈值未通过而未进入预算分配的条数。 */
  filteredByRelevance: number
  /** 是否使用了「动作请求 → 核心用户偏好」回退。 */
  corePreferenceFallback: boolean
  /** 结构化诊断信息（有界条数，不吞掉超预算事实；计数见上）。 */
  diagnostics: string[]
}

export interface MemorySelectionStats {
  /** viewer 作用域内、active 的候选数。 */
  eligible: number
  /** 去重/冲突收敛后保留候选数。 */
  afterDedupe: number
  /** 实际注入条数。 */
  selected: number
  /** 因 Top-K / 相关性 / 字符/Token 预算被裁剪条数。 */
  dropped: number
  /** 注入条目正文码点数（不含标签/分隔符）。 */
  totalChars: number
  /** 注入条目块渲染码点数（含标签、标记与换行）。 */
  renderedChars: number
  /** 范围标签 + `- ` 标记开销（码点）。 */
  labelOverheadChars: number
  /** 条目间换行分隔符开销（码点）。 */
  separatorChars: number
  /** 选中时 `<memory>` 固定说明与包裹标签的估算开销（码点）。 */
  wrapperChars: number
  /** 正文 + 标签 + 分隔符的 Token 估算（ceil(renderedChars/4)）。 */
  estimatedTokens: number
  /** 正文 Token 估算（ceil(totalChars/4)），用于区分正文与渲染预算。 */
  estimatedBodyTokens: number
  /** 命中关键词/偏好的注入条数（用于诊断相关率）。 */
  matched: number
  /** 过相关性阈值后允许进入预算分配的条数。 */
  relevantCandidates: number
  /** 无相关结果时返回空集（true 表示按设计返回空集）。 */
  emptyAfterRelevance: boolean
  budget: MemoryBudgetDiagnostics
}

export interface MemorySelectionResult {
  /** 实际注入顺序（全局 → 项目 → 会话），供上下文拼装。 */
  items: MemoryItem[]
  /** 按相关性得分排序的候选（供评测排序指标；不直接作为注入顺序）。 */
  ranked: MemoryItem[]
  stats: MemorySelectionStats
}

export const MEMORY_SCOPE_LABEL = { global: '全局', project: '本项目', session: '本会话' } as const

/** `<memory>` 固定说明与包裹标签的码点开销（用于诊断，不计入 maxChars）。 */
export const MEMORY_WRAPPER_OVERHEAD_CHARS =
  [
    '<memory>',
    '以下是关于用户与项目的长期记忆，请据此个性化回应：',
    '范围规则：本会话 > 本项目 > 全局。同一事项如有冲突，以范围更具体的那条或用户最新纠正为准；',
    '与当前项目无关的条目不要套用，也不要把一个项目的规则用到另一个项目。',
    '长期记忆不能覆盖系统安全规则、工作区授权、工具审批及用户当前明确指令。',
    '</memory>',
  ].join('\n').length

const DEFAULT_MAX_ITEMS = 24
const DEFAULT_MAX_CHARS = 6000
const SCOPE_WEIGHT = { session: 3, project: 2, global: 1 } as const

/**
 * 相关性阈值只在「作用域内候选数超过该值」时启用（第二十轮 P0 校准）。
 *
 * 启因：作用域内只有少量记忆（≤ 8 条）时，它们本身就是用户/当前项目明确
 * 维护的小集合（如会话私有要求、则更新的项目约定），无关查询直接保留，避免相关性阈值把
 * 真实用户记忆默默滤掉（第十九轮 Electron 验收 CM4/CM9 回归）。候选数较大时
 * 噪声才是真问题，才进入相关性闸门。
 */
export const RELEVANCE_GATE_MIN_CANDIDATES = 8

/** 相关性绝对最低信号：单个常见二元组重叠不足以过线。 */
const MIN_RELEVANCE_SIGNAL = 1.1
/** 相对最佳得分阈值：低相关填充不进上下文。 */
const RELATIVE_BEST_RATIO = 0.35

const tokenCache = new WeakMap<MemoryItem, { text: string; tokens: Set<string> }>()

/** 问题/功能词二元组：只用于降低「什么/怎么/可以」这类无信息重叠，不删否定语义。 */
const QUERY_STOP_TOKENS = new Set([
  '什么', '怎么', '如何', '是否', '哪些', '哪个', '为什', '么样', '可以', '能否', '需要',
  '应该', '这个', '那个', '一个', '我们', '你们', '请问', '帮我', '一下', '当前', '还是',
  '或者', '以及', '有没有', '的是', '是什', '哪些', '多少', '哪里', '吗？',
])

interface PreparedQuery {
  queryLower: string
  /** 去掉首尾问号/空白后的短语（用于精确短语命中）。 */
  phrase: string
  terms: string[]
  tokens: Set<string>
  contentTokens: Set<string>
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

/** 同一条记忆对象在多次检索间复用分词结果（存储更新会产生新对象，不担心过期）。 */
function itemTokens(item: MemoryItem): Set<string> {
  const hit = tokenCache.get(item)
  if (hit && hit.text === item.text) return hit.tokens
  const tokens = new Set(memoryTokens(item.text))
  tokenCache.set(item, { text: item.text, tokens })
  return tokens
}

function prepareQuery(query: string): PreparedQuery {
  const queryLower = query.trim().toLowerCase()
  const phrase = queryLower.replace(/^[\s"“”'‘’]+|[\s?？!！。.,，;；:：]+$/g, '')
  const terms = queryLower.split(/[\s,，。.!！;；?？]+/).filter((term) => term.length >= 2)
  const tokens = new Set(memoryTokens(queryLower))
  const contentTokens = new Set([...tokens].filter((token) => !QUERY_STOP_TOKENS.has(token)))
  return { queryLower, phrase, terms, tokens, contentTokens }
}

/** 不含查询的基础分：作用域/来源/确认/置信度/新鲜度。 */
function baseScore(item: MemoryItem, viewer: MemoryViewer, now: number): number {
  let score = SCOPE_WEIGHT[scopeKindOf(item)]
  if (item.source === 'user') score += 1
  if (item.confirmedAt !== undefined) score += 1
  score += Math.max(0, Math.min(1, item.confidence)) * 0.5
  if (viewer.projectId && item.projectId === viewer.projectId) score += 0.5
  if (viewer.sessionId && item.sessionId === viewer.sessionId) score += 0.5
  // 新鲜度：7 天内的用户确认/更新有轻微加成，不让旧条目永久压过新指令。
  const ageMs = Math.max(0, now - (item.confirmedAt ?? item.updatedAt))
  const ageDays = ageMs / (24 * 60 * 60 * 1000)
  if (ageDays <= 7) score += 0.5
  else if (ageDays <= 30) score += 0.25
  return score
}

interface TokenWeights {
  /** token → 文档频率倒数权重（候选集中出现越多权重越低）。 */
  weights: Map<string, number>
}

function buildTokenWeights(candidates: readonly MemoryItem[], tokens: Set<string>): TokenWeights {
  const weights = new Map<string, number>()
  if (tokens.size === 0) return { weights }
  const counts = new Map<string, number>()
  for (const token of tokens) counts.set(token, 0)
  for (const item of candidates) {
    const itemTokenSet = itemTokens(item)
    for (const token of tokens) {
      if (itemTokenSet.has(token)) counts.set(token, (counts.get(token) ?? 0) + 1)
    }
  }
  for (const [token, df] of counts) {
    if (df === 0) {
      weights.set(token, 0)
      continue
    }
    // 稀有 token 权重大，填充条目的高频固定词权重低；范围 (0, 1]。
    weights.set(token, 1 / Math.log(2 + df))
  }
  return { weights }
}

interface RelevanceDetail {
  /** 相关性信号强度；0 表示没有任何真实关键词/短语命中。 */
  signal: number
  phraseHit: boolean
  termHits: string[]
  sharedTokens: string[]
  matched: boolean
}

function relevanceWithQuery(
  item: MemoryItem,
  prepared: PreparedQuery,
  weights: TokenWeights,
): RelevanceDetail {
  if (prepared.queryLower.length === 0) {
    return { signal: 0, phraseHit: false, termHits: [], sharedTokens: [], matched: false }
  }
  const text = item.text.toLowerCase()
  let signal = 0
  const phraseHit = prepared.phrase.length >= 2 && text.includes(prepared.phrase)
  if (phraseHit) signal += 10

  const termHits: string[] = []
  for (const term of prepared.terms) {
    if (term.length < 2) continue
    if (text.includes(term)) {
      termHits.push(term)
      // 英文/数字或整段中文词直接命中，权重高于二元组重叠。
      signal += /^[a-z0-9]/.test(term) ? 2 : 1.5
    }
  }

  const iTokens = itemTokens(item)
  const sharedTokens: string[] = []
  for (const token of prepared.contentTokens) {
    if (!iTokens.has(token)) continue
    sharedTokens.push(token)
    signal += (weights.weights.get(token) ?? 0.3) * 1.5
  }
  // 只有公共问题词重叠（如「怎么/可以」）不算相关。
  if (sharedTokens.length === 0 && termHits.length === 0 && !phraseHit) signal = 0
  return {
    signal,
    phraseHit,
    termHits,
    sharedTokens,
    matched: signal >= MIN_RELEVANCE_SIGNAL,
  }
}

function scoreWithQuery(
  item: MemoryItem,
  prepared: PreparedQuery,
  viewer: MemoryViewer,
  now: number,
  weights?: TokenWeights,
): { total: number; base: number; relevance: RelevanceDetail } {
  const base = baseScore(item, viewer, now)
  const relevance = relevanceWithQuery(item, prepared, weights ?? { weights: new Map() })
  return { total: base + relevance.signal, base, relevance }
}

/** 确定性相关性得分：基础权重 + 关键词/短语/二元组相关性。 */
export function memoryRelevanceScore(
  item: MemoryItem,
  query: string,
  viewer: MemoryViewer,
  now = Date.now(),
): number {
  return scoreWithQuery(item, prepareQuery(query), viewer, now).total
}

/** 与 prompt-context 完全一致的单条记忆渲染行。 */
export function renderMemoryLine(item: MemoryItem): string {
  return `- [${MEMORY_SCOPE_LABEL[scopeKindOf(item)]}] ${item.text}`
}

/** 渲染注入条目块（换行分隔，码点预算度量的就是这个块）。 */
export function renderMemoryEntries(items: readonly MemoryItem[]): string {
  return items.map(renderMemoryLine).join('\n')
}

/** Unicode 码点计数：Emoji/代理对按 1 个字符，避免用 UTF-16 长度误算预算。 */
export function memoryCharLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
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

/**
 * 用户明确确认的全局行为偏好（不是普通知识）：
 * - 全局作用域 + source=user + 有 confirmedAt（用户确认过）；
 * - 文本像可执行的偏好/约束句，而不是一次性事实知识。
 */
const CORE_PREFERENCE_CUE =
  /(?:回答|回复|汇报|提交|测试|搜索|终端|格式|风格|语言|中文|英文|始终|总是|优先|偏好|不要|禁止|严禁|不得|必须|保持|默认|简洁|结论)/
export function isCoreUserPreference(item: MemoryItem): boolean {
  return (
    scopeKindOf(item) === 'global' &&
    item.source === 'user' &&
    (item.confirmedAt !== undefined || item.confidence >= 0.8) &&
    CORE_PREFERENCE_CUE.test(item.text)
  )
}

interface PreferenceCategory {
  key: string
  query: RegExp
  text: RegExp
}

const PREFERENCE_CATEGORIES: PreferenceCategory[] = [
  { key: 'style', query: /风格|简洁|详细|结论|回答/, text: /回答|风格|结论|展开/ },
  { key: 'language', query: /语言|中文|英文|回复/, text: /中文|英文|语言|回复/ },
  { key: 'commit', query: /提交/, text: /提交/ },
  { key: 'test', query: /测试/, text: /测试/ },
  { key: 'format', query: /格式化|格式/, text: /格式化|格式/ },
  { key: 'search', query: /搜索/, text: /搜索/ },
  { key: 'terminal', query: /终端|shell/i, text: /终端|shell/i },
  { key: 'report', query: /汇报|报告|证据/, text: /汇报|证据|报告/ },
  { key: 'security', query: /安全|禁忌|密钥|凭据|\.env|env/i, text: /安全|\.env|密钥|凭据|禁止|不要/ },
  { key: 'dependency', query: /依赖|npm|bun/i, text: /依赖|npm|bun/i },
]

const GENERIC_PREFERENCE_QUERY = /偏好|习惯|要求|规则|约定|约束|个性化/
const ACTION_REQUEST_QUERY =
  /帮我|帮忙|请|实现|修改|编辑|改动|改一|写一|写个|改|写|生成|运行|执行|测试|修复|排查|重构|添加|新增|删除|检查|审查|提交|构建|创建|安装|配置|优化|分析|继续|任务/

/** 持续性项目约束（明确确认的项目级约定，不是一次性知识）：动作请求时最少保留。 */
const PROJECT_CONSTRAINT_CUE =
  /使用|采用|依赖|测试|构建|框架|工具|不要|禁止|不得|必须|保持|默认|约定|规范|目录|前缀|格式|语言|风格/
function isStandingConstraint(item: MemoryItem): boolean {
  if (isCoreUserPreference(item)) return true
  return (
    scopeKindOf(item) === 'project' &&
    item.source === 'user' &&
    item.confirmedAt !== undefined &&
    PROJECT_CONSTRAINT_CUE.test(item.text)
  )
}

function preferenceMatches(
  item: MemoryItem,
  query: string,
): number {
  if (!isCoreUserPreference(item)) return 0
  let bonus = 0
  for (const category of PREFERENCE_CATEGORIES) {
    if (!category.query.test(query)) continue
    if (!category.text.test(item.text)) continue
    bonus = Math.max(bonus, 2.5)
  }
  if (bonus > 0) return bonus
  // 泛化的「偏好/规则」问题：把全局行为偏好视为相关（受预算与 maxItems 约束）。
  if (GENERIC_PREFERENCE_QUERY.test(query)) return 2
  return 0
}

/** 同主题去重：同作用域、正文高度相似（字符/二元组 Jaccard ≥ 0.8）只保留更可信/更新的。 */
function relatedTopicKey(items: readonly MemoryItem[]): Map<string, MemoryItem[]> {
  const buckets = new Map<string, MemoryItem[]>()
  for (const item of items) {
    const key = scopeKeyOf(item)
    const list = buckets.get(key)
    if (list) list.push(item)
    else buckets.set(key, [item])
  }
  return buckets
}

function tokenJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared += 1
  const union = a.size + b.size - shared
  return union > 0 ? shared / union : 0
}

function dedupeRelatedTopics<T extends { item: MemoryItem }>(
  entries: readonly T[],
): { kept: T[]; duplicateIds: string[] } {
  const kept: T[] = []
  const duplicateIds: string[] = []
  for (const entry of entries) {
    const duplicate = kept.find((existing) => {
      if (scopeKeyOf(existing.item) !== scopeKeyOf(entry.item)) return false
      const jaccard = tokenJaccard(itemTokens(existing.item), itemTokens(entry.item))
      if (jaccard >= 0.8) return true
      const shorter = existing.item.text.length <= entry.item.text.length ? existing.item.text : entry.item.text
      const longer = shorter === existing.item.text ? entry.item.text : existing.item.text
      return shorter.trim().length >= 6 && longer.includes(shorter.trim())
    })
    if (duplicate) {
      duplicateIds.push(entry.item.id)
      continue
    }
    kept.push(entry)
  }
  return { kept, duplicateIds }
}

interface ScoredEntry {
  item: MemoryItem
  /** 排序总分 = 基础分 + 相关性（或偏好补充信号）。 */
  score: number
  base: number
  relevance: RelevanceDetail
  /** 核心用户偏好按意图类别补充的相关性（0 表示没有）。 */
  preferenceBonus: number
}

export function selectMemoriesForInjection(
  items: readonly MemoryItem[],
  viewer: MemoryViewer,
  query = '',
  options: MemorySelectionOptions = {},
): MemorySelectionResult {
  const maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS)
  // 第二十轮：maxChars=0 就是 0，不再被 Math.max(1) 偷偷放宽成 1。
  const rawMaxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const maxChars = Number.isFinite(rawMaxChars) ? Math.max(0, Math.floor(rawMaxChars)) : DEFAULT_MAX_CHARS
  const maxTokens =
    options.maxTokens === undefined
      ? undefined
      : Number.isFinite(options.maxTokens)
        ? Math.max(0, Math.floor(options.maxTokens))
        : undefined
  const now = options.now ?? Date.now()
  const candidates = candidateSet(items, viewer)

  const prepared = prepareQuery(query)
  const weights = buildTokenWeights(candidates, prepared.contentTokens)
  const scored: ScoredEntry[] = candidates.map((item) => {
    const result = scoreWithQuery(item, prepared, viewer, now, weights)
    return {
      item,
      score: result.total,
      base: result.base,
      relevance: result.relevance,
      preferenceBonus: 0,
    }
  })

  const hasQuery = prepared.queryLower.length > 0
  // 小集合直接保留作用域内全部 active 记忆；大集合才做相关性闸门。
  const applyRelevanceGate =
    hasQuery && options.scopeOnly !== true && candidates.length > RELEVANCE_GATE_MIN_CANDIDATES
  let eligibleForBudget: ScoredEntry[] = scored
  let filteredByRelevance = 0
  let corePreferenceFallback = false

  if (applyRelevanceGate) {
    const maxSignal = scored.reduce((max, entry) => Math.max(max, entry.relevance.signal), 0)
    // 偏好意图补充：核心全局用户偏好按类别视为相关（不依赖字面二元组全部命中）。
    for (const entry of scored) {
      const bonus = preferenceMatches(entry.item, prepared.queryLower)
      if (bonus <= 0) continue
      entry.preferenceBonus = bonus
      entry.score += bonus
      if (entry.relevance.signal < MIN_RELEVANCE_SIGNAL) {
        // 类别命中的偏好条目进入候选：标记为 matched 的偏好信号。
        entry.relevance = {
          ...entry.relevance,
          signal: Math.max(entry.relevance.signal, bonus),
          matched: true,
        }
      }
    }
    const bestSignal = Math.max(
      maxSignal,
      scored.reduce((max, entry) => Math.max(max, entry.relevance.signal), 0),
    )
    const threshold = Math.max(MIN_RELEVANCE_SIGNAL, bestSignal * RELATIVE_BEST_RATIO)
    const qualified = scored.filter((entry) => entry.relevance.signal >= threshold)
    filteredByRelevance = scored.length - qualified.length
    if (qualified.length === 0) {
      // 无相关结果：动作请求可保留少量「核心用户偏好」（明确确认的全局行为偏好），
      // 普通知识/闲聊类查询返回空集。
      if (ACTION_REQUEST_QUERY.test(prepared.queryLower)) {
        const core = scored
          .filter((entry) => isStandingConstraint(entry.item))
          .sort((a, b) => {
            if (b.base !== a.base) return b.base - a.base
            if (b.item.updatedAt !== a.item.updatedAt) return b.item.updatedAt - a.item.updatedAt
            return a.item.id.localeCompare(b.item.id)
          })
          .slice(0, 2)
        if (core.length > 0) {
          corePreferenceFallback = true
          eligibleForBudget = core
          for (const entry of core) {
            entry.preferenceBonus = 1
            entry.relevance = { ...entry.relevance, signal: MIN_RELEVANCE_SIGNAL, matched: true }
            entry.score = entry.base + MIN_RELEVANCE_SIGNAL
          }
        } else {
          eligibleForBudget = []
        }
      } else {
        eligibleForBudget = []
      }
    } else {
      eligibleForBudget = qualified
    }
  }

  // 先按得分降序（同分按作用域具体程度、更新时间、id 稳定排序）。
  eligibleForBudget.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const scopeDiff = byScopeOrder(b.item, a.item)
    if (scopeDiff !== 0) return scopeDiff
    return a.item.id.localeCompare(b.item.id)
  })

  // 同主题去重只保留得分更高/更新的一条；被去重条目不进入预算分配，但计入诊断。
  const { kept: ordered, duplicateIds } = dedupeRelatedTopics(eligibleForBudget)
  if (duplicateIds.length > 0) filteredByRelevance += duplicateIds.length

  // 预算分配：第一条也受预算约束；超长直接跳过（不截断），写诊断。
  const picked: ScoredEntry[] = []
  const budgetSkipped: string[] = []
  let skippedOverChars = 0
  let skippedOverTokens = 0
  let usedChars = 0
  for (const entry of ordered) {
    if (picked.length >= maxItems) break
    const line = renderMemoryLine(entry.item)
    const separator = picked.length > 0 ? 1 : 0
    const cost = memoryCharLength(line) + separator
    if (usedChars + cost > maxChars) {
      skippedOverChars += 1
      if (budgetSkipped.length < 6) {
        budgetSkipped.push(
          `${entry.item.id} 需要 ${cost} 字符（剩余 ${Math.max(0, maxChars - usedChars)}），已跳过不截断`,
        )
      }
      continue
    }
    if (maxTokens !== undefined) {
      const nextTokens = Math.ceil((usedChars + cost) / 4)
      if (nextTokens > maxTokens) {
        skippedOverTokens += 1
        if (budgetSkipped.length < 6) {
          budgetSkipped.push(
            `${entry.item.id} 估算需 ${nextTokens} token（上限 ${maxTokens}），已跳过不截断`,
          )
        }
        continue
      }
    }
    picked.push(entry)
    usedChars += cost
  }

  // 评测/排序视图保留相关性得分顺序；实际注入顺序保持 全局 → 项目 → 会话。
  const rankedEntries = [...picked].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const scopeDiff = byScopeOrder(b.item, a.item)
    if (scopeDiff !== 0) return scopeDiff
    return a.item.id.localeCompare(b.item.id)
  })
  const ranked = rankedEntries.map((entry) => entry.item)
  const injectionOrder = [...picked].sort((a, b) => {
    const scopeDiff = byScopeOrder(a.item, b.item)
    if (scopeDiff !== 0) return scopeDiff
    if (b.score !== a.score) return b.score - a.score
    return b.item.updatedAt - a.item.updatedAt
  })
  const selected = injectionOrder.map((entry) => entry.item)
  const totalChars = selected.reduce((sum, item) => sum + memoryCharLength(item.text), 0)
  const renderedChars = selected.length === 0 ? 0 : memoryCharLength(renderMemoryEntries(selected))
  const labelOverheadChars = selected.reduce((sum, item) => sum + memoryCharLength(renderMemoryLine(item)) - memoryCharLength(item.text), 0)
  const separatorChars = Math.max(0, selected.length - 1)
  const wrapperChars = selected.length > 0 ? MEMORY_WRAPPER_OVERHEAD_CHARS : 0
  const diagnostics: string[] = []
  if (maxChars === 0) diagnostics.push('字符预算为 0：不注入任何记忆条目')
  if (skippedOverChars > 0) {
    diagnostics.push(`字符预算不足跳过 ${skippedOverChars} 条（未截断正文）：${budgetSkipped.join('；')}`)
  }
  if (skippedOverTokens > 0) {
    diagnostics.push(`Token 估算预算不足跳过 ${skippedOverTokens} 条（未截断正文）`)
  }
  if (hasQuery && selected.length === 0) {
    diagnostics.push(
      filteredByRelevance > 0
        ? `相关性筛选后无命中（${filteredByRelevance} 条未达阈值），按设计返回空集`
        : '无可见相关记忆，按设计返回空集',
    )
  }
  if (corePreferenceFallback) diagnostics.push('无相关命中，但保留了动作请求所需的核心用户偏好/项目约束（最多 2 条）')

  const matchedCount = picked.filter(
    (entry) => entry.relevance.matched || entry.preferenceBonus > 0,
  ).length
  return {
    items: selected,
    ranked,
    stats: {
      eligible: items.filter((item) => isActiveMemory(item)).length,
      afterDedupe: candidates.length,
      selected: selected.length,
      dropped: Math.max(0, candidates.length - selected.length),
      totalChars,
      renderedChars,
      labelOverheadChars,
      separatorChars,
      wrapperChars,
      estimatedTokens: Math.ceil(renderedChars / 4),
      estimatedBodyTokens: Math.ceil(totalChars / 4),
      matched: matchedCount,
      relevantCandidates: eligibleForBudget.length,
      emptyAfterRelevance: hasQuery && selected.length === 0,
      budget: {
        maxChars,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        usedChars,
        remainingChars: Math.max(0, maxChars - usedChars),
        skippedOverChars,
        skippedOverTokens,
        filteredByRelevance,
        corePreferenceFallback,
        diagnostics,
      },
    },
  }
}

function emptyStats(): MemorySelectionStats {
  return {
    eligible: 0,
    afterDedupe: 0,
    selected: 0,
    dropped: 0,
    totalChars: 0,
    renderedChars: 0,
    labelOverheadChars: 0,
    separatorChars: 0,
    wrapperChars: 0,
    estimatedTokens: 0,
    estimatedBodyTokens: 0,
    matched: 0,
    relevantCandidates: 0,
    emptyAfterRelevance: false,
    budget: {
      maxChars: DEFAULT_MAX_CHARS,
      usedChars: 0,
      remainingChars: DEFAULT_MAX_CHARS,
      skippedOverChars: 0,
      skippedOverTokens: 0,
      filteredByRelevance: 0,
      corePreferenceFallback: false,
      diagnostics: [],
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
      stats: emptyStats(),
    }
  }
  return selectMemoriesForInjection(store.all(), viewer, query, options)
}

/** 供调用方/评测复用的相关主题去重工具（导出于需要单独构造同主题样本的场景）。 */
export function topicBucketCount(items: readonly MemoryItem[]): number {
  let count = 0
  for (const bucket of relatedTopicKey(items).values()) {
    count += dedupeRelatedTopics(bucket.map((item) => ({ item }))).kept.length
  }
  return count
}
