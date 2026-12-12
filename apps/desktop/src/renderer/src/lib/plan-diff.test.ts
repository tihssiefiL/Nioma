import { describe, expect, it } from 'vitest'
import type { ImplementationPlan, ImplementationTask } from '@nioma/protocol'
import { diffPlanTasks } from './plan-diff'

function task(title: string, overrides: Partial<ImplementationTask> = {}): ImplementationTask {
  return {
    id: `t${title.length}`,
    planVersion: 1,
    title,
    objective: title,
    prompt: title,
    ownerAgentId: '',
    dependencies: [],
    expectedOutputs: [],
    acceptanceCriteria: [],
    allowedTools: [],
    writeScope: 'readonly',
    status: 'pending',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function plan(tasks: Array<string | ImplementationTask>): ImplementationPlan {
  return {
    goal: '目标',
    scope: [],
    outOfScope: [],
    currentState: [],
    approach: '',
    alternatives: [],
    assumptions: [],
    risks: [],
    roles: [],
    tasks: tasks.map((item) => (typeof item === 'string' ? task(item) : item)),
    verification: [],
    strategy: '',
    budget: '',
  }
}

describe('diffPlanTasks', () => {
  it('treats every task as added when there is no previous version', () => {
    expect(diffPlanTasks(undefined, plan(['加面板', '补测试']))).toEqual({
      added: ['加面板', '补测试'],
      removed: [],
      kept: 0,
      modified: [],
    })
  })

  it('reports added and removed titles between two versions', () => {
    expect(diffPlanTasks(plan(['加面板', '补测试']), plan(['加面板', '补文档']))).toEqual({
      added: ['补文档'],
      removed: ['补测试'],
      kept: 1,
      modified: [],
    })
  })

  it('reports no change when titles are identical', () => {
    expect(diffPlanTasks(plan(['加面板']), plan(['加面板']))).toEqual({
      added: [],
      removed: [],
      kept: 1,
      modified: [],
    })
  })

  it('ignores surrounding whitespace so a reformat is not a change', () => {
    expect(diffPlanTasks(plan(['加面板']), plan(['  加面板 ']))).toEqual({
      added: [],
      removed: [],
      kept: 1,
      modified: [],
    })
  })

  // 退回重生的计划常常标题不变、内容大改：只报增删会让用户以为「什么都没改」。
  it('reports which fields changed for tasks whose title stayed the same', () => {
    const before = plan([
      task('加面板', { acceptanceCriteria: ['能筛出结果'], writeScope: 'readonly' }),
    ])
    const after = plan([
      task('加面板', { acceptanceCriteria: ['能筛出结果', '刷新后保留'], writeScope: 'project' }),
    ])

    const diff = diffPlanTasks(before, after)
    expect(diff.added).toEqual([])
    expect(diff.removed).toEqual([])
    expect(diff.modified).toEqual([{ title: '加面板', fields: ['授权', '验收'] }])
  })

  it('treats reordered dependency lists as unchanged', () => {
    const before = plan([task('加面板', { dependencies: ['t1', 't2'] })])
    const after = plan([task('加面板', { dependencies: ['t2', 't1'] })])
    expect(diffPlanTasks(before, after).modified).toEqual([])
  })
})
