/**
 * Round 24.2.1 工具发现质量基准（确定性离线模拟，不代表真实模型发现成功率）。
 *
 * 关键修正：
 * - 搜索查询使用用户自然语言描述或独立生成的搜索意图，不把目标工具名当 query；
 * - 标准答案 expectedTools 只在搜索结束后用于评分，搜索逻辑（registry.rankTools /
 *   searchTools）不读取 plannedCalls、目标名、标准答案或预设正确工具集合；
 * - 原有“直接拿目标工具名当 query”保留为理想条件上限基线（oracle query）；
 * - 覆盖中文、英文、同义表达、模糊描述、多工具候选、错误关键词与无匹配场景；
 * - 统计 Recall@1/3/5、MRR、搜索失败率与额外往返次数。
 */
import {
  ToolProgressiveRegistry,
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  type ProgressiveToolSpec,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'

export type DiscoveryQueryKind =
  | 'zh'
  | 'en'
  | 'synonym'
  | 'fuzzy'
  | 'multi_candidate'
  | 'wrong_keyword'
  | 'no_match'

export interface DiscoveryBenchmarkQuery {
  id: string
  kind: DiscoveryQueryKind
  /** 自然语言查询：只由用户描述派生，不含目标工具名。 */
  query: string
  /** 标准答案：仅用于搜索结束后评分；无匹配场景为空数组。 */
  expectedTools: string[]
  expectNoMatch?: boolean
  note?: string
}

export const DISCOVERY_BENCHMARK_QUERIES: DiscoveryBenchmarkQuery[] = [
  // 中文自然语言
  { id: 'zh_open_page', kind: 'zh', query: '打开一个网页并访问网址', expectedTools: ['page_open'] },
  { id: 'zh_screenshot', kind: 'zh', query: '把当前页面截图保存下来', expectedTools: ['page_screenshot'] },
  { id: 'zh_click', kind: 'zh', query: '在网页上点击那个导出按钮', expectedTools: ['page_act'] },
  { id: 'zh_read', kind: 'zh', query: '读取这个文件的内容', expectedTools: ['read'] },
  { id: 'zh_grep', kind: 'zh', query: '在代码中搜索指定文本', expectedTools: ['grep'] },
  { id: 'zh_find', kind: 'zh', query: '按文件名查找类型定义文件', expectedTools: ['find'] },
  { id: 'zh_bash', kind: 'zh', query: '运行单元测试命令', expectedTools: ['bash'] },
  { id: 'zh_todo', kind: 'zh', query: '把编号 t-123 的待办勾选为完成', expectedTools: ['todo_toggle'] },
  { id: 'zh_memory', kind: 'zh', query: '记住这个项目使用 bun 运行测试', expectedTools: ['memory_add'] },
  { id: 'zh_delegate', kind: 'zh', query: '帮我并行派发几个子任务', expectedTools: ['delegate_agents'] },
  // 英文自然语言
  { id: 'en_screenshot', kind: 'en', query: 'take a screenshot of the current browser tab', expectedTools: ['page_screenshot'] },
  { id: 'en_web_search', kind: 'en', query: 'search the internet for official documentation', expectedTools: ['web_search'] },
  { id: 'en_open_page', kind: 'en', query: 'open a local web page by url', expectedTools: ['page_open'] },
  { id: 'en_read', kind: 'en', query: 'read the contents of a file', expectedTools: ['read'] },
  { id: 'en_todo', kind: 'en', query: 'mark a todo item as done', expectedTools: ['todo_toggle'] },
  // 同义表达
  { id: 'syn_screenshot', kind: 'synonym', query: '把网页画面截下来', expectedTools: ['page_screenshot'], note: '截图≈画面截屏' },
  { id: 'syn_remember', kind: 'synonym', query: '帮我记住以后都用 bun', expectedTools: ['memory_add'] },
  { id: 'syn_remember_list', kind: 'synonym', query: '你记得我的哪些偏好', expectedTools: ['memory_list'] },
  { id: 'syn_background', kind: 'synonym', query: '把耗时命令放到后台执行', expectedTools: ['bash_background'] },
  // 模糊描述
  { id: 'fuzzy_screen_save', kind: 'fuzzy', query: '把屏幕上的网页画面保存成图片', expectedTools: ['page_screenshot'] },
  { id: 'fuzzy_page_elements', kind: 'fuzzy', query: '这个页面里都有哪些可以点击的元素', expectedTools: ['page_observe', 'page_find'], note: '多候选可接受' },
  { id: 'fuzzy_mcp_data', kind: 'fuzzy', query: '通过 mcp 查询受控测试记录', expectedTools: ['mcp__server0__tool_0'], note: 'MCP 动态工具' },
  // 多工具候选
  { id: 'multi_web', kind: 'multi_candidate', query: '搜索网页资料并抓取页面正文', expectedTools: ['web_search', 'web_fetch'] },
  { id: 'multi_browser_flow', kind: 'multi_candidate', query: '打开网页并点击按钮然后截图', expectedTools: ['page_open', 'page_act', 'page_screenshot'] },
  { id: 'multi_mcp_tools', kind: 'multi_candidate', query: '查询测试记录并汇总 mcp 结果', expectedTools: ['mcp__server0__tool_0', 'mcp__server0__tool_1'] },
  // 错误关键词
  { id: 'wrong_email', kind: 'wrong_keyword', query: 'send an email to the customer', expectedTools: [], expectNoMatch: true },
  { id: 'wrong_music', kind: 'wrong_keyword', query: '播放一首周杰伦的歌', expectedTools: [], expectNoMatch: true },
  { id: 'wrong_near_miss', kind: 'wrong_keyword', query: 'read email inbox message', expectedTools: [], expectNoMatch: true, note: '含 read 但仍应无精确能力匹配；若命中需记录，不视为正确' },
  // 无匹配
  { id: 'nomatch_flight', kind: 'no_match', query: '帮我订一张去上海的机票', expectedTools: [], expectNoMatch: true },
  { id: 'nomatch_weather', kind: 'no_match', query: '今天下午会下雨吗', expectedTools: [], expectNoMatch: true },
]

export const DISCOVERY_BENCHMARK_QUERY_KINDS: DiscoveryQueryKind[] = [
  'zh',
  'en',
  'synonym',
  'fuzzy',
  'multi_candidate',
  'wrong_keyword',
  'no_match',
]

/**
 * 独立搜索意图生成：只读取用户自然语言输入，不读取 plannedCalls、目标工具名、
 * 标准答案或预设正确工具集合。输出仍作为工具搜索的普通查询文本。
 */
export function deriveNaturalSearchQuery(userInput: string): string {
  let query = userInput.trim()
  const prefix = /^(请|帮我|麻烦你|麻烦|please|can you|could you)\s*/i
  while (prefix.test(query)) query = query.replace(prefix, '')
  return query
    .replace(/[。！？!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

export interface DiscoveryCaseResult {
  id: string
  kind: DiscoveryQueryKind
  query: string
  expectedTools: string[]
  matched: string[]
  ok: boolean
  error?: string
  hitAt1: boolean
  hitAt3: boolean
  hitAt5: boolean
  reciprocalRank: number
  failed: boolean
  expectNoMatch: boolean
  noMatchHandled: boolean | null
  extraRoundTrips: number
  note?: string
}

export interface DiscoverySummary {
  totalQueries: number
  expectedQueries: number
  noMatchQueries: number
  recallAt1: number
  recallAt3: number
  recallAt5: number
  mrr: number
  searchFailureRate: number
  noMatchRejectionRate: number | null
  wrongKeywordFalsePositiveRate: number | null
  totalExtraRoundTrips: number
  averageExtraRoundTrips: number
  matchedOtherThanExpected: number
  byKind: Record<
    string,
    {
      total: number
      expected: number
      recallAt1: number
      recallAt3: number
      recallAt5: number
      mrr: number
      failureRate: number
    }
  >
}

export interface DiscoveryBenchmarkResult {
  condition: 'natural_language_independent' | 'ideal_oracle_query'
  queries: DiscoveryCaseResult[]
  summary: DiscoverySummary
}

export interface DiscoveryBenchmarkOutput {
  methodology: {
    conditionLabels: {
      natural_language_independent: '自然语言/独立生成查询（非理想条件，确定性离线模拟）'
      ideal_oracle_query: '直接使用目标工具名作 query（理想条件上限基线）'
    }
    determinism: 'deterministic offline simulation; NOT real model discovery success rate'
    groundTruthUsage: 'expectedTools 仅在搜索结束后评分，不参与搜索逻辑'
  }
  realistic: DiscoveryBenchmarkResult
  idealUpperBound: DiscoveryBenchmarkResult
}

function round(value: number, digits = 4): number {
  return Number(value.toFixed(digits))
}

function summarize(results: DiscoveryCaseResult[]): DiscoverySummary {
  const expected = results.filter((item) => item.expectedTools.length > 0)
  const noMatch = results.filter((item) => item.expectNoMatch)
  const byKind: DiscoverySummary['byKind'] = {}
  for (const kind of DISCOVERY_BENCHMARK_QUERY_KINDS) {
    const rows = results.filter((item) => item.kind === kind)
    if (rows.length === 0) continue
    const rowsExpected = rows.filter((item) => item.expectedTools.length > 0)
    byKind[kind] = {
      total: rows.length,
      expected: rowsExpected.length,
      recallAt1: rowsExpected.length
        ? round(rowsExpected.filter((item) => item.hitAt1).length / rowsExpected.length)
        : 0,
      recallAt3: rowsExpected.length
        ? round(rowsExpected.filter((item) => item.hitAt3).length / rowsExpected.length)
        : 0,
      recallAt5: rowsExpected.length
        ? round(rowsExpected.filter((item) => item.hitAt5).length / rowsExpected.length)
        : 0,
      mrr: rowsExpected.length
        ? round(rowsExpected.reduce((sum, item) => sum + item.reciprocalRank, 0) / rowsExpected.length)
        : 0,
      failureRate: round(rows.filter((item) => item.failed).length / rows.length),
    }
  }
  const wrongKeywordRows = results.filter((item) => item.kind === 'wrong_keyword')
  return {
    totalQueries: results.length,
    expectedQueries: expected.length,
    noMatchQueries: noMatch.length,
    recallAt1: expected.length
      ? round(expected.filter((item) => item.hitAt1).length / expected.length)
      : 0,
    recallAt3: expected.length
      ? round(expected.filter((item) => item.hitAt3).length / expected.length)
      : 0,
    recallAt5: expected.length
      ? round(expected.filter((item) => item.hitAt5).length / expected.length)
      : 0,
    mrr: expected.length
      ? round(expected.reduce((sum, item) => sum + item.reciprocalRank, 0) / expected.length)
      : 0,
    searchFailureRate: expected.length
      ? round(expected.filter((item) => item.failed).length / expected.length)
      : 0,
    noMatchRejectionRate: noMatch.length
      ? round(noMatch.filter((item) => item.noMatchHandled === true).length / noMatch.length)
      : null,
    wrongKeywordFalsePositiveRate: wrongKeywordRows.length
      ? round(noMatch.filter((item) => item.kind === 'wrong_keyword' && item.noMatchHandled === false).length / wrongKeywordRows.length)
      : null,
    totalExtraRoundTrips: results.reduce((sum, item) => sum + item.extraRoundTrips, 0),
    averageExtraRoundTrips: results.length ? round(results.reduce((sum, item) => sum + item.extraRoundTrips, 0) / results.length) : 0,
    matchedOtherThanExpected: results.filter(
      (item) => item.ok && item.matched.length > 0 && !item.hitAt3 && item.expectedTools.length > 0,
    ).length,
    byKind,
  }
}

function runCondition(
  queries: DiscoveryBenchmarkQuery[],
  condition: DiscoveryBenchmarkResult['condition'],
  entries: ProgressiveToolSpec[],
): DiscoveryBenchmarkResult {
  const results: DiscoveryCaseResult[] = []
  for (const item of queries) {
    const query =
      condition === 'ideal_oracle_query' && item.expectedTools.length > 0
        ? item.expectedTools[0]!
        : item.query
    const registry = new ToolProgressiveRegistry({ entries, mode: 'B', category: 'unknown' })
    const search = registry.searchTools(query, 5)
    const matched = search.matched
    const expectedRank = matched.findIndex((name) => item.expectedTools.includes(name))
    const reciprocalRank = expectedRank >= 0 ? 1 / (expectedRank + 1) : 0
    const expectNoMatch = item.expectNoMatch === true
    const noMatchHandled = expectNoMatch
      ? search.ok === false && matched.length === 0
      : expectedRank >= 0
    const failed = expectNoMatch
      ? !noMatchHandled
      : !search.ok || expectedRank < 0
    results.push({
      id: item.id,
      kind: item.kind,
      query,
      expectedTools: [...item.expectedTools],
      matched: [...matched],
      ok: search.ok,
      ...(search.error ? { error: search.error } : {}),
      hitAt1: expectedRank === 0,
      hitAt3: expectedRank >= 0 && expectedRank < 3,
      hitAt5: expectedRank >= 0 && expectedRank < 5,
      reciprocalRank,
      failed,
      expectNoMatch,
      noMatchHandled: expectNoMatch ? noMatchHandled : null,
      extraRoundTrips: 1,
      ...(item.note ? { note: item.note } : {}),
    })
  }
  return { condition, queries: results, summary: summarize(results) }
}

export function evaluateDiscoveryBenchmark(
  entries: ProgressiveToolSpec[] = buildProgressiveCatalog({ extraTools: syntheticMcpSpecs(6) }),
): DiscoveryBenchmarkOutput {
  return {
    methodology: {
      conditionLabels: {
        natural_language_independent: '自然语言/独立生成查询（非理想条件，确定性离线模拟）',
        ideal_oracle_query: '直接使用目标工具名作 query（理想条件上限基线）',
      },
      determinism: 'deterministic offline simulation; NOT real model discovery success rate',
      groundTruthUsage: 'expectedTools 仅在搜索结束后评分，不参与搜索逻辑',
    },
    realistic: runCondition(DISCOVERY_BENCHMARK_QUERIES, 'natural_language_independent', entries),
    idealUpperBound: runCondition(DISCOVERY_BENCHMARK_QUERIES, 'ideal_oracle_query', entries),
  }
}
