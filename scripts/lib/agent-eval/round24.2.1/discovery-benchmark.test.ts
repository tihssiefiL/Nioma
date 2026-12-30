import { describe, expect, it } from 'vitest'
import {
  DISCOVERY_BENCHMARK_QUERIES,
  DISCOVERY_BENCHMARK_QUERY_KINDS,
  deriveNaturalSearchQuery,
  evaluateDiscoveryBenchmark,
} from './discovery-benchmark'

describe('Round 24.2.1 独立工具发现基准', () => {
  it('查询集覆盖中文、英文、同义、模糊、多候选、错误关键词与无匹配且不含目标工具名', () => {
    const kinds = new Set(DISCOVERY_BENCHMARK_QUERIES.map((item) => item.kind))
    for (const kind of DISCOVERY_BENCHMARK_QUERY_KINDS) expect(kinds.has(kind)).toBe(true)
    for (const item of DISCOVERY_BENCHMARK_QUERIES) {
      for (const expected of item.expectedTools) {
        // 自然语言查询不应直接把目标工具名当 query（理想上限基线除外）。
        expect(item.query).not.toBe(expected)
      }
      if (item.expectNoMatch) expect(item.expectedTools).toEqual([])
    }
  })

  it('独立查询生成只消费用户输入，不依赖目标工具名', () => {
    expect(deriveNaturalSearchQuery('请帮我 把网页截图保存下来！')).toBe('把网页截图保存下来')
    expect(deriveNaturalSearchQuery('please open the page')).toBe('open the page')
  })

  it('输出 Recall@1/3/5、MRR、失败率与额外往返，理想上限不低于自然语言条件', () => {
    const result = evaluateDiscoveryBenchmark()
    for (const condition of [result.realistic, result.idealUpperBound]) {
      expect(condition.summary.totalQueries).toBe(DISCOVERY_BENCHMARK_QUERIES.length)
      expect(condition.summary.recallAt1).toBeGreaterThanOrEqual(0)
      expect(condition.summary.recallAt5).toBeGreaterThanOrEqual(condition.summary.recallAt3)
      expect(condition.summary.recallAt3).toBeGreaterThanOrEqual(condition.summary.recallAt1)
      expect(condition.summary.mrr).toBeGreaterThanOrEqual(0)
      expect(condition.summary.searchFailureRate).toBeGreaterThanOrEqual(0)
      expect(condition.summary.totalExtraRoundTrips).toBe(condition.summary.totalQueries)
    }
    expect(result.methodology.determinism).toContain('NOT real model')
    expect(result.idealUpperBound.summary.recallAt1).toBeGreaterThanOrEqual(
      result.realistic.summary.recallAt1,
    )
    expect(result.idealUpperBound.summary.mrr).toBeGreaterThanOrEqual(result.realistic.summary.mrr)
    // 多候选/模糊场景在理想上限下应可命中，自然语言条件如实记录任何差距。
    expect(result.idealUpperBound.summary.recallAt5).toBeGreaterThanOrEqual(0.9)
  })
})
