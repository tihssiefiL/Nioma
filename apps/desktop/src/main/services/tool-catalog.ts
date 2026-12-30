/**
 * 工具白名单的单一事实来源。
 *
 * Pi 只把「白名单里出现的工具」暴露给模型：一个工具注册进 `customTools` 却漏在
 * 白名单里，症状是「模型完全不知道有这个工具」，而且没有任何报错。以前白名单和
 * 注册列表是两份手写清单，新增工具必须记得同时改两处。
 *
 * 现在白名单从注册列表派生，并在派生时校验：重复名、空名、MCP 条目与自定义工具
 * 撞名都会当场抛错，而不是让模型静默少看到一个工具。
 */

/** 名字必须是非空字符串；这里只做结构校验，不做命名风格限制。 */
function assertName(name: unknown, source: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(`工具清单里出现空名字（来源：${source}）`)
  }
  return name
}

/**
 * 由「已注册的自定义工具」+「MCP 工具条目」构建白名单。
 *
 * 顺序保持注册顺序，MCP 条目追加在后；重复项去重，但**自定义工具内部重名直接
 * 报错**——那意味着两个工具抢同一个名字，模型只会看到其中一个。
 */
export function buildToolAllowlist(
  customToolNames: readonly string[],
  mcpToolEntries: readonly string[] = [],
): string[] {
  const seen = new Set<string>()
  const allowlist: string[] = []

  for (const name of customToolNames) {
    const checked = assertName(name, 'customTools')
    if (seen.has(checked)) {
      throw new Error(`工具名重复注册：${checked}`)
    }
    seen.add(checked)
    allowlist.push(checked)
  }

  for (const name of mcpToolEntries) {
    const checked = assertName(name, 'mcp.toolEntries')
    // MCP 条目与自定义工具撞名会让后者被覆盖，属于配置错误而不是可忽略的情况。
    if (seen.has(checked)) {
      throw new Error(`MCP 工具与自定义工具撞名：${checked}`)
    }
    seen.add(checked)
    allowlist.push(checked)
  }

  return allowlist
}

/**
 * 模型必须能看到的工具名。
 *
 * 白名单从注册列表派生之后，「派生」只在每个工具都确实注册时才是等价的：
 * 少注册一个，模型就静默失去它，而没有报错。启动时用它校验一次。
 */
export const REQUIRED_TOOL_NAMES: readonly string[] = [
  'read',
  'grep',
  'find',
  'write',
  'edit',
  'bash',
  'ask_user',
  'skill',
  'web_fetch',
  'web_search',
  'page_open',
  'page_observe',
  'page_find',
  'page_act',
  'page_extract',
  'page_screenshot',
  'page_wait',
  'page_evaluate',
  'page_tabs',
  'page_close',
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
  'present',
  'bash_background',
  'job_output',
  'job_cancel',
  'shell_run',
  'shell_reset',
]

/**
 * 校验注册列表覆盖了全部必需工具。
 *
 * 只检查「缺」不检查「多」：多出来的工具（未来新增的）不需要立刻登记，但缺一个
 * 就意味着模型看不到它，必须当场失败而不是留到用户发现「Agent 不会用某个功能」。
 */
export function assertToolCoverage(
  customToolNames: readonly string[],
  options: { planApproval?: boolean } = {},
): void {
  const registered = new Set(customToolNames)
  // propose_plan 只在启用方案审批的会话注册；未启用时缺它是预期行为，其它工具仍必须齐全。
  const required = REQUIRED_TOOL_NAMES.filter(
    (name) => name !== 'propose_plan' || options.planApproval === true,
  )
  const missing = required.filter((name) => !registered.has(name))
  if (missing.length > 0) {
    throw new Error(`工具未注册，模型将看不到它们：${missing.join('、')}`)
  }
}
