/**
 * 本轮工具集的最终装配。
 *
 * 这里只做三件事，而且顺序固定：
 * 1. 通用会话不注册任意命令入口及其间接工具（后台作业、持久 shell 等）；
 * 2. 所有工具注册完成后，统一执行一次最终过滤（通用会话禁用项 + 工具策略 + 白名单）；
 * 3. 工具关闭 / 历史纯对话返回空集，保持零工具语义。
 *
 * 抽成纯模块是为了能对「最终实际注册工具集合」做回归测试：运行时里曾经出现过
 * 过滤之后又 `createShellTools` 把 shell_run / shell_reset 重新注册回来的问题，
 * 只测黑名单集合本身发现不了这种顺序错误。
 */

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolPolicy, SessionMode, SessionScope, SessionToolMode } from '@nioma/protocol'
import { withCommandAllowlistPolicy } from './run-options'
import { applyToolModelCopy } from '../main/services/tool-model-copy'

/** 通用助手不注册的工具名：任意命令执行及其间接入口，以及依赖项目/会话状态的工具。 */
export const GENERAL_DENIED_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'bash_background',
  'job_output',
  'job_cancel',
  'shell_run',
  'shell_reset',
  'memory_list',
  'memory_add',
  'memory_update',
  'memory_delete',
  'todo_list',
  'todo_add',
  'todo_toggle',
  'todo_delete',
  'task_plan',
  'task_set_status',
  'task_list',
  'task_clear',
  'delegate_agent',
  'delegate_agents',
  'propose_plan',
])

export interface SessionToolShape {
  mode?: SessionMode
  scope?: SessionScope
  tools?: SessionToolMode
}

/**
 * 本轮是否暴露 propose_plan。
 *
 * 计划审批只影响写入门禁；未启用审批时保留该工具会让模型反复提交一个必然被跳过
 * 的方案（真实 A1 轨迹中因此多消耗一整轮模型请求）。工具的可见性必须跟会话实际
 * 能力一致：只有明确要求方案审批的项目 Agent 会话才注册它。
 */
export function shouldRegisterPlanTool(
  shape: SessionToolShape & { planApproval?: boolean },
): boolean {
  const flags = sessionToolFlags(shape)
  return !flags.general && !flags.toolsOff && shape.planApproval === true
}

export interface SessionToolFlags {
  /** 通用助手会话（未绑定项目）。 */
  general: boolean
  /** 零工具：工具开关关闭，或历史纯对话（mode=chat）。 */
  toolsOff: boolean
}

export function sessionToolFlags(shape: SessionToolShape): SessionToolFlags {
  return {
    general: shape.scope === 'general',
    // 历史纯对话（mode=chat）没有工具开关，按关闭处理；只有被提升为
    // general + agent 且 tools=auto 的会话才允许页面工具。
    toolsOff: shape.mode === 'chat' || shape.tools === 'off',
  }
}

/** 通用会话与零工具会话都不注册持久 shell。 */
export function shouldRegisterShellTools(shape: SessionToolShape): boolean {
  const flags = sessionToolFlags(shape)
  return !flags.general && !flags.toolsOff
}

/** 后台作业绑定 bash 工具；通用会话 / 零工具会话同样不注册。 */
export function shouldRegisterBackgroundJobTools(shape: SessionToolShape): boolean {
  const flags = sessionToolFlags(shape)
  return !flags.general && !flags.toolsOff
}

/** 稳定的工具序：按名称排列，避免注册顺序变化破坏请求侧工具 Schema 前缀缓存。 */
export function orderToolsStably<T extends { name: string }>(tools: readonly T[]): T[] {
  return [...tools].sort((a, b) => a.name.localeCompare(b.name, 'en'))
}

function selectTools<T extends { name: string }>(
  tools: T[],
  policy: AgentToolPolicy | undefined,
): T[] {
  if (!policy) return tools
  const allow = policy.allow ? new Set(policy.allow) : null
  const deny = new Set(policy.deny ?? [])
  return tools.filter((tool) => (allow === null || allow.has(tool.name)) && !deny.has(tool.name))
}

export interface SessionToolFactories<T extends { name: string }> {
  /** 已经构造好的基础工具（包含通用会话专属工具与页面工具）。 */
  base: readonly T[]
  /** 后台作业工具工厂；只有注册 bash 且允许后台作业时调用。 */
  background?: (bashTool: T) => readonly T[]
  /** 持久 shell 工具工厂；只有允许 shell 时调用。 */
  shell?: () => readonly T[]
}

export interface SessionToolPolicy extends SessionToolShape {
  toolPolicy?: AgentToolPolicy
  commandAllowlist?: string[]
}

export interface SessionToolset<T extends { name: string }> {
  /** 本轮实际注册的全部工具（未应用最终权限过滤）。 */
  registered: T[]
  /** 最终暴露给模型的工具集合（白名单也从这里派生）。 */
  effective: T[]
}

export function buildSessionToolset<T extends { name: string }>(
  factories: SessionToolFactories<T>,
  policy: SessionToolPolicy,
): SessionToolset<T> {
  const flags = sessionToolFlags(policy)
  const raw: T[] = [...factories.base]

  // 先完成所有条件注册，再做一次最终过滤。避免「过滤之后又追加被禁止的工具」。
  if (shouldRegisterBackgroundJobTools(policy) && factories.background) {
    const bashTool = raw.find((tool) => tool.name === 'bash')
    if (bashTool) raw.push(...factories.background(bashTool))
  }
  if (shouldRegisterShellTools(policy) && factories.shell) {
    raw.push(...factories.shell())
  }

  const filtered = flags.general
    ? raw.filter((tool) => !GENERAL_DENIED_TOOLS.has(tool.name))
    : raw
  const effective = flags.toolsOff
    ? []
    : orderToolsStably(
        selectTools(
          filtered,
          withCommandAllowlistPolicy(policy.toolPolicy, policy.commandAllowlist),
        ).map((tool) => applyToolModelCopy(tool)),
      )

  return { registered: raw, effective }
}

/** 供测试与调用方按工具对象直接使用的类型别名。 */
export type SessionToolDefinition = ToolDefinition

/**
 * 最后一次模型请求的确定性收尾（第二十三轮第三阶段）。
 *
 * 预算不足以支撑工具调用后的下一轮请求时，只靠提示词要求“不要再调用工具”
 * 并不可靠（真实 A1 第 5 次请求仍调用了 present，导致第 6 次被预算拦截）。
 * 这里直接移除发给 Provider 的工具声明，让模型只能产出最终回答；只改请求体，
 * 不改 Pi 会话历史、不修改工具注册表、不绕过任何权限/审批（审批仍在此前生效）。
 * 未配置预算或非收尾阶段不会调用。
 */
const PAYLOAD_TOOL_KEYS = [
  'tools',
  'tool_choice',
  'functions',
  'function_call',
  'parallel_tool_calls',
] as const

export function stripToolDeclarationsForFinalAnswer<T>(payload: T): T {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  const record = payload as Record<string, unknown>
  let changed = false
  const next: Record<string, unknown> = { ...record }
  for (const key of PAYLOAD_TOOL_KEYS) {
    if (key in next) {
      delete next[key]
      changed = true
    }
  }
  return (changed ? next : payload) as T
}
