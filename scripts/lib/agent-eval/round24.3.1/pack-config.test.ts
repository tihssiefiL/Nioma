import { describe, expect, it } from 'vitest'
import { ConfigError, parseRealEvalConfig, safeConfigSummary } from '../round24.3/config'
import { DEFAULT_SCENARIO_PACK, scenarioIdsForPack, scenariosForPack } from './pack'

describe('Round 24.3.1 场景包与配对预算配置', () => {
  it('默认场景包保持历史 round24.2.1（不改变既有 dry-run/回归行为）', () => {
    expect(DEFAULT_SCENARIO_PACK).toBe('round24.2.1')
    const parsed = parseRealEvalConfig([], {})
    expect(parsed.config.scenarioPack).toBe('round24.2.1')
    expect(parsed.config.scenarios.length).toBeGreaterThanOrEqual(30)
    expect(parsed.config.maxRequestsPerScenario ?? null).toBeNull()
    expect(parsed.config.pairBudget).toBe(false)
    expect(parsed.config.pairOrder).toBe('ad')
  })

  it('--scenario-pack round24.3.1 只允许六个新场景，默认选择全部六个', () => {
    const parsed = parseRealEvalConfig(['--scenario-pack', 'round24.3.1'], {})
    expect(parsed.config.scenarioPack).toBe('round24.3.1')
    expect(parsed.config.scenarios).toEqual(scenarioIdsForPack('round24.3.1'))
    expect(parsed.config.scenarios).toHaveLength(6)
    expect(scenariosForPack('round24.3.1').every((item) => item.id in { simple_qa: 1, single_file_fix: 1, search_and_locate: 1, browser_task: 1, mcp_tool_task: 1, multi_agent_collab: 1 })).toBe(true)
    expect(() =>
      parseRealEvalConfig(['--scenario-pack', 'round24.3.1', '--scenarios', 'rare_tool_discovery'], {}),
    ).toThrow(ConfigError)
    expect(() => parseRealEvalConfig(['--scenario-pack', 'round9'], {})).toThrow(ConfigError)
  })

  it('支持每场景请求上限与配对预算/交替顺序配置；非法值被拒绝', () => {
    const parsed = parseRealEvalConfig(
      [
        '--scenario-pack',
        'round24.3.1',
        '--max-requests-per-scenario',
        '6',
        '--pair-budget',
        '--pair-order',
        'alternate',
        '--modes',
        'A,D',
        '--max-requests',
        '60',
      ],
      {},
    )
    expect(parsed.config.maxRequestsPerScenario).toBe(6)
    expect(parsed.config.pairBudget).toBe(true)
    expect(parsed.config.pairOrder).toBe('alternate')
    const summary = safeConfigSummary(parsed.config)
    expect(summary.scenarioPack).toBe('round24.3.1')
    expect(summary.pairBudget).toBe(true)
    expect(summary.pairOrder).toBe('alternate')
    expect(summary.maxRequestsPerScenario).toBe(6)
    for (const bad of ['0', '-1', '1.5', 'abc', '']) {
      expect(() => parseRealEvalConfig(['--max-requests-per-scenario', bad], {}), bad).toThrow(ConfigError)
    }
    expect(() => parseRealEvalConfig(['--pair-order', 'random'], {})).toThrow(ConfigError)
  })

  it('配对预算不会提高授权预算：配置的 maxRequests 保持不变', () => {
    const parsed = parseRealEvalConfig(
      ['--scenario-pack', 'round24.3.1', '--pair-budget', '--max-requests', '3'],
      {},
    )
    expect(parsed.config.maxRequests).toBe(3)
  })
})
