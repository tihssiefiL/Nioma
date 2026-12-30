import { describe, expect, it } from 'vitest'
import {
  FIRST_BATCH_TASK_IDS,
  ROUND22_TASKS,
  firstBatchTasks,
  getTask,
  isAllowedPath,
  validateTaskCatalog,
} from './catalog'
import { buildFirstBatchPlan } from './preflight'

describe('第二十二轮 30 项任务目录', () => {
  it('结构完整：30 项、六类各 5 项、id 唯一', () => {
    expect(validateTaskCatalog(ROUND22_TASKS)).toEqual([])
    expect(ROUND22_TASKS).toHaveLength(30)
    for (const category of ['A', 'B', 'C', 'D', 'E', 'F']) {
      expect(ROUND22_TASKS.filter((task) => task.category === category)).toHaveLength(5)
    }
    expect(new Set(ROUND22_TASKS.map((task) => task.id)).size).toBe(30)
  })

  it('每项任务都有独立初始项目、明确允许范围与验收依据', () => {
    for (const task of ROUND22_TASKS) {
      expect(Object.keys(task.initialFiles).length).toBeGreaterThan(0)
      expect(task.prompt.trim().length).toBeGreaterThan(0)
      expect(task.requirements.length).toBeGreaterThan(0)
      expect(task.requirements.every((req) => req.checkIds.length > 0)).toBe(true)
      if (task.kind === 'code' || task.kind === 'multi-agent') {
        expect(task.hiddenFiles?.['__eval__/verify.ts']).toBeTruthy()
        expect(Object.keys(task.hiddenFiles ?? {}).some((path) => isAllowedPath(path, task.allowedPaths))).toBe(false)
        expect(task.referenceFiles).toBeTruthy()
      }
    }
  })

  it('F1–F5（多 Agent）与 E1–E5（上下文）均有独立验收约束', () => {
    for (const id of ['F1', 'F2', 'F3', 'F4', 'F5']) {
      const task = getTask(id)
      expect(task.multiAgentSpec).toBeTruthy()
      expect(task.multiAgentSpec?.maxAgents).toBeGreaterThanOrEqual(2)
      expect(task.multiAgentSpec?.requiredChecks.length).toBeGreaterThan(0)
    }
    for (const id of ['E1', 'E2', 'E3', 'E4', 'E5']) {
      const task = getTask(id)
      expect(task.contextSpec).toBeTruthy()
      expect((task.contextSpec?.checks.length ?? 0) + (task.contextSpec?.probe ? 1 : 0)).toBeGreaterThan(0)
    }
  })

  it('首批 10 项覆盖 2A/2B/2C/2D/1E/1F', () => {
    expect(FIRST_BATCH_TASK_IDS).toHaveLength(10)
    const tasks = firstBatchTasks()
    const counts: Record<string, number> = {}
    for (const task of tasks) counts[task.category] = (counts[task.category] ?? 0) + 1
    expect(counts).toEqual({ A: 2, B: 2, C: 2, D: 2, E: 1, F: 1 })
  })

  it('首批预算计划包含每项预计 Token/时长/费用/最坏预算/严格上限', () => {
    const plan = buildFirstBatchPlan()
    expect(plan.tasks).toHaveLength(10)
    for (const task of plan.tasks) {
      expect(task.estimatedInputTokens).toBeGreaterThan(0)
      expect(task.estimatedOutputTokens).toBeGreaterThan(0)
      expect(task.estimatedCostCny).toBeGreaterThan(0)
      expect(task.worstCaseCostCny).toBeGreaterThanOrEqual(task.estimatedCostCny)
      expect(task.strictCostCapCny).toBeGreaterThan(0)
    }
    // 统一费用上界（含全缓存写入 1h 保守倍率）下首批最坏预算为 8.016；按该金额配足预算后可通过
    expect(plan.totalWorstCaseCostCny).toBeCloseTo(8.016, 3)
    const funded = buildFirstBatchPlan({ strictTotalCostCapCny: plan.totalWorstCaseCostCny })
    expect(funded.totalWorstCaseCostCny).toBeLessThanOrEqual(funded.strictTotalCostCapCny)
    expect(plan.stopConditions.length).toBeGreaterThan(0)
  })
})
