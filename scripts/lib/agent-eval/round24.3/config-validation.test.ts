import { describe, expect, it } from 'vitest'
import { ConfigError, parseRealEvalConfig } from './config'

describe('Round 24.3 配置边界与非法参数校验', () => {
  it('拒绝负数/NaN/Infinity/小数/非法的请求数/Token/超时/重试配置', () => {
    for (const value of ['0', '-1', 'NaN', 'Infinity', '-Infinity', '1.5', 'abc', '']) {
      expect(() => parseRealEvalConfig(['--max-requests', value], {})).toThrow(ConfigError)
      expect(() => parseRealEvalConfig(['--max-input-tokens', value], {})).toThrow(ConfigError)
      expect(() => parseRealEvalConfig(['--max-output-tokens', value], {})).toThrow(ConfigError)
      expect(() => parseRealEvalConfig(['--max-total-tokens', value], {})).toThrow(ConfigError)
      expect(() => parseRealEvalConfig(['--timeout-ms', value], {})).toThrow(ConfigError)
      expect(() => parseRealEvalConfig(['--repeat', value], {})).toThrow(ConfigError)
    }
    for (const value of ['-1', 'NaN', 'Infinity', '1.5', 'abc', '']) {
      expect(() => parseRealEvalConfig(['--max-retries', value], {})).toThrow(ConfigError)
      expect(() => parseRealEvalConfig(['--retry-base-delay-ms', value], {})).toThrow(ConfigError)
    }
  })

  it('拒绝负数/NaN/Infinity 费用与单价、不完整价格、未知价格设费用上限', () => {
    for (const value of ['-1', 'NaN', 'Infinity', '-Infinity', 'abc', '']) {
      expect(() => parseRealEvalConfig(['--max-cost', value], {})).toThrow(ConfigError)
      expect(() =>
        parseRealEvalConfig(
          [
            '--price-input-per-mtok',
            value,
            '--price-output-per-mtok',
            '2',
          ],
          {},
        ),
      ).toThrow(ConfigError)
      expect(() =>
        parseRealEvalConfig(
          [
            '--price-input-per-mtok',
            '1',
            '--price-output-per-mtok',
            value,
          ],
          {},
        ),
      ).toThrow(ConfigError)
      expect(() =>
        parseRealEvalConfig(
          [
            '--price-input-per-mtok',
            '1',
            '--price-output-per-mtok',
            '2',
            '--price-cache-read-per-mtok',
            value,
          ],
          {},
        ),
      ).toThrow(ConfigError)
      expect(() =>
        parseRealEvalConfig(
          [
            '--price-input-per-mtok',
            '1',
            '--price-output-per-mtok',
            '2',
            '--price-cache-write-per-mtok',
            value,
          ],
          {},
        ),
      ).toThrow(ConfigError)
    }
    // 只有单边单价
    expect(() => parseRealEvalConfig(['--price-input-per-mtok', '1'], {})).toThrow(/价格配置不完整/)
    expect(() => parseRealEvalConfig(['--price-output-per-mtok', '2'], {})).toThrow(
      /价格配置不完整/,
    )
    // 只有缓存单价
    expect(() =>
      parseRealEvalConfig(['--price-cache-read-per-mtok', '0.5'], {}),
    ).toThrow(/价格配置不完整/)
    // 未知价格 + 费用上限
    expect(() => parseRealEvalConfig(['--max-cost', '0.5'], {})).toThrow(/价格未知|单价/)
    // 空货币
    expect(() =>
      parseRealEvalConfig(
        [
          '--price-input-per-mtok',
          '1',
          '--price-output-per-mtok',
          '2',
          '--currency',
          '',
        ],
        {},
      ),
    ).toThrow(ConfigError)
  })

  it('合法价格/预算/严格模式/重试配置可解析并进入安全摘要', () => {
    const parsed = parseRealEvalConfig(
      [
        '--modes',
        'A,D',
        '--scenarios',
        'simple_qa,rare_tool_discovery',
        '--max-requests',
        '20',
        '--max-input-tokens',
        '10000',
        '--max-output-tokens',
        '2000',
        '--max-total-tokens',
        '12000',
        '--price-input-per-mtok',
        '1',
        '--price-output-per-mtok',
        '2',
        '--price-cache-read-per-mtok',
        '0.1',
        '--price-cache-write-per-mtok',
        '1.2',
        '--max-cost',
        '0.5',
        '--max-retries',
        '3',
        '--retry-base-delay-ms',
        '10',
        '--currency',
        'CNY',
      ],
      {},
    )
    expect(parsed.config.dryRun).toBe(true)
    expect(parsed.config.modes).toEqual(['A', 'D'])
    expect(parsed.config.maxTotalTokens).toBe(12000)
    expect(parsed.config.strictBudget).toBe(true)
    expect(parsed.config.maxRetries).toBe(3)
    expect(parsed.config.price?.cacheReadPerMillionTokens).toBe(0.1)
    expect(parsed.config.price?.cacheWritePerMillionTokens).toBe(1.2)
    expect(parsed.config.maxCost).toBe(0.5)

    const nonStrict = parseRealEvalConfig(['--non-strict-budget'], {})
    expect(nonStrict.config.strictBudget).toBe(false)
    const defaults = parseRealEvalConfig([], {})
    expect(defaults.config.maxTotalTokens).toBe(
      defaults.config.maxInputTokens + defaults.config.maxOutputTokens,
    )
  })
})
