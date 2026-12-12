/**
 * 数字员工（专家）配置。
 *
 * 这是**能力声明**，不是授权本身：`allowedTools` 与 `writeScope` 只是这一角色的
 * 上限，真正能不能动文件由 `WorkspaceGrant`、命令审批和运行时工具策略在执行的
 * 那一刻决定。两者取交集，谁都不能单方面放行。
 *
 * 因此这里的字段既用于派发（转成 `rolePrompt` + `toolPolicy` + grant 档位），
 * 也用于界面展示「这位专家能做什么」。展示与执行读的是同一份数据，不会出现
 * 界面上写着只读、实际却能写的情况。
 */

/** 角色在分析阶段的默认写入档位。分析阶段一律只读，`project` 留给执行阶段。 */
export type ExpertWriteScope = 'readonly' | 'project'

export interface ExpertProfile {
  id: string
  name: string
  /** 面向用户的一句话角色说明。 */
  description: string
  /** 角色指令，派发时作为子会话的角色提示词注入系统提示。 */
  systemPrompt: string
  /** 结构化能力标签，如 `frontend`、`api`、`database`。用于输入需求后推荐阵容。 */
  capabilities: string[]
  /** 已知不擅长或需要人工复核的事项；会一并发给专家，避免过度承诺。 */
  limitations: string[]
  /** 可用工具的能力上限；与运行时默认集合取交集。 */
  allowedTools: string[]
  /**
   * 本角色的写入档位声明。
   *
   * 分析阶段一律被宿主强制降为只读（见 `AnalysisService`），这个字段描述的是
   * 执行阶段该角色**可以**拿到什么，不是它现在拿到了什么。界面按此展示授权摘要。
   */
  writeScope: ExpertWriteScope
  /** 是否可被新的分析会话选择。 */
  enabled: boolean
  /** 内置模板标记：不可删除，只能停用；模板升级不覆盖用户修改。 */
  builtin?: boolean
  /**
   * 种入或刷新内置模板时的内容签名。
   *
   * 只有「当前内容哈希 === 签名」才说明用户没动过这份模板，模板升级可以安全
   * 覆盖；不等则说明用户编辑过，必须保留用户版本。旧版本写入的内置条目没有
   * 这个字段（当时也没有任何编辑入口），按未修改处理。
   */
  builtinSignature?: string
  createdAt: number
  updatedAt: number
}

/** 新建或修改专家时提交的字段。 */
export interface ExpertInput {
  id?: string
  name: string
  description: string
  systemPrompt: string
  capabilities: string[]
  limitations: string[]
  allowedTools: string[]
  writeScope: ExpertWriteScope
  enabled?: boolean
}

export const EXPERT_IPC = {
  LIST: 'expert:list',
  SAVE: 'expert:save',
  REMOVE: 'expert:remove',
} as const

/** 内置专家模板的稳定 id 前缀；用户配置不使用该前缀。 */
export const BUILTIN_EXPERT_PREFIX = 'builtin-'

/**
 * 分析阶段专家可用的只读工具。
 *
 * 界面与主进程读同一份：用户能勾选的工具，就是派发时真正可能生效的工具，
 * 不会在设置里配出一个「看起来能用、实际被宿主剔掉」的名单。
 */
export const EXPERT_READONLY_TOOLS = [
  'read',
  'grep',
  'find',
  'web_search',
  'web_fetch',
  'skill',
] as const

/** 一次分析最多选几位专家。与 `MAX_CHILDREN_PER_PARENT` 对齐，超过会被派发拒绝。 */
export const MAX_EXPERTS_PER_ANALYSIS = 4

/** 名称与说明的长度上限，防止一段提示词被塞进列表。 */
export const EXPERT_NAME_LIMIT = 40
export const EXPERT_DESCRIPTION_LIMIT = 200
