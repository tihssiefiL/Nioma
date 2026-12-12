import { describe, expect, it } from 'vitest'
import type { ImplementationPlan } from '@nioma/protocol'
import { diffPlanTasks } from './plan-diff'

function plan(titles: string[]): ImplementationPlan {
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
    tasks: titles.map((title, index) => ({
      id: `t${index + 1}`,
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
    })),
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
    })
  })

  it('reports added and removed titles between two versions', () => {
    expect(diffPlanTasks(plan(['加面板', '补测试']), plan(['加面板', '补文档']))).toEqual({
      added: ['补文档'],
      removed: ['补测试'],
      kept: 1,
    })
  })

  it('reports no change when titles are identical', () => {
    expect(diffPlanTasks(plan(['加面板']), plan(['加面板']))).toEqual({
      added: [],
      removed: [],
      kept: 1,
    })
  })

  it('ignores surrounding whitespace so a reformat is not a change', () => {
    expect(diffPlanTasks(plan(['加面板']), plan(['  加面板 ']))).toEqual({
      added: [],
      removed: [],
      kept: 1,
    })
  })
})
