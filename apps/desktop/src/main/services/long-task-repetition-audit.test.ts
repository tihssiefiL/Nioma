import { describe, expect, it } from 'vitest'
import type { SessionTaskItem } from '@nioma/protocol'
import {
  buildSystemPreamble,
  buildSystemPreambleSections,
  formatFailureContinuityReminder,
  formatTaskContinuityReminder,
} from './prompt-context'

function tasks(count: number): SessionTaskItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `t-${index}`,
    sessionId: 's-1',
    text: `步骤 ${index}：实现并验证一个较长的功能点，包含必要的边界与测试覆盖`,
    status: index % 3 === 0 ? 'completed' : index % 3 === 1 ? 'pending' : 'in_progress',
    order: index,
    createdAt: 1,
    updatedAt: 1,
    goal: '完成一次包含上百步骤的长任务',
    ...(index === 2 ? { blockReason: '等待外部依赖' } : {}),
  }))
}

describe('长任务重复生成预防审计（第二十一轮）', () => {
  it('系统提示含静态长任务指引，且超长任务计划有界（不随步骤数线性膨胀）', () => {
    const small = buildSystemPreamble({ tasks: tasks(2) }, 'agent')
    const large = buildSystemPreamble({ tasks: tasks(200) }, 'agent')
    expect(small.match(/<long-task-guidance>/g)).toHaveLength(1)
    expect(large.match(/<long-task-guidance>/g)).toHaveLength(1)
    const guidance = large.slice(
      large.indexOf('<long-task-guidance>'),
      large.indexOf('</long-task-guidance>'),
    )
    expect(guidance).toContain('有界 edit')
    expect(guidance).toContain('已确认完成的步骤')
    expect(guidance.length).toBeLessThan(800)
    // 200 步计划的系统提示被限制在合理上限内（列出 20 步未完成 + 最近 10 条收尾）
    expect(large.length).toBeLessThan(9000)
    expect(large.length - small.length).toBeLessThan(3500)
    expect(large).toContain('省略')
  })

  it('任务连续性提醒有界：100+ 步骤不会线性膨胀或重复拼接', () => {
    const a = formatTaskContinuityReminder(tasks(150))!
    const b = formatTaskContinuityReminder(tasks(150))!
    expect(a).toBe(b)
    expect(a.length).toBeLessThan(1500)
    expect(a.match(/<task-continuity>/g)).toHaveLength(1)
    // 只截取有界条目
    expect(a).toContain('未完成')
    expect(a).toContain('已完成')
  })

  it('未解决失败提醒有界（最多 4 条、每条 120 字）', () => {
    const failures = Array.from({ length: 50 }, (_, i) => ({
      toolName: 'bash',
      message: `失败 ${i} ` + 'x'.repeat(500),
    }))
    const reminder = formatFailureContinuityReminder(failures)!
    expect(reminder.length).toBeLessThan(1200)
    expect(reminder.match(/bash：/g)?.length).toBe(4)
    expect(reminder.match(/<unresolved-tool-failures>/g)).toHaveLength(1)
  })

  it('子 Agent 精简提示不重复注入长任务规则超过一次', () => {
    const sections = buildSystemPreambleSections({ tasks: tasks(120) }, 'agent', false, undefined, {
      profile: 'child',
      toolNames: new Set(['read', 'edit']),
    })
    expect(sections.filter((section) => section.label === '长任务规则')).toHaveLength(1)
  })
})
