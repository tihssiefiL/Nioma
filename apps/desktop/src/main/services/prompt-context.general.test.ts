import { describe, expect, it } from 'vitest'
import { buildSystemPreamble } from './prompt-context'

describe('通用助手的系统提示与实际注册一致', () => {
  it('general + auto：声明通用助手能力，不提 bash / 状态工具 / 方案审批', () => {
    const text = buildSystemPreamble(undefined, 'agent', false, undefined, {
      scope: 'general',
      tools: 'auto',
    })
    expect(text).toContain('通用助手')
    expect(text).toContain('不提供任意命令执行能力')
    expect(text).toContain('内置浏览器')
    expect(text).toContain('<browser-rules>')
    expect(text).toContain('禁止通过 bash、shell_run')
    expect(text).not.toContain('<state-tools>')
    expect(text).not.toContain('<safety-and-process-rules>')
    expect(text).not.toContain('<plan-approval>')
  })

  it('general + off：纯对话口径，不邀请调用任何工具', () => {
    const text = buildSystemPreamble(undefined, 'agent', false, undefined, {
      scope: 'general',
      tools: 'off',
    })
    expect(text).toContain('纯对话模式（工具已关闭）')
    expect(text).not.toContain('<browser-rules>')
    expect(text).not.toContain('<state-tools>')
    expect(text).not.toContain('<available-skills>')
  })

  it('历史纯对话（general + chat + tools off）仍是零工具口径', () => {
    const text = buildSystemPreamble(undefined, 'chat', false, undefined, {
      scope: 'general',
      tools: 'off',
    })
    expect(text).toContain('当前为纯对话模式')
    expect(text).not.toContain('page_open')
    expect(text).not.toContain('<browser-rules>')
    expect(text).not.toContain('<available-skills>')
  })

  it('项目会话与纯对话保持原来的提示文本', () => {
    const project = buildSystemPreamble(undefined, 'agent', false, undefined, undefined)
    expect(project).toContain('可以读写已授权项目目录内的文件')
    expect(project).toContain('<safety-and-process-rules>')
    expect(project).toContain('<state-tools>')

    const chat = buildSystemPreamble(undefined, 'chat', false, undefined, undefined)
    expect(chat).toContain('当前为纯对话模式：')
    expect(chat).not.toContain('page_open')
    expect(chat).not.toContain('<browser-rules>')
    expect(chat).not.toContain('<state-tools>')
  })

  it('通用助手即使传了计划审批也不注入方案规则（没有 propose_plan 工具）', () => {
    const text = buildSystemPreamble(undefined, 'agent', true, undefined, {
      scope: 'general',
      tools: 'auto',
    })
    expect(text).not.toContain('<plan-approval>')
  })
})
