import type { RuntimePayloadMap } from '@nioma/protocol'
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
    grants: payload.grants,
    attachments: payload.attachments,
    context: payload.context,
    mode: payload.mode,
    mcp: payload.mcp,
    planApproval: payload.planApproval,
    rolePrompt: payload.rolePrompt,
    toolPolicy: payload.toolPolicy,
    piStartLeafId: payload.piStartLeafId,
    piStartBeforeIndex: payload.piStartBeforeIndex,
  }
}
