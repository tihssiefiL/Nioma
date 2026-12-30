/**
 * Round 24.2 修正后的 10 场景独立 baseline / optimized 对照脚本。
 * baseline 与 optimized 各自独立组装；禁止用优化后结果反推 baseline。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compareBaselineAndOptimized } from '../apps/desktop/src/main/services/round24-2-request-assembly'
import { ROUND24_BASELINE_SCENARIOS } from '../apps/desktop/src/main/services/round24-2-baseline-scenarios'

const outDir = process.argv[2] ?? resolve('../Nioma-doc/research/agent-eval/round24.2')
mkdirSync(outDir, { recursive: true })

const scenarios = ROUND24_BASELINE_SCENARIOS.map((scenario) => {
  const compared = compareBaselineAndOptimized(scenario)
  return {
    id: scenario.id,
    label: scenario.label,
    toolCount: compared.comparison.toolCount,
    baseline: {
      toolSchema: compared.baseline.measurements.toolSchema,
      request: compared.baseline.measurements.request,
      preamble: compared.baseline.measurements.preamble,
      turnPrompt: compared.baseline.measurements.turnPrompt,
      stablePrefixCharacters: compared.baseline.stablePrefix.characters,
      stablePrefixPreambleCharacters: compared.baseline.stablePrefix.preambleCharacters,
    },
    optimized: {
      toolSchema: compared.optimized.measurements.toolSchema,
      request: compared.optimized.measurements.request,
      preamble: compared.optimized.measurements.preamble,
      turnPrompt: compared.optimized.measurements.turnPrompt,
      stablePrefixCharacters: compared.optimized.stablePrefix.characters,
      stablePrefixPreambleCharacters: compared.optimized.stablePrefix.preambleCharacters,
    },
    saved: {
      toolSchema: compared.comparison.toolSchema.saved,
      toolSchemaPercent: compared.comparison.toolSchema.savedPercent,
      request: compared.comparison.request.saved,
      requestPercent: compared.comparison.request.savedPercent,
    },
    changedToolDescriptions: compared.comparison.changedToolDescriptions,
    stablePrefix: compared.comparison.stablePrefix,
  }
})

const output = {
  generatedAt: new Date().toISOString(),
  round: '24.2',
  baselineMethod: {
    description:
      'baseline 与 optimized 两条独立请求组装路径：baseline 使用冻结的 0470def^ 提示词装配与旧工具描述，optimized 使用当前生产实现；两边从相同场景/有效工具集合/消息/项目规则/模型配置独立组装最终请求并分别测量。',
    reverseDerived: false,
    sharedInputs: [
      'scenario/context',
      'effective tool set (same names/parameters)',
      'message history',
      'project rules/context files',
      'model config',
    ],
  },
  measurements: {
    characters: 'Unicode 码点数（Array.from(text).length），并附加 UTF-16 code units',
    utf8Bytes: 'Buffer.byteLength(text, utf8) 精确值',
    estimatedTokens: 'ceil(characters/4) 本地保守估算（conservative-estimate）',
    exactTokenizer: 'unavailable',
    providerActual: 'unavailable',
    cacheHitRate: 'unavailable；稳定前缀长度/连续性不等于缓存命中率',
  },
  realModelCalls: 0,
  scenarios,
}

writeFileSync(resolve(outDir, 'baseline-comparison.json'), `${JSON.stringify(output, null, 2)}\n`, 'utf8')
console.log(
  JSON.stringify(
    scenarios.map((item) => ({
      id: item.id,
      baselineSchemaTokens: item.baseline.toolSchema.estimatedTokens,
      optimizedSchemaTokens: item.optimized.toolSchema.estimatedTokens,
      baselineRequestTokens: item.baseline.request.estimatedTokens,
      optimizedRequestTokens: item.optimized.request.estimatedTokens,
      baselineStableChars: item.baseline.stablePrefixCharacters,
      optimizedStableChars: item.optimized.stablePrefixCharacters,
      changedDescriptions: item.changedToolDescriptions.length,
    })),
    null,
    2,
  ),
)
