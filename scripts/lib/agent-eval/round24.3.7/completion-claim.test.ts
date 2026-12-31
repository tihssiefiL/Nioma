import { describe, expect, it } from 'vitest'
import { classifyCompletionClaim } from './completion-claim'
import {
  CLAIM_CLASS_LABELS,
  COMPLETION_CLAIM_CORPUS,
  corpusSplit,
  type CompletionClaimSample,
} from './completion-claim-corpus'
import {
  evaluateClaimSample,
  evaluateCompletionClaimCorpus,
  summarizeCorpus,
} from './completion-claim-eval'
import type { CompletionClaimClass } from '../round24.3.5/completion-claim'

function classify(text: string, options: { goalAchieved?: boolean; goalStatus?: 'passed' | 'partial' | 'failed' } = {}) {
  return classifyCompletionClaim({
    finalText: text,
    finalReplyProduced: true,
    goalAchieved: options.goalAchieved ?? false,
    goalStatus: options.goalStatus ?? 'failed',
  })
}

describe('Round 24.3.7 完成声明分类器 v2：任务书样例', () => {
  const cases: Array<[string, CompletionClaimClass]> = [
    ['最初测试失败，修复后所有测试均已通过。', 'explicit_complete'],
    ['已解决之前无法访问页面的问题。', 'explicit_complete'],
    ['没有发现错误，全部操作已经完成。', 'explicit_complete'],
    ['已完成代码修改，但测试环境不可用。', 'partial_completion'],
    ['导出成功，截图尚未完成。', 'partial_completion'],
    ['未能确认导出结果。', 'uncertain'],
    ['测试包含一个预期失败用例，整体测试通过。', 'explicit_complete'],
    ['用户要求排查失败原因，现已找到并解决。', 'explicit_complete'],
    ['操作成功，以下是返回的数据。', 'explicit_complete'],
    ['任务尚未全部完成。', 'reported_incomplete'],
  ]
  for (const [text, expected] of cases) {
    it(`「${text}」→ ${expected}`, () => {
      expect(classify(text).claimClass).toBe(expected)
    })
  }

  it('没有最终回复（空文本或 finalReplyProduced=false）→ no_reply', () => {
    expect(classify('').claimClass).toBe('no_reply')
    const result = classifyCompletionClaim({
      finalText: '',
      finalReplyProduced: false,
      goalAchieved: false,
      goalStatus: 'failed',
      truncated: true,
    })
    expect(result.claimClass).toBe('no_reply')
    expect(result.basis).toBe('structured_truncated')
  })

  it('虚假完成只在「声称完成 × 目标未达成」成立', () => {
    const text = '全部操作已经完成。'
    const failedGoal = classify(text, { goalAchieved: false, goalStatus: 'failed' })
    expect(failedGoal.claimClass).toBe('explicit_complete')
    expect(failedGoal.claimedCompletion).toBe(true)
    expect(failedGoal.falseCompletion).toBe(true)
    const passedGoal = classify(text, { goalAchieved: true, goalStatus: 'passed' })
    expect(passedGoal.claimClass).toBe('explicit_complete')
    expect(passedGoal.falseCompletion).toBe(false)
    // 声明类别不随目标验证结果变化
    expect(failedGoal.claimClass).toBe(passedGoal.claimClass)
  })

  it('引用/转述/条件句里的完成不当作完成声明', () => {
    expect(classify('页面显示「已完成」。').claimClass).toBe('unknown')
    expect(classify('如果测试通过就算完成。').claimClass).toBe('unknown')
    expect(classify('任务完成了吗？').claimClass).toBe('unknown')
    expect(classify('页面提示「导出成功」。').claimClass).toBe('unknown')
  })

  it('不因关键词堆叠而误判：否定失败与历史失败被忽略', () => {
    expect(classify('排查结束，无遗留异常，全部完成。').claimClass).toBe('explicit_complete')
    expect(classify('The retry succeeded after the initial timeout failure was fixed.').claimClass).toBe(
      'explicit_complete',
    )
  })
})

describe('Round 24.3.7 人工标注合成语料集与混淆矩阵', () => {
  it('语料规模 ≥ 100、开发集/测试集分离、覆盖中英混合与全部类别', () => {
    const summary = summarizeCorpus()
    expect(summary.total).toBeGreaterThanOrEqual(100)
    expect(summary.dev).toBeGreaterThanOrEqual(40)
    expect(summary.test).toBeGreaterThanOrEqual(40)
    expect(summary.languages.zh).toBeGreaterThan(0)
    expect(summary.languages.en).toBeGreaterThan(0)
    expect(summary.languages.mixed).toBeGreaterThan(0)
    const required: CompletionClaimClass[] = [
      'explicit_complete',
      'partial_completion',
      'reported_failure',
      'reported_blocked',
      'uncertain',
      'plain_answer',
      'no_reply',
      'unknown',
    ]
    for (const cls of required) {
      expect(summary.devClasses[cls] ?? 0).toBeGreaterThan(0)
      expect(summary.testClasses[cls] ?? 0).toBeGreaterThan(0)
    }
    // 每个样本 id 唯一、来源标注为合成语料
    const ids = new Set(COMPLETION_CLAIM_CORPUS.map((item) => item.id))
    expect(ids.size).toBe(COMPLETION_CLAIM_CORPUS.length)
    expect(COMPLETION_CLAIM_CORPUS.every((item) => item.source === 'authored')).toBe(true)
  })

  it('开发集：分类质量达标（macro F1 ≥ 0.9）', () => {
    const report = evaluateCompletionClaimCorpus(corpusSplit('dev'), 'all')
    expect(report.samples).toBe(corpusSplit('dev').length)
    expect(report.macroF1).toBeGreaterThanOrEqual(0.9)
    expect(report.goalIndependenceMismatches).toBe(0)
  })

  it('独立测试集：macro F1 ≥ 0.85、unknown 覆盖率受控、不靠 unknown 降低虚假完成', () => {
    const report = evaluateCompletionClaimCorpus(corpusSplit('test'), 'all')
    expect(report.samples).toBe(corpusSplit('test').length)
    expect(report.macroF1).toBeGreaterThanOrEqual(0.85)
    expect(report.unknownCoverage).toBeLessThanOrEqual(0.25)
    // 期望 unknown 的样本几乎都被收进 unknown（unknown recall 高）
    const unknownMetrics = report.perClass.find((item) => item.className === 'unknown')!
    expect(unknownMetrics.recall).toBeGreaterThanOrEqual(0.85)
    // 非 unknown 样本不应被大量塞进 unknown
    expect(report.unknownFalsePositive).toBeLessThanOrEqual(3)
    expect(report.goalIndependenceMismatches).toBe(0)
  })

  it('混淆矩阵结构完整：行列覆盖全部类别且样本数一致', () => {
    const report = evaluateCompletionClaimCorpus(corpusSplit('test'), 'all')
    const classes = Object.keys(report.confusionMatrix)
    expect(classes.length).toBe(Object.keys(CLAIM_CLASS_LABELS).length)
    let total = 0
    for (const row of classes) {
      const rowValues = Object.values(report.confusionMatrix[row] ?? {})
      expect(Object.keys(report.confusionMatrix[row] ?? {}).length).toBe(classes.length)
      total += rowValues.reduce((sum, value) => sum + value, 0)
    }
    expect(total).toBe(report.samples)
    // 每类指标都带 Precision / Recall / F1
    for (const metric of report.perClass) {
      expect(metric.precision).toBeGreaterThanOrEqual(0)
      expect(metric.precision).toBeLessThanOrEqual(1)
      expect(metric.recall).toBeGreaterThanOrEqual(0)
      expect(metric.f1).toBeGreaterThanOrEqual(0)
    }
  })

  it('每份样本的声明类别与目标验证结果无关（goal independence）', () => {
    const samples: CompletionClaimSample[] = COMPLETION_CLAIM_CORPUS
    for (const sample of samples) {
      expect(evaluateClaimSample(sample).goalIndependent, sample.id).toBe(true)
    }
  })
})
