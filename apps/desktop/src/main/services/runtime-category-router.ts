/**
 * Round 24.2.1：独立运行时任务类别识别原型（仅用于隔离评测与方案 C/D 原型）。
 *
 * 约束：
 * - 仅消费用户输入与合法可见上下文（项目说明/历史摘要等调用方传入文本）；
 * - 不读取场景 ID、标准答案、plannedCalls 或任何预设正确工具集合；
 * - 词表是通用任务词汇（开发集归纳），不是针对固定测试句子的硬编码规则；
 * - 输出置信度、主/次类别与命中证据，低置信度交由调用方按需发现或回退。
 *
 * 不接入生产运行时默认路径。
 */
import type { TaskCategory } from './tool-progressive-loading'

/** 通用词表（开发集归纳，不包含评测测试句）。 */
export const CATEGORY_TERMS: Readonly<Record<Exclude<TaskCategory, 'unknown'>, readonly string[]>> = {
  chat: ['你好', '您好', '闲聊', '介绍一下你自己', '打个招呼', 'hello', 'hi there', 'chitchat'],
  qa: [
    '什么是', '为什么', '解释', '说明一下', '区别', '原理', '回答', '问答', '概念',
    'what is', 'why does', 'explain', 'difference between', 'answer only', 'concept',
  ],
  coding: [
    '代码', '文件', '模块', '函数', '修复', '修改', '重构', '实现', '编译', '类型', '测试',
    '运行', '读取', '写入', '编辑', '命令', '仓库', '类型抽取', '依赖', '构建',
    'code', 'file', 'module', 'function', 'fix', 'edit', 'refactor', 'implement',
    'compile', 'typescript', 'test', 'build', 'read', 'write', 'command', 'shell',
  ],
  git: [
    'git', '提交', '分支', '版本控制', '暂存', '合并', '冲突', '回滚', '标签', '变更',
    'commit', 'branch', 'merge', 'rebase', 'stash', 'diff', 'tag', 'checkout',
  ],
  search: [
    '搜索', '查找', '检索', '定位', '查一下', '查资料', '官方文档', '文档说明', '调研', '资料',
    'search', 'lookup', 'locate', 'documentation', 'research', 'find out',
  ],
  browser: [
    '浏览器', '网页', '页面', '点击', '按钮', '截图', '截屏', '标签页', '输入框',
    '打开网址', '滚动', '表单', '本地页面', '画面',
    'browser', 'webpage', 'page', 'click', 'button', 'screenshot', 'capture screen',
    'tab', 'scroll', 'form', 'url', 'http', 'navigate',
  ],
  mcp: [
    'mcp', '外部工具', '服务器工具', '受控测试数据', '远程工具', '外部服务', '测试记录',
    'external tool', 'mcp server', 'fixture', 'remote tool',
  ],
  memory: [
    '记忆', '记住', '偏好', '忘记', '长期记忆', '用户资料', '记住这个',
    'memory', 'remember', 'preference', 'forget', 'long-term',
  ],
  delegation: [
    '子任务', '子会话', '并行派发', '委派', '子 agent', '多 agent', '并行分析', '汇总子',
    'delegate', 'subagent', 'sub-agent', 'parallel agents', 'child session', 'subtask',
  ],
  workflow: [
    '审批', '方案审批', '计划审批', '步骤计划', '交付物', '工作流', '待办清单', '提醒',
    'propose plan', 'approval', 'workflow', 'deliverable', 'todo', 'checklist',
  ],
}

/** 显式命令意图词加权（通用动作词，不是测试句规则）。 */
export const CATEGORY_INTENT_TERMS: Readonly<Record<Exclude<TaskCategory, 'unknown'>, readonly string[]>> = {
  chat: [],
  qa: ['回答', '解释', '区别', '原理'],
  coding: ['修复', '重构', '实现', '编译'],
  git: ['提交', '分支', '合并', '回滚', 'commit', 'branch', 'merge'],
  search: ['搜索', '查找', '检索', '查一下', '官方文档', 'search', 'lookup'],
  browser: ['点击', '截图', '截屏', '打开网页', '打开页面', '打开网址', 'click', 'screenshot', 'navigate'],
  mcp: ['mcp', '外部工具', '服务器工具', 'external tool'],
  memory: ['记住', '忘记', '偏好', '长期记忆', 'remember', 'forget'],
  delegation: ['并行派发', '委派', '子任务', 'delegate', 'subagent', 'subtask'],
  workflow: ['审批', '方案审批', '计划审批', '交付物', 'propose plan', 'approval'],
}

export const CATEGORY_ROUTER_THRESHOLD = {
  /** 高置信度：允许方案 D 直接预加载类别工具组。 */
  high: 0.65,
  /** 中置信度：可给出候选，但不直接预加载。 */
  medium: 0.35,
} as const

export interface CategoryPrediction {
  primary: TaskCategory
  secondary: TaskCategory[]
  /** 主类别置信度 0..1（本地确定性规则分数归一化，不是校准过的概率）。 */
  confidence: number
  scores: Record<TaskCategory, number>
  evidence: string[]
  matchedTerms: string[]
  lowConfidence: boolean
  source: 'deterministic-lexicon-runtime'
}

export interface CategoryRouterInput {
  userInput: string
  /** 合法可见上下文文本（项目说明、上一轮用户请求摘要等）；以较低权重计入。 */
  visibleContext?: string[]
  /** 上一轮预测：用于任务中途变化时衰减继承。 */
  previous?: Pick<CategoryPrediction, 'primary' | 'confidence' | 'scores'>
}

const ALL_CATEGORIES: TaskCategory[] = [
  'chat',
  'qa',
  'coding',
  'git',
  'search',
  'browser',
  'mcp',
  'memory',
  'delegation',
  'workflow',
  'unknown',
]

function emptyScores(): Record<TaskCategory, number> {
  return Object.fromEntries(ALL_CATEGORIES.map((category) => [category, 0])) as Record<
    TaskCategory,
    number
  >
}

function termWeight(term: string): number {
  const hasCjk = /[\u4e00-\u9fff]/.test(term)
  const compact = term.replace(/\s+/g, '')
  if (hasCjk) return Math.min(4, 1.5 + compact.length * 0.35)
  return Math.min(4, 1.2 + compact.length * 0.12)
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1 && count < 3) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

function scoreText(
  scores: Record<TaskCategory, number>,
  text: string,
  multiplier: number,
  matched: Set<string>,
): void {
  const lower = text.toLowerCase()
  for (const category of Object.keys(CATEGORY_TERMS) as Array<Exclude<TaskCategory, 'unknown'>>) {
    let categoryScore = 0
    for (const term of CATEGORY_TERMS[category]) {
      const hits = countOccurrences(lower, term.toLowerCase())
      if (hits === 0) continue
      const intentBoost = CATEGORY_INTENT_TERMS[category].includes(term) ? 2.5 : 1
      categoryScore += termWeight(term) * Math.min(2, hits) * multiplier * intentBoost
      matched.add(term)
    }
    // 类别样本数不同时做轻微归一化，避免词条多的类别天然占优。
    const sampleSize = CATEGORY_TERMS[category].length
    scores[category] += categoryScore / Math.sqrt(Math.max(4, sampleSize) / 8)
  }
}

export function classifyTaskCategory(input: CategoryRouterInput): CategoryPrediction {
  const scores = emptyScores()
  const matched = new Set<string>()
  scoreText(scores, input.userInput ?? '', 1, matched)
  for (const contextText of input.visibleContext ?? []) {
    // 上下文只作辅助（0.25 权重），避免旧项目说明压过当前用户请求。
    scoreText(scores, contextText, 0.25, matched)
  }
  if (input.previous && input.previous.confidence > 0) {
    // 任务中途变化：旧类别按 0.2 权重衰减继承，新输入足够明确时仍可切换。
    for (const category of ALL_CATEGORIES) {
      const previousScore = input.previous.scores?.[category] ?? 0
      scores[category] += previousScore * 0.2
    }
  }

  const ranked = ALL_CATEGORIES.filter((category) => category !== 'unknown')
    .map((category) => ({ category, score: Number(scores[category].toFixed(4)) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.category.localeCompare(b.category))

  if (ranked.length === 0) {
    return {
      primary: 'unknown',
      secondary: [],
      confidence: 0,
      scores,
      evidence: ['no_category_term_matched'],
      matchedTerms: [],
      lowConfidence: true,
      source: 'deterministic-lexicon-runtime',
    }
  }

  const top = ranked[0]!
  const second = ranked[1]
  const secondScore = second?.score ?? 0
  const saturation = Math.min(1, top.score / 5)
  const dominance = secondScore === 0 ? 1 : top.score / (top.score + secondScore * 0.55)
  const confidence = Number((saturation * dominance).toFixed(4))
  const primary = top.category
  const secondary = ranked
    .slice(1)
    .filter((item) => item.score >= Math.max(1.5, top.score * 0.5))
    .map((item) => item.category)
  const evidence: string[] = []
  for (const category of [primary, ...secondary]) {
    evidence.push(
      `${category}:${scores[category].toFixed(2)}${matched.size > 0 ? '' : ''}` +
        (secondary.includes(category) ? ' (secondary)' : ''),
    )
  }
  if (secondary.length > 0) {
    evidence.push(`multi_category:${[primary, ...secondary].join('+')}`)
  }
  return {
    primary,
    secondary,
    confidence,
    scores,
    evidence,
    matchedTerms: [...matched].sort(),
    lowConfidence: confidence < CATEGORY_ROUTER_THRESHOLD.medium,
    source: 'deterministic-lexicon-runtime',
  }
}

/**
 * 多轮/任务中途类别变化跟踪：把上一轮预测作为衰减先验再分类。
 * 返回是否发生主类别切换，供方案 D 调用 applyCategory。
 */
export function updateCategoryForTurn(
  previous: CategoryPrediction | undefined,
  userInput: string,
  visibleContext?: string[],
): CategoryPrediction & { changedFrom?: TaskCategory; changed: boolean } {
  const prediction = classifyTaskCategory({
    userInput,
    visibleContext,
    ...(previous ? { previous } : {}),
  })
  const changedFrom = previous?.primary
  const changed = Boolean(changedFrom && changedFrom !== prediction.primary)
  return { ...prediction, ...(changedFrom ? { changedFrom } : {}), changed }
}

export function highConfidenceCategories(prediction: CategoryPrediction): TaskCategory[] {
  if (prediction.confidence < CATEGORY_ROUTER_THRESHOLD.high) return []
  if (prediction.primary === 'unknown') return []
  const result: TaskCategory[] = [prediction.primary]
  for (const secondary of prediction.secondary) {
    // 次类别只在自身分数接近且整体高置信时预加载（多类别任务）。
    const primaryScore = prediction.scores[prediction.primary] ?? 0
    const secondaryScore = prediction.scores[secondary] ?? 0
    if (primaryScore > 0 && secondaryScore / primaryScore >= 0.6) result.push(secondary)
  }
  return result
}
