/**
 * 插件运行计划的合并工具：把 `PluginRunPlan` 并入现有的技能目录、MCP 运行
 * 计划与用户输入。各条运行入口（手动发送、定时任务、子会话、外部接管）共用
 * 同一套规则，保证「插件在哪些场景生效」口径一致。
 */
import {
  emptyPluginRunPlan,
  parsePluginCommandInvocation,
  renderPluginCommandText,
  type McpRunPlan,
  type McpServerConfig,
  type PluginRunCommand,
  type PluginRunPlan,
  type PluginRunPlanInput,
  type SkillMeta,
} from '@nioma/protocol'
import type { PluginManager } from './plugins/plugin-manager'

/**
 * 安全地解析插件运行计划：读取失败（插件目录瞬变、清单损坏）不让本轮起跑
 * 失败，退化为「没有插件能力」，并把原因打到主进程日志。
 */
export function buildPluginRunPlan(
  manager: PluginManager | undefined,
  input: PluginRunPlanInput,
): PluginRunPlan {
  if (!manager) return emptyPluginRunPlan()
  try {
    return manager.buildRunPlan(input)
  } catch (error) {
    console.warn(
      '[Plugin] 运行计划解析失败，本轮按无插件处理：',
      error instanceof Error ? error.message : String(error),
    )
    return emptyPluginRunPlan()
  }
}

/** 把插件技能追加到技能目录（插件技能名带 `<id>/` 命名空间，不会重名）。 */
export function mergePluginSkills(catalog: SkillMeta[], plan: PluginRunPlan): SkillMeta[] {
  return plan.skills.length > 0 ? [...catalog, ...plan.skills] : catalog
}

/**
 * 把插件声明的 MCP 服务器并入现有的 MCP 运行计划。
 *
 * - 用户把 MCP 关掉（`off`）时插件服务器也不加载：这是对「本轮不要 MCP 工具」
 *   的显式选择，插件不能绕过。
 * - `auto` 保持 auto：插件服务器与其它服务器一样延迟暴露、经 tool_search 可达。
 * - `picked` 保持 picked：插件服务器随指定服务器一起直接声明给模型。
 *
 * 已经存在的同名服务器（正常不可能，插件名带命名空间）保留原计划里的那条。
 */
export function mergeMcpPlanWithPlugins(
  plan: McpRunPlan | undefined,
  pluginServers: readonly McpServerConfig[],
): McpRunPlan | undefined {
  if (!plan || pluginServers.length === 0 || plan.mode === 'off') return plan
  const names = new Set(plan.servers.map((server) => server.name))
  const extra = pluginServers.filter((server) => !names.has(server.name))
  if (extra.length === 0) return plan
  return { mode: plan.mode, servers: [...plan.servers, ...extra] }
}

/** 仅插件 MCP 服务器构成的运行计划（定时任务 / 子会话没有用户 MCP 选择时用）。 */
export function pluginOnlyMcpPlan(
  plan: PluginRunPlan,
): McpRunPlan | undefined {
  if (plan.mcpServers.length === 0) return undefined
  return { mode: 'picked', servers: plan.mcpServers }
}

export interface ExpandedPluginInput {
  /** 真正发给模型的输入（命中快捷指令时为展开后的模板文本）。 */
  input: string
  /** 命中的快捷指令；未命中为 undefined。 */
  command?: PluginRunCommand
}

/**
 * 快捷指令展开：用户输入以 `/name 参数…` 开头且命中某个生效插件的指令时，
 * 用指令模板正文替换输入；否则原样返回。只认插件指令，不影响普通路径文本。
 */
export function expandPluginInput(plan: PluginRunPlan, input: string): ExpandedPluginInput {
  if (plan.commands.length === 0) return { input }
  const invocation = parsePluginCommandInvocation(input)
  if (!invocation) return { input }
  const command = plan.commands.find((item) => item.name === invocation.name)
  if (!command) return { input }
  return { input: renderPluginCommandText(command.content, invocation.args), command }
}
