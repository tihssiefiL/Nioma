import type { AgentToolPolicy, RuntimePayloadMap } from '@nioma/protocol'
import type { AgentRunOptions } from './agent'

/**
 * `startRun` 载荷 → 运行时选项。
 *
 * 单独放在无副作用的模块里，是因为这里曾经出过一个不会报错的缺陷：宿主在
 * payload 里带了 `planApproval`，组装 options 时漏抄了一行，于是方案门禁和
 * 系统提示里的 PLAN_RULES 从未生效，而类型检查和启动都没有异常 —— 漏一个
 * 可选字段永远是合法的。抽取出来才能用测试钉住「每个字段都被带走」。
 *
 * 新增 `RuntimePayloadMap['startRun']` 字段时，这里和 `buildRunOptions` 的
 * 测试要一起改；这正是想要的摩擦。
 */
export function buildRunOptions(payload: RuntimePayloadMap['startRun']): AgentRunOptions {
  return {
    interactive: payload.interactive,
    verification: payload.verification,
    grants: payload.grants,
    attachments: payload.attachments,
    context: payload.context,
    mode: payload.mode,
    scope: payload.scope,
    tools: payload.tools,
    mcp: payload.mcp,
    planApproval: payload.planApproval,
    executionRecord: payload.executionRecord,
    rolePrompt: payload.rolePrompt,
    toolPolicy: payload.toolPolicy,
    promptProfile: payload.promptProfile,
    commandAllowlist: payload.commandAllowlist,
    piStartLeafId: payload.piStartLeafId,
    piStartBeforeIndex: payload.piStartBeforeIndex,
    recovery: payload.recovery,
    visibleInput: payload.visibleInput,
  }
}

/**
 * 启用命令白名单时把持久 shell 一并拿掉。
 *
 * `shell_run` 走的是整轮共享的 PersistentShell，不经过 bash 工具的 exec 校验，
 * 白名单管不到它。只收窄 bash 而留着 shell，等于告诉模型「换这个工具就能跑
 * 任意命令」——所以这里直接 deny，而不是寄希望于提示词。
 *
 * 放在这个无副作用模块里是为了能单测：agent.ts 带着运行时依赖，把这条策略
 * 留在那里就等于没人钉得住这个绕过口子。
 */
export function withCommandAllowlistPolicy(
  policy: AgentToolPolicy | undefined,
  commandAllowlist: string[] | undefined,
): AgentToolPolicy | undefined {
  if (!commandAllowlist || commandAllowlist.length === 0) return policy
  const deny = [...new Set([...(policy?.deny ?? []), 'shell_run', 'shell_reset'])]
  return { ...(policy ?? {}), deny }
}
