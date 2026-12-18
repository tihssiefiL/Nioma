import { describe, expect, it } from 'vitest'
import type {
  McpRunPlan,
  McpServerConfig,
  PluginRunPlan,
  PluginRunCommand,
  SkillMeta,
} from '@nioma/protocol'
import type { PluginManager } from './plugins/plugin-manager'
import {
  buildPluginRunPlan,
  expandPluginInput,
  mergeMcpPlanWithPlugins,
  mergePluginSkills,
  pluginOnlyMcpPlan,
} from './plugin-run'

function pluginSkill(name: string): SkillMeta {
  return {
    name: `com.example.demo/${name}`,
    description: 'demo',
    location: `/tmp/plugins/demo/skills/${name}/SKILL.md`,
    source: 'plugin',
    pluginId: 'com.example.demo',
  }
}

function pluginServer(name: string): McpServerConfig {
  return { name, transport: 'http', url: `https://example.com/${name}`, enabled: true }
}

function command(overrides: Partial<PluginRunCommand> = {}): PluginRunCommand {
  return {
    pluginId: 'com.example.demo',
    pluginName: '示例',
    name: 'weekly',
    title: '周报',
    content: '生成本周周报 $ARGUMENTS',
    ...overrides,
  }
}

function plan(overrides: Partial<PluginRunPlan> = {}): PluginRunPlan {
  return {
    plugins: [],
    skills: [],
    mcpServers: [],
    commands: [],
    configs: [],
    warnings: [],
    ...overrides,
  }
}

describe('buildPluginRunPlan', () => {
  it('returns an empty plan without a manager', () => {
    expect(buildPluginRunPlan(undefined, { mode: 'agent', projectId: 'p1' })).toEqual({
      plugins: [],
      skills: [],
      mcpServers: [],
      commands: [],
      configs: [],
      warnings: [],
    })
  })

  it('fails open when the manager throws', () => {
    const manager = {
      buildRunPlan: () => {
        throw new Error('boom')
      },
    } as unknown as PluginManager
    expect(buildPluginRunPlan(manager, { mode: 'agent' }).skills).toEqual([])
  })

  it('forwards the input to the manager', () => {
    const calls: unknown[] = []
    const manager = {
      buildRunPlan: (input: unknown) => {
        calls.push(input)
        return plan({ skills: [pluginSkill('review')] })
      },
    } as unknown as PluginManager
    const input = { mode: 'agent' as const, projectId: 'p1', sessionPlugins: ['com.example.demo'] }
    const result = buildPluginRunPlan(manager, input)
    expect(calls).toEqual([input])
    expect(result.skills).toHaveLength(1)
  })
})

describe('mergePluginSkills', () => {
  it('appends plugin skills without touching the library catalog', () => {
    const library: SkillMeta[] = [
      { name: 'review', description: 'lib', location: '/lib/review/SKILL.md', source: 'user' },
    ]
    const merged = mergePluginSkills(library, plan({ skills: [pluginSkill('review')] }))
    expect(merged).toHaveLength(2)
    expect(merged[0]?.name).toBe('review')
    expect(merged[1]?.name).toBe('com.example.demo/review')
    // 原数组不变。
    expect(library).toHaveLength(1)
    // 没有插件技能时原样返回同一个引用。
    expect(mergePluginSkills(library, plan())).toBe(library)
  })
})

describe('mergeMcpPlanWithPlugins', () => {
  it('keeps off, auto and picked modes and appends plugin servers', () => {
    const existing = pluginServer('user_server')
    const plugin = pluginServer('plugin_x__issues')

    const off: McpRunPlan = { mode: 'off', servers: [] }
    expect(mergeMcpPlanWithPlugins(off, [plugin])).toBe(off)

    const auto: McpRunPlan = { mode: 'auto', servers: [existing] }
    expect(mergeMcpPlanWithPlugins(auto, [plugin])).toEqual({
      mode: 'auto',
      servers: [existing, plugin],
    })

    const picked: McpRunPlan = { mode: 'picked', servers: [existing] }
    expect(mergeMcpPlanWithPlugins(picked, [plugin])?.mode).toBe('picked')
    expect(mergeMcpPlanWithPlugins(picked, [plugin])?.servers).toHaveLength(2)
  })

  it('ignores duplicate names and missing plans', () => {
    const existing = pluginServer('dup')
    const planAuto: McpRunPlan = { mode: 'auto', servers: [existing] }
    expect(mergeMcpPlanWithPlugins(planAuto, [existing])).toBe(planAuto)
    expect(mergeMcpPlanWithPlugins(undefined, [pluginServer('x')])).toBeUndefined()
    expect(mergeMcpPlanWithPlugins(planAuto, [])).toBe(planAuto)
  })

  it('builds a picked plan from plugin servers only when present', () => {
    expect(pluginOnlyMcpPlan(plan())).toBeUndefined()
    const server = pluginServer('plugin_demo__x')
    expect(pluginOnlyMcpPlan(plan({ mcpServers: [server] }))).toEqual({
      mode: 'picked',
      servers: [server],
    })
  })
})

describe('expandPluginInput', () => {
  it('expands a matching /command with arguments', () => {
    const expanded = expandPluginInput(plan({ commands: [command()] }), '/weekly 最近 7 天')
    expect(expanded.command?.name).toBe('weekly')
    expect(expanded.input).toBe('生成本周周报 最近 7 天')
  })

  it('leaves unknown commands, plain text and plans without commands untouched', () => {
    const withCommand = plan({ commands: [command()] })
    expect(expandPluginInput(withCommand, '/unknown x').input).toBe('/unknown x')
    expect(expandPluginInput(withCommand, '/unknown x').command).toBeUndefined()
    expect(expandPluginInput(withCommand, '普通消息').input).toBe('普通消息')
    expect(expandPluginInput(plan(), '/weekly').input).toBe('/weekly')
    // 普通路径文本不应被当成指令。
    expect(expandPluginInput(withCommand, '/etc/hosts').input).toBe('/etc/hosts')
  })

  it('expands a command without arguments and appends args when no placeholder', () => {
    const noArgs = expandPluginInput(plan({ commands: [command()] }), '/weekly')
    // 占位符替换为空参数后可能留下一个空格；真正发送前会 trim。
    expect(noArgs.input.trim()).toBe('生成本周周报')
    const appended = expandPluginInput(
      plan({ commands: [command({ content: '生成周报' })] }),
      '/weekly 最近 30 天',
    )
    expect(appended.input).toBe('生成周报\n\n最近 30 天')
  })
})
