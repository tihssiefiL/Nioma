import { describe, expect, it, vi } from 'vitest'
import { REQUIRED_TOOL_NAMES } from '../main/services/tool-catalog'
import { buildSessionToolset, sessionToolFlags } from './tool-set'

type FakeTool = { name: string }

/** 这些是运行时在基础注册之后追加的工具：持久 shell 与后台作业。 */
const SHELL_TOOLS: FakeTool[] = [{ name: 'shell_run' }, { name: 'shell_reset' }]
const BACKGROUND_TOOLS: FakeTool[] = [
  { name: 'bash_background' },
  { name: 'job_output' },
  { name: 'job_cancel' },
]

/** 基础工具集合：真实运行时注册表中除 shell / 后台作业之外的全部工具。 */
const BASE_TOOLS: FakeTool[] = REQUIRED_TOOL_NAMES
  .filter((name) => !['shell_run', 'shell_reset', 'bash_background', 'job_output', 'job_cancel'].includes(name))
  .map((name) => ({ name }))

function names(tools: readonly FakeTool[]): string[] {
  return tools.map((tool) => tool.name)
}

describe('buildSessionToolset · 最终实际注册工具集合', () => {
  it('通用助手工具开启：保留 page_*，且最终集合里没有 shell / bash / 后台作业 / 记忆 / 委派', () => {
    const shell = vi.fn(() => SHELL_TOOLS)
    const background = vi.fn(() => BACKGROUND_TOOLS)
    const toolset = buildSessionToolset(
      { base: BASE_TOOLS, shell, background },
      { scope: 'general', mode: 'agent', tools: 'auto' },
    )
    const effective = names(toolset.effective)

    for (const pageTool of REQUIRED_TOOL_NAMES.filter((name) => name.startsWith('page_'))) {
      expect(effective).toContain(pageTool)
    }
    for (const denied of [
      'bash',
      'bash_background',
      'job_output',
      'job_cancel',
      'shell_run',
      'shell_reset',
      'memory_list',
      'todo_list',
      'task_plan',
      'delegate_agent',
      'delegate_agents',
      'propose_plan',
    ]) {
      expect(effective).not.toContain(denied)
    }
    // 通用会话连工厂都不应该调用：不是构造后再过滤掉，而是根本不注册。
    expect(shell).not.toHaveBeenCalled()
    expect(background).not.toHaveBeenCalled()
  })

  it('通用助手即使基础集合里混入了被禁止的 shell 工具，最终过滤仍会剔除它们', () => {
    // 回归测试：此前过滤之后又追加了 createShellTools，导致 shell_run /
    // shell_reset 重新进入最终白名单。这里把 shell 工具直接放进基础集合，
    // 验证最终过滤发生在所有注册之后。
    const leaked: FakeTool[] = [...BASE_TOOLS, ...SHELL_TOOLS, ...BACKGROUND_TOOLS]
    const toolset = buildSessionToolset(
      { base: leaked },
      { scope: 'general', mode: 'agent', tools: 'auto' },
    )
    const effective = names(toolset.effective)
    expect(effective).toContain('page_open')
    expect(effective).not.toContain('shell_run')
    expect(effective).not.toContain('shell_reset')
    expect(effective).not.toContain('bash_background')
  })

  it('工具关闭与历史纯对话（mode=chat）都是零工具', () => {
    for (const shape of [
      { scope: 'general' as const, mode: 'agent' as const, tools: 'off' as const },
      { scope: 'general' as const, mode: 'chat' as const, tools: 'off' as const },
      { scope: 'general' as const, mode: 'chat' as const },
    ]) {
      const shell = vi.fn(() => SHELL_TOOLS)
      const toolset = buildSessionToolset({ base: BASE_TOOLS, shell }, shape)
      expect(toolset.effective, `${shape.mode}/${shape.tools}`).toEqual([])
      expect(shell).not.toHaveBeenCalled()
      expect(sessionToolFlags(shape).toolsOff).toBe(true)
    }
  })

  it('项目 Agent 仍保留持久 shell、后台作业和页面工具', () => {
    const toolset = buildSessionToolset(
      {
        base: BASE_TOOLS,
        shell: () => SHELL_TOOLS,
        background: () => BACKGROUND_TOOLS,
      },
      { scope: 'project', mode: 'agent' },
    )
    const effective = names(toolset.effective)
    expect(effective).toEqual(expect.arrayContaining([...REQUIRED_TOOL_NAMES]))
    expect(effective).toContain('page_open')
    expect(effective).toContain('shell_run')
    expect(effective).toContain('shell_reset')
    expect(effective).toContain('bash_background')
  })

  it('命令白名单策略只收窄持久 shell，不影响页面工具', () => {
    const toolset = buildSessionToolset(
      {
        base: BASE_TOOLS,
        shell: () => SHELL_TOOLS,
        background: () => BACKGROUND_TOOLS,
      },
      { scope: 'project', mode: 'agent', commandAllowlist: ['bun test'] },
    )
    const effective = names(toolset.effective)
    expect(effective).not.toContain('shell_run')
    expect(effective).not.toContain('shell_reset')
    expect(effective).toContain('page_open')
  })
})
