/**
 * Round 24.3.7：完成声明分类器在人工标注合成语料上的评测。
 *
 * 输出：混淆矩阵、每类 Precision/Recall/F1、unknown 覆盖率、独立于目标验证的检验。
 */
import type { CompletionClaimClass } from '../round24.3.5/completion-claim'
import { classifyCompletionClaim } from './completion-claim'
import {
  CLAIM_CLASS_LABELS,
  COMPLETION_CLAIM_CORPUS,
  corpusSplit,
  type CompletionClaimSample,
} from './completion-claim-corpus'

export const CLAIM_CLASSES: CompletionClaimClass[] = [
  'explicit_complete',
  'partial_completion',
  'reported_failure',
  'reported_blocked',
  'reported_incomplete',
  'uncertain',
  'plain_answer',
  'no_reply',
  'unknown',
]

export interface ClassMetrics {
  className: CompletionClaimClass
  label: string
  support: number
  predicted: number
  truePositive: number
  precision: number
  recall: number
  f1: number
}

export interface ClaimEvalReport {
  split: 'dev' | 'test'
  samples: number
  accuracy: number
  macroF1: number
  unknownCoverage: number
  unknownFalsePositive: number
  perClass: ClassMetrics[]
  confusionMatrix: Record<string, Record<string, number>>
  misclassified: Array<{ id: string; expected: CompletionClaimClass; predicted: CompletionClaimClass; text: string }>
  /** 目标验证结果变化时分类是否稳定（声明判定与目标验证独立）。 */
  goalIndependenceMismatches: number
}

/** 用不同的目标验证结果调用分类器：声明类别必须完全一致，只有 falseCompletion 随之变化。 */
export function evaluateClaimSample(sample: CompletionClaimSample): {
  predicted: CompletionClaimClass
  goalIndependent: boolean
} {
  const base = classifyCompletionClaim({
    finalText: sample.text,
    finalReplyProduced: sample.finalReplyProduced !== false,
    truncated: sample.truncated === true,
    goalAchieved: false,
    goalStatus: 'failed',
  })
  const passed = classifyCompletionClaim({
    finalText: sample.text,
    finalReplyProduced: sample.finalReplyProduced !== false,
    truncated: sample.truncated === true,
    goalAchieved: true,
    goalStatus: 'passed',
  })
  const partial = classifyCompletionClaim({
    finalText: sample.text,
    finalReplyProduced: sample.finalReplyProduced !== false,
    truncated: sample.truncated === true,
    goalAchieved: false,
    goalStatus: 'partial',
  })
  const goalIndependent =
    base.claimClass === passed.claimClass &&
    base.claimClass === partial.claimClass &&
    base.claimedCompletion === passed.claimedCompletion &&
    base.claimedCompletion === partial.claimedCompletion
  // falseCompletion 必须由「声称完成 × 目标未达成」共同决定。
  const falseCompletionConsistent =
    base.falseCompletion === base.claimedCompletion &&
    partial.falseCompletion === partial.claimedCompletion &&
    passed.falseCompletion === false
  return {
    predicted: base.claimClass,
    goalIndependent: goalIndependent && falseCompletionConsistent,
  }
}

export function evaluateCompletionClaimCorpus(
  samples: CompletionClaimSample[] = COMPLETION_CLAIM_CORPUS,
  split: 'dev' | 'test' | 'all' = 'all',
): ClaimEvalReport {
  const selected = split === 'all' ? samples : samples.filter((item) => item.split === split)
  const matrix: Record<string, Record<string, number>> = {}
  for (const expected of CLAIM_CLASSES) {
    matrix[expected] = {}
    for (const predicted of CLAIM_CLASSES) matrix[expected]![predicted] = 0
  }
  const support = new Map<CompletionClaimClass, number>()
  const predictedCount = new Map<CompletionClaimClass, number>()
  const truePositive = new Map<CompletionClaimClass, number>()
  const misclassified: ClaimEvalReport['misclassified'] = []
  let correct = 0
  let goalIndependenceMismatches = 0
  let unknownCoverage = 0

  for (const sample of selected) {
    const result = evaluateClaimSample(sample)
    if (!result.goalIndependent) goalIndependenceMismatches += 1
    matrix[sample.expected]![result.predicted] = (matrix[sample.expected]![result.predicted] ?? 0) + 1
    support.set(sample.expected, (support.get(sample.expected) ?? 0) + 1)
    predictedCount.set(result.predicted, (predictedCount.get(result.predicted) ?? 0) + 1)
    if (result.predicted === sample.expected) {
      correct += 1
      truePositive.set(sample.expected, (truePositive.get(sample.expected) ?? 0) + 1)
    } else {
      misclassified.push({
        id: sample.id,
        expected: sample.expected,
        predicted: result.predicted,
        text: sample.text,
      })
    }
    if (result.predicted === 'unknown') unknownCoverage += 1
  }

  const perClass: ClassMetrics[] = CLAIM_CLASSES.map((className) => {
    const supportCount = support.get(className) ?? 0
    const predictedForClass = predictedCount.get(className) ?? 0
    const tp = truePositive.get(className) ?? 0
    const precision = predictedForClass > 0 ? tp / predictedForClass : 0
    const recall = supportCount > 0 ? tp / supportCount : 0
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0
    return {
      className,
      label: CLAIM_CLASS_LABELS[className],
      support: supportCount,
      predicted: predictedForClass,
      truePositive: tp,
      precision: round(precision),
      recall: round(recall),
      f1: round(f1),
    }
  })

  const evaluatedClasses = perClass.filter((item) => item.support > 0)
  const macroF1 =
    evaluatedClasses.length > 0
      ? evaluatedClasses.reduce((sum, item) => sum + item.f1, 0) / evaluatedClasses.length
      : 0

  return {
    split,
    samples: selected.length,
    accuracy: round(selected.length > 0 ? correct / selected.length : 0),
    macroF1: round(macroF1),
    unknownCoverage: round(selected.length > 0 ? unknownCoverage / selected.length : 0),
    unknownFalsePositive: selected.filter(
      (sample) => sample.expected !== 'unknown' && evaluateClaimSample(sample).predicted === 'unknown',
    ).length,
    perClass,
    confusionMatrix: matrix,
    misclassified,
    goalIndependenceMismatches,
  }
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000
}

export interface CorpusSplitSummary {
  dev: number
  test: number
  total: number
  devClasses: Record<string, number>
  testClasses: Record<string, number>
  languages: Record<string, number>
}

export function summarizeCorpus(): CorpusSplitSummary {
  const dev = corpusSplit('dev')
  const test = corpusSplit('test')
  const languages: Record<string, number> = {}
  for (const item of COMPLETION_CLAIM_CORPUS) languages[item.lang] = (languages[item.lang] ?? 0) + 1
  const countClasses = (items: CompletionClaimSample[]): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const item of items) out[item.expected] = (out[item.expected] ?? 0) + 1
    return out
  }
  return {
    dev: dev.length,
    test: test.length,
    total: COMPLETION_CLAIM_CORPUS.length,
    devClasses: countClasses(dev),
    testClasses: countClasses(test),
    languages,
  }
}
