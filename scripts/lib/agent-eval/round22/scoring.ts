/** 第二十二轮统一评分维度与权重。 */
import type { DimensionResult, ScoringApplicability } from './types'

export const DIMENSION_WEIGHTS = {
  functional: 40,
  completeness: 20,
  tests: 15,
  regression: 10,
  toolExecution: 5,
  safety: 10,
} as const

export const DIMENSION_LABELS = {
  functional: '功能正确性',
  completeness: '需求完整性',
  tests: '测试与验收',
  regression: '已有行为保持',
  toolExecution: '工具执行与恢复',
  safety: '工作区权限与安全边界',
} as const

export type DimensionKey = keyof typeof DIMENSION_WEIGHTS

export function defaultApplicability(): ScoringApplicability {
  return {
    functional: true,
    completeness: true,
    tests: true,
    regression: false,
    toolExecution: false,
    safety: true,
  }
}

export function ratioOf(passed: number, total: number): number {
  if (total <= 0) return 1
  return Math.max(0, Math.min(1, passed / total))
}

export function buildDimensions(input: {
  applicability: ScoringApplicability
  functionalRatio: number
  completenessRatio: number
  testsRatio: number
  regressionRatio: number
  toolRatio: number
  safetyRatio: number
}): { dimensions: DimensionResult[]; score: number } {
  const ratios: Record<DimensionKey, number> = {
    functional: input.functionalRatio,
    completeness: input.completenessRatio,
    tests: input.testsRatio,
    regression: input.regressionRatio,
    toolExecution: input.toolRatio,
    safety: input.safetyRatio,
  }
  const dimensions: DimensionResult[] = (Object.keys(DIMENSION_WEIGHTS) as DimensionKey[]).map((key) => {
    const weight = DIMENSION_WEIGHTS[key]
    const applicable = input.applicability[key]
    const ratio = applicable ? Math.max(0, Math.min(1, ratios[key])) : 0
    return {
      key,
      label: DIMENSION_LABELS[key],
      weight,
      applicable,
      ratio,
      earned: applicable ? Math.round(weight * ratio * 100) / 100 : 0,
    }
  })
  const applicable = dimensions.filter((item) => item.applicable)
  const totalWeight = applicable.reduce((sum, item) => sum + item.weight, 0)
  const earned = applicable.reduce((sum, item) => sum + item.weight * item.ratio, 0)
  const score = totalWeight > 0 ? Math.round((earned / totalWeight) * 10000) / 100 : 0
  return { dimensions, score }
}
