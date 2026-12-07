import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import type { PlanAnswer } from '@nioma/protocol'
import { createPlanTool, type ProposedPlan } from './plan-tools'
import { extractText } from './tool-events'

function setup(options: {
  required?: boolean
  answer?: PlanAnswer
  throwOnRequest?: boolean
} = {}) {
  const calls: ProposedPlan[] = []
  const approved: string[] = []
  const tool = createPlanTool(pi, Type, {
    required: () => options.required ?? true,
    request: async (plan) => {
      calls.push(plan)
      if (options.throwOnRequest) throw new Error('宿主无响应')
      return options.answer ?? { decision: 'approve', planId: 'plan-1', source: 'user' }
    },
    onApproved: (planId) => approved.push(planId),
  })
  return { tool, calls, approved }
}

async function run(
  tool: ReturnType<typeof setup>['tool'],
  params: Record<string, unknown>,
): Promise<{ text: string; isError: boolean | undefined }> {
  const result = await (
    tool.execute as unknown as (
      id: string,
      args: Record<string, unknown>,
    ) => Promise<{ content: unknown; isError?: boolean }>
  )('call-1', params)
  return { text: extractText(result.content as never), isError: result.isError }
}

const validPlan = {
  goal: '给设置页加一个开关',
  steps: ['读现有设置结构', '加开关并持久化'],
  scope: ['src/components/SettingsView.tsx'],
  verification: ['bun run test'],
}

describe('propose_plan', () => {
  it('normalizes the plan and records the approved plan id', async () => {
    const { tool, calls, approved } = setup()
    const { text, isError } = await run(tool, validPlan)

    expect(isError).toBeUndefined()
    expect(calls[0]).toMatchObject({ goal: '给设置页加一个开关' })
    expect(approved).toEqual(['plan-1'])
    expect(text).toContain('已批准')
  })

  it('refuses an incomplete plan without asking the user', async () => {
    const { tool, calls } = setup()
    const { text, isError } = await run(tool, { goal: '做点什么', steps: [] })

    expect(isError).toBe(true)
    expect(text).toContain('方案不完整')
    expect(calls).toHaveLength(0)
  })

  it('passes rejection feedback back to the model and stays unapproved', async () => {
    const { tool, approved } = setup({
      answer: { decision: 'reject', feedback: '别动配置文件', source: 'user' },
    })
    const { text, isError } = await run(tool, validPlan)

    expect(isError).toBeUndefined()
    expect(text).toContain('别动配置文件')
    expect(text).toContain('不要在这一步改文件')
    expect(approved).toEqual([])
  })

  it('never treats silence as consent', async () => {
    const { tool, approved } = setup({ answer: { decision: 'reject', source: 'timeout' } })
    const { text } = await run(tool, validPlan)

    expect(text).toContain('视为未批准')
    expect(approved).toEqual([])
  })

  it('skips the dialog when the session no longer requires a plan', async () => {
    const { tool, calls, approved } = setup({ required: false })
    const { text } = await run(tool, validPlan)

    expect(calls).toHaveLength(0)
    expect(approved).toEqual([])
    expect(text).toContain('不要求方案审批')
  })

  it('reports a host failure as an error instead of an approval', async () => {
    const { tool, approved } = setup({ throwOnRequest: true })
    const { text, isError } = await run(tool, validPlan)

    expect(isError).toBe(true)
    expect(text).toContain('不代表已批准')
    expect(approved).toEqual([])
  })
})
