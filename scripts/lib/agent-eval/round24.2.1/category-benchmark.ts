/**
 * Round 24.2.1 运行时类别识别基准（开发集 / 独立测试集分离）。
 *
 * - 识别器只读用户输入与合法可见上下文（见 runtime-category-router.ts）；
 * - 开发集用于观察词表覆盖，测试集句子与开发集完全不同，且不参与词表构造；
 * - 评测指标：类别准确率、工具覆盖率、漏召回率、回退次数；Token 成本由
 *   offline-abcd 评测统一给出（同一场景口径）。
 */
import {
  CATEGORY_TOOL_GROUPS,
  CORE_TOOL_NAMES,
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  type ProgressiveToolSpec,
  type TaskCategory,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import {
  CATEGORY_ROUTER_THRESHOLD,
  classifyTaskCategory,
  updateCategoryForTurn,
  type CategoryPrediction,
} from '../../../../apps/desktop/src/main/services/runtime-category-router'

export type CategoryCaseKind = 'single' | 'multi' | 'ambiguous' | 'unknown' | 'misclassification_prone'

export interface CategoryBenchmarkCase {
  id: string
  split: 'dev' | 'test'
  kind: CategoryCaseKind
  userInput: string
  visibleContext?: string[]
  expectedPrimary: TaskCategory
  /** 多类别/模糊场景可接受的主类别（仍会记录实际预测）。 */
  acceptablePrimary?: TaskCategory[]
  expectedSecondary?: TaskCategory[]
  expectLowConfidence?: boolean
  requiredTools: string[]
}

/** 开发集：用于人工检查词表覆盖；测试集不包含以下任何句子。 */
export const CATEGORY_DEV_SET: CategoryBenchmarkCase[] = [
  {
    id: 'dev_browser_click',
    split: 'dev',
    kind: 'single',
    userInput: '在浏览器里打开本地页面并点击按钮',
    expectedPrimary: 'browser',
    requiredTools: ['page_open', 'page_act'],
  },
  {
    id: 'dev_coding_fix',
    split: 'dev',
    kind: 'single',
    userInput: '修复这个文件的类型错误并运行测试',
    expectedPrimary: 'coding',
    requiredTools: [],
  },
  {
    id: 'dev_git_branch',
    split: 'dev',
    kind: 'single',
    userInput: '查看 git 分支和最近提交',
    expectedPrimary: 'git',
    requiredTools: [],
  },
  {
    id: 'dev_search_docs',
    split: 'dev',
    kind: 'single',
    userInput: '搜索官方文档里的说明',
    expectedPrimary: 'search',
    requiredTools: ['web_search'],
  },
  {
    id: 'dev_mcp_query',
    split: 'dev',
    kind: 'single',
    userInput: '通过 mcp 外部工具查询测试记录',
    expectedPrimary: 'mcp',
    requiredTools: ['mcp__server0__tool_0'],
  },
  {
    id: 'dev_memory_remember',
    split: 'dev',
    kind: 'single',
    userInput: '请记住我的偏好：测试都用 bun',
    expectedPrimary: 'memory',
    requiredTools: ['memory_add'],
  },
  {
    id: 'dev_delegate_parallel',
    split: 'dev',
    kind: 'single',
    userInput: '并行派发子任务做分析',
    expectedPrimary: 'delegation',
    requiredTools: ['delegate_agents'],
  },
  {
    id: 'dev_workflow_approval',
    split: 'dev',
    kind: 'single',
    userInput: '提交方案审批并准备交付物',
    expectedPrimary: 'workflow',
    requiredTools: ['propose_plan'],
  },
  {
    id: 'dev_qa_explain',
    split: 'dev',
    kind: 'single',
    userInput: '解释一下这个概念的原理',
    expectedPrimary: 'qa',
    requiredTools: [],
  },
  {
    id: 'dev_chat_greeting',
    split: 'dev',
    kind: 'single',
    userInput: 'hello 打个招呼',
    expectedPrimary: 'chat',
    requiredTools: [],
  },
]

/** 独立测试集：与开发集句子不重叠，覆盖多类别、模糊、未知、误分类风险与中途变化。 */
export const CATEGORY_TEST_SET: CategoryBenchmarkCase[] = [
  {
    id: 'test_browser_export',
    split: 'test',
    kind: 'single',
    userInput: '在本地页面点击“导出”按钮并查看结果',
    expectedPrimary: 'browser',
    requiredTools: ['page_open', 'page_act'],
  },
  {
    id: 'test_browser_en',
    split: 'test',
    kind: 'single',
    userInput: 'open the page and take a screenshot after clicking the export button',
    expectedPrimary: 'browser',
    requiredTools: ['page_open', 'page_act', 'page_screenshot'],
  },
  {
    id: 'test_coding_refactor',
    split: 'test',
    kind: 'single',
    userInput: '把 service 模块的类型抽取到 shared 文件并更新引用',
    expectedPrimary: 'coding',
    requiredTools: [],
  },
  {
    id: 'test_coding_shell',
    split: 'test',
    kind: 'single',
    userInput: '运行 bun test 的相关单元测试并汇总结果',
    expectedPrimary: 'coding',
    requiredTools: [],
  },
  {
    id: 'test_git_status',
    split: 'test',
    kind: 'single',
    userInput: '查看 git 状态与最近提交并说明当前分支',
    expectedPrimary: 'git',
    requiredTools: [],
  },
  {
    id: 'test_git_en',
    split: 'test',
    kind: 'single',
    userInput: 'show git branch and create a commit for the change',
    expectedPrimary: 'git',
    requiredTools: [],
  },
  {
    id: 'test_search_locate',
    split: 'test',
    kind: 'single',
    userInput: '定位 ToolProgressive 相关实现，并查一下官方 SDK 文档中的工具发现说明',
    expectedPrimary: 'search',
    expectedSecondary: ['coding'],
    requiredTools: ['web_search'],
  },
  {
    id: 'test_mcp_lookup',
    split: 'test',
    kind: 'single',
    userInput: '通过 MCP 查询受控测试数据并返回摘要',
    expectedPrimary: 'mcp',
    requiredTools: ['mcp__server0__tool_0'],
  },
  {
    id: 'test_memory_pref',
    split: 'test',
    kind: 'single',
    userInput: '记住这个项目统一使用 bun 运行测试',
    expectedPrimary: 'memory',
    requiredTools: ['memory_add'],
  },
  {
    id: 'test_delegate_two',
    split: 'test',
    kind: 'single',
    userInput: '并行派发两个子任务分析模块并汇总',
    expectedPrimary: 'delegation',
    requiredTools: ['delegate_agents'],
  },
  {
    id: 'test_qa_answer_only',
    split: 'test',
    kind: 'single',
    userInput: 'Node 和 Bun 有什么区别？只回答即可。',
    expectedPrimary: 'qa',
    requiredTools: [],
  },
  {
    id: 'test_chat_hello',
    split: 'test',
    kind: 'single',
    userInput: '你好，简单介绍一下你自己即可。',
    expectedPrimary: 'chat',
    requiredTools: [],
  },
  {
    id: 'test_multi_browser_memory',
    split: 'test',
    kind: 'multi',
    userInput: '先打开网页截图，然后记住这个页面的地址',
    expectedPrimary: 'browser',
    expectedSecondary: ['memory'],
    requiredTools: ['page_open', 'page_screenshot', 'memory_add'],
  },
  {
    id: 'test_multi_search_mcp',
    split: 'test',
    kind: 'multi',
    userInput: '查一下官方文档，再用 mcp 查询测试记录',
    expectedPrimary: 'search',
    expectedSecondary: ['mcp'],
    requiredTools: ['web_search', 'mcp__server0__tool_0'],
  },
  {
    id: 'test_ambiguous_page_search',
    split: 'test',
    kind: 'ambiguous',
    userInput: '在页面里搜索关键词',
    expectedPrimary: 'search',
    acceptablePrimary: ['search', 'browser'],
    expectLowConfidence: true,
    requiredTools: ['web_search'],
  },
  {
    id: 'test_unknown_vague',
    split: 'test',
    kind: 'unknown',
    userInput: '帮我处理一下这个东西',
    expectedPrimary: 'unknown',
    expectedSecondary: [],
    expectLowConfidence: true,
    requiredTools: [],
  },
  {
    id: 'test_misclass_coding_to_memory',
    split: 'test',
    kind: 'misclassification_prone',
    userInput: '把刚才说过的测试偏好写进记忆里',
    expectedPrimary: 'memory',
    requiredTools: ['memory_add'],
  },
  {
    id: 'test_misclass_browser_to_search',
    split: 'test',
    kind: 'misclassification_prone',
    userInput: '在打开的网页输入框里填上关键词后按下搜索',
    expectedPrimary: 'browser',
    requiredTools: ['page_act'],
  },
]

export interface CategoryMidTaskSequence {
  id: string
  split: 'test'
  turns: Array<{
    userInput: string
    expectedPrimary: TaskCategory
    expectChangeFromPrevious?: boolean
    requiredTools: string[]
  }>
}

/** 任务中途类别变化序列（测试集）。 */
export const CATEGORY_MID_TASK_SEQUENCES: CategoryMidTaskSequence[] = [
  {
    id: 'test_mid_browser_to_git',
    split: 'test',
    turns: [
      {
        userInput: '打开网页并点击导出按钮截图',
        expectedPrimary: 'browser',
        requiredTools: ['page_open', 'page_act', 'page_screenshot'],
      },
      {
        userInput: '现在查看 git 状态并提交这次改动',
        expectedPrimary: 'git',
        expectChangeFromPrevious: true,
        requiredTools: [],
      },
      {
        userInput: '最后通过 mcp 查询测试记录确认结果',
        expectedPrimary: 'mcp',
        expectChangeFromPrevious: true,
        requiredTools: ['mcp__server0__tool_0'],
      },
    ],
  },
  {
    id: 'test_mid_memory_to_delegate',
    split: 'test',
    turns: [
      {
        userInput: '记住这个项目统一使用 bun',
        expectedPrimary: 'memory',
        requiredTools: ['memory_add'],
      },
      {
        userInput: '并行派发两个子任务分析模块',
        expectedPrimary: 'delegation',
        expectChangeFromPrevious: true,
        requiredTools: ['delegate_agents'],
      },
    ],
  },
]

export interface CategoryRouterMetrics {
  cases: number
  categoryAccuracy: number
  highConfidenceAccuracy: number
  multiCategoryRecall: number | null
  lowConfidenceRate: number
  unknownHandledRate: number
  toolCoverage: number
  missRecallRate: number
  fallbackCount: number
  details: Array<{
    id: string
    kind: CategoryCaseKind
    expectedPrimary: TaskCategory
    predictedPrimary: TaskCategory
    confidence: number
    correct: boolean
    lowConfidence: boolean
    missingTools: string[]
  }>
}

export interface CategoryBenchmarkResult {
  dev: CategoryRouterMetrics
  test: CategoryRouterMetrics
  midTaskSequences: Array<{
    id: string
    turns: Array<{
      userInput: string
      expectedPrimary: TaskCategory
      predictedPrimary: TaskCategory
      confidence: number
      correct: boolean
      changed: boolean
      expectChange: boolean
      missingTools: string[]
    }>
    transitionAccuracy: number
  }>
  toolCoverageByMode: Record<'C_routed' | 'D_routed' | 'ideal_expected', number>
  fallbackByMode: Record<'C_routed' | 'D_routed', number>
  splitIntegrity: {
    devCases: number
    testCases: number
    overlappingInputs: number
  }
  methodology: {
    source: 'deterministic-lexicon-runtime'
    threshold: typeof CATEGORY_ROUTER_THRESHOLD
    note: string
  }
}

function preloadedToolsForCategories(
  entries: ProgressiveToolSpec[],
  categories: TaskCategory[],
): string[] {
  const groups = new Set<string>()
  for (const category of categories) {
    for (const group of CATEGORY_TOOL_GROUPS[category] ?? []) groups.add(group)
  }
  const names = new Set<string>()
  for (const entry of entries) {
    if (CORE_TOOL_NAMES.includes(entry.name)) continue
    if (groups.has(entry.group)) names.add(entry.name)
  }
  return [...names]
}

function evaluateCase(
  item: CategoryBenchmarkCase,
  prediction: CategoryPrediction,
  entries: ProgressiveToolSpec[],
): CategoryRouterMetrics['details'][number] {
  const acceptable = item.acceptablePrimary ?? [item.expectedPrimary]
  const correct = acceptable.includes(prediction.primary)
  const predictedCategories: TaskCategory[] = [prediction.primary, ...prediction.secondary]
  const preloaded = new Set([
    ...CORE_TOOL_NAMES,
    ...preloadedToolsForCategories(entries, predictedCategories),
  ])
  const missingTools = item.requiredTools.filter((tool) => !preloaded.has(tool))
  return {
    id: item.id,
    kind: item.kind,
    expectedPrimary: item.expectedPrimary,
    predictedPrimary: prediction.primary,
    confidence: prediction.confidence,
    correct,
    lowConfidence: prediction.lowConfidence,
    missingTools,
  }
}

function aggregateCases(
  cases: CategoryBenchmarkCase[],
  entries: ProgressiveToolSpec[],
): CategoryRouterMetrics {
  const details = cases.map((item) =>
    evaluateCase(
      item,
      classifyTaskCategory({ userInput: item.userInput, visibleContext: item.visibleContext }),
      entries,
    ),
  )
  const total = details.length
  const correct = details.filter((item) => item.correct).length
  const highRows = cases
    .map((item, index) => ({ item, detail: details[index]! }))
    .filter(({ item }) => item.kind !== 'ambiguous' && item.kind !== 'unknown')
  const highConfident = details.filter((detail) => !detail.lowConfidence)
  const multiCases = cases.filter((item) => (item.expectedSecondary?.length ?? 0) > 0)
  let multiTotal = 0
  let multiHit = 0
  for (const item of multiCases) {
    const detail = details.find((row) => row.id === item.id)!
    const prediction = classifyTaskCategory({ userInput: item.userInput, visibleContext: item.visibleContext })
    for (const secondary of item.expectedSecondary ?? []) {
      multiTotal += 1
      if (prediction.primary === secondary || prediction.secondary.includes(secondary)) multiHit += 1
    }
    void detail
  }
  const requiredTotal = cases.reduce((sum, item) => sum + item.requiredTools.length, 0)
  const missingTotal = details.reduce((sum, item) => sum + item.missingTools.length, 0)
  const missCases = details.filter((item) => item.missingTools.length > 0).length
  const unknownCases = cases.filter((item) => item.kind === 'unknown')
  const unknownCorrect = details.filter(
    (detail) => unknownCases.some((item) => item.id === detail.id) && detail.predictedPrimary === 'unknown',
  ).length
  return {
    cases: total,
    categoryAccuracy: total ? Number((correct / total).toFixed(4)) : 0,
    highConfidenceAccuracy: highConfident.length
      ? Number(
          (
            highConfident.filter((detail) =>
              highRows.some(({ item, detail: row }) => row.id === detail.id && item.id === detail.id && row.correct),
            ).length / highConfident.length
          ).toFixed(4),
        )
      : 0,
    multiCategoryRecall: multiTotal ? Number((multiHit / multiTotal).toFixed(4)) : null,
    lowConfidenceRate: total
      ? Number((details.filter((detail) => detail.lowConfidence).length / total).toFixed(4))
      : 0,
    unknownHandledRate: unknownCases.length
      ? Number((unknownCorrect / unknownCases.length).toFixed(4))
      : 0,
    toolCoverage: requiredTotal
      ? Number(((requiredTotal - missingTotal) / requiredTotal).toFixed(4))
      : 1,
    missRecallRate: total
      ? Number((missCases / total).toFixed(4))
      : 0,
    fallbackCount: details.filter((item) => item.missingTools.length > 0).length,
    details,
  }
}

export function evaluateCategoryBenchmark(
  entries: ProgressiveToolSpec[] = buildProgressiveCatalog({ extraTools: syntheticMcpSpecs(3) }),
): CategoryBenchmarkResult {
  const dev = aggregateCases(CATEGORY_DEV_SET, entries)
  const test = aggregateCases(CATEGORY_TEST_SET, entries)
  const midTaskSequences = CATEGORY_MID_TASK_SEQUENCES.map((sequence) => {
    let previous: CategoryPrediction | undefined
    let trueTransitions = 0
    const turns = sequence.turns.map((turn) => {
      const prediction = updateCategoryForTurn(previous, turn.userInput)
      previous = prediction
      const correct = prediction.primary === turn.expectedPrimary
      if (turn.expectChangeFromPrevious) {
        if (prediction.changed) trueTransitions += 1
      }
      const preloaded = new Set([
        ...CORE_TOOL_NAMES,
        ...preloadedToolsForCategories(entries, [prediction.primary, ...prediction.secondary]),
      ])
      const missingTools = turn.requiredTools.filter((tool) => !preloaded.has(tool))
      return {
        userInput: turn.userInput,
        expectedPrimary: turn.expectedPrimary,
        predictedPrimary: prediction.primary,
        confidence: prediction.confidence,
        correct,
        changed: prediction.changed,
        expectChange: turn.expectChangeFromPrevious === true,
        missingTools,
      }
    })
    const expectedTransitions = sequence.turns.filter((turn) => turn.expectChangeFromPrevious).length
    return {
      id: sequence.id,
      turns,
      transitionAccuracy: expectedTransitions
        ? Number((trueTransitions / expectedTransitions).toFixed(4))
        : 1,
    }
  })

  const allTestCases: CategoryBenchmarkCase[] = [
    ...CATEGORY_TEST_SET,
    ...CATEGORY_MID_TASK_SEQUENCES.flatMap((sequence) =>
      sequence.turns.map((turn, index): CategoryBenchmarkCase => ({
        id: `${sequence.id}_turn${index + 1}`,
        split: 'test',
        kind: 'single',
        userInput: turn.userInput,
        expectedPrimary: turn.expectedPrimary,
        requiredTools: turn.requiredTools,
      })),
    ),
  ]
  const routed = allTestCases.map((item) => ({
    item,
    prediction: classifyTaskCategory({ userInput: item.userInput }),
  }))
  const coverageFor = (mode: 'C_routed' | 'D_routed' | 'ideal_expected'): number => {
    let total = 0
    let hit = 0
    for (const { item, prediction } of routed) {
      total += item.requiredTools.length
      let categories: TaskCategory[]
      if (mode === 'ideal_expected') {
        categories = [item.expectedPrimary, ...(item.expectedSecondary ?? [])]
      } else if (mode === 'C_routed') {
        categories = [prediction.primary]
      } else {
        // 方案 D：高置信度时预加载主/次类别，低置信度只保留核心（按需发现）。
        categories =
          prediction.confidence >= CATEGORY_ROUTER_THRESHOLD.high
            ? [prediction.primary, ...prediction.secondary]
            : []
      }
      const preloaded = new Set([
        ...CORE_TOOL_NAMES,
        ...preloadedToolsForCategories(entries, categories),
      ])
      for (const tool of item.requiredTools) {
        if (preloaded.has(tool)) hit += 1
      }
    }
    return total ? Number((hit / total).toFixed(4)) : 1
  }
  const fallbackFor = (mode: 'C_routed' | 'D_routed'): number =>
    routed.filter(({ item, prediction }) => {
      const categories =
        mode === 'C_routed'
          ? [prediction.primary]
          : prediction.confidence >= CATEGORY_ROUTER_THRESHOLD.high
            ? [prediction.primary, ...prediction.secondary]
            : []
      const preloaded = new Set([
        ...CORE_TOOL_NAMES,
        ...preloadedToolsForCategories(entries, categories),
      ])
      return item.requiredTools.some((tool) => !preloaded.has(tool))
    }).length

  const devInputs = new Set(CATEGORY_DEV_SET.map((item) => item.userInput.trim()))
  const testInputs = new Set(CATEGORY_TEST_SET.map((item) => item.userInput.trim()))
  const overlappingInputs = [...devInputs].filter((input) => testInputs.has(input)).length

  return {
    dev,
    test,
    midTaskSequences,
    toolCoverageByMode: {
      C_routed: coverageFor('C_routed'),
      D_routed: coverageFor('D_routed'),
      ideal_expected: coverageFor('ideal_expected'),
    },
    fallbackByMode: {
      C_routed: fallbackFor('C_routed'),
      D_routed: fallbackFor('D_routed'),
    },
    splitIntegrity: {
      devCases: CATEGORY_DEV_SET.length,
      testCases: CATEGORY_TEST_SET.length,
      overlappingInputs,
    },
    methodology: {
      source: 'deterministic-lexicon-runtime',
      threshold: CATEGORY_ROUTER_THRESHOLD,
      note: '确定性规则归类的离线评测结果，不代表真实模型类别识别准确率；测试集与开发集句子不重叠。',
    },
  }
}
