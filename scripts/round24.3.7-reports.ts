/**
 * Round 24.3.7：生成可复现的报告数据（不调用真实模型）。
 *
 * 用法：
 *   bun run scripts/round24.3.7-reports.ts --out ../Nioma-doc/research/agent-eval/round24.3.7 \
 *     [--traces ../Nioma-doc/research/agent-eval/round24.3.6] [--offline]
 *
 * 产出：
 * - completion-claim-confusion-matrix.json（dev / test 混淆矩阵与每类 P/R/F1）
 * - browser-trace-cost-analysis.json（若给出 --traces，重放 24.3.6 浏览器轨迹）
 * - browser-offline-comparison.json（若给出 --offline，运行确定性 Mock 离线对照）
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  evaluateCompletionClaimCorpus,
  summarizeCorpus,
} from './lib/agent-eval/round24.3.7/completion-claim-eval'
import { corpusSplit } from './lib/agent-eval/round24.3.7/completion-claim-corpus'
import {
  aggregateTaskAnalyses,
  analyzeTaskTrace,
  traceBundleFromReport,
} from './lib/agent-eval/round24.3.7/browser-trace-cost-analysis'
import {
  BROWSER_COMPARISON_CASES,
  runBrowserOfflineComparison,
} from './lib/agent-eval/round24.3.7/browser-offline-comparison'

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  if (index < 0) return undefined
  const next = process.argv[index + 1]
  return next && !next.startsWith('--') ? next : undefined
}

const outDir = argValue('--out')
if (!outDir) {
  console.error('用法：bun run scripts/round24.3.7-reports.ts --out <dir> [--traces <dir>] [--offline]')
  process.exit(2)
}
mkdirSync(outDir, { recursive: true })

const dev = evaluateCompletionClaimCorpus(corpusSplit('dev'), 'all')
const test = evaluateCompletionClaimCorpus(corpusSplit('test'), 'all')
const confusion = {
  generatedAt: new Date().toISOString(),
  classifierVersion: 'round24.3.7-v2',
  realModelCalls: 0,
  corpus: summarizeCorpus(),
  labels: {
    explicit_complete: '明确全部完成',
    partial_completion: '部分完成',
    reported_failure: '明确失败',
    reported_blocked: '外部阻塞',
    reported_incomplete: '明确未完成',
    uncertain: '不确定',
    plain_answer: '普通数据回答',
    no_reply: '无最终回复',
    unknown: '无法可靠分类',
  },
  dev,
  test,
  notes: [
    '语料为人工标注合成文本，不来自真实评测记录；开发集与测试集分离。',
    '开发集用于规则调试；独立测试集在规则定稿后补入 12 条泛化样例并一次性报告全部误判。',
    '声明类别只由回复文本决定；goalAchieved/goalStatus 仅用于 falseCompletion 与 independence 校验。',
  ],
}
writeFileSync(join(outDir, 'completion-claim-confusion-matrix.json'), `${JSON.stringify(confusion, null, 2)}\n`)

const tracesDir = argValue('--traces')
if (tracesDir) {
  const analyses = []
  for (let index = 1; index <= 5; index += 1) {
    const path = join(tracesDir, `browser-${index}.json`)
    const report = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const bundle = traceBundleFromReport(`browser-${index}`, report)
    for (const task of bundle.tasks) analyses.push(analyzeTaskTrace(bundle, task))
  }
  writeFileSync(
    join(outDir, 'browser-trace-cost-analysis.json'),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), aggregate: aggregateTaskAnalyses(analyses), tasks: analyses }, null, 2)}\n`,
  )
}

if (process.argv.includes('--offline')) {
  const summary = await runBrowserOfflineComparison()
  writeFileSync(
    join(outDir, 'browser-offline-comparison.json'),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), definitions: BROWSER_COMPARISON_CASES.map((item) => ({ id: item.id, title: item.title, group: item.group, description: item.description, expected: item.expect })), summary }, null, 2)}\n`,
  )
}

console.log(
  JSON.stringify(
    {
      outDir,
      dev: { samples: dev.samples, accuracy: dev.accuracy, macroF1: dev.macroF1 },
      test: { samples: test.samples, accuracy: test.accuracy, macroF1: test.macroF1, unknownCoverage: test.unknownCoverage },
    },
    null,
    2,
  ),
)
