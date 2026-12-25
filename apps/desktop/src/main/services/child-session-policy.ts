import type { AgentGrant, AgentToolPolicy, ChildWriteScope } from '@nioma/protocol'

/**
 * 子会话的授权档位要跟着**会话**走，而不是跟着某一轮派发。
 *
 * 原因是存在一条真实的绕过路径：被派发时子会话拿到的是 `readonly`（只读 grant +
 * 剔除写类工具），但用户如果直接在子会话里发一条消息，那条路径由 `agent:send`
 * 重新计算授权，会按项目给出**写** grant。于是「分析阶段只读」只在那一轮成立，
 * 一句话就能把它变成可写会话。
 *
 * 这里把档位规则集中成一处，派发路径与会话发言路径都调它，避免两边漂移。
 */

/**
 * 只读子会话默认禁用的工具。
 *
 * 光给 `mode: 'read'` 的 grant 不够：`assertInsideGrant` 只看路径前缀不看 mode，
 * `bash` 能在只读目录里 `rm`。所以只读档位必须同时拿掉写类与命令类工具。
 */
export const READONLY_CHILD_TOOL_DENY: readonly string[] = [
  'write',
  'edit',
  'bash',
  'bash_background',
  'shell_run',
  'shell_reset',
  // 长期记忆的写入工具同样受只读档位约束：只读子会话不得通过记忆工具
  // 绕过写入限制；读取（memory_list）仍然可用。
  'memory_add',
  'memory_update',
  'memory_delete',
]

/** 只读档位的工具策略：调用方只能追加禁用项，不能把默认禁列表划掉。 */
export function readonlyChildToolPolicy(policy?: AgentToolPolicy): AgentToolPolicy {
  return {
    ...(policy?.allow ? { allow: policy.allow } : {}),
    deny: [...new Set([...READONLY_CHILD_TOOL_DENY, ...(policy?.deny ?? [])])],
  }
}

/**
 * 项目可写（带方案门禁）的子会话必须能拿到的解锁工具。
 *
 * 门禁（`withPlanGate`）会拦下 write/edit 并提示模型调用 `propose_plan`
 * 解锁；白名单若把这个工具滤掉，就构成「门禁要求交方案、交方案的钥匙
 * 不存在」的死锁——子会话只能反复报告 PLAN_REQUIRED 而写不了任何文件。
 * 门禁由 `planApproval` 决定，与 allow 列表来自不同来源（计划 JSON 的
 * `allowedTools`、专家模板），所以这里以函数形式把不变量钉住：
 * 门禁开启 ⇒ 解锁工具必须在场。
 */
export const PLAN_GATE_REQUIRED_TOOLS: readonly string[] = ['propose_plan']

/**
 * 给带方案门禁的子会话补齐解锁工具。
 *
 * 只在 allow 列表存在时才需要合并：allow 为空表示未启用白名单收窄，
 * 注册集合里的 propose_plan 本来就可见。deny 与门禁语义不冲突——
 * 调用方显式 deny propose_plan 的场景不存在（那是主动制造死锁），
 * 这里不处理。
 */
export function withPlanGateTools(policy?: AgentToolPolicy): AgentToolPolicy | undefined {
  if (!policy?.allow) return policy
  return { ...policy, allow: [...new Set([...policy.allow, ...PLAN_GATE_REQUIRED_TOOLS])] }
}

/** 按会话档位给出工具策略；项目可写的子会话不额外收窄。 */
export function childScopeToolPolicy(
  scope: ChildWriteScope | undefined,
  policy?: AgentToolPolicy,
): AgentToolPolicy | undefined {
  return scope === 'readonly' ? readonlyChildToolPolicy(policy) : policy
}

/** 把项目授权降为只读；附件上传/生成目录的授权原样保留。 */
export function restrictGrantsToRead(grants: AgentGrant[]): AgentGrant[] {
  return grants.map((grant) =>
    grant.source === 'project' && grant.mode === 'write' ? { ...grant, mode: 'read' } : grant,
  )
}

/**
 * 用户能否直接在某个子会话里发言。
 *
 * 规则：只读子会话（专家评估）可以追问——它改不了代码，追问是安全的；写类执行
 * 子会话不接受追加指令——那等于在已审阅的计划之外改代码，与「审批绑定计划版本、
 * 计划变化需重新确认」直接冲突。
 */
export function childSendBlockReason(session: {
  origin?: string
  childWriteScope?: ChildWriteScope
}): string | undefined {
  if (session.origin !== 'child') return undefined
  if (session.childWriteScope !== 'project-write') return undefined
  return [
    '这是执行子会话，不接受追加指令。',
    '计划一经确认，任务边界与授权就固定了；在这里追加要求等于在未审阅的情况下改代码。',
    '需要调整请在需求分析里修改计划并重新确认，或重试该任务。',
  ].join('')
}
