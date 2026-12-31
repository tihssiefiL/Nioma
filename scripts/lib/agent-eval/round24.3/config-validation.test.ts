import { join } from 'node:path'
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
        '--cost-guarantee',
        'local-upper-bound',
      ],
      {},
    )
    expect(parsed.config.dryRun).toBe(true)
    expect(parsed.config.costGuarantee).toBe('local-upper-bound')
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

describe('Round 24.2.3 配置路径绑定与费用保证等级校验', () => {
  it('严格模式 + 费用上限必须显式声明费用保证等级，不隐式降级', () => {
    const base = [
      '--price-input-per-mtok',
      '1',
      '--price-output-per-mtok',
      '2',
      '--price-cache-read-per-mtok',
      '0.5',
      '--price-cache-write-per-mtok',
      '1',
      '--max-cost',
      '0.5',
    ]
    expect(() => parseRealEvalConfig(base, {})).toThrow(/严格模式拒绝|不会静默降级|未声明/)
    // 声称 provider-verified 但 Provider 计量未校准 → 拒绝
    expect(() => parseRealEvalConfig([...base, '--cost-guarantee', 'provider-verified'], {})).toThrow(
      /未.*校准|无法确定费用硬上界|local-upper-bound/,
    )
    // 显式接受本地保守上界才允许
    const ok = parseRealEvalConfig([...base, '--cost-guarantee', 'local-upper-bound'], {})
    expect(ok.config.costGuarantee).toBe('local-upper-bound')
    expect(ok.warnings.some((warning) => warning.includes('local-upper-bound'))).toBe(true)
    expect(ok.warnings.some((warning) => warning.includes('未 verified'))).toBe(true)
    // 非法取值
    expect(() => parseRealEvalConfig([...base, '--cost-guarantee', 'whatever'], {})).toThrow(
      ConfigError,
    )
  })

  it('严格模式 + 费用上限缺少缓存单价/价格项时明确提示并拒绝', () => {
    expect(() =>
      parseRealEvalConfig(
        [
          '--price-input-per-mtok',
          '1',
          '--price-output-per-mtok',
          '2',
          '--max-cost',
          '1',
          '--cost-guarantee',
          'local-upper-bound',
        ],
        {},
      ),
    ).toThrow(/cacheRead|cacheWrite|未知计费/)
    const nonStrict = parseRealEvalConfig(
      ['--non-strict-budget', '--price-input-per-mtok', '1', '--price-output-per-mtok', '2', '--max-cost', '1'],
      {},
    )
    expect(nonStrict.config.costGuarantee).toBe('local-upper-bound')
    expect(nonStrict.warnings.some((warning) => warning.includes('cacheRead'))).toBe(true)
  })

  it('runId / stateDir 校验与规范化路径绑定', () => {
    for (const bad of ['', '../x', 'a/b', '.hidden', 'x'.repeat(65), 'con']) {
      expect(() => parseRealEvalConfig(['--run-id', bad], {})).toThrow(ConfigError)
    }
    expect(() => parseRealEvalConfig(['--state-dir', '   '], {})).toThrow(ConfigError)
    const parsed = parseRealEvalConfig(['--run-id', 'bind-run'], {})
    expect(parsed.config.stateDir.length).toBeGreaterThan(0)
    expect(parsed.config.checkpointPath).toContain(join('runs', 'bind-run', 'checkpoint.json'))
    expect(parsed.config.reportPath).toBe(
      parsed.config.checkpointPath.replace(/checkpoint\.json$/, 'report.json'),
    )
    // 状态目录不随 CWD 变化（相对路径锚定仓库根目录）
    const viaEnv = parseRealEvalConfig([], { NIOMA_EVAL_STATE_DIR: parsed.config.stateDir })
    expect(viaEnv.config.stateDir).toBe(parsed.config.stateDir)
    // report 不得与 checkpoint 重叠
    expect(() =>
      parseRealEvalConfig(
        ['--state-dir', parsed.config.stateDir, '--run-id', 'bind-run', '--report', parsed.config.checkpointPath],
        {},
      ),
    ).toThrow(/重叠|不得/)
  })
})
