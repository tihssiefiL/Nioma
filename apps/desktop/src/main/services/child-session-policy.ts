import type { AgentGrant, AgentToolPolicy, ChildRunPolicy, ChildWriteScope, DelegationRole } from '@nioma/protocol'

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

/**
 * 项目工作区本身只授予只读时的工具策略判定（第二十六轮 P0）。
 *
 * 会话/子会话/Worker/定时任务/Remote 最终都在运行时共用同一份 grant 集合：
 * 只要项目 grant 全部为 read，就按只读档位移除写类与命令类工具，避免
 * bash/terminal 在只读目录里绕过 grant.mode 写入。
 */
export function isReadOnlyProjectGrants(
  grants: readonly { source?: string; mode: 'read' | 'write' }[],
): boolean {
  const projectGrants = grants.filter((grant) => grant.source === 'project')
  return projectGrants.length > 0 && projectGrants.every((grant) => grant.mode === 'read')
}

export function projectScopeToolPolicy(
  grants: readonly { source?: string; mode: 'read' | 'write' }[],
  policy?: AgentToolPolicy,
): AgentToolPolicy | undefined {
  return isReadOnlyProjectGrants(grants) ? readonlyChildToolPolicy(policy) : policy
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

// ---------------------------------------------------------------------------
// 子 Agent 确定性角色配置（第十一轮 P1）
// ---------------------------------------------------------------------------

/**
 * 所有子会话都隐藏的递归委派工具与 ask_user。
 *
 * 宿主服务层已经拒绝「子会话再派发」（DELEGATION_DEPTH），这里只是把无法成功
 * 的工具定义从子会话工具集中移除以减少上下文成本；溯源校验不依赖这层隐藏。
 * 子 Agent 提示明确要求「不要向用户提问」，因此同样隐藏无法按语义使用的
 * ask_user，避免模型反复调用一个与提示矛盾的入口。
 */
export const CHILD_DENIED_TOOLS: readonly string[] = ['delegate_agent', 'delegate_agents', 'ask_user']

/** 只读分析型子会话的允许工具：只读代码检索与必要状态读取，不含命令/写入/委派。 */
const EXPLORE_TOOLS: readonly string[] = [
  'read',
  'grep',
  'find',
  'skill',
  'memory_list',
  'todo_list',
  'task_list',
]

/** 实现型子会话：读写代码 + 经授权的命令执行/验证，不含递归委派与页面/联网工具。 */
const IMPLEMENT_TOOLS: readonly string[] = [
  'read',
  'grep',
  'find',
  'edit',
  'write',
  'bash',
  'bash_background',
  'job_output',
  'job_cancel',
  'shell_run',
  'shell_reset',
  'skill',
  'memory_list',
  'todo_list',
  'task_list',
  'propose_plan',
  'present',
]

/**
 * 验证型子会话：运行测试/构建/检查并读取结果。
 *
 * 注意：验证型不是「天然只读」——测试/构建命令可能产生文件变化。它不暴露
 * edit/write，但保留 bash/bash_background 以执行验证命令；这些命令仍受宿主
 * 命令授权、审批与 WorkspaceGrant 约束，同时给项目写授权以免在只读沙箱里
 * 无法运行会写缓存的测试工具。
 */
const VERIFY_TOOLS: readonly string[] = [
  'read',
  'grep',
  'find',
  'bash',
  'bash_background',
  'job_output',
  'job_cancel',
  'skill',
  'memory_list',
  'todo_list',
  'task_list',
  'present',
]

const ROLE_PROMPTS: Record<Exclude<DelegationRole, 'general'>, string> = {
  explore:
    '本子任务是只读分析：只使用搜索与阅读工具定位/分析信息，不要尝试修改任何文件或执行命令。' +
    '结论必须给出可核对证据（文件路径与关键片段/位置），信息不足时明确说明假设或未确认项，不要向用户提问。',
  implement:
    '本子任务是实现型：只修改任务范围内的文件，使用读写/编辑工具完成明确改动，不要在无关文件上扩大改动。' +
    '需要验证时遵守命令授权与审批；无法完成的步骤如实说明，不要向用户提问。',
  verify:
    '本子任务是验证型：运行任务要求的测试/构建/检查并如实报告实际结果。你只能读取与执行验证命令，' +
    '不要修改源码；测试命令可能产生文件变化，必须遵守命令授权与审批。不要向用户提问。',
}

export interface ChildRoleProfile {
  role: DelegationRole
  writeScope: ChildWriteScope
  toolPolicy: AgentToolPolicy
  /** 是否开启方案审批门禁（无 write/edit 工具的角色不需要）。 */
  planApproval: boolean
  rolePrompt?: string
}

export const CHILD_ROLE_PROFILES: Record<DelegationRole, ChildRoleProfile> = {
  general: {
    role: 'general',
    writeScope: 'project-write',
    toolPolicy: { deny: [...CHILD_DENIED_TOOLS] },
    planApproval: true,
  },
  explore: {
    role: 'explore',
    writeScope: 'readonly',
    toolPolicy: { allow: [...EXPLORE_TOOLS], deny: [...READONLY_CHILD_TOOL_DENY, ...CHILD_DENIED_TOOLS] },
    planApproval: false,
    rolePrompt: ROLE_PROMPTS.explore,
  },
  implement: {
    role: 'implement',
    writeScope: 'project-write',
    toolPolicy: { allow: [...IMPLEMENT_TOOLS], deny: [...CHILD_DENIED_TOOLS] },
    planApproval: true,
    rolePrompt: ROLE_PROMPTS.implement,
  },
  verify: {
    role: 'verify',
    writeScope: 'project-write',
    toolPolicy: { allow: [...VERIFY_TOOLS], deny: [...CHILD_DENIED_TOOLS] },
    planApproval: false,
    rolePrompt: ROLE_PROMPTS.verify,
  },
}

export function resolveChildRole(...candidates: unknown[]): DelegationRole {
  for (const candidate of candidates) {
    if (candidate === 'general' || candidate === 'explore' || candidate === 'implement' || candidate === 'verify') {
      return candidate
    }
  }
  // 未知角色 / 旧调用兼容：保守回到 general。
  return 'general'
}

/** 合并两层工具策略：只做收窄（allow 取交集，deny 取并集）。 */
export function intersectToolPolicies(
  a?: AgentToolPolicy,
  b?: AgentToolPolicy,
): AgentToolPolicy | undefined {
  if (!a) return b
  if (!b) return a
  let allow: string[] | undefined
  if (a.allow && b.allow) {
    const bSet = new Set(b.allow)
    allow = a.allow.filter((name) => bSet.has(name))
  } else {
    allow = a.allow ?? b.allow
  }
  const deny = [...new Set([...(a.deny ?? []), ...(b.deny ?? [])])]
  return {
    ...(allow ? { allow: [...new Set(allow)] } : {}),
    ...(deny.length > 0 ? { deny } : {}),
  }
}

export interface EffectiveChildRole {
  role: DelegationRole
  profile: ChildRoleProfile
  writeScope: ChildWriteScope
  toolPolicy: AgentToolPolicy
  planApproval: boolean
  rolePrompt?: string
}

/**
 * 结合任务角色、宿主显式策略与调用方角色提示词得出子会话实际配置。
 *
 * - 权限只收窄：只读策略（角色只读或调用方 readonly）优先；工具策略取交集；
 * - 所有角色默认 deny 递归委派工具；
 * - 调用方 rolePrompt 与角色模板按顺序拼接，不丢弃调用方指令。
 */
export function resolveChildRoleConfig(input: {
  taskRole?: DelegationRole
  policyRole?: DelegationRole
  policy: ChildRunPolicy
}): EffectiveChildRole {
  const role = resolveChildRole(input.taskRole, input.policyRole)
  const profile = CHILD_ROLE_PROFILES[role]
  const readonly = profile.writeScope === 'readonly' || input.policy.writeScope === 'readonly'
  const writeScope: ChildWriteScope = readonly ? 'readonly' : 'project-write'
  let toolPolicy = intersectToolPolicies(input.policy.toolPolicy, profile.toolPolicy)
  if (readonly) toolPolicy = intersectToolPolicies(toolPolicy, readonlyChildToolPolicy())
  toolPolicy = intersectToolPolicies(toolPolicy, { deny: [...CHILD_DENIED_TOOLS] }) ?? { deny: [...CHILD_DENIED_TOOLS] }
  const planApproval = !readonly && profile.planApproval
  if (planApproval) toolPolicy = withPlanGateTools(toolPolicy) ?? toolPolicy
  const callerPrompt = input.policy.rolePrompt?.trim()
  const rolePrompt = [callerPrompt, profile.rolePrompt].filter(Boolean).join('\n\n') || undefined
  return {
    role,
    profile,
    writeScope,
    toolPolicy,
    planApproval,
    ...(rolePrompt ? { rolePrompt } : {}),
  }
}
