/** 评测用例注册表。 */

import type { EvalCase, PlannedCase } from '../types'
import { a1Readonly } from './a1-readonly'
import { a2Multifile } from './a2-multifile'
import { a3Recovery } from './a3-recovery'
import { a4Verification } from './a4-verification'
import { a5Denied } from './a5-denied'
import { a6QueueRestart } from './a6-queue-restart'
import { c1MemoryScope } from './c1-memory-scope'
import { c1LayerCases } from './c1-memory-layers'
import { c1gMemoryToolReplay } from './c1g-memory-tool-replay'
import { toolGovernanceCases } from './tool-governance'
import { round5ToolCases } from './round5-tools'
import { plannedCases } from './planned'

export const FIRST_BATCH_SUITE = 'first-batch'

export const EVAL_CASES: EvalCase[] = [
  a1Readonly,
  a2Multifile,
  a3Recovery,
  a4Verification,
  a5Denied,
  a6QueueRestart,
  c1MemoryScope,
  ...c1LayerCases,
  c1gMemoryToolReplay,
  ...toolGovernanceCases,
  ...round5ToolCases,
]

export const PLANNED_CASES: PlannedCase[] = plannedCases

export interface CaseSelection {
  cases: EvalCase[]
  planned: PlannedCase[]
}

/**
 * 按 `--case` 列表或 `--suite` 选择用例。
 * 未知 id 会抛错，避免拼错用例名却静默跑成空集。
 */
export function selectCases(options: { caseIds?: string[]; suite?: string }): CaseSelection {
  const requested = (options.caseIds ?? []).map((id) => id.trim().toUpperCase()).filter(Boolean)
  if (requested.length > 0) {
    const cases: EvalCase[] = []
    const planned: PlannedCase[] = []
    const unknown: string[] = []
    for (const id of requested) {
      const foundCase = EVAL_CASES.find((item) => item.id.toUpperCase() === id)
      if (foundCase) {
        cases.push(foundCase)
        continue
      }
      const foundPlanned = PLANNED_CASES.find((item) => item.id.toUpperCase() === id)
      if (foundPlanned) {
        planned.push(foundPlanned)
        continue
      }
      unknown.push(id)
    }
    if (unknown.length > 0) {
      throw new Error(`未知用例：${unknown.join('、')}（可用：${allCaseIds().join('、')}）`)
    }
    return { cases, planned }
  }

  const suite = options.suite?.trim()
  if (suite && suite !== 'all') {
    return {
      cases: EVAL_CASES.filter((item) => item.suite === suite),
      planned: PLANNED_CASES.filter((item) => item.suite === suite),
    }
  }
  return { cases: [...EVAL_CASES], planned: [...PLANNED_CASES] }
}

export function allCaseIds(): string[] {
  return [...EVAL_CASES.map((item) => item.id), ...PLANNED_CASES.map((item) => item.id)]
}
