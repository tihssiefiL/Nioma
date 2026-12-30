import { describe, expect, it } from 'vitest'
import {
  CATEGORY_TERMS,
  CATEGORY_ROUTER_THRESHOLD,
  classifyTaskCategory,
  updateCategoryForTurn,
} from './runtime-category-router'
import {
  CATEGORY_DEV_SET,
  CATEGORY_TEST_SET,
  evaluateCategoryBenchmark,
} from '../../../../../scripts/lib/agent-eval/round24.2.1/category-benchmark'

describe('Round 24.2.1 运行时类别识别原型', () => {
  it('按用户自然语言识别单一类别并输出置信度', () => {
    const browser = classifyTaskCategory({ userInput: '打开网页并点击导出按钮然后截图' })
    expect(browser.primary).toBe('browser')
    expect(browser.confidence).toBeGreaterThanOrEqual(CATEGORY_ROUTER_THRESHOLD.high)
    const git = classifyTaskCategory({ userInput: '查看 git 分支并提交' })
    expect(git.primary).toBe('git')
    const memory = classifyTaskCategory({ userInput: '记住以后都用 bun 运行测试' })
    expect(memory.primary).toBe('memory')
  })

  it('识别多类别、模糊描述与未知类别，并给出低置信度标记', () => {
    const multi = classifyTaskCategory({ userInput: '打开网页截图，然后记住这个页面地址' })
    expect(['browser', 'memory']).toContain(multi.primary)
    expect(multi.secondary.length + 1).toBeGreaterThanOrEqual(2)
    const unknown = classifyTaskCategory({ userInput: '帮我处理一下这个东西' })
    expect(unknown.primary).toBe('unknown')
    expect(unknown.lowConfidence).toBe(true)
    const ambiguous = classifyTaskCategory({ userInput: '在页面里搜索关键词' })
    expect(ambiguous.confidence).toBeLessThanOrEqual(1)
  })

  it('任务中途类别变化可切换主类别并保留变化标记', () => {
    const first = classifyTaskCategory({ userInput: '打开网页并点击按钮截图' })
    expect(first.primary).toBe('browser')
    const second = updateCategoryForTurn(first, '现在查看 git 状态并提交改动')
    expect(second.primary).toBe('git')
    expect(second.changed).toBe(true)
    expect(second.changedFrom).toBe('browser')
  })

  it('开发集与独立测试集分离，识别器词表不包含测试原句', () => {
    const benchmark = evaluateCategoryBenchmark()
    expect(benchmark.splitIntegrity.overlappingInputs).toBe(0)
    expect(benchmark.splitIntegrity.testCases).toBeGreaterThanOrEqual(16)
    const allTerms = new Set(
      Object.values(CATEGORY_TERMS).flat().map((term) => term.toLowerCase()),
    )
    for (const item of CATEGORY_TEST_SET) {
      expect(allTerms.has(item.userInput.toLowerCase())).toBe(false)
    }
    expect(benchmark.dev.cases).toBe(CATEGORY_DEV_SET.length)
    expect(benchmark.test.categoryAccuracy).toBeGreaterThanOrEqual(0.8)
    expect(benchmark.midTaskSequences.every((item) => item.transitionAccuracy >= 1)).toBe(true)
    expect(benchmark.toolCoverageByMode.ideal_expected).toBeGreaterThanOrEqual(
      benchmark.toolCoverageByMode.C_routed,
    )
  })
})
