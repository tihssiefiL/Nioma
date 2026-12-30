import { describe, expect, it } from 'vitest'
import { assertToolCoverage, REQUIRED_TOOL_NAMES } from './tool-catalog'
import { buildSystemPreamble, buildSystemPreambleSections } from './prompt-context'
import { TOOL_COPY_OVERRIDES } from './tool-model-copy'
import { shouldRegisterPlanTool } from '../../runtime/tool-set'
import { projectScopeToolPolicy } from './child-session-policy'
import { withPlanGate } from './tool-governance'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

describe('Round 23 计划工具暴露与工具效率回归', () => {
  it('无需审批时 propose_plan 不暴露；要求审批时保留完整计划流程', () => {
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'project', planApproval: false })).toBe(false)
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'project' })).toBe(false)
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'project', planApproval: true })).toBe(true)
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'general', planApproval: true })).toBe(false)
    expect(
      shouldRegisterPlanTool({ mode: 'agent', scope: 'project', tools: 'off', planApproval: true }),
    ).toBe(false)

    const registered = REQUIRED_TOOL_NAMES.filter((name) => name !== 'propose_plan')
    expect(() => assertToolCoverage(registered, { planApproval: false })).not.toThrow()
    expect(() => assertToolCoverage(registered, { planApproval: true })).toThrow('propose_plan')
  })

  it('系统提示按审批模式注入：不审批时不出现 propose_plan 计划规则，复杂任务仍可 task_plan', () => {
    const withoutApproval = buildSystemPreamble(undefined, 'agent', false)
    expect(withoutApproval).not.toContain('<plan-approval>')
    expect(withoutApproval).not.toContain('propose_plan')
    expect(withoutApproval).toContain('task_plan')

    const withApproval = buildSystemPreamble(undefined, 'agent', true)
    expect(withApproval).toContain('<plan-approval>')
    expect(withApproval).toContain('propose_plan')
    const sections = buildSystemPreambleSections(undefined, 'agent', true)
    expect(sections.some((section) => section.label === '计划审批规则')).toBe(true)
  })

  it('项目 Agent 注入工具调用效率规则：批量只读、依赖分轮、简单任务不过度探索', () => {
    const text = buildSystemPreamble(undefined, 'agent', false)
    expect(text).toContain('<tool-efficiency>')
    expect(text).toContain('同一次回复中并行发出')
    expect(text).toContain('有依赖的操作必须分轮')
    expect(text).toContain('需要用户审批或危险操作确认的调用单独处理')
    expect(text).toContain('简单单文件修改')
    expect(text).toContain('复杂任务可以先用 task_plan')
    expect(text).toContain('不要用 && 把可选文件探测串成必然失败的组合命令')

    // 通用助手（无项目工具）不注入项目 Agent 的探查效率段。
    const general = buildSystemPreamble(undefined, 'agent', false, undefined, {
      scope: 'general',
      tools: 'auto',
    })
    expect(general).not.toContain('<tool-efficiency>')
  })

  it('工具描述包含批量只读与非零退出码语义，且保持精简预算', () => {
    expect(TOOL_COPY_OVERRIDES.read?.description).toContain('可并行')
    expect(TOOL_COPY_OVERRIDES.grep?.description).toContain('无匹配正常')
    expect(TOOL_COPY_OVERRIDES.find?.description).toContain('可并行')
    expect(TOOL_COPY_OVERRIDES.bash?.description).toContain('Exit 0=ok')
    expect(TOOL_COPY_OVERRIDES.bash?.description).toContain('2>/dev/null')
    expect(TOOL_COPY_OVERRIDES.propose_plan?.description).toContain('write/edit 之前必须先调用')
  })

  it('审批会话的写入门禁与项目只读安全边界保持不变', async () => {
    let approved: string | undefined
    const writeTool = {
      name: 'write',
      description: 'write',
      parameters: {},
      execute: async () => ({ content: [{ type: 'text', text: 'written' }], details: {} }),
    } as unknown as ToolDefinition
    const gated = withPlanGate(writeTool, { approvedPlan: () => approved })
    const blocked = await gated.execute('call-1', {}, undefined as never, undefined as never, undefined as never)
    expect(blocked.isError).toBe(true)
    expect((blocked.content as Array<{ text?: string }>)[0]?.text).toContain('PLAN_REQUIRED')
    approved = 'plan-1'
    const allowed = await gated.execute('call-2', {}, undefined as never, undefined as never, undefined as never)
    expect(allowed.isError).toBeUndefined()

    // 只读项目授权仍然禁用写入与命令类工具，不因本轮效率优化放开。
    const readOnlyPolicy = projectScopeToolPolicy([
      { mode: 'read', source: 'project' },
    ])
    expect(readOnlyPolicy?.deny).toEqual(
      expect.arrayContaining(['write', 'edit', 'bash', 'shell_run', 'bash_background']),
    )
  })
})
